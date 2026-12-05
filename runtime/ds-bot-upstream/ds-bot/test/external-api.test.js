import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createRuntime } from '../index.js'
import { RelayTransport, RpcClient, SecureTransport, deviceIdFor, generateKeyPair, parsePairingUri, randomToken } from '../link.js'
import { startRelayServer } from '../../link/server/server.ts'
import { fakeAttachments, fakeContext } from './fake-ctx.js'

function createHarness(initialState, { onPrompt, onUpload } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-extapi-'))
  const workDir = join(home, 'work')
  const state = initialState ?? {
    version: 1,
    mainBotIds: ['b1'],
    bots: {
      b1: { id: 'b1', name: 'Chief', role: 'Chief of Staff', instructions: '', createdAt: 1 },
      b2: { id: 'b2', name: 'Analyst', role: 'Research', instructions: '', createdAt: 2 },
    },
    rooms: {
      r1: { id: 'r1', name: 'Core Team', named: true, members: ['b1', 'b2'], admin: 'b1', mode: 'everyone', sessions: { b1: 'g_b1', b2: 'g_b2' }, log: [], seq: 0, createdAt: 3 },
    },
    exchanges: [],
    exchangeTurns: {},
    revision: 1,
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(state))

  const attachments = fakeAttachments(home)
  const sessions = new Map()
  const agents = new Map()
  const prompted = []
  const uploads = new Map()
  let seqCounter = 10

  const ensureSession = (sid) => {
    let s = sessions.get(sid)
    if (!s) {
      const events = []
      s = {
        id: sid,
        seq: 1,
        events,
        snapshotEvents: () => [...events],
        requestHeader: () => ({ config: { provider: 'mock' } }),
        header: { cwd: workDir },
      }
      sessions.set(sid, s)
      const agent = {
        id: sid,
        session: s,
        status: 'idle',
        cancelled: false,
        followups: [],
        followup(msg) {
          this.followups.push(msg)
          // Automatically complete a follow-up turn unless customized
          setTimeout(() => {
            emitSessionEvent(sid, { type: 'turn/start', seq: ++seqCounter, time: Date.now(), data: { turn: 2 } })
            emitSessionEvent(sid, {
              type: 'user/message',
              seq: ++seqCounter,
              time: Date.now(),
              data: { content: msg.content, source: msg.source },
            })
            emitSessionEvent(sid, {
              type: 'assistant/message',
              seq: ++seqCounter,
              time: Date.now(),
              data: { message: { content: [{ type: 'text', text: 'Continued after human input.' }] }, usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0 } },
            })
            emitSessionEvent(sid, { type: 'turn/end', seq: ++seqCounter, time: Date.now(), data: { turn: 2, reason: { kind: 'completed' } } })
          }, 10)
        },
        steer(msg) { this.followup(msg) },
        cancel() {
          this.cancelled = true
          emitSessionEvent(sid, { type: 'turn/end', seq: ++seqCounter, time: Date.now(), data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } } })
        },
      }
      agents.set(sid, agent)
    }
    return s
  }

  let ctx
  const emitSessionEvent = (sid, event) => {
    const s = ensureSession(sid)
    s.events.push(event)
    s.seq = Math.max(s.seq, (event.seq ?? 0) + 1)
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      listener(s, event)
    }
  }
  const emitStream = (sid, ...deltas) => {
    const agent = agents.get(sid) ?? (ensureSession(sid), agents.get(sid))
    const attemptId = ++seqCounter
    const turn = agent.session.events.findLast(event => event.type === 'turn/start').data.turn
    for (const listener of ctx.listeners.get('agent/assistant-stream') ?? []) {
      listener({ agent, frame: { type: 'start', attemptId, turn } })
      for (const text of deltas) listener({ agent, frame: { type: 'chunk', attemptId, chunk: { type: 'text-delta', text } } })
      listener({ agent, frame: { type: 'end', attemptId } })
    }
  }
  const triggerApproval = (request) => {
    const chain = [...(ctx.listeners.get('approval/request') ?? [])]
    let idx = 0
    const next = () => {
      const fn = chain[idx++]
      if (!fn) {
        // Simulates DSH's own UI card waiting until answered or withdrawn via request.signal.
        return new Promise((resolve) => {
          if (request.signal?.aborted) resolve('cancelled')
          else request.signal?.addEventListener('abort', () => resolve('cancelled'), { once: true })
        })
      }
      return fn(request, next)
    }
    return next()
  }

  ctx = fakeContext({
    services: {
      attachments,
      agents,
      fileUploads: {
        async uploadStream({ sessionId, name, data }) {
          const chunks = []
          for await (const chunk of data) chunks.push(chunk)
          const receiptId = `test-receipt-${uploads.size + 1}`
          const file = { sessionId, name, bytes: Buffer.concat(chunks) }
          await onUpload?.(file)
          uploads.set(receiptId, file)
          return { receiptId }
        },
      },
    },
  })
  ctx.workspaceRegistry = { get: () => undefined, list: () => [] }
  ctx.sessions = { flush: async () => true, rename: async () => {} }
  ctx.sessionController = {
    resolveAgent: async (sid) => {
      ensureSession(sid)
      return { agent: agents.get(sid) }
    },
    page: async ({ address }) => {
      const s = ensureSession(address.sessionId)
      return { records: s.events.map(event => ({ event })), hasMore: false }
    },
    prompt: async ({ requestId, sessionId, content, mode }) => {
      for (const block of content ?? []) {
        if (block.type === 'file' && uploads.get(block.receiptId)?.sessionId !== sessionId) {
          throw Object.assign(new Error('File was not uploaded for this session.'), {
            status: 400, code: 'session/attachment-invalid', details: { reason: 'FILE_NOT_STAGED' },
          })
        }
      }
      prompted.push({ requestId, sessionId, content, mode })
      if (mode === 'queue' && agents.get(sessionId)?.status === 'running') {
        const s = ensureSession(sessionId)
        const pendingCount = s.events.filter(ev => ev.type === 'agent/inbox/spliced' && ev.data?.target === 'next-turn').reduce((acc, ev) => acc + (ev.data?.inserted?.length ?? 0) - (ev.data?.removedCount ?? 0), 0)
        emitSessionEvent(sessionId, {
          type: 'agent/inbox/spliced',
          seq: ++seqCounter,
          time: Date.now(),
          data: {
            target: 'next-turn',
            start: Math.max(0, pendingCount),
            removedCount: 0,
            inserted: [{ id: `queued-${seqCounter}`, role: 'user', content, source: { kind: 'user', rpcId: requestId } }],
          },
        })
        return
      }
      const text = (content ?? []).filter(b => b.type === 'text').map(b => b.text).join('\n')
      emitSessionEvent(sessionId, { type: 'turn/start', seq: ++seqCounter, time: Date.now(), data: { turn: 1 } })
      emitSessionEvent(sessionId, {
        type: 'user/message',
        seq: ++seqCounter,
        time: Date.now(),
        data: { content, source: { kind: 'user', rpcId: requestId } },
      })
      if (onPrompt) {
        await onPrompt({ requestId, sessionId, content, text, emitSessionEvent, emitStream, triggerApproval, rt, agents, ensureSession, nextSeq: () => ++seqCounter })
        return
      }
      // Default realistic turn completion with streaming + usage
      setTimeout(() => {
        emitStream(sessionId, 'Hello ', 'world!')
        emitSessionEvent(sessionId, { type: 'tool/call', seq: ++seqCounter, time: Date.now(), data: { callId: 'c1', name: 'read' } })
        emitSessionEvent(sessionId, { type: 'tool/result', seq: ++seqCounter, time: Date.now(), data: { message: { toolCallId: 'c1', content: [{ type: 'text', text: 'ok' }] } } })
        emitSessionEvent(sessionId, {
          type: 'assistant/message',
          seq: ++seqCounter,
          time: Date.now(),
          data: {
            message: { content: [{ type: 'text', text: `Echo: ${text}` }] },
            usage: { inputTokens: 120, cacheReadTokens: 30, outputTokens: 45 },
          },
        })
        emitSessionEvent(sessionId, { type: 'turn/end', seq: ++seqCounter, time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } })
      }, 10)
    },
  }

  const rt = createRuntime(ctx, { home })
  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }

  return { home, ctx, rt, prompted, uploads, emitSessionEvent, emitStream, triggerApproval, agents, ensureSession, stop }
}

test('REST avatar mutations return validation errors as 400 and retain internal failures as 500', async t => {
  const h = createHarness()
  t.after(h.stop)
  const workspace = { id: 'avatar-workspace', path: join(h.home, 'work') }
  Object.assign(h.ctx.workspaceRegistry, {
    get: () => workspace,
    resolveByPath: async () => workspace,
    create: async () => workspace,
    archiveSession: async () => {},
  })
  let seq = 0
  h.ctx.sessionController.create = async () => {
    const sessionId = `avatar-session-${++seq}`
    h.ensureSession(sessionId)
    return { sessionId }
  }
  h.ctx.sessionController.selectModel = async () => {}
  h.ctx.sessionTitle = { rename: async () => {} }
  h.ctx.llm = { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) }
  await h.rt.load()
  const view = await h.rt.apiEndpoint('api-set', { enabled: true, port: 0 })
  const { token } = await h.rt.apiEndpoint('api-token-create', {
    name: 'Avatar manager', scopes: ['team:manage'], confirmHighRisk: true, targetScope: 'all_public',
  })
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
  const mutations = [
    { method: 'POST', path: '/v1/bots', roster: 'createBot', body: { name: 'Avatar Bot' }, state: 'bots' },
    { method: 'PATCH', path: '/v1/bots/b2', roster: 'updateBot', body: {}, state: 'bots', id: 'b2' },
    { method: 'POST', path: '/v1/groups', roster: 'createRoom', body: { name: 'Avatar Group', members: ['b1', 'b2'] }, state: 'rooms' },
    { method: 'PATCH', path: '/v1/groups/r1', roster: 'updateRoom', body: {}, state: 'rooms', id: 'r1' },
  ]
  const request = async (mutation, avatar) => {
    const response = await fetch(`${view.baseUrl}${mutation.path}`, {
      method: mutation.method, headers, body: JSON.stringify({ ...mutation.body, avatar }),
    })
    return { status: response.status, data: await response.json() }
  }
  const invalidImages = [
    'data:image/svg+xml;base64,PHN2Zy8+',
    'not an image URL',
    'data:image/png;base64',
    'data:image/png,AAAA',
    'data:image/png;base64,???',
    'data:image/png;base64,bm90IGFuIGltYWdl',
    'data:image/png;base64,' + 'A'.repeat(200_000),
    42,
  ]
  const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0KsAAAAASUVORK5CYII='
  for (const mutation of mutations) {
    for (const invalid of invalidImages) {
      const result = await request(mutation, { image: invalid })
      assert.equal(result.status, 400, `${mutation.method} ${mutation.path}: ${JSON.stringify(result.data)}`)
      assert.equal(result.data.error.code, 'api/invalid-avatar')
      assert.match(result.data.error.message, /avatar|image/i)
    }
    const valid = await request(mutation, { image })
    assert.equal(valid.status, mutation.method === 'POST' ? 201 : 200, JSON.stringify(valid.data))
    assert.equal(h.rt.state[mutation.state][valid.data.id].avatar.image, image)
    if (mutation.method === 'POST') mutation.body.name += ' empty'
    const empty = await request(mutation, null)
    assert.equal(empty.status, mutation.method === 'POST' ? 201 : 200, JSON.stringify(empty.data))
    assert.equal(h.rt.state[mutation.state][empty.data.id].avatar, undefined)
    const mock = t.mock.method(h.rt, mutation.roster, async () => { throw new Error('Internal fixture failure') })
    const internal = await request(mutation, { image })
    assert.equal(internal.status, 500)
    assert.equal(internal.data.error.code, 'api/internal-error')
    assert.equal(internal.data.error.message, 'Internal server error')
    mock.mock.restore()
  }
})

test('full REST + SSE + Idempotency + Upload + Memory + Events + MCP + OpenAI compat lifecycle', async (t) => {
  const h = createHarness()
  t.after(h.stop)
  await h.rt.load()

  // Enable on ephemeral port 0 so parallel tests never collide
  const view = await h.rt.apiEndpoint('api-set', { enabled: true, port: 0 })
  assert.equal(view.status, 'running')
  assert.ok(view.baseUrl.startsWith('http://127.0.0.1:'))

  // Endpoint discovery file exists with 0600 permissions and contains no secrets
  const endpointRaw = readFileSync(view.endpointPath, 'utf8')
  const endpoint = JSON.parse(endpointRaw)
  assert.equal(endpoint.baseUrl, view.baseUrl)
  assert.equal(endpoint.mcpUrl, `${view.baseUrl}/mcp`)
  assert.equal(endpoint.token, undefined)
  if (process.platform !== 'win32') {
    assert.equal(statSync(view.endpointPath).mode & 0o777, 0o600)
  }

  // Create a full-scope token (all public targets)
  await h.rt.apiEndpoint('api-set', { openaiCompat: true })
  const { token } = await h.rt.apiEndpoint('api-token-create', {
    name: 'Test Runner',
    scopes: ['read', 'message', 'event:ingest', 'memory:write', 'approval', 'team:manage'],
    confirmHighRisk: true,
    targetScope: 'all_public',
  })
  assert.ok(token.startsWith('dsb_live_'))
  const authHeader = { Authorization: `Bearer ${token}` }

  // 1. Health & capabilities & roster
  const health = await fetch(`${view.baseUrl}/v1/health`, { headers: authHeader }).then(r => r.json())
  assert.equal(health.ok, true)
  assert.equal(health.holdsLock, true)

  const caps = await fetch(`${view.baseUrl}/v1/capabilities`, { headers: authHeader }).then(r => r.json())
  assert.ok(caps.capabilities.includes('mcp.streamable_http'))
  assert.ok(caps.capabilities.includes('compat.openai'))

  const botsRes = await fetch(`${view.baseUrl}/v1/bots`, { headers: authHeader }).then(r => r.json())
  assert.equal(botsRes.bots.length, 2)
  assert.equal(botsRes.bots[0].name, 'Chief')

  const groupsRes = await fetch(`${view.baseUrl}/v1/groups`, { headers: authHeader }).then(r => r.json())
  assert.equal(groupsRes.groups.length, 1)
  assert.equal(groupsRes.groups[0].name, 'Core Team')

  // 2. Synchronous wait message + Idempotency-Key replay + conflict 409
  const sendRes = await fetch(`${view.baseUrl}/v1/bots/b1/messages`, {
    method: 'POST',
    headers: { ...authHeader, 'Content-Type': 'application/json', 'Idempotency-Key': 'idem-1' },
    body: JSON.stringify({ text: 'Check report', wait: 5 }),
  })
  assert.equal(sendRes.status, 200)
  const run1 = await sendRes.json()
  assert.equal(run1.status, 'completed')
  assert.equal(run1.output.text, 'Echo: Check report')
  assert.equal(run1.usage.inputTokens, 120)
  assert.equal(run1.usage.outputTokens, 45)
  assert.equal(run1.usage.calls, 1)

  // Replay with same Idempotency-Key + same payload returns original run without re-prompting
  const beforePrompts = h.prompted.length
  const replayRes = await fetch(`${view.baseUrl}/v1/bots/b1/messages`, {
    method: 'POST',
    headers: { ...authHeader, 'Content-Type': 'application/json', 'Idempotency-Key': 'idem-1' },
    body: JSON.stringify({ text: 'Check report', wait: 5 }),
  })
  assert.equal(replayRes.status, 200)
  const replayed = await replayRes.json()
  assert.equal(replayed.runId, run1.runId)
  assert.equal(h.prompted.length, beforePrompts)

  // Same key with different payload returns 409 Conflict
  const conflictRes = await fetch(`${view.baseUrl}/v1/bots/b1/messages`, {
    method: 'POST',
    headers: { ...authHeader, 'Content-Type': 'application/json', 'Idempotency-Key': 'idem-1' },
    body: JSON.stringify({ text: 'Different body', wait: 5 }),
  })
  assert.equal(conflictRes.status, 409)
  const conflictBody = await conflictRes.json()
  assert.equal(conflictBody.error.code, 'api/idempotency-conflict')

  // 3. Direct SSE streaming on POST /v1/bots/b1/messages
  const sseRes = await fetch(`${view.baseUrl}/v1/bots/b1/messages`, {
    method: 'POST',
    headers: { ...authHeader, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify({ text: 'Stream me', stream: true }),
  })
  assert.equal(sseRes.status, 200)
  assert.ok(sseRes.headers.get('content-type').includes('text/event-stream'))
  const sseText = await sseRes.text()
  assert.ok(sseText.includes('event: run.started'))
  assert.ok(sseText.includes('event: delta'))
  assert.ok(sseText.includes('event: tool.call'))
  assert.ok(sseText.includes('event: run.completed'))

  // 4. Upload attachment + send message referencing uploadId
  const uploadRes = await fetch(`${view.baseUrl}/v1/uploads`, {
    method: 'POST',
    headers: { ...authHeader, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'note.txt', mime: 'text/plain', data: Buffer.from('hello file').toString('base64') }),
  })
  assert.equal(uploadRes.status, 201)
  const uploaded = await uploadRes.json()
  assert.ok(uploaded.uploadId.startsWith('upl_'))
  const attachSend = await fetch(`${view.baseUrl}/v1/bots/b1/messages`, {
    method: 'POST',
    headers: { ...authHeader, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'Read attached', attachments: [{ uploadId: uploaded.uploadId }], wait: 5 }),
  })
  assert.equal(attachSend.status, 200)
  const received = h.prompted.at(-1)
  const file = received.content.find(block => block.type === 'file')
  assert.deepEqual(h.uploads.get(file.receiptId), {
    sessionId: received.sessionId, name: 'note.txt', bytes: Buffer.from('hello file'),
  })

  // 5. External event ingest + deduplication + dryRun
  const evRes1 = await fetch(`${view.baseUrl}/v1/events`, {
    method: 'POST',
    headers: { ...authHeader, 'Content-Type': 'application/json', 'Idempotency-Key': 'nvda-q3' },
    body: JSON.stringify({
      source: 'stock-watcher',
      type: 'earnings.released',
      threadKey: 'NVDA',
      title: 'NVDA Q3',
      summary: 'Revenue +94%',
      payload: { symbol: 'NVDA', eps: 0.81 },
      target: { kind: 'group', id: 'r1' },
    }),
  })
  assert.equal(evRes1.status, 202)
  const ev1 = await evRes1.json()
  assert.equal(ev1.status, 'accepted')
  assert.ok(ev1.ledgerEventId.startsWith('ev_'))

  // Duplicate submission returns 200 duplicate with same ledgerEventId
  const evRes2 = await fetch(`${view.baseUrl}/v1/events`, {
    method: 'POST',
    headers: { ...authHeader, 'Content-Type': 'application/json', 'Idempotency-Key': 'nvda-q3' },
    body: JSON.stringify({ source: 'stock-watcher', type: 'earnings.released', summary: 'Revenue +94%' }),
  })
  assert.equal(evRes2.status, 200)
  const ev2 = await evRes2.json()
  assert.equal(ev2.status, 'duplicate')
  assert.equal(ev2.ledgerEventId, ev1.ledgerEventId)

  // Dry run event
  const evDry = await fetch(`${view.baseUrl}/v1/events`, {
    method: 'POST',
    headers: { ...authHeader, 'Content-Type': 'application/json' },
    body: JSON.stringify({ source: 'ci', type: 'build', summary: 'dry test', dryRun: true }),
  }).then(r => r.json())
  assert.equal(evDry.status, 'dry_run')

  // 6. Memory CRUD (Bot memory)
  const memAddRes = await fetch(`${view.baseUrl}/v1/bots/b1/memory`, {
    method: 'POST',
    headers: { ...authHeader, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'Prefers concise bullet summaries' }),
  })
  assert.equal(memAddRes.status, 201)
  const memAdded = await memAddRes.json()
  assert.ok(memAdded.entry?.id)

  const memRead = await fetch(`${view.baseUrl}/v1/bots/b1/memory?q=bullet`, { headers: authHeader }).then(r => r.json())
  assert.equal(memRead.entries.length, 1)

  const memPatch = await fetch(`${view.baseUrl}/v1/bots/b1/memory/${memAdded.entry.id}`, {
    method: 'PATCH',
    headers: { ...authHeader, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'Prefers concise bullet summaries with citations' }),
  }).then(r => r.json())
  assert.ok(memPatch.entry.text.includes('citations'))

  const memDel = await fetch(`${view.baseUrl}/v1/bots/b1/memory/${memPatch.entry.id}`, {
    method: 'DELETE',
    headers: authHeader,
  }).then(r => r.json())
  assert.equal(memDel.deleted, true)

  // 7. MCP Streamable HTTP (/mcp): initialize, tools/list, tools/call, resources/list, resources/read
  const mcpInit = await fetch(view.mcpUrl, {
    method: 'POST',
    headers: { ...authHeader, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', clientInfo: { name: 'test', version: '1.0' } } }),
  }).then(r => r.json())
  assert.equal(mcpInit.result.serverInfo.name, 'ds-bot')

  const mcpTools = await fetch(view.mcpUrl, {
    method: 'POST',
    headers: { ...authHeader, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
  }).then(r => r.json())
  const toolNames = mcpTools.result.tools.map(tool => tool.name)
  assert.ok(toolNames.includes('dsbot_list_bots'))
  assert.ok(toolNames.includes('dsbot_send_to_bot'))
  assert.ok(toolNames.includes('dsbot_emit_event'))

  const mcpCall = await fetch(view.mcpUrl, {
    method: 'POST',
    headers: { ...authHeader, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'dsbot_send_to_bot', arguments: { bot: 'Chief', text: 'Via MCP', waitSeconds: 5 } } }),
  }).then(r => r.json())
  assert.equal(mcpCall.result.isError, undefined)
  assert.equal(mcpCall.result.structuredContent.status, 'completed')
  assert.equal(mcpCall.result.structuredContent.output.text, 'Echo: Via MCP')

  const mcpRes = await fetch(view.mcpUrl, {
    method: 'POST',
    headers: { ...authHeader, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri: 'dsbot://team/bots' } }),
  }).then(r => r.json())
  assert.ok(mcpRes.result.contents[0].text.includes('Chief'))

  // 8. OpenAI compatibility layer (/compat/openai/v1/*)
  const oaiModels = await fetch(`${view.baseUrl}/compat/openai/v1/models`, { headers: authHeader }).then(r => r.json())
  assert.ok(oaiModels.data.some(m => m.id === 'dsbot/bot/b1'))
  assert.ok(oaiModels.data.some(m => m.id === 'dsbot/group/r1'))

  const oaiChat = await fetch(`${view.baseUrl}/compat/openai/v1/chat/completions`, {
    method: 'POST',
    headers: { ...authHeader, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'dsbot/bot/b1', messages: [{ role: 'user', content: 'Hello OpenAI compat' }] }),
  })
  assert.equal(oaiChat.status, 200)
  assert.ok(oaiChat.headers.get('x-dsbot-run-id').startsWith('run_'))
  assert.equal(oaiChat.headers.get('x-dsbot-status'), 'completed')
  const oaiBody = await oaiChat.json()
  assert.equal(oaiBody.choices[0].message.content, 'Echo: Hello OpenAI compat')

  // OpenAI streaming SSE
  const oaiStream = await fetch(`${view.baseUrl}/compat/openai/v1/chat/completions`, {
    method: 'POST',
    headers: { ...authHeader, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'dsbot/bot/b1', stream: true, messages: [{ role: 'user', content: 'Stream OAI' }] }),
  })
  assert.equal(oaiStream.status, 200)
  const oaiSseText = await oaiStream.text()
  assert.ok(oaiSseText.includes('chat.completion.chunk'))
  assert.ok(oaiSseText.includes('data: [DONE]'))

  // Disabling OpenAI compat switch returns 404
  await h.rt.apiEndpoint('api-set', { openaiCompat: false })
  const oaiOff = await fetch(`${view.baseUrl}/compat/openai/v1/models`, { headers: authHeader })
  assert.equal(oaiOff.status, 404)

  // 9. Forbidden zone: DELETE /v1/bots/:id is 405, creating private Bot is 400
  const delBot = await fetch(`${view.baseUrl}/v1/bots/b2`, { method: 'DELETE', headers: authHeader })
  assert.equal(delBot.status, 405)
  const privCreate = await fetch(`${view.baseUrl}/v1/bots`, {
    method: 'POST',
    headers: { ...authHeader, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'SecretBot', private: true }),
  })
  assert.equal(privCreate.status, 400)
})

test('API chat attachments queue on the current part after switching Sessions', async (t) => {
  const h = createHarness()
  t.after(h.stop)
  await h.rt.load()
  const original = h.rt.chatOf('b1')
  assert.equal(original, 'b1')
  h.ensureSession(original)
  const old = h.agents.get(original)
  old.inbox = { nextStep: [], nextTurn: [] }
  old.whenIdle = async () => {}
  old.runMaintenance = async job => job(AbortSignal.timeout(5000))
  const replacement = 'b1-after-context-overflow'
  const created = []
  Object.assign(h.ctx.workspaceRegistry, {
    resolveByPath: async () => undefined,
    create: async path => ({ id: 'team', path }),
    archiveSession: async () => {},
  })
  h.ctx.sessionTitle = { rename: async () => {} }
  h.ctx.sessionController.create = async () => {
    created.push(replacement)
    h.ensureSession(replacement)
    const fresh = h.agents.get(replacement)
    fresh.inbox = { nextStep: [], nextTurn: [] }
    fresh.followup = message => fresh.inbox.nextTurn.push(message)
    return { sessionId: replacement }
  }
  h.rt.botOf('b1').failures = { [original]: { code: 'CONTEXT_WINDOW_EXCEEDED' } }
  const switched = await h.rt.channelCall('new-part', { botId: 'b1', sessionId: original })
  assert.deepEqual(switched, { ok: true, value: { sessionId: replacement } })
  assert.equal(h.rt.chatOf('b1'), replacement)
  assert.deepEqual(created, [replacement])
  h.agents.get(replacement).status = 'running'
  h.emitSessionEvent(replacement, { type: 'turn/start', seq: 2, time: Date.now(), data: { turn: 1 } })

  const view = await h.rt.apiEndpoint('api-set', { enabled: true, port: 0 })
  const { token } = await h.rt.apiEndpoint('api-token-create', {
    name: 'Attachment sender', scopes: ['message'], targetScope: 'all_public',
  })
  const request = (path, body, headers) => fetch(`${view.baseUrl}/v1/${path}`, {
    method: 'POST', body, headers: { Authorization: `Bearer ${token}`, ...headers },
  })
  const stage = async (name, data) => {
    const response = await request('uploads', data, { 'Content-Type': 'application/octet-stream', 'X-Filename': name })
    assert.equal(response.status, 201)
    return (await response.json()).uploadId
  }
  const document = Buffer.from('Synthetic document')
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+RKjUAAAAASUVORK5CYII=', 'base64')
  const supplemental = Buffer.from('Second document')
  const ids = [await stage('note.txt', document), await stage('image.png', png), await stage('appendix.txt', supplemental)]
  const send = () => request('bots/b1/messages', JSON.stringify({ text: 'Read these files', mode: 'chat', attachments: [...ids, ids[0]] }), { 'Content-Type': 'application/json' })
  const sent = await send()
  assert.equal(sent.status, 202)
  const run = await sent.json()
  assert.equal(run.status, 'queued')
  assert.equal(run.sessionId, replacement)
  assert.equal(h.rt.chatOf('b1'), replacement)
  assert.deepEqual(created, [replacement])
  const prompt = h.prompted.at(-1)
  assert.equal(prompt.sessionId, replacement)
  assert.equal(prompt.mode, 'queue')
  assert.deepEqual(prompt.content.map(block => block.type), ['text', 'file', 'image', 'file'])
  const [, first, image, last] = prompt.content
  assert.deepEqual(image, { type: 'image', mediaType: 'image/png', data: png.toString('base64') })
  assert.deepEqual([...h.uploads.entries()], [
    [first.receiptId, { sessionId: replacement, name: 'note.txt', bytes: document }],
    [last.receiptId, { sessionId: replacement, name: 'appendix.txt', bytes: supplemental }],
  ])

  const get = h.ctx.get
  h.ctx.get = name => name === 'fileUploads' ? undefined : get(name)
  const unavailable = await send()
  assert.equal(unavailable.status, 403)
  const { error } = await unavailable.json()
  assert.equal(error.code, 'bot/refused')
  assert.match(error.message, /File uploads are not available on this host/)
  assert.equal(h.prompted.length, 1)
})

test('attachment dispatch respects cancellation or a part change while an upload is pending', async t => {
  for (const scenario of ['private cancel', 'group cancel', 'part change']) {
    await t.test(scenario, async t => {
      const entered = Promise.withResolvers()
      const complete = Promise.withResolvers()
      const h = createHarness(undefined, { onUpload: async () => { entered.resolve(); await complete.promise } })
      t.after(h.stop)
      const view = await h.rt.apiEndpoint('api-set', { enabled: true, port: 0 })
      const { token } = await h.rt.apiEndpoint('api-token-create', {
        name: 'Attachment sender', scopes: ['read', 'message'], targetScope: 'all_public',
      })
      const auth = { Authorization: `Bearer ${token}` }
      const staged = await fetch(`${view.baseUrl}/v1/uploads`, {
        method: 'POST', headers: { ...auth, 'X-Filename': 'notes.txt' }, body: 'Meeting notes',
      })
      assert.equal(staged.status, 201)
      const { uploadId } = await staged.json()
      const target = scenario === 'group cancel' ? 'groups/r1' : 'bots/b1'
      const sending = fetch(`${view.baseUrl}/v1/${target}/messages`, {
        method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Review these notes', attachments: [uploadId] }),
      })
      try {
        await Promise.race([entered.promise, sending.then(() => assert.fail('The send ended before staging'))])
        if (scenario === 'part change') {
          h.rt.botOf('b1').sessionId = 'new-chat-part'
          assert.equal(h.rt.chatOf('b1'), 'new-chat-part')
        } else {
          const { runs } = await (await fetch(`${view.baseUrl}/v1/runs?status=queued`, { headers: auth })).json()
          assert.equal(runs.length, 1)
          const cancel = await fetch(`${view.baseUrl}/v1/runs/${runs[0].runId}/cancel`, { method: 'POST', headers: auth })
          assert.equal(cancel.status, 200)
          assert.equal((await cancel.json()).status, 'stopped')
        }
      } finally {
        complete.resolve()
      }
      const result = await sending
      const body = await result.json()
      if (scenario === 'part change') {
        assert.equal(result.status, 409)
        assert.equal(body.error.code, 'api/attachment-target-changed')
      } else {
        assert.equal(result.status, 200)
        assert.equal(body.status, 'stopped')
      }
      assert.deepEqual(h.prompted, [])
    })
  }
})

test('a group launch deferred after staging reuses the receipt for the same session', async t => {
  let busy = false
  const prompted = Promise.withResolvers()
  const h = createHarness(undefined, {
    onUpload: () => { busy = true },
    onPrompt: () => { prompted.resolve() },
  })
  t.after(h.stop)
  await h.rt.load()
  h.rt.roomActive = id => id === 'r1' && busy
  const view = await h.rt.apiEndpoint('api-set', { enabled: true, port: 0 })
  const { token } = await h.rt.apiEndpoint('api-token-create', {
    name: 'Attachment sender', scopes: ['message'], targetScope: 'all_public',
  })
  const headers = { Authorization: `Bearer ${token}` }
  const upload = await fetch(`${view.baseUrl}/v1/uploads`, {
    method: 'POST', headers: { ...headers, 'X-Filename': 'notes.txt' }, body: 'Meeting notes',
  })
  assert.equal(upload.status, 201)
  const { uploadId } = await upload.json()
  const send = await fetch(`${view.baseUrl}/v1/groups/r1/messages`, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'Review the notes', attachments: [uploadId] }),
  })
  assert.equal(send.status, 202)
  assert.equal((await send.json()).status, 'queued')
  assert.equal(h.uploads.size, 1)
  assert.deepEqual(h.prompted, [])
  busy = false
  await Promise.race([prompted.promise, delay(2000).then(() => assert.fail('The queued prompt was not sent'))])
  assert.equal(h.prompted.length, 1)
  assert.equal(h.uploads.size, 1)
  assert.deepEqual(h.prompted[0].content[1], { type: 'file', receiptId: h.uploads.keys().next().value })
})

test('API file staging rechecks token authorization before dispatch', async (t) => {
  const started = Promise.withResolvers()
  const complete = Promise.withResolvers()
  const h = createHarness(undefined, { onUpload: async () => { started.resolve(); await complete.promise } })
  t.after(h.stop)
  const view = await h.rt.apiEndpoint('api-set', { enabled: true, port: 0 })
  const { token, meta } = await h.rt.apiEndpoint('api-token-create', {
    name: 'Attachment sender', scopes: ['message'], targetScope: 'all_public',
  })
  const { token: foreign } = await h.rt.apiEndpoint('api-token-create', {
    name: 'Another sender', scopes: ['message'], targetScope: 'all_public',
  })
  const staged = await fetch(`${view.baseUrl}/v1/uploads`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'X-Filename': 'note.txt' }, body: 'Synthetic document',
  })
  assert.equal(staged.status, 201)
  const { uploadId } = await staged.json()
  const send = sender => fetch(`${view.baseUrl}/v1/bots/b1/messages`, {
    method: 'POST', headers: { Authorization: `Bearer ${sender}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'chat', attachments: [uploadId] }),
  })
  const denied = await send(foreign)
  assert.equal(denied.status, 400)
  assert.equal((await denied.json()).error.code, 'api/invalid-attachment')
  assert.equal(h.uploads.size, 0)

  const sending = send(token)
  const entered = await Promise.race([started.promise.then(() => true), sending.then(() => false)])
  assert.equal(entered, true, 'the receiving Session must stage the attachment before prompting')
  try {
    await h.rt.apiEndpoint('api-token-revoke', { keyId: meta.keyId })
  } finally {
    complete.resolve()
  }
  const response = await sending
  assert.equal(response.status, 401)
  assert.equal((await response.json()).error.code, 'api/unauthorized')
  assert.equal(h.prompted.length, 0)
})

test('waiting_human loop: approval scope enforcement, question response, and secret refusal', async (t) => {
  let approvalPromise
  const h = createHarness(undefined, {
    async onPrompt({ sessionId, text, emitSessionEvent, triggerApproval, rt, agents, nextSeq }) {
      if (text === 'need-approval' || text === 'privacy-outbound' || text === 'privacy-reworded') {
        approvalPromise = triggerApproval({
          agent: agents.get(sessionId),
          toolName: text === 'need-approval' ? 'bash' : 'message_bot',
          privacy: text !== 'need-approval',
          reason: text === 'privacy-outbound' ? 'Let Vault send this to Chief?' : 'Please confirm this operation',
        }).then((outcome) => {
          emitSessionEvent(sessionId, {
            type: 'assistant/message',
            seq: nextSeq(),
            time: Date.now(),
            data: { message: { content: [{ type: 'text', text: `Approval outcome: ${outcome}` }] } },
          })
          emitSessionEvent(sessionId, { type: 'turn/end', seq: nextSeq(), time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } })
        })
      } else if (text === 'need-view') {
        rt.state.views[sessionId] = { id: 'v_1', title: 'Confirm' }
        emitSessionEvent(sessionId, { type: 'turn/end', seq: nextSeq(), time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } })
      } else if (text === 'need-question') {
        rt.state.questions[sessionId] = { id: 'q_1', question: 'Proceed?', options: [{ label: 'Yes' }, { label: 'No' }] }
        emitSessionEvent(sessionId, { type: 'turn/end', seq: nextSeq(), time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } })
      } else if (text === 'need-secret') {
        rt.state.secretRequests = { [sessionId]: { id: 'sec_1', name: 'STRIPE_KEY' } }
        emitSessionEvent(sessionId, { type: 'turn/end', seq: nextSeq(), time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } })
      }
    },
  })
  t.after(h.stop)
  await h.rt.load()
  const view = await h.rt.apiEndpoint('api-set', { enabled: true, port: 0 })

  const { token: msgOnlyToken } = await h.rt.apiEndpoint('api-token-create', {
    name: 'MsgOnly',
    scopes: ['read', 'message'],
    targetScope: 'all_public',
  })
  const { token: approveToken } = await h.rt.apiEndpoint('api-token-create', {
    name: 'Approver',
    scopes: ['read', 'message', 'approval'],
    confirmHighRisk: true,
    targetScope: 'all_public',
  })

  // A. Approval card -> waiting_human -> refused without approval scope -> allowed with approval scope
  const r1 = await fetch(`${view.baseUrl}/v1/bots/b1/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${msgOnlyToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'need-approval', wait: 5 }),
  })
  assert.equal(r1.status, 202)
  const runA = await r1.json()
  assert.equal(runA.status, 'waiting_human')
  assert.equal(runA.pendingAction.kind, 'approval')
  assert.equal(runA.pendingAction.canRespondViaApi, true)

  const respond = (run, body) => fetch(`${view.baseUrl}/v1/runs/${run.runId}/respond`, {
    method: 'POST', headers: { Authorization: `Bearer ${approveToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  assert.equal((await respond(runA, { choice: 'allow' })).status, 400)
  assert.equal((await respond(runA, { actionId: 'stale', choice: 'allow' })).status, 409)
  const approvalsView = h.rt.approvalsView
  h.rt.approvalsView = () => []
  assert.equal((await respond(runA, { actionId: runA.pendingAction.actionId, choice: 'allow' })).status, 409)
  h.rt.approvalsView = approvalsView

  const denied = await fetch(`${view.baseUrl}/v1/runs/${runA.runId}/respond`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${msgOnlyToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ actionId: runA.pendingAction.actionId, choice: 'allow' }),
  })
  assert.equal(denied.status, 403)

  const allowed = await fetch(`${view.baseUrl}/v1/runs/${runA.runId}/respond`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${approveToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ actionId: runA.pendingAction.actionId, choice: 'allow' }),
  })
  assert.equal(allowed.status, 200)
  await approvalPromise
  const doneA = await fetch(`${view.baseUrl}/v1/runs/${runA.runId}`, { headers: { Authorization: `Bearer ${approveToken}` } }).then(r => r.json())
  assert.equal(doneA.status, 'completed')
  assert.equal(doneA.output.text, 'Approval outcome: allowed-once')

  // B. Question card -> waiting_human -> answered with message scope -> completed
  const r2 = await fetch(`${view.baseUrl}/v1/bots/b1/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${msgOnlyToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'need-question', wait: 5 }),
  })
  assert.equal(r2.status, 202)
  const runQ = await r2.json()
  assert.equal(runQ.status, 'waiting_human')
  assert.equal(runQ.pendingAction.kind, 'question')

  const sid = runQ.pendingAction.sessionId
  h.emitSessionEvent(sid, { type: 'turn/start', data: { turn: 2 } })
  h.emitSessionEvent(sid, { type: 'tool/call', data: { turn: 2, callId: 'unrelated', name: 'read' } })
  h.emitSessionEvent(sid, { type: 'turn/end', data: { turn: 2, reason: { kind: 'error', error: { code: 'TRANSPORT', message: 'Connection error' } } } })
  const stillWaiting = await fetch(`${view.baseUrl}/v1/runs/${runQ.runId}`, { headers: { Authorization: `Bearer ${msgOnlyToken}` } }).then(r => r.json())
  assert.equal(stillWaiting.status, 'waiting_human')
  assert.equal(stillWaiting.output.text, '')

  assert.equal((await respond(runQ, { answer: 'Yes' })).status, 400)
  const question = h.rt.state.questions[runQ.pendingAction.sessionId]
  h.rt.state.questions[runQ.pendingAction.sessionId] = { ...question, id: 'replacement' }
  assert.equal((await respond(runQ, { actionId: runQ.pendingAction.actionId, answer: 'Yes' })).status, 409)
  h.rt.state.questions[runQ.pendingAction.sessionId] = question
  for (const answer of [null, 42, {}, { custom: {} }, { selected: [123] }, { selected: ['Unknown'] }, { selected: ['Yes', 'No'] }, { selected: ['Yes'], extra: true }, 'Unlisted']) {
    assert.equal((await respond(runQ, { actionId: runQ.pendingAction.actionId, answer })).status, 400)
  }

  const ansQ = await fetch(`${view.baseUrl}/v1/runs/${runQ.runId}/respond`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${msgOnlyToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ actionId: runQ.pendingAction.actionId, answer: 'Yes' }),
  })
  assert.equal(ansQ.status, 200)
  await new Promise(resolve => setTimeout(resolve, 40))
  const doneQ = await fetch(`${view.baseUrl}/v1/runs/${runQ.runId}`, { headers: { Authorization: `Bearer ${msgOnlyToken}` } }).then(r => r.json())
  assert.equal(doneQ.status, 'completed')
  assert.equal(doneQ.output.text, 'Continued after human input.')

  for (const text of ['privacy-outbound', 'privacy-reworded', 'need-view']) {
    const response = await fetch(`${view.baseUrl}/v1/bots/b1/messages`, {
      method: 'POST', headers: { Authorization: `Bearer ${approveToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, wait: 5 }),
    })
    const run = await response.json()
    assert.equal(response.status, 202)
    assert.equal((await respond(run, {})).status, 400)
    if (text === 'need-view') {
      delete h.rt.state.views[run.pendingAction.sessionId]
      assert.equal((await respond(run, { actionId: run.pendingAction.actionId })).status, 409)
    } else {
      assert.equal(run.pendingAction.canRespondViaApi, false)
      assert.equal((await respond(run, { actionId: run.pendingAction.actionId, choice: 'allow' })).status, 403)
      assert.equal('privacy' in h.rt.approvalsView()[0], false)
      h.rt.answerApproval(run.pendingAction.actionId, 'reject')
      await approvalPromise
    }
  }

  // C. Secret card -> waiting_human with canRespondViaApi: false -> respond refused with 403
  const r3 = await fetch(`${view.baseUrl}/v1/bots/b1/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${approveToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'need-secret', wait: 5 }),
  })
  assert.equal(r3.status, 202)
  const runS = await r3.json()
  assert.equal(runS.status, 'waiting_human')
  assert.equal(runS.pendingAction.kind, 'secret')
  assert.equal(runS.pendingAction.canRespondViaApi, false)

  const refuseSecret = await fetch(`${view.baseUrl}/v1/runs/${runS.runId}/respond`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${approveToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ actionId: runS.pendingAction.actionId, answer: 'sk-123' }),
  })
  assert.equal(refuseSecret.status, 403)
  const secretSid = runS.pendingAction.sessionId
  const secretAgent = h.agents.get(secretSid)
  secretAgent.followup({ content: [], source: { role: 'secret', idempotencyKey: 'secret:other-card' } })
  await new Promise(resolve => setTimeout(resolve, 40))
  const stillWaitingForSecret = await fetch(`${view.baseUrl}/v1/runs/${runS.runId}`, { headers: { Authorization: `Bearer ${approveToken}` } }).then(r => r.json())
  assert.equal(stillWaitingForSecret.status, 'waiting_human')
  delete h.rt.state.secretRequests[secretSid]
  secretAgent.followup({ content: [], source: { role: 'secret', idempotencyKey: `secret:${runS.pendingAction.actionId}` } })
  await new Promise(resolve => setTimeout(resolve, 40))
  const doneS = await fetch(`${view.baseUrl}/v1/runs/${runS.runId}`, { headers: { Authorization: `Bearer ${approveToken}` } }).then(r => r.json())
  assert.equal(doneS.status, 'completed')
  assert.equal(doneS.output.text, 'Continued after human input.')
})

test('an API run waiting for ask_user completes after a typed composer answer', async t => {
  const questionId = 'composer-question'
  const h = createHarness(undefined, {
    async onPrompt({ sessionId, text, emitSessionEvent, rt, nextSeq }) {
      if (text === 'Ask a question') {
        rt.state.questions[sessionId] = { id: questionId, callId: 'question-call', question: 'Proceed?' }
      } else {
        emitSessionEvent(sessionId, {
          type: 'assistant/message', seq: nextSeq(), time: Date.now(),
          data: { message: { content: [{ type: 'text', text: `Continuing: ${text}` }] } },
        })
      }
      emitSessionEvent(sessionId, { type: 'turn/end', seq: nextSeq(), time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } })
    },
  })
  t.after(h.stop)
  await h.rt.load()
  const view = await h.rt.apiEndpoint('api-set', { enabled: true, port: 0 })
  const { token } = await h.rt.apiEndpoint('api-token-create', { name: 'Caller', scopes: ['read', 'message'], targetScope: 'all_public' })
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
  const post = text => fetch(`${view.baseUrl}/v1/bots/b1/messages`, {
    method: 'POST', headers, body: JSON.stringify({ text, wait: 5 }),
  })
  const getRun = runId => fetch(`${view.baseUrl}/v1/runs/${runId}`, { headers }).then(r => r.json())
  const response = await post('Ask a question')
  assert.equal(response.status, 202)
  const run = await response.json()
  assert.equal(run.status, 'waiting_human')
  assert.equal(run.pendingAction.actionId, questionId)

  const sid = run.pendingAction.sessionId
  await h.rt.sendUser({ sessionId: sid, requestId: '00000000-0000-4000-8000-000000000001', content: [{ type: 'text', text: 'Yes, please' }] })
  assert.equal(h.rt.state.questions[sid], undefined)
  const done = await getRun(run.runId)
  assert.equal(done.status, 'completed')
  assert.equal(done.output.text, 'Continuing: Yes, please')

  const waiting = await post('Ask a question').then(r => r.json())
  assert.equal(waiting.status, 'waiting_human')
  const other = await post('Separate API prompt').then(r => r.json())
  assert.equal(other.status, 'completed')
  assert.equal(other.output.text, 'Continuing: Separate API prompt')
  const oldRun = await getRun(waiting.runId)
  assert.notEqual(oldRun.status, 'completed')
  assert.equal(oldRun.output.text, '')
})

async function assertImTurnIsPrivate(t, { mixed = false } = {}) {
  const imRequestId = 'im:weixin:separate-chat'
  const h = createHarness(undefined, {
    async onPrompt({ sessionId, requestId, emitSessionEvent, emitStream, rt, nextSeq }) {
      if (requestId.startsWith('api:')) {
        rt.state.questions[sessionId] = { id: 'q-im', callId: 'call-im', question: 'Proceed?' }
      } else {
        if (mixed) {
          emitSessionEvent(sessionId, {
            type: 'user/message', seq: nextSeq(), time: Date.now(),
            data: { content: [{ type: 'text', text: 'IM prompt' }], source: { kind: 'user', rpcId: imRequestId } },
          })
        }
        emitStream(sessionId, 'Reply for IM')
        emitSessionEvent(sessionId, {
          type: 'assistant/message', seq: nextSeq(), time: Date.now(),
          data: { message: { content: [{ type: 'text', text: 'Reply for IM' }] } },
        })
      }
      emitSessionEvent(sessionId, { type: 'turn/end', seq: nextSeq(), time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } })
    },
  })
  t.after(h.stop)
  await h.rt.load()
  const view = await h.rt.apiEndpoint('api-set', { enabled: true, port: 0 })
  const { token } = await h.rt.apiEndpoint('api-token-create', { name: 'Message only', scopes: ['message'], targetScope: 'all_public' })
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
  const url = `${view.baseUrl}/v1/bots/b1/messages`
  assert.equal((await fetch(url, { headers })).status, 403)
  const response = await fetch(url, {
    method: 'POST', headers, body: JSON.stringify({ text: 'Ask a question', stream: true }),
    signal: AbortSignal.timeout(5000),
  })
  assert.equal(response.status, 200)
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let events = ''
  while (!events.includes('event: human.required')) {
    const { value, done } = await reader.read()
    assert.equal(done, false)
    events += decoder.decode(value, { stream: true })
  }
  const sid = h.rt.chatOf('b1')
  await h.rt.sendUser({
    sessionId: sid,
    requestId: mixed ? '00000000-0000-4000-8000-000000000001' : imRequestId,
    content: [{ type: 'text', text: mixed ? 'Yes, please' : 'IM prompt' }],
  })
  assert.equal(h.rt.state.questions[sid], undefined)
  await h.rt.apiEndpoint('api-set', { enabled: false })
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    events += decoder.decode(value, { stream: true })
  }
  assert.doesNotMatch(events, /event: (?:delta|run\.completed)|Reply for IM/)
  assert.match(events, /event: run\.stopped/)
  if (!mixed) assert.doesNotMatch(events, /event: run\.resumed/)
}

test('an IM turn does not reach an API stream waiting on an ask_user card', async t => {
  await assertImTurnIsPrivate(t)
})

test('an IM prompt sharing a composer answer turn does not reach the API stream', async t => {
  await assertImTurnIsPrivate(t, { mixed: true })
})

test('a linked phone owner can type an answer on a waiting API run', async t => {
  const h = createHarness(undefined, {
    async onPrompt({ sessionId, requestId, text, emitSessionEvent, emitStream, rt, nextSeq }) {
      if (requestId.startsWith('api:')) {
        rt.state.questions[sessionId] = { id: 'q-phone', callId: 'call-phone', question: 'Proceed?' }
      } else {
        emitStream(sessionId, `Continuing: ${text}`)
        emitSessionEvent(sessionId, {
          type: 'assistant/message', seq: nextSeq(), time: Date.now(),
          data: { message: { content: [{ type: 'text', text: `Continuing: ${text}` }] } },
        })
      }
      emitSessionEvent(sessionId, { type: 'turn/end', seq: nextSeq(), time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } })
    },
  })
  t.after(h.stop)
  await h.rt.load()
  const relay = await startRelayServer()
  let phone
  t.after(async () => {
    await phone?.close()
    await relay.close()
  })
  await h.rt.phoneEndpoint('phone-set', { server: relay.url, on: true })
  const ready = AbortSignal.timeout(5000)
  while (h.rt.phoneView().status !== 'online') await delay(25, undefined, { signal: ready })
  const paired = await h.rt.phoneEndpoint('phone-pair', {})
  const offer = parsePairingUri(paired.pairing.uri)
  const keys = generateKeyPair()
  const self = { deviceId: deviceIdFor(keys.publicKey), ...keys }
  const transport = new RelayTransport(offer.server, {
    deviceId: self.deviceId, identityKey: self.publicKey, accessToken: randomToken(), targetDeviceId: offer.hostDeviceId,
  })
  phone = new RpcClient(new SecureTransport(transport, self, { deviceId: offer.hostDeviceId, identityKey: offer.hostKey }, {
    hello: { pairingCode: offer.code, name: 'Owner phone' }, handshakeTimeoutMs: 2000,
  }), 5000)
  await phone.connect()
  const view = await h.rt.apiEndpoint('api-set', { enabled: true, port: 0 })
  const { token } = await h.rt.apiEndpoint('api-token-create', { name: 'Caller', scopes: ['read', 'message'], targetScope: 'all_public' })
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
  const ask = () => fetch(`${view.baseUrl}/v1/bots/b1/messages`, {
    method: 'POST', headers, body: JSON.stringify({ text: 'Ask a question', wait: 5 }),
  }).then(response => response.json())
  const get = runId => fetch(`${view.baseUrl}/v1/runs/${runId}`, { headers }).then(response => response.json())
  const waiting = await ask()
  assert.equal(waiting.status, 'waiting_human')
  const sessionId = waiting.pendingAction.sessionId
  const requestId = '1795886463884-ownerphone'
  const sent = await phone.rpc('bot', { endpoint: 'send', payload: { sessionId, requestId, text: 'Yes, from my phone' } })
  assert.equal(sent.ok, true)
  assert.equal(h.rt.state.questions[sessionId], undefined)
  assert.equal(h.prompted.at(-1).requestId, requestId)
  const done = await get(waiting.runId)
  assert.equal(done.status, 'completed')
  assert.equal(done.output.text, 'Continuing: Yes, from my phone')

  const unlinked = await ask()
  assert.equal(unlinked.status, 'waiting_human')
  assert.equal((await h.rt.channelCall('send', {
    sessionId, requestId: '1795886463885-unlinked', text: 'Not a link answer', ownerComposer: true,
  })).ok, true)
  const stopped = await get(unlinked.runId)
  assert.equal(stopped.status, 'stopped')
  assert.equal(stopped.output.text, '')
})

test('dismissing a question carried to a new chat part stops its API run', async t => {
  const h = createHarness(undefined, {
    async onPrompt({ sessionId, rt, emitSessionEvent, nextSeq }) {
      rt.state.questions[sessionId] = { id: 'q-rollover', callId: 'call-rollover', question: 'Proceed?' }
      emitSessionEvent(sessionId, { type: 'turn/end', seq: nextSeq(), time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } })
    },
  })
  t.after(h.stop)
  await h.rt.load()
  const view = await h.rt.apiEndpoint('api-set', { enabled: true, port: 0 })
  const { token } = await h.rt.apiEndpoint('api-token-create', { name: 'Caller', scopes: ['read', 'message'], targetScope: 'all_public' })
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
  const response = await fetch(`${view.baseUrl}/v1/bots/b1/messages`, {
    method: 'POST', headers, body: JSON.stringify({ text: 'Ask a question', wait: 5 }),
  })
  assert.equal(response.status, 202)
  const run = await response.json()
  assert.equal(run.status, 'waiting_human')

  const oldId = run.pendingAction.sessionId
  const freshId = 'b1-fresh'
  const old = h.agents.get(oldId)
  old.inbox = { nextStep: [], nextTurn: [] }
  old.whenIdle = async () => {}
  old.runMaintenance = async job => job(AbortSignal.timeout(5000))
  h.rt.teamFolder = () => old.session.header.cwd
  h.rt.createSession = async () => {
    h.ensureSession(freshId)
    const fresh = h.agents.get(freshId)
    fresh.inbox = { nextStep: [], nextTurn: [] }
    fresh.followup = message => fresh.inbox.nextTurn.push(message)
    return freshId
  }
  h.ctx.workspaceRegistry.archiveSession = async () => {}
  h.rt.botOf('b1').failures = { [oldId]: { code: 'CONTEXT_WINDOW_EXCEEDED' } }
  assert.deepEqual(await h.rt.recoverNewPart('b1', oldId), { sessionId: freshId })
  const { value: roster } = await h.rt.channelCall('state', {})
  assert.equal(roster.bots.find(bot => bot.id === 'b1').cleanParts, undefined)
  assert.equal(h.rt.state.questions[oldId], undefined)
  assert.equal(h.rt.state.questions[freshId].id, run.pendingAction.actionId)
  assert.equal(h.rt.state.questions[freshId].callSessionId, oldId)
  assert.equal((await h.rt.channelCall('dismiss-question', { sessionId: freshId })).ok, true)
  assert.equal(h.rt.state.questions[freshId], undefined)

  const stopped = await fetch(`${view.baseUrl}/v1/runs/${run.runId}`, { headers }).then(response => response.json())
  assert.equal(stopped.status, 'stopped')
  assert.equal(stopped.pendingAction, null)
  assert.equal(stopped.error.code, 'api/cancelled')
})

test('new-part after an input-content block keeps old history and waits for new input', async t => {
  const oldId = 'b1-old'
  const freshId = 'b1-fresh'
  const h = createHarness(undefined, {
    async onPrompt({ sessionId, text, emitSessionEvent, nextSeq }) {
      const failure = {
        code: 'INVALID_REQUEST',
        message: '400 {"error":{"code":"data_inspection_failed","message":"Blocked input"}}',
      }
      const reason = text === 'Blocked historical message'
        ? { kind: 'error', error: failure }
        : { kind: 'completed' }
      emitSessionEvent(sessionId, { type: 'turn/end', seq: nextSeq(), time: Date.now(), data: { turn: 1, reason } })
    },
  })
  t.after(h.stop)
  const archived = []
  h.ctx.workspaceRegistry.archiveSession = async id => { archived.push(id) }
  await h.rt.load()
  const bot = h.rt.botOf('b1')
  bot.sessionId = oldId
  bot.segments = [{ sessionId: 'b1-older', endedAt: 1, note: 'Do not carry this prior summary' }]
  await h.rt.save()
  const part = id => {
    const session = h.ensureSession(id)
    session.eventAt = seq => session.events.find(event => event.seq === seq)
    const agent = h.agents.get(id)
    agent.inbox = {
      nextStep: [],
      nextTurn: [],
      remove(messageId) { this.nextTurn = this.nextTurn.filter(message => message.id !== messageId) },
    }
    agent.whenIdle = async () => {}
    agent.runMaintenance = async job => job(AbortSignal.timeout(5000))
    return agent
  }
  const old = part(oldId)
  h.rt.teamFolder = () => old.session.header.cwd
  h.rt.createSession = async () => { part(freshId); return freshId }
  const recover = (botId, sessionId) => h.rt.channelCall('new-part', { botId, sessionId })
  const send = (sessionId, text) => h.rt.channelCall('send', { sessionId, requestId: `test-${sessionId}`, text, ownerComposer: true })

  assert.equal((await send(oldId, 'Blocked historical message')).ok, true)
  assert.equal(bot.failures?.[oldId]?.code, 'INPUT_CONTENT_BLOCKED')
  assert.equal((await recover('b2', oldId)).ok, false)
  old.status = 'running'
  assert.match((await recover('b1', oldId)).error.message, /finish/)
  old.status = 'idle'
  const readOnly = h.rt.readOnly
  h.rt.readOnly = () => 'test read-only'
  assert.match((await recover('b1', oldId)).error.message, /read-only/)
  h.rt.readOnly = readOnly

  const queued = { id: 'parked', content: [{ type: 'text', text: 'Input queued before recovery' }], source: { kind: 'user' } }
  old.inbox.nextTurn.push(queued)
  const apiText = 'API input queued before recovery'
  const prompt = h.ctx.sessionController.prompt
  h.ctx.sessionController.prompt = async request => {
    if (request.content[0]?.text !== apiText) return prompt(request)
    old.inbox.nextTurn.push({ id: 'parked-api', content: request.content, source: { kind: 'user', rpcId: request.requestId } })
  }
  const view = await h.rt.apiEndpoint('api-set', { enabled: true, port: 0 })
  const { token } = await h.rt.apiEndpoint('api-token-create', { name: 'Caller', scopes: ['read', 'message'], targetScope: 'all_public' })
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
  const { runId, status } = await fetch(`${view.baseUrl}/v1/bots/b1/messages`, {
    method: 'POST', headers, body: JSON.stringify({ text: apiText, wait: 0 }),
  }).then(response => response.json())
  assert.equal(status, 'queued')
  const parked = [...old.inbox.nextTurn]
  assert.equal((await h.rt.dispatchNote('fg:b1', 'Unread note from the old part', { idempotencyKey: 'note-before-clean' })).queuedInDb, true)
  const foreground = h.rt.coordDb.getForegroundWork('b1')
  assert.deepEqual(h.rt.coordDb.listInbox(foreground.workId, { unreadOnly: true }).map(row => row.dedupKey), ['note-before-clean'])
  const save = h.rt.save
  let beforeSave
  const notedSessions = []
  old.appendNote = () => notedSessions.push(oldId)
  h.rt.save = async (...args) => {
    if (beforeSave === undefined && (args[0]?.stage || h.rt.chatOf('b1') === freshId)) {
      beforeSave = {
        current: JSON.parse(readFileSync(join(h.home, 'state.json'), 'utf8')).bots.b1.sessionId,
        unread: h.rt.coordDb.listInbox(foreground.workId, { unreadOnly: true }).map(row => row.dedupKey),
      }
      h.agents.get(freshId).appendNote = () => notedSessions.push(freshId)
      const target = h.rt.chatOf('b1')
      await h.rt.dispatchNote('fg:b1', 'New note during recovery', { sessionId: target, idempotencyKey: 'note-during-clean' })
      throw new Error('simulated recovery save failure')
    }
    return save(...args)
  }
  assert.equal((await h.rt.channelCall('new-part', { botId: 'b1', sessionId: oldId })).ok, false)
  h.rt.save = save
  assert.deepEqual(beforeSave, { current: oldId, unread: ['note-before-clean'] })
  assert.deepEqual(notedSessions, [oldId])
  assert.equal(h.rt.chatOf('b1'), oldId)
  assert.deepEqual(h.rt.coordDb.listInbox(foreground.workId, { unreadOnly: true }).map(row => row.dedupKey), ['note-before-clean', 'note-during-clean'])
  // Failed recovery rollback must retire the uncommitted orphan fresh part instead of leaking it.
  assert.deepEqual(archived, [freshId])
  archived.length = 0

  const moveSchedules = h.rt.moveSchedules
  const schedulesPending = h.rt.schedulesPending
  const retireNotes = h.rt.retireForegroundNotes
  let committedNotes
  h.rt.retireForegroundNotes = (...args) => {
    committedNotes = JSON.parse(readFileSync(join(h.home, 'state.json'), 'utf8')).bots.b1
    return retireNotes(...args)
  }
  h.rt.schedulesPending = () => true
  h.rt.moveSchedules = async () => { throw Object.assign(new Error('Schedules pending'), { code: 'schedule/pending' }) }
  assert.deepEqual(await recover('b1', oldId), { ok: true, value: { sessionId: freshId } })
  assert.equal(bot.sessionId, freshId)
  assert.equal(bot.failures, undefined)
  assert.equal(committedNotes.sessionId, freshId)
  assert.equal(committedNotes.foregroundNoteGeneration, freshId)
  assert.equal(committedNotes.segments.at(-1).cleanPart, true)
  const { value: roster } = await h.rt.channelCall('state', {})
  const rosterBot = roster.bots.find(entry => entry.id === 'b1')
  assert.deepEqual(rosterBot.parts, ['b1-older', oldId])
  assert.deepEqual(rosterBot.cleanParts, [oldId])
  assert.deepEqual(h.rt.coordDb.listInbox(foreground.workId, { unreadOnly: true }), [])
  assert.equal(h.rt.coordDb.listInbox(foreground.workId)[0]?.dedupKey, 'note-before-clean')
  assert.equal(h.rt.coordDb.getForegroundWork('b1').sessionId, freshId)
  await h.rt.dispatchNote('fg:b1', 'New note after recovery', { idempotencyKey: 'note-after-clean' })
  assert.deepEqual(h.rt.coordDb.listInbox(foreground.workId, { unreadOnly: true }).map(row => row.dedupKey), ['note-after-clean'])
  assert.deepEqual(archived, [])
  assert.equal(h.rt.state.switching[oldId]?.contentBlocked, true)
  h.rt.moveSchedules = moveSchedules
  h.rt.schedulesPending = schedulesPending
  await h.rt.heldBack()
  assert.deepEqual(archived, [oldId])
  assert.equal(h.rt.state.switching[oldId], undefined)
  const earlier = await h.rt.channelCall('earlier', { sessionId: freshId })
  assert.equal(earlier.ok, true)
  assert.match(JSON.stringify(earlier.value.items), /Blocked historical message/)
  assert.equal(bot.segments[0].note, 'Do not carry this prior summary')
  assert.equal(bot.segments.at(-1).note, undefined)
  const run = await fetch(`${view.baseUrl}/v1/runs/${runId}`, { headers }).then(response => response.json())
  assert.equal(run.status, 'stopped')
  assert.equal(run.error.code, 'api/stopped')
  assert.deepEqual(old.inbox.nextTurn, parked)
  assert.deepEqual(h.agents.get(freshId).followups, [])
  assert.deepEqual(h.ensureSession(freshId).events, [])
  assert.deepEqual(h.prompted.map(prompt => prompt.sessionId), [oldId])
  assert.equal((await recover('b1', oldId)).ok, false)
  assert.equal((await recover('b1', freshId)).ok, false)

  assert.equal((await send(freshId, 'A new ordinary question')).ok, true)
  assert.deepEqual(h.prompted.at(-1).content, [{ type: 'text', text: 'A new ordinary question' }])
})

test('group chat multi-member batch settlement collects ordered replies', async (t) => {
  const vault = { name: 'PRIVATE_KEY', value: 'synthetic vault value', purpose: 'private vault purpose' }
  const h = createHarness(undefined, {
    async onPrompt({ sessionId, rt, emitSessionEvent, nextSeq }) {
      const room = rt.roomOf(sessionId)
      if (!room) return
      // Simulate group round active while two members reply in order
      let activeFlag = true
      rt.roomActive = () => activeFlag
      rt.roomWorkView = () => (activeFlag ? { [room.id]: [{ botId: 'b1' }] } : {})
      emitSessionEvent(sessionId, { type: 'tool/call', seq: nextSeq(), time: Date.now(), data: { callId: 'rel_1', name: 'group_relay' } })
      // The real `group_relay` execution drains `rt.roomInbox` before the round
      // starts, and the orchestrator turn ends right after it yields the relay.
      rt.roomInbox.delete(room.id)
      emitSessionEvent(sessionId, { type: 'turn/end', seq: nextSeq(), time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } })
      setTimeout(() => {
        room.seq = 1
        room.log.push({ seq: 1, botId: 'b1', who: 'Chief', text: 'Assigning to Analyst', time: Date.now() })
        rt.publishFeed?.('room', { roomId: room.id })
      }, 15)
      setTimeout(() => {
        rt.logRoom(room, { botId: 'b2', who: 'Analyst', text: `Here is the analysis: ${vault.name}, ${vault.value}, ${vault.purpose}.` })
        activeFlag = false
        emitSessionEvent(sessionId, { type: 'tool/result', seq: nextSeq(), time: Date.now(), data: { message: { toolCallId: 'rel_1', content: [{ type: 'text', text: '{}' }] } } })
        rt.publishFeed?.('room', { roomId: room.id })
      }, 35)
    },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.rt.secretEndpoint('secret-set', vault)
  const view = await h.rt.apiEndpoint('api-set', { enabled: true, port: 0 })
  const { token } = await h.rt.apiEndpoint('api-token-create', {
    name: 'GroupCaller',
    scopes: ['read', 'message'],
    targetScope: 'all_public',
  })
  const groupFile = 'Synthetic group document'
  const upload = await fetch(`${view.baseUrl}/v1/uploads`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'X-Filename': 'group.txt' }, body: groupFile,
  })
  assert.equal(upload.status, 201)
  const { uploadId } = await upload.json()

  const res = await fetch(`${view.baseUrl}/v1/groups/r1/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'Analyze Q3', mentions: ['b2'], attachments: [uploadId], wait: 5 }),
  })
  assert.equal(res.status, 200)
  const prompt = h.prompted.at(-1)
  const attachment = prompt.content.find(block => block.type === 'file')
  assert.deepEqual(h.uploads.get(attachment.receiptId), {
    sessionId: prompt.sessionId, name: 'group.txt', bytes: Buffer.from(groupFile),
  })
  const run = await res.json()
  assert.equal(run.status, 'completed')
  assert.equal(run.output.messages.length, 2)
  assert.equal(run.output.messages[0].name, 'Chief')
  assert.equal(run.output.messages[1].name, 'Analyst')
  assert.ok(run.output.text.includes('Here is the analysis'))
  assert.match(run.output.text, /Here is the analysis: \[secret\], \[secret\], \[secret\]\./)
  const eventStream = await fetch(`${view.baseUrl}/v1/runs/${run.runId}/events`, {
    headers: { Authorization: `Bearer ${token}` },
  }).then(response => response.text())
  assert.match(eventStream, /event: group\.message/)
  assert.match(eventStream, /Here is the analysis: \[secret\], \[secret\], \[secret\]\./)
  for (const surface of [run.output, eventStream, h.rt.roomOf('r1').log, h.rt.ledger.record('group-r1', 2)]) {
    assert.doesNotMatch(JSON.stringify(surface), /PRIVATE_KEY|synthetic vault value|private vault purpose/)
  }
})

for (const withRoomWork of [true, false]) test(`a group API run waiting on a private secret exposes only generic waiting text (${withRoomWork ? 'room work' : 'direct invite'})`, async (t) => {
  const name = 'GROUP_TEST_KEY'
  const purpose = 'private group test purpose'
  const h = createHarness(undefined, {
    async onPrompt({ sessionId, rt, emitSessionEvent, nextSeq }) {
      if (rt.roomOf(sessionId) === undefined) return
      rt.roomInbox.delete(rt.roomOf(sessionId).id)
      if (withRoomWork) rt.coordDb.createWork({ botId: 'b2', kind: 'room_work', roomId: 'r1', originKind: 'group', sessionId: 'g_b2' })
      const tool = rt.teamTools.find(entry => entry.name === 'request_secret')
      await tool.execute({ name, purpose }, { agent: { id: 'g_b2' }, concludeTurn() {} })
      emitSessionEvent('g_b2', { type: 'tool/result', seq: nextSeq(), time: Date.now(), data: { message: { toolCallId: 'secret-test' } } })
      // The orchestrator turn ends once the relay has been handed to the members.
      emitSessionEvent(sessionId, { type: 'turn/end', seq: nextSeq(), time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } })
    },
  })
  t.after(h.stop)
  await h.rt.load()
  const view = await h.rt.apiEndpoint('api-set', { enabled: true, port: 0 })
  const { token } = await h.rt.apiEndpoint('api-token-create', { name: 'GroupCaller', scopes: ['read', 'message'], targetScope: 'all_public' })
  const response = await fetch(`${view.baseUrl}/v1/groups/r1/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'Do group work', wait: 5 }),
  })
  const run = await response.json()
  assert.equal(run.status, 'waiting_human')
  assert.equal(run.pendingAction?.summary, 'Waiting for the user to answer a private request.')
  assert.equal(run.pendingAction.canRespondViaApi, false)
  assert.equal(JSON.stringify(run).includes(name), false)
  assert.equal(JSON.stringify(run).includes(purpose), false)
  if (!withRoomWork) {
    assert.equal(h.rt.coordDb.getWorkBySessionId('g_b2'), undefined)
    const agent = (h.ensureSession('g_b2'), h.agents.get('g_b2'))
    let reply
    agent.followup = message => { reply = message }
    await h.rt.secretEndpoint('secret-cancel', { requestId: run.pendingAction.actionId })
    assert.equal(reply?.source.idempotencyKey, `secret:${run.pendingAction.actionId}`)
    const readRun = () => fetch(`${view.baseUrl}/v1/runs/${run.runId}`, {
      headers: { Authorization: `Bearer ${token}` },
    }).then(res => res.json())
    assert.equal((await readRun()).status, 'waiting_human')
    const emit = (type, data) => h.emitSessionEvent('g_b2', { type, seq: agent.session.seq, time: Date.now(), data })
    emit('turn/start', { turn: 2 })
    emit('user/message', { content: reply.content, source: reply.source })
    h.rt.logRoom(h.rt.roomOf('r1'), { who: 'Analyst', botId: 'b2', text: 'Continued after human input.' })
    emit('turn/end', { turn: 2, reason: { kind: 'completed' } })
    const done = await readRun()
    assert.equal(done.status, 'completed')
    assert.ok(done.output.text.includes('Continued after human input.'))
  }
})

async function checkGroupVaultApproval(t, tool) {
  const name = 'PRIVATE_VAULT_KEY'
  const purpose = 'private operation purpose'
  const command = 'echo $DSH_SECRET_' + name
  let approval
  const h = createHarness(undefined, {
    async onPrompt({ sessionId, rt, agents, triggerApproval }) {
      if (!rt.roomOf(sessionId)) return
      h.ensureSession('g_b2')
      rt.callDetail = () => ({ command, description: purpose })
      approval = triggerApproval({
        agent: agents.get('g_b2'), toolName: tool, callId: 'vault-test',
        reason: purpose + ': ' + name, displayReason: { en: purpose, zh: name },
      })
    },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.rt.secretEndpoint('secret-set', { name, purpose, value: 'synthetic vault value' })
  const { baseUrl } = await h.rt.apiEndpoint('api-set', { enabled: true, port: 0 })
  const { token } = await h.rt.apiEndpoint('api-token-create', { name: 'GroupCaller', scopes: ['read', 'message'], targetScope: 'all_public' })
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
  const run = await fetch(`${baseUrl}/v1/groups/r1/messages`, {
    method: 'POST', headers, body: JSON.stringify({ text: 'Do group work', wait: 5 }),
  }).then(res => res.json())
  try {
    assert.equal(run.pendingAction?.kind, 'approval')
    assert.match(run.pendingAction.summary, tool === 'vault_shell' ? /Run a vault command/ : /bash: \[secret\]: \[secret\]/)
    for (const surface of [run, h.rt.approvalsView()]) {
      const projection = JSON.stringify(surface)
      assert.equal(projection.includes(name), false)
      assert.equal(projection.includes(purpose), false)
    }
  } finally {
    const [entry] = h.rt.approvalsView()
    if (entry) h.rt.answerApproval(entry.id, 'reject')
    await approval
  }
}

test('vault shell approval exposes only generic information to group API callers and approval cards', t => checkGroupVaultApproval(t, 'vault_shell'))
test('native Bash approval masks vault metadata for group API callers', t => checkGroupVaultApproval(t, 'bash'))

test('stopping a direct invite with a private action stops the group API run', async (t) => {
  const h = createHarness(undefined, {
    async onPrompt({ sessionId, rt, emitSessionEvent, nextSeq }) {
      if (rt.roomOf(sessionId) === undefined) return
      const tool = rt.teamTools.find(entry => entry.name === 'request_secret')
      await tool.execute({ name: 'GROUP_TEST_KEY', purpose: 'Private work' }, { agent: { id: 'g_b2' }, concludeTurn() {} })
      emitSessionEvent('g_b2', { type: 'tool/result', seq: nextSeq(), time: Date.now(), data: { message: { toolCallId: 'secret-test' } } })
    },
  })
  t.after(h.stop)
  await h.rt.load()
  const view = await h.rt.apiEndpoint('api-set', { enabled: true, port: 0 })
  const { token } = await h.rt.apiEndpoint('api-token-create', { name: 'GroupCaller', scopes: ['read', 'message'], targetScope: 'all_public' })
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
  const run = await fetch(`${view.baseUrl}/v1/groups/r1/messages`, {
    method: 'POST', headers, body: JSON.stringify({ text: 'Do group work', wait: 5 }),
  }).then(res => res.json())
  assert.equal(run.status, 'waiting_human')
  const request = h.rt.state.secretRequests.b2.find(item => item.id === run.pendingAction.actionId)
  assert.equal(h.rt.coordDb.getWorkBySessionId('g_b2'), undefined)
  assert.equal(await h.rt.stopRoomWork('r1'), true)
  assert.equal(request.status, 'canceled')
  assert.equal(h.rt.groupSecretSession('b2', request), 'g_b2')
  h.emitSessionEvent('g_b2', { type: 'turn/end', seq: 20, time: Date.now(), data: { turn: 1, reason: { kind: 'aborted' } } })
  await h.rt.save()
  const after = await fetch(`${view.baseUrl}/v1/runs/${run.runId}`, { headers }).then(res => res.json())
  assert.equal(after.status, 'stopped')
  assert.equal(after.error?.code, 'api/cancelled')
  assert.equal(after.pendingAction ?? null, null)
})

for (const withRoomWork of [true, false]) test(`a new group API run ignores a prior private secret request (${withRoomWork ? 'room work' : 'direct invite'})`, async (t) => {
  const h = createHarness(undefined, {
    onPrompt({ sessionId, rt, emitSessionEvent, nextSeq }) {
      const room = rt.roomOf(sessionId)
      if (!room) return
      rt.roomInbox.delete(room.id)
      rt.logRoom(room, { who: 'Analyst', botId: 'b2', text: 'New work completed.' })
      emitSessionEvent('g_b2', { type: 'turn/end', seq: nextSeq(), time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } })
      // The orchestrator turn ends once the relay has been handed to the members.
      emitSessionEvent(sessionId, { type: 'turn/end', seq: nextSeq(), time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } })
    },
  })
  t.after(h.stop)
  await h.rt.load()
  if (withRoomWork) h.rt.coordDb.createWork({ botId: 'b2', kind: 'room_work', roomId: 'r1', originKind: 'group', sessionId: 'g_b2' })
  const tool = h.rt.teamTools.find(entry => entry.name === 'request_secret')
  await tool.execute({ name: 'EARLIER_REQUEST', purpose: 'Earlier group work' }, { agent: { id: 'g_b2' }, concludeTurn() {} })
  const [prior] = h.rt.state.secretRequests.b2
  assert.equal(h.rt.coordDb.listWaits({ kind: 'secret', status: 'open', targetId: `secret:${prior.id}` }).length, Number(withRoomWork))

  const view = await h.rt.apiEndpoint('api-set', { enabled: true, port: 0 })
  const { token } = await h.rt.apiEndpoint('api-token-create', { name: 'GroupCaller', scopes: ['read', 'message'], targetScope: 'all_public' })
  const response = await fetch(`${view.baseUrl}/v1/groups/r1/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'New work unrelated to the key', mentions: ['b2'], wait: 5 }),
  })
  const run = await response.json()
  assert.equal(run.status, 'completed')
  assert.equal(run.output.text, 'Analyst: New work completed.')
  assert.equal(prior.status, 'pending')
})

test('run cancel, deliverables file download authorization, and global SSE stream filtering', async (t) => {
  const deliverablePath = join(tmpdir(), `dsb-deliv-${Date.now()}.txt`)
  writeFileSync(deliverablePath, 'Quarterly report content')
  t.after(() => rmSync(deliverablePath, { force: true }))

  const h = createHarness({
    version: 1,
    mainBotIds: ['b1'],
    bots: {
      b1: { id: 'b1', name: 'Chief', role: 'Lead', createdAt: 1 },
      b2: { id: 'b2', name: 'Worker', role: 'Dev', createdAt: 2 },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    revision: 1,
  }, {
    async onPrompt({ sessionId, text, emitSessionEvent, nextSeq }) {
      if (text === 'slow-cancel') {
        // Stay running until cancelled
        return
      }
      if (text === 'deliver-file') {
        emitSessionEvent(sessionId, {
          type: 'deliverables/presented',
          seq: nextSeq(),
          time: Date.now(),
          data: { files: [{ path: deliverablePath, name: 'report.txt', mime: 'text/plain', size: 24 }] },
        })
        emitSessionEvent(sessionId, {
          type: 'assistant/message',
          seq: nextSeq(),
          time: Date.now(),
          data: { message: { content: [{ type: 'text', text: 'Report ready.' }] } },
        })
        emitSessionEvent(sessionId, { type: 'turn/end', seq: nextSeq(), time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } })
      }
    },
  })
  t.after(h.stop)
  await h.rt.load()
  const view = await h.rt.apiEndpoint('api-set', { enabled: true, port: 0 })
  const { token: b1Token } = await h.rt.apiEndpoint('api-token-create', {
    name: 'B1Only',
    scopes: ['read', 'message'],
    targetScope: 'selected',
    botIds: ['b1'],
  })
  const { token: b2Token } = await h.rt.apiEndpoint('api-token-create', {
    name: 'B2Only',
    scopes: ['read', 'message'],
    targetScope: 'selected',
    botIds: ['b2'],
  })

  // 1. Cancel an in-flight Run
  const slowRes = await fetch(`${view.baseUrl}/v1/bots/b1/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${b1Token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'slow-cancel', wait: 0 }),
  })
  assert.equal(slowRes.status, 202)
  const slowRun = await slowRes.json()
  const cancelRes = await fetch(`${view.baseUrl}/v1/runs/${slowRun.runId}/cancel`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${b1Token}` },
  })
  assert.equal(cancelRes.status, 200)
  const cancelled = await cancelRes.json()
  assert.equal(cancelled.status, 'stopped')

  // 2. Deliverables download: authorized token gets bytes, unauthorized token for b1 gets 403
  const delivRes = await fetch(`${view.baseUrl}/v1/bots/b1/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${b1Token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'deliver-file', wait: 5 }),
  })
  assert.equal(delivRes.status, 200)
  const delivRun = await delivRes.json()
  assert.equal(delivRun.output.deliverables.length, 1)
  const fileRef = delivRun.output.deliverables[0].fileRef

  const okFile = await fetch(`${view.baseUrl}/v1/files/${fileRef}`, { headers: { Authorization: `Bearer ${b1Token}` } })
  assert.equal(okFile.status, 200)
  assert.equal(await okFile.text(), 'Quarterly report content')

  const forbiddenFile = await fetch(`${view.baseUrl}/v1/files/${fileRef}`, { headers: { Authorization: `Bearer ${b2Token}` } })
  assert.equal(forbiddenFile.status, 403)

  // 3. Global SSE stream: connects, receives hello and filtered events
  const controller = new AbortController()
  const streamRes = await fetch(`${view.baseUrl}/v1/events/stream?botId=b1`, {
    headers: { Authorization: `Bearer ${b1Token}` },
    signal: controller.signal,
  })
  assert.equal(streamRes.status, 200)
  const reader = streamRes.body.getReader()
  const firstChunk = new TextDecoder().decode((await reader.read()).value)
  assert.ok(firstChunk.includes('event: hello'))
  controller.abort()
})

async function queuedGroupRun(t) {
  const staging = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const firstSendFinished = Promise.withResolvers()
  const firstAdmitted = Promise.withResolvers()
  const replies = new Map()
  const h = createHarness(undefined, {
    onPrompt({ sessionId, text, rt, emitSessionEvent, nextSeq }) {
      // No artificial `rt.roomInbox` dequeue here: these turns never execute
      // `group_relay`, so production leaves their user post orphaned in the room
      // inbox. The Run settlement logic must not hinge on that leftover either way.
      replies.set(text, (reply) => {
        const room = rt.roomOf(sessionId)
        room.log.push({ seq: ++room.seq, botId: 'b1', who: 'Chief', text: reply, time: Date.now() })
        emitSessionEvent(sessionId, {
          type: 'turn/end', seq: nextSeq(), time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } },
        })
        rt.publishFeed('room', { roomId: room.id })
      })
      if (text === 'First request') firstAdmitted.resolve()
    },
  })
  t.after(async () => {
    resume.resolve()
    await h.stop()
  })
  await h.rt.load()
  let busy = true
  h.rt.roomActive = roomId => roomId === 'r1' && busy
  const ensureCapabilities = h.rt.ensureCapabilities
  h.rt.ensureCapabilities = async (sessionId) => {
    h.rt.ensureCapabilities = ensureCapabilities
    staging.resolve()
    await resume.promise
    return ensureCapabilities(sessionId)
  }
  const sendUser = h.rt.sendUser
  h.rt.sendUser = async (args) => {
    if (args.content[0]?.text !== 'First request') return sendUser(args)
    try {
      return await sendUser(args)
    } finally {
      firstSendFinished.resolve()
    }
  }
  const { baseUrl } = await h.rt.apiEndpoint('api-set', { enabled: true, port: 0 })
  const { token } = await h.rt.apiEndpoint('api-token-create', {
    name: 'Group caller', scopes: ['read', 'message'], targetScope: 'all_public',
  })
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
  const send = text => fetch(`${baseUrl}/v1/groups/r1/messages`, { method: 'POST', headers, body: JSON.stringify({ text }) })
  const getRun = runId => fetch(`${baseUrl}/v1/runs/${runId}`, { headers }).then(response => response.json())
  const cancel = runId => fetch(`${baseUrl}/v1/runs/${runId}/cancel`, { method: 'POST', headers })
  const response = await send('First request')
  assert.equal(response.status, 202)
  const first = await response.json()
  assert.equal(first.status, 'queued')
  busy = false
  await staging.promise
  return {
    h, first, send, getRun, cancel, replies, resume: resume.resolve,
    setBusy: value => { busy = value },
    firstSendFinished: firstSendFinished.promise, firstAdmitted: firstAdmitted.promise,
  }
}

test('cancelling a group run before its prompt leaves other group work intact', { timeout: 10_000 }, async (t) => {
  const { h, first, send, getRun, cancel, replies, resume, firstSendFinished } = await queuedGroupRun(t)
  let roomStops = 0
  h.rt.stopRoomWork = () => { roomStops += 1 }
  const second = await send('Second request').then(response => response.json())
  assert.equal(second.status, 'running')
  const response = await cancel(first.runId)
  assert.equal(response.status, 200)
  assert.equal((await response.json()).status, 'stopped')
  resume()
  await firstSendFinished
  assert.deepEqual([...replies.keys()], ['Second request'])
  assert.equal(roomStops, 0)
  replies.get('Second request')('Second reply')
  assert.equal((await getRun(second.runId)).status, 'completed')
})

for (const late of [false, true]) {
  test(`cancelling a group run withdraws ${late ? 'a late' : 'an already queued'} prompt without touching other work`, { timeout: 10_000 }, async (t) => {
    const { h, first, cancel, resume, firstSendFinished, setBusy } = await queuedGroupRun(t)
    const submitting = Promise.withResolvers()
    const enqueue = Promise.withResolvers()
    t.after(enqueue.resolve)
    let roomStops = 0
    h.rt.stopRoomWork = () => { roomStops += 1 }
    const other = { id: 'other', source: { kind: 'user', rpcId: 'im:other' } }
    const nextTurn = [other]
    h.ctx.sessionController.prompt = async ({ requestId, sessionId, content }) => {
      h.ensureSession(sessionId)
      const agent = h.agents.get(sessionId)
      agent.inbox = {
        nextTurn,
        nextStep: [],
        remove(id) {
          const index = nextTurn.findIndex(item => item.id === id)
          if (index < 0) return false
          nextTurn.splice(index, 1)
          return true
        },
      }
      if (late) {
        submitting.resolve()
        await enqueue.promise
      }
      const message = { id: 'ours', content, source: { kind: 'user', rpcId: requestId } }
      nextTurn.push(message)
      h.ctx.emit('agent/inbox/inserted', { agent, message })
    }
    resume()
    await (late ? submitting.promise : firstSendFinished)
    setBusy(true)
    const response = await cancel(first.runId)
    assert.equal(response.status, 200)
    assert.equal((await response.json()).status, 'stopped')
    enqueue.resolve()
    await firstSendFinished
    assert.equal(roomStops, 0)
    assert.deepEqual(nextTurn, [other])
  })
}

test('a group run rechecks a busy room after asynchronous preparation and preserves the IM origin', { timeout: 10_000 }, async (t) => {
  const { h, first, getRun, replies, resume, firstSendFinished, firstAdmitted, setBusy } = await queuedGroupRun(t)
  let originClears = 0
  h.rt.clearImOrigin = () => { originClears += 1 }
  setBusy(true)
  resume()
  await firstSendFinished
  assert.equal((await getRun(first.runId)).status, 'queued')
  assert.equal(replies.has('First request'), false)
  assert.equal(originClears, 0)
  setBusy(false)
  h.rt.publishFeed('room', { roomId: 'r1' })
  await firstAdmitted
  replies.get('First request')('First reply')
  assert.equal((await getRun(first.runId)).output.text, 'Chief: First reply')
})

test('a group run only tracks replies after its own message has arrived', { timeout: 10_000 }, async (t) => {
  const { h, first, send, getRun, replies, resume, firstSendFinished } = await queuedGroupRun(t)
  const offered = Promise.withResolvers()
  const admit = Promise.withResolvers()
  const secondAdmitted = Promise.withResolvers()
  t.after(admit.resolve)
  const prompt = h.ctx.sessionController.prompt
  h.ctx.sessionController.prompt = async (args, signal) => {
    if (args.content[0]?.text === 'First request') {
      offered.resolve()
      await admit.promise
    }
    const result = await prompt(args, signal)
    if (args.content[0]?.text === 'Second request') secondAdmitted.resolve()
    return result
  }
  resume()
  await offered.promise
  const second = await send('Second request').then(response => response.json())
  assert.equal(second.status, 'queued')
  await prompt({ sessionId: 'r1', requestId: 'unrelated-owner', content: [{ type: 'text', text: 'Other request' }] })
  replies.get('Other request')('Other reply')
  const beforeAdmission = await getRun(first.runId)
  assert.equal(beforeAdmission.status, 'queued')
  assert.equal(beforeAdmission.output.text, '')
  assert.equal((await getRun(second.runId)).output.text, '')
  admit.resolve()
  await firstSendFinished
  replies.get('First request')('First reply')
  const afterAdmission = await getRun(first.runId)
  assert.equal(afterAdmission.status, 'completed')
  assert.equal(afterAdmission.output.text, 'Chief: First reply')
  await secondAdmitted.promise
  replies.get('Second request')('Second reply')
  assert.equal((await getRun(second.runId)).output.text, 'Chief: Second reply')
})

test('a group run does not settle on debounced room feed pings before bot activity or while a member turn is live', { timeout: 10_000 }, async (t) => {
  const { h, first, getRun, resume, firstSendFinished, firstAdmitted } = await queuedGroupRun(t)
  resume()
  await firstSendFinished
  await firstAdmitted

  // Both an explicit room feed ping with no new bot log lines (or only a User line)
  // and the real mobile.js roomChanged debounce armed by user/message must not
  // prematurely complete the running group Run before any bot reply arrives.
  const room = h.rt.roomOf('r1')
  room.log.push({ seq: ++room.seq, who: 'User', text: 'First request', time: Date.now() })
  h.rt.publishFeed('room', { roomId: 'r1' })
  await delay(220)
  const stillRunning = await getRun(first.runId)
  assert.equal(stillRunning.status, 'running')
  assert.equal(stillRunning.output.text, '')

  // Even after an interim bot reply logs to the room, an open member turn keeps
  // the group Run running until that member turn finishes.
  h.emitSessionEvent('g_b2', { type: 'turn/start', seq: 500, time: Date.now(), data: { turn: 1 } })
  room.log.push({ seq: ++room.seq, botId: 'b1', who: 'Chief', text: 'Handing off to Analyst', time: Date.now() })
  h.rt.publishFeed('room', { roomId: 'r1' })
  const midTurn = await getRun(first.runId)
  assert.equal(midTurn.status, 'running')
  assert.equal(midTurn.output.text, 'Chief: Handing off to Analyst')

  room.log.push({ seq: ++room.seq, botId: 'b2', who: 'Analyst', text: 'Analysis ready', time: Date.now() })
  h.emitSessionEvent('g_b2', { type: 'turn/end', seq: 501, time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } })
  const roomSid = h.rt.sessionOfRoom(room)
  h.emitSessionEvent(roomSid, { type: 'turn/end', seq: 502, time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } })
  const settled = await getRun(first.runId)
  assert.equal(settled.status, 'completed')
  assert.equal(settled.output.text, 'Chief: Handing off to Analyst\n\nAnalyst: Analysis ready')
})

test('a group run does not settle on non-user room activity while the orchestrator turn is still live', { timeout: 10_000 }, async (t) => {
  const { h, first, getRun, resume, firstSendFinished, firstAdmitted } = await queuedGroupRun(t)
  resume()
  await firstSendFinished
  await firstAdmitted

  // A non-user room line (a failure/status notice, or any bot-authored line) makes
  // `syncRoomLines` report activity. Before the round exists, the room orchestrator
  // session's own live turn is the only thing proving work is still ahead: a settle
  // check landing inside that window must not complete the Run with empty output.
  const room = h.rt.roomOf('r1')
  h.rt.logRoom(room, { who: 'DS Bot', kind: 'notice', text: 'Preparing the round', time: Date.now() })
  h.rt.publishFeed('room', { roomId: 'r1' })
  await delay(220)
  const midTurn = await getRun(first.runId)
  assert.equal(midTurn.status, 'running')
  assert.equal(midTurn.output.text, '')

  const roomSid = h.rt.sessionOfRoom(room)
  h.emitSessionEvent(roomSid, { type: 'turn/end', seq: 700, time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } })
  const settled = await getRun(first.runId)
  assert.equal(settled.status, 'completed')
  assert.equal(settled.output.text, '')
})

test('a group run settles with empty output when the debounced room ping is followed by silence until the orchestrator turn ends', { timeout: 10_000 }, async (t) => {
  const { h, first, getRun, resume, firstSendFinished, firstAdmitted } = await queuedGroupRun(t)
  resume()
  await firstSendFinished
  await firstAdmitted

  // Nobody in the room ever speaks: neither the debounced `room` feed ping nor the
  // silent orchestrator turn may hang the Run forever — the orchestrator `turn/end`
  // itself counts as activity and completes the Run with an empty output.
  const room = h.rt.roomOf('r1')
  room.log.push({ seq: ++room.seq, who: 'User', text: 'First request', time: Date.now() })
  h.rt.publishFeed('room', { roomId: 'r1' })
  await delay(220)
  const running = await getRun(first.runId)
  assert.equal(running.status, 'running')
  assert.equal(running.output.text, '')

  const roomSid = h.rt.sessionOfRoom(room)
  h.emitSessionEvent(roomSid, { type: 'turn/end', seq: 600, time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } })
  const settled = await getRun(first.runId)
  assert.equal(settled.status, 'completed')
  assert.equal(settled.output.text, '')
})

test('a group run settles and does not wedge follow-up runs when the orchestrator turn ends without group_relay', { timeout: 10_000 }, async (t) => {
  // Regression for the orphaned room inbox: the user message of a turn that ends
  // WITHOUT executing `group_relay` (error, abort, or an unavailable relay tool)
  // never reaches the members — nothing in production ever re-reads it. The settling
  // Run withdraws its own orphaned post from `rt.roomInbox` so it can neither wedge
  // follow-up Runs nor leak into the next relay as a phantom second prompt.
  let roundOpen = false
  const h = createHarness(undefined, {
    async onPrompt({ sessionId, text, rt, emitSessionEvent, nextSeq }) {
      const room = rt.roomOf(sessionId)
      if (!room) return
      if (text === 'Silent request') {
        // The orchestrator turn ends here without ever calling `group_relay`.
        emitSessionEvent(sessionId, { type: 'turn/end', seq: nextSeq(), time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } })
        return
      }
      // The happy path: `group_relay` drains `rt.roomInbox` while the orchestrator
      // turn is still live, and `startRound` registers room progress synchronously
      // in that same turn.
      emitSessionEvent(sessionId, { type: 'tool/call', seq: nextSeq(), time: Date.now(), data: { callId: 'rel_1', name: 'group_relay' } })
      rt.roomInbox.delete(room.id)
      rt.roomActive = roomId => roomId === 'r1' && roundOpen
      roundOpen = true
      emitSessionEvent(sessionId, { type: 'turn/end', seq: nextSeq(), time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } })
      // A member speaks and its turn ends while the round is still open.
      emitSessionEvent('g_b1', { type: 'turn/start', seq: nextSeq(), time: Date.now(), data: { turn: 1 } })
      rt.logRoom(room, { who: 'Chief', botId: 'b1', text: 'Real reply' })
      emitSessionEvent('g_b1', { type: 'turn/end', seq: nextSeq(), time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } })
    },
  })
  t.after(h.stop)
  await h.rt.load()
  const view = await h.rt.apiEndpoint('api-set', { enabled: true, port: 0 })
  const { token } = await h.rt.apiEndpoint('api-token-create', {
    name: 'GroupCaller', scopes: ['read', 'message'], targetScope: 'all_public',
  })
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }

  assert.ok((h.rt.roomInbox.get('r1')?.length ?? 0) === 0, 'room inbox starts empty')
  const first = await fetch(`${view.baseUrl}/v1/groups/r1/messages`, {
    method: 'POST', headers, body: JSON.stringify({ text: 'Silent request', wait: 5 }),
  }).then(res => res.json())
  assert.equal(first.status, 'completed', JSON.stringify(first))
  assert.equal(first.output.text, '')
  // The silent turn's orphaned user post is withdrawn when its Run settles: it can
  // never leak into the next relay as a phantom prompt.
  assert.equal((h.rt.roomInbox.get('r1')?.length ?? 0), 0)

  // A subsequent API Run for the same group launches and completes instead of
  // wedging in `queued` behind the first one, and its relay drains ONLY its own post.
  const secondRes = await fetch(`${view.baseUrl}/v1/groups/r1/messages`, {
    method: 'POST', headers, body: JSON.stringify({ text: 'Real request', wait: 0 }),
  })
  assert.equal(secondRes.status, 202)
  const second = await secondRes.json()
  assert.equal(second.status, 'running', JSON.stringify(second))
  assert.ok((h.rt.roomInbox.get('r1')?.length ?? 0) === 0, 'the relay drained the second Run\'s own post')
  // The round closes: `finalizing` clears and the `live` frame fires.
  roundOpen = false
  h.rt.publishFeed('live', {})
  await delay(50)
  const settled = await fetch(`${view.baseUrl}/v1/runs/${second.runId}`, { headers }).then(res => res.json())
  assert.equal(settled.status, 'completed', JSON.stringify(settled))
  assert.equal(settled.output.text, 'Chief: Real reply')
})

test('a group run settles on the live feed signal when a silent round finishes after the room debounce', { timeout: 10_000 }, async (t) => {
  // A silent round (a `[PASS]`, or one whose speakers never log a line) writes no
  // new room lines and fires no member session events. The last settle checks ran
  // while the round was still active, and the debounced `room` ping fired 150ms
  // after `user/message` — long before the round finished. The only signal landing
  // after the room goes quiet is the `live` frame `groups.js` publishes when it
  // clears `finalizing`, so the Run must settle there.
  let roundOpen = false
  const h = createHarness(undefined, {
    async onPrompt({ sessionId, rt, emitSessionEvent, nextSeq }) {
      const room = rt.roomOf(sessionId)
      if (!room) return
      emitSessionEvent(sessionId, { type: 'tool/call', seq: nextSeq(), time: Date.now(), data: { callId: 'rel_1', name: 'group_relay' } })
      rt.roomInbox.delete(room.id)
      rt.roomActive = roomId => roomId === 'r1' && roundOpen
      roundOpen = true
      emitSessionEvent(sessionId, { type: 'turn/end', seq: nextSeq(), time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } })
      // Nobody ever speaks: the round runs and closes without a single room line.
    },
  })
  t.after(h.stop)
  await h.rt.load()
  const view = await h.rt.apiEndpoint('api-set', { enabled: true, port: 0 })
  const { token } = await h.rt.apiEndpoint('api-token-create', {
    name: 'GroupCaller', scopes: ['read', 'message'], targetScope: 'all_public',
  })
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
  const sendRes = await fetch(`${view.baseUrl}/v1/groups/r1/messages`, {
    method: 'POST', headers, body: JSON.stringify({ text: 'Quiet round', wait: 0 }),
  })
  assert.equal(sendRes.status, 202)
  const run = await sendRes.json()
  assert.equal(run.status, 'running')
  const getRun = () => fetch(`${view.baseUrl}/v1/runs/${run.runId}`, { headers }).then(res => res.json())

  // Well past the mobile.js `room` debounce window with the round still open: the
  // debounce ping came and went mid-round and settled nothing.
  await delay(220)
  assert.equal((await getRun()).status, 'running')

  // The round closes (a silent `[PASS]`); `finalizing` clears and the `live` frame
  // fires — the Run settles promptly without any room line or member event.
  roundOpen = false
  h.rt.publishFeed('live', {})
  await delay(50)
  const settled = await getRun()
  assert.equal(settled.status, 'completed', JSON.stringify(settled))
  assert.equal(settled.output.text, '')
})

test('a group run does not settle while the rotated-out room part still has a live turn', { timeout: 10_000 }, async (t) => {
  // The room rotated parts mid-run: `rt.sessionOfRoom` now names the fresh part
  // whose turn has not started, while the Run's dispatch session (the prior part)
  // is still closing its orchestrator turn. Settling in that window completes the
  // Run before the relay that closing turn still executes.
  let liveResolve
  const h = createHarness(undefined, {
    async onPrompt({ sessionId, rt, emitSessionEvent, nextSeq }) {
      const room = rt.roomOf(sessionId)
      if (!room) return
      // `group_relay` executes mid-turn and drains `rt.roomInbox` while the turn is
      // still live. Its (silent) round has already closed, so nothing but the live
      // turn itself proves work is still ahead while the orchestrator finishes it.
      emitSessionEvent(sessionId, { type: 'tool/call', seq: nextSeq(), time: Date.now(), data: { callId: 'rel_1', name: 'group_relay' } })
      rt.roomInbox.delete(room.id)
      liveResolve = () => {
        // The prior part's orchestrator turn finally ends.
        emitSessionEvent(sessionId, { type: 'turn/end', seq: nextSeq(), time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } })
      }
    },
  })
  t.after(h.stop)
  await h.rt.load()
  const view = await h.rt.apiEndpoint('api-set', { enabled: true, port: 0 })
  const { token } = await h.rt.apiEndpoint('api-token-create', {
    name: 'GroupCaller', scopes: ['read', 'message'], targetScope: 'all_public',
  })
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
  const sendRes = await fetch(`${view.baseUrl}/v1/groups/r1/messages`, {
    method: 'POST', headers, body: JSON.stringify({ text: 'Rotate mid-run', wait: 0 }),
  })
  assert.equal(sendRes.status, 202)
  const run = await sendRes.json()
  const getRun = () => fetch(`${view.baseUrl}/v1/runs/${run.runId}`, { headers }).then(res => res.json())

  // Rotate the room into its next part while the prior part's turn is still live.
  h.rt.roomOf('r1').sessionId = 'r1-part2'
  assert.equal(h.rt.sessionOfRoom(h.rt.roomOf('r1')), 'r1-part2')
  assert.equal(run.sessionId, 'r1')

  // A settle check lands in the rotation window: the fresh part has no turn, but
  // the dispatch session's turn is still live, so the Run stays open.
  h.rt.publishFeed('room', { roomId: 'r1' })
  await delay(50)
  assert.equal((await getRun()).status, 'running')

  // The inbox is already drained (the relay consumed it mid-turn), the silent
  // round is long closed, and the fresh part has no turn: only the dispatch
  // session's live turn still holds the Run open.
  assert.ok((h.rt.roomInbox.get('r1')?.length ?? 0) === 0, 'the relay drained the inbox mid-turn')

  // The prior part's orchestrator turn ends: the Run may settle now.
  liveResolve()
  await delay(50)
  const settled = await getRun()
  assert.equal(settled.status, 'completed', JSON.stringify(settled))
})

test('a group run settles on the rotated-out part\'s late turn/end and unblocks the queued follow-up run', { timeout: 10_000 }, async (t) => {
  // Regression for the part-switch wedge (#2964): the room's FIRST Session is not the
  // room id here (`r1-part2`, like any room that already rotated once), and the room
  // rotates to `r1-part3` while Run #1's orchestrator turn is still live. Rotating
  // moves `r1-part2` from `roomOwners` to `pastOwners`, so `rt.roomOf('r1-part2')`
  // reads as no room at all. The last `live` feed frame of the silent round lands
  // BEFORE the old part's `turn/end`; when that `turn/end` was then dropped for
  // resolving to no room, Run #1 stayed `running` forever and Run #2 wedged `queued`
  // behind it. The settlement check must follow the old part through `pastOwners`.
  const handlers = new Map()
  const h = createHarness({
    version: 1,
    mainBotIds: ['b1'],
    bots: {
      b1: { id: 'b1', name: 'Chief', role: 'Chief of Staff', instructions: '', createdAt: 1 },
      b2: { id: 'b2', name: 'Analyst', role: 'Research', instructions: '', createdAt: 2 },
    },
    rooms: {
      r1: { id: 'r1', name: 'Core Team', named: true, members: ['b1', 'b2'], admin: 'b1', mode: 'everyone', sessionId: 'r1-part2', parts: [], sessions: { b1: 'g_b1', b2: 'g_b2' }, log: [], seq: 0, createdAt: 3 },
    },
    exchanges: [],
    exchangeTurns: {},
    revision: 1,
  }, {
    onPrompt({ sessionId, text, rt, emitSessionEvent, nextSeq }) {
      handlers.get(text)?.({ sessionId, rt, emitSessionEvent, nextSeq })
      // Neither turn ends on its own: the test drives every `turn/end` by hand.
    },
  })
  t.after(h.stop)
  await h.rt.load()
  const view = await h.rt.apiEndpoint('api-set', { enabled: true, port: 0 })
  const { token } = await h.rt.apiEndpoint('api-token-create', {
    name: 'GroupCaller', scopes: ['read', 'message'], targetScope: 'all_public',
  })
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
  const send = text => fetch(`${view.baseUrl}/v1/groups/r1/messages`, { method: 'POST', headers, body: JSON.stringify({ text, wait: 0 }) })
  const getRun = runId => fetch(`${view.baseUrl}/v1/runs/${runId}`, { headers }).then(res => res.json())
  const until = async (check) => {
    for (let i = 0; i < 100; i += 1) {
      if (await check()) return
      await delay(15)
    }
    throw new Error('the condition did not hold in time')
  }

  // Run #1 is admitted on the room's current part r1-part2 and its turn stays live.
  const firstRes = await send('First request')
  assert.equal(firstRes.status, 202)
  const first = await firstRes.json()
  assert.equal(first.status, 'running')
  assert.equal(first.sessionId, 'r1-part2')
  assert.equal(h.prompted.at(-1).sessionId, 'r1-part2')

  // The room rotates parts mid-run: r1-part2 becomes history and r1-part3 is current.
  const room = h.rt.roomOf('r1')
  room.sessionId = 'r1-part3'
  room.parts.push({ sessionId: 'r1-part2', endedAt: Date.now() })
  await h.rt.save()
  assert.equal(h.rt.sessionOfRoom(h.rt.roomOf('r1')), 'r1-part3')
  // The regression premise: the old part no longer resolves as a room session.
  assert.equal(h.rt.roomOf('r1-part2'), undefined)
  assert.equal(h.rt.pastOwners.get('r1-part2')?.roomId, 'r1')

  // Run #2 queues behind the dispatched Run #1.
  const secondRes = await send('Second request')
  assert.equal(secondRes.status, 202)
  const second = await secondRes.json()
  assert.equal(second.status, 'queued')

  // The silent round's last `live` frame lands BEFORE the old part's turn/end: the
  // settle check runs while the dispatch session's turn is still live, so nothing
  // settles — and after it, only the old part's `turn/end` can ever settle Run #1.
  h.rt.publishFeed('live', {})
  await delay(60)
  assert.equal((await getRun(first.runId)).status, 'running')
  assert.equal((await getRun(second.runId)).status, 'queued')

  // The rotated-out part's orchestrator turn finally ends: even though the session
  // resolves as no room anymore, Run #1 settles and Run #2 launches on the new part.
  h.emitSessionEvent('r1-part2', { type: 'turn/end', seq: 900, time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } })
  await until(async () => (await getRun(first.runId)).status === 'completed')
  await until(() => h.prompted.some(prompt => prompt.sessionId === 'r1-part3'))
  await until(async () => (await getRun(second.runId)).status === 'running')

  // Run #2 replies through the new part and completes end to end.
  const current = h.rt.roomOf('r1')
  h.rt.logRoom(current, { who: 'Chief', botId: 'b1', text: 'Second reply' })
  h.emitSessionEvent('r1-part3', { type: 'turn/end', seq: 950, time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } })
  await until(async () => (await getRun(second.runId)).status === 'completed')
  const settled = await getRun(second.runId)
  assert.equal(settled.output.text, 'Chief: Second reply')
})

test('a group run whose orchestrator turn fails before group_relay fails with the error and never leaks its prompt', { timeout: 10_000 }, async (t) => {
  // Regression for the orphaned relay prompt (#2964): the orchestrator turn consuming
  // Run #1's prompt FAILS before calling `group_relay`. Nothing ever re-reads the
  // unconsumed post in `rt.roomInbox` — so the Run must not report `completed` with
  // empty output and no error, and the orphaned prompt must be withdrawn with the Run:
  // otherwise the NEXT Run's real `group_relay` drains both prompts into the members
  // as if one round had asked for both.
  const h = createHarness(undefined, {
    async onPrompt({ sessionId, text, rt, emitSessionEvent, nextSeq }) {
      const room = rt.roomOf(sessionId)
      if (!room) return
      if (text === 'Failing request') {
        // The orchestrator turn dies before ever calling `group_relay`.
        emitSessionEvent(sessionId, {
          type: 'turn/end', seq: nextSeq(), time: Date.now(),
          data: { turn: 1, reason: { kind: 'error', error: { code: 'SERVER', message: 'mock model exploded' } } },
        })
        return
      }
      // The healthy turn: the REAL `group_relay` tool drains `rt.roomInbox` and logs
      // exactly what it delivers to the members, synchronously inside the live turn.
      const relay = rt.teamTools.find(tool => tool.name === 'group_relay')
      const agent = h.agents.get(sessionId) ?? (h.ensureSession(sessionId), h.agents.get(sessionId))
      emitSessionEvent(sessionId, { type: 'tool/call', seq: nextSeq(), time: Date.now(), data: { callId: 'rel_1', name: 'group_relay' } })
      await relay.execute({ roundId: 'round-2' }, { agent, callId: 'rel_1', concludeTurn: () => {} })
      emitSessionEvent(sessionId, { type: 'turn/end', seq: nextSeq(), time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } })
    },
  })
  t.after(h.stop)
  await h.rt.load()
  const view = await h.rt.apiEndpoint('api-set', { enabled: true, port: 0 })
  const { token } = await h.rt.apiEndpoint('api-token-create', {
    name: 'GroupCaller', scopes: ['read', 'message'], targetScope: 'all_public',
  })
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
  const until = async (check) => {
    for (let i = 0; i < 100; i += 1) {
      if (await check()) return
      await delay(15)
    }
    throw new Error('the condition did not hold in time')
  }

  // Run #1 fails with the orchestrator turn's error — NOT `completed` with empty output.
  const firstRes = await fetch(`${view.baseUrl}/v1/groups/r1/messages`, {
    method: 'POST', headers, body: JSON.stringify({ text: 'Failing request', wait: 5 }),
  })
  assert.equal(firstRes.status, 200)
  const first = await firstRes.json()
  assert.equal(first.status, 'failed', JSON.stringify(first))
  assert.equal(first.error?.code, 'SERVER')
  assert.match(first.error?.message ?? '', /mock model exploded/)
  // Its unconsumed prompt is withdrawn with the Run: nothing of it stays behind to
  // leak into the next relay.
  assert.equal((h.rt.roomInbox.get('r1') ?? []).length, 0)

  // Run #2 launches and its turn executes the real `group_relay`: the members must be
  // handed exactly Run #2's prompt — the failed Run's orphaned text is nowhere in it.
  const secondRes = await fetch(`${view.baseUrl}/v1/groups/r1/messages`, {
    method: 'POST', headers, body: JSON.stringify({ text: 'Real request', wait: 0 }),
  })
  assert.equal(secondRes.status, 202)
  const second = await secondRes.json()
  await until(() => h.rt.roomOf('r1').log.some(line => line.who === 'User' && typeof line.text === 'string' && line.text.includes('Real request')))
  const room = h.rt.roomOf('r1')
  const userLines = room.log.filter(line => line.who === 'User')
  assert.equal(userLines.length, 1, JSON.stringify(userLines))
  assert.ok(userLines[0].text.includes('Real request'))
  assert.equal(JSON.stringify(userLines).includes('Failing request'), false)
  assert.equal((h.rt.roomInbox.get('r1') ?? []).length, 0)

  // The relay's round runs to completion and Run #2 settles — never wedged behind
  // the failed Run #1.
  await until(async () => {
    const run = await fetch(`${view.baseUrl}/v1/runs/${second.runId}`, { headers }).then(res => res.json())
    return run.status === 'completed' || run.status === 'failed' || run.status === 'stopped'
  })
  const settled = await fetch(`${view.baseUrl}/v1/runs/${second.runId}`, { headers }).then(res => res.json())
  assert.equal(settled.status, 'completed', JSON.stringify(settled))
})

test('a late error of a historical member Session never fails the active group run or drops its inbox post', { timeout: 10_000 }, async (t) => {
  // Regression for false error attribution: the member b2's earlier group segment
  // g_b2_old is archived and lives in `rt.pastOwners` as `{ botId, roomId }`. When its
  // belated `turn/end(error)` arrives during an active API Run, the session-level
  // fallback in the run coordinator resolves it to this room — but it is MEMBER work,
  // never the orchestrator: the Run must stay `running`, its own room-inbox post must
  // NOT be withdrawn, and the Run settles normally when the orchestrator turn ends.
  const h = createHarness({
    version: 1,
    mainBotIds: ['b1'],
    bots: {
      b1: { id: 'b1', name: 'Chief', role: 'Chief of Staff', instructions: '', createdAt: 1 },
      b2: { id: 'b2', name: 'Analyst', role: 'Research', instructions: '', createdAt: 2 },
    },
    rooms: {
      r1: {
        id: 'r1', name: 'Core Team', named: true, members: ['b1', 'b2'], admin: 'b1', mode: 'everyone',
        sessions: { b1: 'g_b1', b2: 'g_b2' }, segments: { b2: [{ sessionId: 'g_b2_old', endedAt: 5 }] },
        log: [], seq: 0, createdAt: 3,
      },
    },
    exchanges: [],
    exchangeTurns: {},
    revision: 1,
  }, {
    onPrompt() {
      // The orchestrator turn stays live: the test drives its end by hand after the
      // member segment's late error landed.
    },
  })
  t.after(h.stop)
  await h.rt.load()
  const view = await h.rt.apiEndpoint('api-set', { enabled: true, port: 0 })
  const { token } = await h.rt.apiEndpoint('api-token-create', {
    name: 'GroupCaller', scopes: ['read', 'message'], targetScope: 'all_public',
  })
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
  const getRun = runId => fetch(`${view.baseUrl}/v1/runs/${runId}`, { headers }).then(res => res.json())
  const until = async (check) => {
    for (let i = 0; i < 100; i += 1) {
      if (await check()) return
      await delay(15)
    }
    throw new Error('the condition did not hold in time')
  }

  // The regression premise: the historical member segment resolves through pastOwners
  // as a MEMBER entry of this room — never as the room orchestrator.
  assert.deepEqual(h.rt.pastOwners.get('g_b2_old'), { botId: 'b2', roomId: 'r1' })
  assert.equal(h.rt.roomOf('g_b2_old'), undefined)

  const firstRes = await fetch(`${view.baseUrl}/v1/groups/r1/messages`, {
    method: 'POST', headers, body: JSON.stringify({ text: 'Live request', wait: 0 }),
  })
  assert.equal(firstRes.status, 202)
  const first = await firstRes.json()
  assert.equal(first.status, 'running')
  // The Run's prompt sits in the room inbox, unconsumed — the orchestrator turn has
  // not relayed yet.
  assert.equal((h.rt.roomInbox.get('r1') ?? []).length, 1)

  // The historical MEMBER segment's turn ends with a late error while the Run is
  // active. Before the fix this exact event marked the Run `failed` and purged its
  // orphaned inbox post, because the fallback treated the member segment as the room.
  h.emitSessionEvent('g_b2_old', {
    type: 'turn/end', seq: 700, time: Date.now(),
    data: { turn: 3, reason: { kind: 'error', error: { code: 'SERVER', message: 'stale member turn exploded' } } },
  })
  await delay(80)
  assert.equal((await getRun(first.runId)).status, 'running', 'the member error must not fail the Run')
  assert.equal((h.rt.roomInbox.get('r1') ?? []).length, 1, 'the Run\'s inbox post must not be withdrawn')
  assert.ok((h.rt.roomInbox.get('r1') ?? []).some(post => String(post.text ?? '').includes('Live request')))

  // The orchestrator turn ends cleanly (without relaying): the Run settles normally
  // and only NOW is its own orphaned post withdrawn with the Run.
  h.rt.logRoom(h.rt.roomOf('r1'), { who: 'Chief', botId: 'b1', text: 'Chief answered directly' })
  h.emitSessionEvent('r1', { type: 'turn/end', seq: 710, time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } })
  await until(async () => (await getRun(first.runId)).status === 'completed')
  const settled = await getRun(first.runId)
  assert.equal(settled.output.text, 'Chief: Chief answered directly')
  assert.equal((h.rt.roomInbox.get('r1') ?? []).length, 0)
})

test('a group run relayed through run_code\'s programmatic dispatch is not failed by the orchestrator error after it', { timeout: 10_000 }, async (t) => {
  // Regression for the PTC relay blind spot: when the orchestrator relays inside
  // `run_code` (programmatic tool calling), the session log carries
  // `tool/ptc-dispatch-start` / `tool/ptc-dispatch` for `group_relay` — never a direct
  // `tool/call`. A relay unseen that way left relaySeen false, so an orchestrator
  // `turn/end(error)` AFTER the relay had already consumed the prompt and started
  // member work falsely failed the Run pre-relay. The run must treat the PTC dispatch
  // — and independently, the consumed inbox post and the live round — as proof the
  // prompt already reached the pipeline, and settle with the round's replies.
  const h = createHarness(undefined, {
    async onPrompt({ sessionId, rt, emitSessionEvent, nextSeq }) {
      const room = rt.roomOf(sessionId)
      if (!room) return
      // The programmatic dispatch of `group_relay` inside run_code: no direct
      // `tool/call` for it exists. The real tool drains `rt.roomInbox` and opens the
      // round synchronously, exactly like the direct call does.
      emitSessionEvent(sessionId, { type: 'tool/ptc-dispatch-start', seq: nextSeq(), time: Date.now(), data: { subCallId: 'ptc_rel_1', name: 'group_relay' } })
      const relay = rt.teamTools.find(tool => tool.name === 'group_relay')
      const agent = h.agents.get(sessionId) ?? (h.ensureSession(sessionId), h.agents.get(sessionId))
      await relay.execute({ roundId: 'round-ptc' }, { agent, callId: 'ptc_rel_1', concludeTurn: () => {} })
      emitSessionEvent(sessionId, { type: 'tool/ptc-dispatch', seq: nextSeq(), time: Date.now(), data: { subCallId: 'ptc_rel_1', name: 'group_relay', content: '{"from":1,"anchor":"a"}' } })
      // The orchestrator turn itself dies right after the relay ran (the provider
      // error hits the run_code step): the prompt is already with the members, so
      // this error must NOT fail the Run pre-relay.
      emitSessionEvent(sessionId, {
        type: 'turn/end', seq: nextSeq(), time: Date.now(),
        data: { turn: 1, reason: { kind: 'error', error: { code: 'SERVER', message: 'run_code blew up after relaying' } } },
      })
    },
  })
  t.after(h.stop)
  await h.rt.load()
  const view = await h.rt.apiEndpoint('api-set', { enabled: true, port: 0 })
  const { token } = await h.rt.apiEndpoint('api-token-create', {
    name: 'GroupCaller', scopes: ['read', 'message'], targetScope: 'all_public',
  })
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
  const getRun = runId => fetch(`${view.baseUrl}/v1/runs/${runId}`, { headers }).then(res => res.json())
  const until = async (check) => {
    for (let i = 0; i < 100; i += 1) {
      if (await check()) return
      await delay(15)
    }
    throw new Error('the condition did not hold in time')
  }

  const firstRes = await fetch(`${view.baseUrl}/v1/groups/r1/messages`, {
    method: 'POST', headers, body: JSON.stringify({ text: 'Relayed through run_code', wait: 0 }),
  })
  assert.equal(firstRes.status, 202)
  const first = await firstRes.json()
  // The PTC relay consumed the prompt: the inbox is empty and the round is open —
  // but the orchestrator turn ended in error. Before the fix the Run already read
  // `failed` here; now it must keep tracking the round.
  assert.equal((h.rt.roomInbox.get('r1') ?? []).length, 0, 'the relay drained the prompt')
  await delay(80)
  const mid = await getRun(first.runId)
  assert.notEqual(mid.status, 'failed', JSON.stringify(mid))
  assert.ok(mid.status === 'running' || mid.status === 'completed', JSON.stringify(mid))

  // Member work finishes the round and the Run settles normally with its replies.
  await until(async () => {
    const run = await getRun(first.runId)
    return run.status === 'completed' || run.status === 'failed' || run.status === 'stopped'
  })
  const settled = await getRun(first.runId)
  assert.equal(settled.status, 'completed', JSON.stringify(settled))
  assert.ok(settled.output.text.length > 0, 'the round\'s replies are the Run\'s output')
})

test('R2/R3 P1-1 & P1-2: historical-part pre/post-admission errors never fail new run, and failed PTC/direct group_relay fails run even on normal turn/end', { timeout: 10_000 }, async (t) => {
  // 1a. P1-1 (same-ms pre-admission): Enable the API listener BEFORE the old part's
  //     turn/start and pin Date.now so both the old turn/start and prompt admission
  //     share the exact same millisecond. Monotonic event sequencing + successor check
  //     must keep the old turn out of the new run's error attribution.
  {
    const origDateNow = Date.now
    const sameMs = origDateNow()
    let pinClock = false
    Date.now = () => (pinClock ? sameMs : origDateNow())
    t.after(() => { Date.now = origDateNow })
    const h = createHarness(undefined, {
      async onPrompt({ sessionId, rt, emitSessionEvent, nextSeq }) {
        const room = rt.roomOf(sessionId)
        if (!room) return
        // Emit late error from pre-admission old part turn (started in same ms BEFORE prompt).
        emitSessionEvent('r1-old-part', {
          type: 'turn/end', seq: nextSeq(), time: sameMs,
          data: { turn: 9, reason: { kind: 'error', error: { code: 'SERVER', message: 'stale old-part error' } } },
        })
        // Prompt must still be in roomInbox and survive to be relayed.
        const relay = rt.teamTools.find(tool => tool.name === 'group_relay')
        const agent = h.agents.get(sessionId) ?? (h.ensureSession(sessionId), h.agents.get(sessionId))
        await relay.execute({ roundId: 'round-same-ms' }, { agent, callId: 'c_same_ms', concludeTurn: () => {} })
        emitSessionEvent(sessionId, { type: 'turn/end', seq: nextSeq(), time: sameMs + 1, data: { turn: 1 } })
      },
    })
    t.after(h.stop)
    await h.rt.load()
    const room = h.rt.roomOf('r1')
    room.parts = [...(room.parts ?? []), { sessionId: 'r1-old-part', endedAt: sameMs }]
    h.rt.pastOwners.set('r1-old-part', { roomId: 'r1' })
    h.ensureSession('r1-old-part')

    // Enable API BEFORE emitting old-part turn/start so runs.js observes the turn/start.
    const view = await h.rt.apiEndpoint('api-set', { enabled: true, port: 0 })
    const { token } = await h.rt.apiEndpoint('api-token-create', { name: 'Caller', scopes: ['read', 'message'], targetScope: 'all_public' })
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
    pinClock = true
    h.emitSessionEvent('r1-old-part', { type: 'turn/start', seq: 1, time: sameMs, data: { turn: 9 } })
    const res = await fetch(`${view.baseUrl}/v1/groups/r1/messages`, {
      method: 'POST', headers, body: JSON.stringify({ text: 'Same-ms test', wait: 0 }),
    })
    pinClock = false
    assert.equal(res.status, 202)
    const { runId } = await res.json()
    let settled
    for (let i = 0; i < 100; i += 1) {
      settled = await fetch(`${view.baseUrl}/v1/runs/${runId}`, { headers }).then(r => r.json())
      if (settled.status === 'completed' || settled.status === 'failed' || settled.status === 'stopped') break
      await delay(15)
    }
    assert.equal(settled.status, 'completed', JSON.stringify(settled))
  }

  // 1b. R3 P1-1 (post-admission independent turn on historical orchestrator part):
  //     A historical part already in `room.parts` BEFORE admission starts an independent
  //     turn AFTER `admittedSeq` and errors while the current orchestrator turn is still
  //     live. Because `r1-old-part` is NOT a successor of `r1`, the Run must NOT fail and
  //     its prompt must stay in `roomInbox` until `r1` relays it.
  {
    let finishCurrentTurn
    let relayFinished = false
    let inboxCountBeforeRelay = -1
    const h = createHarness(undefined, {
      onPrompt({ sessionId, rt, emitSessionEvent, nextSeq }) {
        const room = rt.roomOf(sessionId)
        if (!room) return
        // Historical part starts a NEW turn AFTER admission and immediately errors.
        emitSessionEvent('r1-old-part', { type: 'turn/start', seq: nextSeq(), time: Date.now(), data: { turn: 10 } })
        emitSessionEvent('r1-old-part', {
          type: 'turn/end', seq: nextSeq(), time: Date.now(),
          data: { turn: 10, reason: { kind: 'error', error: { code: 'SERVER', message: 'unrelated historical part error' } } },
        })
        finishCurrentTurn = async () => {
          inboxCountBeforeRelay = (rt.roomInbox.get('r1') ?? []).length
          const relay = rt.teamTools.find(tool => tool.name === 'group_relay')
          const agent = h.agents.get(sessionId) ?? (h.ensureSession(sessionId), h.agents.get(sessionId))
          await relay.execute({ roundId: 'round-hist-post' }, { agent, callId: 'c_hist_post', concludeTurn: () => {} })
          relayFinished = true
          emitSessionEvent(sessionId, { type: 'turn/end', seq: nextSeq(), time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } })
        }
      },
    })
    t.after(h.stop)
    await h.rt.load()
    const room = h.rt.roomOf('r1')
    room.parts = [...(room.parts ?? []), { sessionId: 'r1-old-part', endedAt: Date.now() - 1000 }]
    h.rt.pastOwners.set('r1-old-part', { roomId: 'r1' })
    h.ensureSession('r1-old-part')
    const view = await h.rt.apiEndpoint('api-set', { enabled: true, port: 0 })
    const { token } = await h.rt.apiEndpoint('api-token-create', { name: 'CallerHist', scopes: ['read', 'message'], targetScope: 'all_public' })
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
    const res = await fetch(`${view.baseUrl}/v1/groups/r1/messages`, {
      method: 'POST', headers, body: JSON.stringify({ text: 'Historical post-admission test', wait: 0 }),
    })
    assert.equal(res.status, 202)
    const { runId } = await res.json()
    await delay(40)
    const mid = await fetch(`${view.baseUrl}/v1/runs/${runId}`, { headers }).then(r => r.json())
    assert.equal(mid.status, 'running', JSON.stringify(mid))
    await finishCurrentTurn()
    assert.equal(inboxCountBeforeRelay, 1, 'historical part error must not withdraw current run prompt')
    let settled
    for (let i = 0; i < 100; i += 1) {
      settled = await fetch(`${view.baseUrl}/v1/runs/${runId}`, { headers }).then(r => r.json())
      if (settled.status === 'completed' || settled.status === 'failed' || settled.status === 'stopped') break
      await delay(15)
    }
    assert.equal(relayFinished, true)
    assert.equal(settled.status, 'completed', JSON.stringify(settled))
  }

  // 2a. R2 P1-2: A failed PTC `group_relay` dispatch (start + error result, inbox post still
  //     unconsumed) followed by an orchestrator turn error MUST fail the run with the error
  //     and withdraw the orphaned inbox post — never report false `completed`.
  {
    const h = createHarness(undefined, {
      async onPrompt({ sessionId, rt, emitSessionEvent, nextSeq }) {
        const room = rt.roomOf(sessionId)
        if (!room) return
        emitSessionEvent(sessionId, { type: 'tool/ptc-dispatch-start', seq: nextSeq(), time: Date.now(), data: { subCallId: 'ptc_fail_1', name: 'group_relay' } })
        emitSessionEvent(sessionId, { type: 'tool/ptc-dispatch', seq: nextSeq(), time: Date.now(), data: { subCallId: 'ptc_fail_1', name: 'group_relay', isError: true, error: 'relay refused' } })
        emitSessionEvent(sessionId, {
          type: 'turn/end', seq: nextSeq(), time: Date.now(),
          data: { turn: 1, reason: { kind: 'error', error: { code: 'SERVER', message: 'orchestrator failed after failed ptc relay' } } },
        })
      },
    })
    t.after(h.stop)
    await h.rt.load()
    const view = await h.rt.apiEndpoint('api-set', { enabled: true, port: 0 })
    const { token } = await h.rt.apiEndpoint('api-token-create', { name: 'Caller2', scopes: ['read', 'message'], targetScope: 'all_public' })
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
    const res = await fetch(`${view.baseUrl}/v1/groups/r1/messages`, {
      method: 'POST', headers, body: JSON.stringify({ text: 'Failed PTC relay test', wait: 0 }),
    })
    assert.ok(res.status === 200 || res.status === 202, `expected 200 or 202, got ${res.status}`)
    const { runId } = await res.json()
    let settled
    for (let i = 0; i < 100; i += 1) {
      settled = await fetch(`${view.baseUrl}/v1/runs/${runId}`, { headers }).then(r => r.json())
      if (settled.status === 'completed' || settled.status === 'failed' || settled.status === 'stopped') break
      await delay(15)
    }
    assert.equal(settled.status, 'failed', JSON.stringify(settled))
    assert.match(String(settled.error?.message ?? ''), /orchestrator failed after failed ptc relay/)
    assert.equal((h.rt.roomInbox.get('r1') ?? []).length, 0, 'orphaned prompt must be withdrawn')
  }

  // 2b. R3 P1-2: A failed PTC `group_relay` dispatch followed by a NORMAL `turn/end`
  //     (no turn error, prompt still unconsumed in inbox) MUST settle as `failed` with
  //     the relay error — never report false `completed` with empty output.
  {
    const h = createHarness(undefined, {
      async onPrompt({ sessionId, rt, emitSessionEvent, nextSeq }) {
        const room = rt.roomOf(sessionId)
        if (!room) return
        emitSessionEvent(sessionId, { type: 'tool/ptc-dispatch-start', seq: nextSeq(), time: Date.now(), data: { subCallId: 'ptc_fail_norm', name: 'group_relay' } })
        emitSessionEvent(sessionId, { type: 'tool/ptc-dispatch', seq: nextSeq(), time: Date.now(), data: { subCallId: 'ptc_fail_norm', name: 'group_relay', isError: true, error: 'relay refused by policy' } })
        emitSessionEvent(sessionId, {
          type: 'turn/end', seq: nextSeq(), time: Date.now(),
          data: { turn: 1, reason: { kind: 'completed' } },
        })
      },
    })
    t.after(h.stop)
    await h.rt.load()
    const view = await h.rt.apiEndpoint('api-set', { enabled: true, port: 0 })
    const { token } = await h.rt.apiEndpoint('api-token-create', { name: 'Caller3', scopes: ['read', 'message'], targetScope: 'all_public' })
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
    const res = await fetch(`${view.baseUrl}/v1/groups/r1/messages`, {
      method: 'POST', headers, body: JSON.stringify({ text: 'Failed PTC relay normal end', wait: 0 }),
    })
    assert.ok(res.status === 200 || res.status === 202, `expected 200 or 202, got ${res.status}`)
    const { runId } = await res.json()
    let settled
    for (let i = 0; i < 100; i += 1) {
      settled = await fetch(`${view.baseUrl}/v1/runs/${runId}`, { headers }).then(r => r.json())
      if (settled.status === 'completed' || settled.status === 'failed' || settled.status === 'stopped') break
      await delay(15)
    }
    assert.equal(settled.status, 'failed', JSON.stringify(settled))
    assert.match(String(settled.error?.message ?? ''), /relay refused by policy/)
    assert.equal((h.rt.roomInbox.get('r1') ?? []).length, 0, 'undelivered prompt must be withdrawn on failure')
  }

  // 3. R4/R5/R6 P1-1: Consecutive part switches (`r1` -> `r1-part2` -> `r1-part3`) while the
  //    intermediate part `r1-part2` still has a live turn. `syncScopedTools()` triggered by
  //    saving the rotation must KEEP `group_relay` registered on `r1-part2`'s real tool
  //    registry until `turn/end`, so dispatching `group_relay` through the registry succeeds
  //    (no `UNKNOWN_TOOL`), drains `roomInbox`, and logs the delivered prompt.
  {
    let finishIntermediateTurn
    let inboxBeforeIntermediateRelay = -1
    let relayResultJson
    const registeredBySession = new Map()
    const attachToolRegistry = (agent) => {
      const sid = agent.id
      const tools = new Map()
      registeredBySession.set(sid, tools)
      agent.ctx = {
        effect() { return () => {} },
        tools: {
          register(def) {
            tools.set(def.name, def)
            return () => { tools.delete(def.name) }
          },
          restrict() { return () => {} },
        },
      }
    }
    const h = createHarness(undefined, {
      async onPrompt({ sessionId, rt, emitSessionEvent, nextSeq }) {
        const room = rt.roomOf(sessionId)
        if (!room) return
        // Register scoped tools on the FIRST part (`r1`, whose sessionId === room.id).
        const firstPartAgent = h.agents.get(sessionId)
        attachToolRegistry(firstPartAgent)
        h.ctx.emit('agent/created', { agent: firstPartAgent })
        await delay(10)
        assert.equal(registeredBySession.get('r1')?.has('group_relay'), true, 'group_relay must register on first part r1')
        // Switch 1: r1 -> r1-part2; register real scoped tools on r1-part2 while it is current.
        h.ensureSession('r1-part2')
        const part2Agent = h.agents.get('r1-part2')
        attachToolRegistry(part2Agent)
        room.parts = [...(room.parts ?? []), { sessionId: 'r1', endedAt: Date.now() }]
        room.sessionId = 'r1-part2'
        await rt.save()
        h.ctx.emit('agent/created', { agent: part2Agent })
        await delay(10)
        assert.equal(registeredBySession.get('r1-part2')?.has('group_relay'), true, 'group_relay must register on r1-part2 while current')
        // Intermediate part r1-part2 opens a live continuation turn BEFORE rotating to r1-part3.
        emitSessionEvent('r1-part2', { type: 'turn/start', seq: nextSeq(), time: Date.now(), data: { turn: 1 } })
        // Switch 2: r1-part2 -> r1-part3; saving triggers `syncScopedTools()`.
        h.ensureSession('r1-part3')
        room.parts = [...room.parts, { sessionId: 'r1-part2', endedAt: Date.now() }]
        room.sessionId = 'r1-part3'
        await rt.save()
        // Admission part r1 ends while r1-part2 is still live and r1-part3 is idle.
        emitSessionEvent(sessionId, { type: 'turn/end', seq: nextSeq(), time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } })
        await rt.save()
        // R7 P2: even though r1's sessionId === room.id, rotating it out and ending its turn
        // MUST unregister `group_relay` from r1.
        assert.equal(registeredBySession.get('r1')?.has('group_relay'), false, 'rotated-out first part r1 must unregister group_relay after turn/end')
        finishIntermediateTurn = async () => {
          inboxBeforeIntermediateRelay = (rt.roomInbox.get('r1') ?? []).length
          // Dispatch `group_relay` through `r1-part2`'s REAL tool registry (not bypassing it).
          const relayTool = registeredBySession.get('r1-part2')?.get('group_relay')
          assert.notEqual(relayTool, undefined, 'group_relay must stay registered on live rotated intermediate part')
          relayResultJson = JSON.parse(await relayTool.execute({ roundId: 'round-mid-part' }, { agent: part2Agent, callId: 'c_mid_part', concludeTurn: () => {} }))
          emitSessionEvent('r1-part2', { type: 'turn/end', seq: nextSeq(), time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } })
        }
      },
    })
    t.after(h.stop)
    await h.rt.load()
    const view = await h.rt.apiEndpoint('api-set', { enabled: true, port: 0 })
    const { token } = await h.rt.apiEndpoint('api-token-create', { name: 'CallerMid', scopes: ['read', 'message'], targetScope: 'all_public' })
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
    const res = await fetch(`${view.baseUrl}/v1/groups/r1/messages`, {
      method: 'POST', headers, body: JSON.stringify({ text: 'Consecutive switch test', wait: 0 }),
    })
    assert.equal(res.status, 202)
    const { runId } = await res.json()
    await delay(40)
    const mid = await fetch(`${view.baseUrl}/v1/runs/${runId}`, { headers }).then(r => r.json())
    assert.equal(mid.status, 'running', JSON.stringify(mid))
    await finishIntermediateTurn()
    assert.equal(inboxBeforeIntermediateRelay, 1, 'prompt must stay in inbox while intermediate part is live')
    assert.equal(relayResultJson?.error, undefined, `intermediate part group_relay must deliver, got ${JSON.stringify(relayResultJson)}`)
    assert.ok(typeof relayResultJson?.anchor === 'string' && relayResultJson.anchor.length > 0)
    assert.equal((h.rt.roomInbox.get('r1') ?? []).length, 0, 'group_relay must drain the room inbox')
    assert.equal(registeredBySession.get('r1-part2')?.has('group_relay'), false, 'group_relay must unregister once the rotated part turn ends')
    let settled
    for (let i = 0; i < 100; i += 1) {
      settled = await fetch(`${view.baseUrl}/v1/runs/${runId}`, { headers }).then(r => r.json())
      if (settled.status === 'completed' || settled.status === 'failed' || settled.status === 'stopped') break
      await delay(15)
    }
    assert.equal(settled.status, 'completed', JSON.stringify(settled))
    assert.ok(h.rt.roomOf('r1').log.some(line => line.who === 'User' && String(line.text ?? '').includes('Consecutive switch test')), 'delivered prompt must appear in room.log')
  }

  // 3b. R5 P1-1: If `group_relay` returns a JSON `{ "error": "..." }` payload without
  //     setting `isError: true` and leaves the prompt unconsumed in `rt.roomInbox`,
  //     normal `turn/end(completed)` MUST still settle as `failed` with that error.
  {
    const h = createHarness(undefined, {
      async onPrompt({ sessionId, rt, emitSessionEvent, nextSeq }) {
        const room = rt.roomOf(sessionId)
        if (!room) return
        emitSessionEvent(sessionId, { type: 'tool/call', seq: nextSeq(), time: Date.now(), data: { callId: 'rel_json_err', name: 'group_relay' } })
        emitSessionEvent(sessionId, {
          type: 'tool/result', seq: nextSeq(), time: Date.now(),
          data: { message: { source: { callId: 'rel_json_err' }, isError: false, content: [{ type: 'text', text: JSON.stringify({ error: 'Not a group chat' }) }] } },
        })
        emitSessionEvent(sessionId, { type: 'turn/end', seq: nextSeq(), time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } })
      },
    })
    t.after(h.stop)
    await h.rt.load()
    const view = await h.rt.apiEndpoint('api-set', { enabled: true, port: 0 })
    const { token } = await h.rt.apiEndpoint('api-token-create', { name: 'CallerJsonErr', scopes: ['read', 'message'], targetScope: 'all_public' })
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
    const res = await fetch(`${view.baseUrl}/v1/groups/r1/messages`, {
      method: 'POST', headers, body: JSON.stringify({ text: 'JSON error relay test', wait: 0 }),
    })
    const { runId } = await res.json()
    let settled
    for (let i = 0; i < 100; i += 1) {
      settled = await fetch(`${view.baseUrl}/v1/runs/${runId}`, { headers }).then(r => r.json())
      if (settled.status === 'completed' || settled.status === 'failed' || settled.status === 'stopped') break
      await delay(15)
    }
    assert.equal(settled.status, 'failed', JSON.stringify(settled))
    assert.match(String(settled.error?.message ?? ''), /Not a group chat/)
    assert.equal((h.rt.roomInbox.get('r1') ?? []).length, 0)
  }

  // 4. R4 P1-2: Outer `run_code` fails BEFORE issuing any `group_relay` sub-call, leaving
  //    only an outer failing `tool/result` followed by normal `turn/end(completed)`.
  //    Must settle as `failed` with the run_code error and withdraw the undelivered prompt.
  {
    const h = createHarness(undefined, {
      async onPrompt({ sessionId, rt, emitSessionEvent, nextSeq }) {
        const room = rt.roomOf(sessionId)
        if (!room) return
        emitSessionEvent(sessionId, { type: 'tool/call', seq: nextSeq(), time: Date.now(), data: { callId: 'rc_1', name: 'run_code' } })
        emitSessionEvent(sessionId, {
          type: 'tool/result', seq: nextSeq(), time: Date.now(),
          data: {
            message: { source: { callId: 'rc_1' }, isError: true, content: [{ type: 'text', text: 'Error: ReferenceError in program before relay' }] },
          },
        })
        emitSessionEvent(sessionId, { type: 'turn/end', seq: nextSeq(), time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } })
      },
    })
    t.after(h.stop)
    await h.rt.load()
    const view = await h.rt.apiEndpoint('api-set', { enabled: true, port: 0 })
    const { token } = await h.rt.apiEndpoint('api-token-create', { name: 'CallerRC', scopes: ['read', 'message'], targetScope: 'all_public' })
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
    const res = await fetch(`${view.baseUrl}/v1/groups/r1/messages`, {
      method: 'POST', headers, body: JSON.stringify({ text: 'Run code fail before relay', wait: 0 }),
    })
    assert.ok(res.status === 200 || res.status === 202)
    const { runId } = await res.json()
    let settled
    for (let i = 0; i < 100; i += 1) {
      settled = await fetch(`${view.baseUrl}/v1/runs/${runId}`, { headers }).then(r => r.json())
      if (settled.status === 'completed' || settled.status === 'failed' || settled.status === 'stopped') break
      await delay(15)
    }
    assert.equal(settled.status, 'failed', JSON.stringify(settled))
    assert.match(String(settled.error?.message ?? ''), /ReferenceError in program before relay/)
    assert.equal((h.rt.roomInbox.get('r1') ?? []).length, 0)
  }

  // 5. R4 P2: Direct `group_relay` failure preserves SDK `error.reason` (matched via
  //    `message.source.callId`), AND a same-turn retry that succeeds clears `relayFailure`
  //    and settles `completed`.
  {
    const h = createHarness(undefined, {
      async onPrompt({ sessionId, text, rt, emitSessionEvent, nextSeq }) {
        const room = rt.roomOf(sessionId)
        if (!room) return
        emitSessionEvent(sessionId, { type: 'tool/call', seq: nextSeq(), time: Date.now(), data: { callId: 'rel_sdk_1', name: 'group_relay' } })
        emitSessionEvent(sessionId, {
          type: 'tool/result', seq: nextSeq(), time: Date.now(),
          data: {
            message: { source: { callId: 'rel_sdk_1' }, isError: true, content: [] },
            error: { code: 'TOOL_DENIED', reason: 'explicit sdk relay reason' },
          },
        })
        if (text === 'Direct fail then retry') {
          const relay = rt.teamTools.find(tool => tool.name === 'group_relay')
          const agent = h.agents.get(sessionId) ?? (h.ensureSession(sessionId), h.agents.get(sessionId))
          emitSessionEvent(sessionId, { type: 'tool/call', seq: nextSeq(), time: Date.now(), data: { callId: 'rel_sdk_2', name: 'group_relay' } })
          await relay.execute({ roundId: 'round-retry-ok' }, { agent, callId: 'rel_sdk_2', concludeTurn: () => {} })
          emitSessionEvent(sessionId, {
            type: 'tool/result', seq: nextSeq(), time: Date.now(),
            data: { message: { source: { callId: 'rel_sdk_2' }, isError: false, content: 'ok' } },
          })
        }
        emitSessionEvent(sessionId, { type: 'turn/end', seq: nextSeq(), time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } })
      },
    })
    t.after(h.stop)
    await h.rt.load()
    const view = await h.rt.apiEndpoint('api-set', { enabled: true, port: 0 })
    const { token } = await h.rt.apiEndpoint('api-token-create', { name: 'CallerSDK', scopes: ['read', 'message'], targetScope: 'all_public' })
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
    const poll = async (runId) => {
      for (let i = 0; i < 100; i += 1) {
        const cur = await fetch(`${view.baseUrl}/v1/runs/${runId}`, { headers }).then(r => r.json())
        if (cur.status === 'completed' || cur.status === 'failed' || cur.status === 'stopped') return cur
        await delay(15)
      }
      throw new Error('run did not settle')
    }
    const failRes = await fetch(`${view.baseUrl}/v1/groups/r1/messages`, {
      method: 'POST', headers, body: JSON.stringify({ text: 'Direct fail only', wait: 0 }),
    })
    const failedRun = await poll((await failRes.json()).runId)
    assert.equal(failedRun.status, 'failed', JSON.stringify(failedRun))
    assert.equal(failedRun.error?.code, 'TOOL_DENIED')
    assert.match(String(failedRun.error?.message ?? ''), /explicit sdk relay reason/)

    const retryRes = await fetch(`${view.baseUrl}/v1/groups/r1/messages`, {
      method: 'POST', headers, body: JSON.stringify({ text: 'Direct fail then retry', wait: 0 }),
    })
    const retriedRun = await poll((await retryRes.json()).runId)
    assert.equal(retriedRun.status, 'completed', JSON.stringify(retriedRun))
  }
})

test('a stored run.error carrying host paths is sanitized on the REST and MCP wire end to end', async (t) => {
  // Regression test for the run.error leak: a turn failure whose message
  // carries the corrupt-session recovery guidance (absolute session-log paths
  // inside repair shell commands) lands in the stored run.error and rides
  // inside NORMAL run payloads — past every thrown-error sanitizer. The Run
  // coordinator's public view and the MCP boundary must both scrub it.
  const corruptMessage = 'Session log is corrupt and quarantined read-only; original data was not modified. '
    + 'Quit DS Bot, keep a backup of /Users/<user>/dsh/sessions/abc.jsonl, and run: '
    + 'ds-bot repair-session "/Users/<user>/dsh/sessions/abc.jsonl" "/Users/<user>/dsh/sessions/abc.jsonl.repaired"'
  const h = createHarness(undefined, {
    async onPrompt({ sessionId, emitSessionEvent, nextSeq }) {
      emitSessionEvent(sessionId, {
        type: 'turn/end',
        seq: nextSeq(),
        time: Date.now(),
        data: { turn: 1, reason: { kind: 'error', error: { code: 'session/log_unreadable', message: corruptMessage } } },
      })
    },
  })
  t.after(h.stop)
  await h.rt.load()
  const view = await h.rt.apiEndpoint('api-set', { enabled: true, port: 0 })
  const { token } = await h.rt.apiEndpoint('api-token-create', {
    name: 'Error probe', scopes: ['read', 'message'], targetScope: 'all_public',
  })
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }

  // REST: send with wait so the failure settles inside the response run itself.
  const response = await fetch(`${view.baseUrl}/v1/bots/b1/messages`, {
    method: 'POST', headers, body: JSON.stringify({ text: 'corrupt the log', wait: 5 }),
  })
  assert.equal(response.status, 200)
  const run = await response.json()
  assert.equal(run.status, 'failed', JSON.stringify(run))
  assert.equal(run.error.code, 'session/log_unreadable', 'the domain error code survives on the wire')
  assert.equal(run.error.message, 'Internal server error', 'the unreadable-log guidance is masked wholesale')
  const restWire = JSON.stringify(run)
  assert.ok(!restWire.includes('/Users/'), 'no host filesystem path leaks through REST')
  assert.ok(!restWire.includes('repair-session'), 'no operator shell guidance leaks through REST')

  // The persisted copy reads back scrubbed too.
  const reread = await fetch(`${view.baseUrl}/v1/runs/${run.runId}`, { headers }).then(r => r.json())
  assert.equal(reread.error.message, 'Internal server error')
  assert.ok(!JSON.stringify(reread).includes('/Users/'))

  // MCP over the real gateway: both dsbot_get_run and dsbot_send_to_bot return
  // the same scrubbed error inside their normal tool results.
  const rpc = (id, name, args) => fetch(`${view.baseUrl}/mcp`, {
    method: 'POST', headers,
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
  }).then(r => r.json())
  const got = await rpc(1, 'dsbot_get_run', { runId: run.runId })
  const gotRun = JSON.parse(got.result.content[0].text)
  assert.equal(gotRun.error.code, 'session/log_unreadable')
  assert.equal(gotRun.error.message, 'Internal server error')
  assert.ok(!JSON.stringify(got).includes('/Users/'), 'no host path leaks through dsbot_get_run')
  assert.ok(!JSON.stringify(got).includes('repair-session'), 'no operator shell guidance leaks through dsbot_get_run')

  const sent = await rpc(2, 'dsbot_send_to_bot', { bot: 'Chief', text: 'again', waitSeconds: 5 })
  const sentRun = JSON.parse(sent.result.content[0].text)
  assert.equal(sentRun.status, 'failed')
  assert.equal(sentRun.error.message, 'Internal server error')
  assert.ok(!JSON.stringify(sent).includes('/Users/'), 'no host path leaks through dsbot_send_to_bot')
})

// Parse SSE frames from a ReadableStream until `done(frames)` returns true.
async function readSseFrames(response, done, timeoutMs = 4_000) {
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const frames = []
  let buffer = ''
  const deadline = Date.now() + timeoutMs
  const parseFrame = (raw) => {
    let id = null
    let event = null
    const dataLines = []
    for (const line of raw.split('\n')) {
      if (line.startsWith('id:')) id = line.slice(3).trim()
      else if (line.startsWith('event:')) event = line.slice(6).trim()
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim())
    }
    if (!event && dataLines.length === 0) return null
    const rawData = dataLines.join('\n')
    let data = rawData
    try { data = JSON.parse(rawData) } catch {}
    return { id, event, data, raw }
  }
  while (Date.now() < deadline) {
    const remaining = Math.max(10, deadline - Date.now())
    const chunk = await Promise.race([
      reader.read(),
      new Promise(resolve => setTimeout(() => resolve({ timeout: true }), remaining)),
    ])
    if (chunk.timeout || chunk.done) break
    buffer += decoder.decode(chunk.value, { stream: true })
    let cut
    while ((cut = buffer.indexOf('\n\n')) !== -1) {
      const parsed = parseFrame(buffer.slice(0, cut))
      buffer = buffer.slice(cut + 2)
      if (parsed) frames.push(parsed)
    }
    if (done(frames)) break
  }
  await reader.cancel().catch(() => {})
  return frames
}

test('global SSE live and replay streams sanitize run.error identically to single-run SSE', async (t) => {
  const corruptMessage = 'Session log is corrupt and quarantined read-only; original data was not modified. '
    + 'Quit DS Bot, keep a backup of /Users/<user>/dsh/sessions/abc.jsonl, and run: '
    + 'ds-bot repair-session "/Users/<user>/dsh/sessions/abc.jsonl"'
  const pathTurnMessage = 'Failed while reading /Users/<user>/dsh/sessions/turn.jsonl with Bearer sk-secret123456789'
  let call = 0
  const h = createHarness(undefined, {
    async onPrompt({ sessionId, emitSessionEvent, nextSeq }) {
      call += 1
      const error = call === 1
        ? { code: 'session/log_unreadable', message: corruptMessage }
        : { code: 'bot/turn-failed', message: pathTurnMessage }
      emitSessionEvent(sessionId, {
        type: 'turn/end',
        seq: nextSeq(),
        time: Date.now(),
        data: { turn: 1, reason: { kind: 'error', error } },
      })
    },
  })
  t.after(h.stop)
  await h.rt.load()
  const view = await h.rt.apiEndpoint('api-set', { enabled: true, port: 0 })
  const { token } = await h.rt.apiEndpoint('api-token-create', {
    name: 'Global SSE probe', scopes: ['read', 'message', 'event:ingest'], targetScope: 'all_public',
  })
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }

  // Emit one benign anchor event first so we have a Last-Event-ID before the failures.
  const anchorRes = await fetch(`${view.baseUrl}/v1/events`, {
    method: 'POST', headers, body: JSON.stringify({ target: { kind: 'bot', id: 'b1' }, title: 'anchor', summary: 'start', dryRun: true }),
  })
  assert.ok(anchorRes.ok, `expected 2xx from /v1/events, got ${anchorRes.status}`)

  // Connect live global SSE stream before triggering the two failing runs.
  const liveCtrl = new AbortController()
  const liveRes = await fetch(`${view.baseUrl}/v1/events/stream?botId=b1`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: liveCtrl.signal,
  })
  assert.equal(liveRes.status, 200)
  const livePromise = readSseFrames(liveRes, frames => frames.filter(f => f.event === 'run.failed').length >= 2)

  // Trigger a harmless anchor event on the live stream to obtain an exact event id before the failures.
  await fetch(`${view.baseUrl}/v1/events`, {
    method: 'POST', headers, body: JSON.stringify({ target: { kind: 'bot', id: 'b1' }, title: 'before-fail', summary: 'marker', dryRun: true }),
  })
  const run1 = await fetch(`${view.baseUrl}/v1/bots/b1/messages`, {
    method: 'POST', headers, body: JSON.stringify({ text: 'fail 1', wait: 5 }),
  }).then(r => r.json())
  const run2 = await fetch(`${view.baseUrl}/v1/bots/b1/messages`, {
    method: 'POST', headers, body: JSON.stringify({ text: 'fail 2', wait: 5 }),
  }).then(r => r.json())

  const liveFrames = await livePromise
  liveCtrl.abort()

  const assertSanitizedPair = (frames, label) => {
    const failed = frames.filter(f => f.event === 'run.failed')
    assert.equal(failed.length, 2, `${label}: expected 2 run.failed frames, got ${JSON.stringify(frames)}`)
    const first = failed.find(f => f.data?.runId === run1.runId)
    const second = failed.find(f => f.data?.runId === run2.runId)
    assert.ok(first && second, `${label}: both runs present`)
    assert.equal(first.data.error.code, 'session/log_unreadable', `${label}: code preserved`)
    assert.equal(first.data.error.message, 'Internal server error', `${label}: corrupt-log guidance masked`)
    assert.ok(!first.raw.includes('/Users/'), `${label}: no host path in run 1`)
    assert.ok(!first.raw.includes('repair-session'), `${label}: no repair command in run 1`)

    assert.equal(second.data.error.code, 'bot/turn-failed', `${label}: turn-failed code preserved`)
    assert.match(second.data.error.message, /^Failed while reading /, `${label}: safe prose kept`)
    assert.ok(!second.raw.includes('/Users/'), `${label}: no host path in run 2`)
    assert.ok(!second.raw.includes('sk-secret123456789'), `${label}: no credential in run 2`)
  }

  assertSanitizedPair(liveFrames, 'global SSE live')

  // Replay via Last-Event-ID from the marker event right before the two failures.
  const marker = liveFrames.find(f => f.event === 'external.event')
  assert.ok(marker?.id, `marker event id present: ${JSON.stringify(liveFrames)}`)
  const replayCtrl = new AbortController()
  const replayRes = await fetch(`${view.baseUrl}/v1/events/stream?botId=b1`, {
    headers: { Authorization: `Bearer ${token}`, 'Last-Event-ID': marker.id },
    signal: replayCtrl.signal,
  })
  assert.equal(replayRes.status, 200)
  const replayFrames = await readSseFrames(replayRes, frames => frames.filter(f => f.event === 'run.failed').length >= 2)
  replayCtrl.abort()
  assertSanitizedPair(replayFrames, 'global SSE replay')

  // Single-run SSE replay matches the exact same sanitized payload.
  const singleCtrl = new AbortController()
  const singleRes = await fetch(`${view.baseUrl}/v1/runs/${run1.runId}/events`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: singleCtrl.signal,
  })
  assert.equal(singleRes.status, 200)
  const singleFrames = await readSseFrames(singleRes, frames => frames.some(f => f.event === 'run.failed'))
  singleCtrl.abort()
  const singleFailed = singleFrames.find(f => f.event === 'run.failed')
  assert.deepEqual(singleFailed?.data?.error, { code: 'session/log_unreadable', message: 'Internal server error' })
})

test('REST 503 bot/read-only and non-500 errors strip host paths, hostnames, and PIDs while keeping local store diagnostics', async (t) => {
  const { sendError } = await import('../src/host/api/routes.js')
  const h = createHarness()
  t.after(h.stop)
  await h.rt.load()
  const view = await h.rt.apiEndpoint('api-set', { enabled: true, port: 0 })
  const { token } = await h.rt.apiEndpoint('api-token-create', {
    name: 'ReadOnly probe', scopes: ['read', 'message', 'team:manage'], targetScope: 'all_public', confirmHighRisk: true,
  })
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }

  // 1) Simulate real store.js read-only diagnostic messages (both lock-holder
  // and stuck-state shapes) on the live gateway: REST (503) and MCP must return
  // the fixed public message without leaking host data path, hostname, or PID.
  const lockMsg = 'The Bot team in /Users/<user>/Agent/dsbot is open in another dsh (Web or Desktop, pid 42424 on Secret-MacBook.local). This window shows the team but cannot change it; close the other one and reload.'
  const stuckMsg = 'The Bot team file /Users/<user>/Agent/dsbot/state.json could not be read (EACCES). DS Bot does not change it; fix or move the file and reload.'
  const realReadOnly = h.rt.readOnly
  try {
    for (const diagnostic of [lockMsg, stuckMsg]) {
      h.rt.readOnly = () => diagnostic
      // Local desktop UI / store.js diagnostic stays intact on rt.readOnly().
      assert.equal(h.rt.readOnly(), diagnostic)

      const restRes = await fetch(`${view.baseUrl}/v1/bots`, {
        method: 'POST', headers, body: JSON.stringify({ name: 'NewBot' }),
      })
      assert.equal(restRes.status, 503)
      const restBody = await restRes.json()
      assert.equal(restBody.error.code, 'bot/read-only')
      assert.equal(restBody.error.message, 'Host is read-only')
      const restWire = JSON.stringify(restBody)
      assert.ok(!restWire.includes('/Users/'), 'REST 503 leaks no host path')
      assert.ok(!restWire.includes('Secret-MacBook.local'), 'REST 503 leaks no hostname')
      assert.ok(!restWire.includes('42424'), 'REST 503 leaks no PID')
      assert.ok(!restWire.includes('EACCES'), 'REST 503 leaks no OS error')

      const runRes = await fetch(`${view.baseUrl}/v1/bots/b1/messages`, {
        method: 'POST', headers, body: JSON.stringify({ text: 'hi' }),
      })
      assert.equal(runRes.status, 503)
      const runBody = await runRes.json()
      assert.equal(runBody.error.code, 'bot/read-only')
      assert.equal(runBody.error.message, 'Host is read-only')
      assert.ok(!JSON.stringify(runBody).includes('/Users/'))

      const mcpRes = await fetch(`${view.baseUrl}/mcp`, {
        method: 'POST', headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'dsbot_send_to_bot', arguments: { bot: 'Chief', text: 'hi' } } }),
      }).then(r => r.json())
      const mcpErr = JSON.parse(mcpRes.result.content[0].text).error
      assert.equal(mcpErr.code, 'bot/read-only')
      assert.equal(mcpErr.message, 'Host is read-only')
      assert.ok(!JSON.stringify(mcpRes).includes('/Users/'))
      assert.ok(!JSON.stringify(mcpRes).includes('Secret-MacBook.local'))
      assert.ok(!JSON.stringify(mcpRes).includes('42424'))
    }
  } finally {
    h.rt.readOnly = realReadOnly
  }

  // 2) Direct sendError check for non-500 errors thrown from deeper host layers
  // (e.g. store/session/turn layers): paths, credentials, lock PID/hostname,
  // and corrupt-session operator guidance must all be sanitized on the wire.
  const capture = (error) => {
    let status
    let body
    const res = {
      writableEnded: false,
      destroyed: false,
      writeHead(code) { status = code },
      end(payload) { body = JSON.parse(payload); this.writableEnded = true },
    }
    sendError(res, error)
    return { status, body }
  }

  const roDirect = capture(Object.assign(new Error(lockMsg), { code: 'bot/read-only' }))
  assert.equal(roDirect.status, 503)
  assert.equal(roDirect.body.error.code, 'bot/read-only')
  assert.equal(roDirect.body.error.message, 'Host is read-only')
  assert.ok(!JSON.stringify(roDirect.body).includes('/Users/'))
  assert.ok(!JSON.stringify(roDirect.body).includes('Secret-MacBook.local'))
  assert.ok(!JSON.stringify(roDirect.body).includes('42424'))

  const non500Path = capture(Object.assign(
    new Error('Cannot load /Users/<user>/private/state.json with Bearer sk-secret123456789'),
    { status: 400, code: 'bot/invalid' },
  ))
  assert.equal(non500Path.status, 400)
  assert.equal(non500Path.body.error.code, 'bot/invalid')
  assert.match(non500Path.body.error.message, /^Cannot load /)
  assert.ok(!JSON.stringify(non500Path.body).includes('/Users/'), '400 error strips host path')
  assert.ok(!JSON.stringify(non500Path.body).includes('sk-secret123456789'), '400 error strips credentials')

  const non500Corrupt = capture(Object.assign(
    new Error('Quit DS Bot, keep a backup of /Users/<user>/dsh/sessions/abc.jsonl, and run: ds-bot repair-session "/Users/<user>/dsh/sessions/abc.jsonl"'),
    { status: 503, code: 'session/log_unreadable' },
  ))
  assert.equal(non500Corrupt.status, 503)
  assert.equal(non500Corrupt.body.error.code, 'session/log_unreadable')
  assert.equal(non500Corrupt.body.error.message, 'Internal server error')
  assert.ok(!JSON.stringify(non500Corrupt.body).includes('/Users/'))
  assert.ok(!JSON.stringify(non500Corrupt.body).includes('repair-session'))
})
