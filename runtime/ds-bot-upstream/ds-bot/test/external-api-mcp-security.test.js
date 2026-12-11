import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { createMcpHandler } from '../src/host/api/mcp.js'

// Error sanitization on the MCP surface: domain errors thrown by httpError()
// keep their safe code and message so clients can act on them, while unexpected
// internal failures (Node OS errors like ENOENT/EACCES or raw Errors carrying
// host filesystem paths) must surface as a generic 'api/internal-error' —
// never leaking host internals through tool results or resource reads, exactly
// as the REST gateway's sendError already does for 500s.

const PRINCIPAL = {
  keyId: 'test',
  hasScope: () => true,
  isCurrent: () => true,
  currentError: () => null,
  assertBotAccess: () => ({ ok: true, bot: { id: 'b1' } }),
  assertRoomAccess: () => ({ ok: true, room: { id: 'r1' } }),
}

function domainError(status, code, message) {
  return Object.assign(new Error(message), { status, code })
}

// Drives handleMcp over a real node:http wire so JSON-RPC answers are asserted
// exactly as a client receives them.
async function withMcpServer(service, run) {
  const { handleMcp } = createMcpHandler({ auth: undefined, service })
  const server = createServer((req, res) => {
    void handleMcp(req, res, new URL(req.url, 'http://127.0.0.1'), PRINCIPAL, {}).catch(() => {
      if (!res.headersSent) res.writeHead(500)
      res.end()
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${server.address().port}`
  try {
    await run(url)
  } finally {
    server.closeAllConnections?.()
    server.close()
  }
}

async function rpc(url, method, params) {
  const res = await fetch(`${url}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  assert.equal(res.status, 200)
  return res.json()
}

test('MCP tools/call hides internal error codes and filesystem paths behind api/internal-error', async () => {
  const service = {
    listGroups: () => ({ groups: [] }),
    listBots() {
      throw Object.assign(new Error("ENOENT: no such file or directory, open '/var/lib/ds-bot/private/state.json'"), { code: 'ENOENT' })
    },
  }
  await withMcpServer(service, async (url) => {
    const answer = await rpc(url, 'tools/call', { name: 'dsbot_list_bots', arguments: {} })
    assert.equal(answer.result.isError, true)
    const payload = JSON.parse(answer.result.content[0].text)
    assert.equal(payload.error.code, 'api/internal-error')
    assert.equal(payload.error.message, 'Internal server error')
    assert.ok(!JSON.stringify(answer).includes('/var/lib'), 'no host filesystem path leaks')
    assert.ok(!JSON.stringify(answer).includes('ENOENT'), 'no raw Node error code leaks')
  })
})

test('MCP tools/call hides raw Error messages even without an error code', async () => {
  const service = {
    listGroups: () => ({ groups: [] }),
    listBots() {
      throw new Error('EACCES: permission denied, scandir /private/etc/secrets')
    },
  }
  await withMcpServer(service, async (url) => {
    const answer = await rpc(url, 'tools/call', { name: 'dsbot_list_bots', arguments: {} })
    const payload = JSON.parse(answer.result.content[0].text)
    assert.equal(payload.error.code, 'api/internal-error')
    assert.equal(payload.error.message, 'Internal server error')
    assert.ok(!JSON.stringify(answer).includes('/private/etc/secrets'))
  })
})

test('MCP tools/call keeps intentional domain error codes and messages', async () => {
  const service = {
    listGroups: () => ({ groups: [] }),
    getRun() {
      throw domainError(404, 'run/not-found', 'Run not found')
    },
    cancelRun() {
      // A slash-shaped code without an explicit status is still a domain error.
      throw Object.assign(new Error('Token authorization changed'), { code: 'api/token-changed' })
    },
    respondRun() {
      throw domainError(403, 'api/scope-required', 'Approving requires the approval scope')
    },
  }
  await withMcpServer(service, async (url) => {
    const missing = await rpc(url, 'tools/call', { name: 'dsbot_get_run', arguments: { runId: 'run_x' } })
    assert.equal(JSON.parse(missing.result.content[0].text).error.code, 'run/not-found')
    assert.equal(JSON.parse(missing.result.content[0].text).error.message, 'Run not found')

    const changed = await rpc(url, 'tools/call', { name: 'dsbot_cancel_run', arguments: { runId: 'run_x' } })
    assert.equal(JSON.parse(changed.result.content[0].text).error.code, 'api/token-changed')
    assert.equal(JSON.parse(changed.result.content[0].text).error.message, 'Token authorization changed')

    const scoped = await rpc(url, 'tools/call', { name: 'dsbot_respond_run', arguments: { runId: 'run_x', actionId: 'a' } })
    assert.equal(JSON.parse(scoped.result.content[0].text).error.code, 'api/scope-required')
  })
})

test('MCP resources/read hides internal errors but keeps domain resource errors', async () => {
  const service = {
    listBots: () => ({ bots: [{ id: 'b1', name: 'Chief' }] }),
    listGroups: () => ({ groups: [] }),
    readMemory() {
      throw Object.assign(new Error("ENOENT: no such file or directory, open '/var/lib/ds-bot/memory/b1.md'"), { code: 'ENOENT' })
    },
  }
  await withMcpServer(service, async (url) => {
    // Unknown resource URIs are domain errors and keep their exact shape.
    const unknown = await rpc(url, 'resources/read', { uri: 'dsbot://nope' })
    assert.equal(unknown.error.code, -32002)
    assert.equal(unknown.error.message, 'Unknown resource URI: dsbot://nope')
    assert.equal(unknown.error.data.code, 'mcp/resource-not-found')

    // An internal failure reading memory must not leak the host path or ENOENT.
    const internal = await rpc(url, 'resources/read', { uri: 'dsbot://bots/b1/memory' })
    assert.equal(internal.error.code, -32002)
    assert.equal(internal.error.message, 'Internal server error')
    assert.equal(internal.error.data.code, 'api/internal-error')
    assert.ok(!JSON.stringify(internal).includes('/var/lib'))
    assert.ok(!JSON.stringify(internal).includes('ENOENT'))
  })
})

test('MCP resources/read keeps domain scope errors verbatim', async () => {
  const service = {
    listBots: () => ({ bots: [] }),
    listGroups: () => ({ groups: [] }),
    readMemory() {
      throw domainError(403, 'api/scope-required', 'Memory access requires a newly authorized token')
    },
  }
  await withMcpServer(service, async (url) => {
    const answer = await rpc(url, 'resources/read', { uri: 'dsbot://bots/b1/memory' })
    assert.equal(answer.error.message, 'Memory access requires a newly authorized token')
    assert.equal(answer.error.data.code, 'api/scope-required')
  })
})

test('MCP resources/list sanitizes internal failures instead of leaking them', async () => {
  // listResources reads bot and group storage: an unexpected ENOENT or raw
  // Error there must not ride the JSON-RPC error back to the client — the
  // exact same sanitization resources/read and tools/call already apply.
  const service = {
    listBots() {
      throw Object.assign(new Error("ENOENT: no such file or directory, open '/var/lib/ds-bot/private/bots.json'"), { code: 'ENOENT' })
    },
    listGroups: () => ({ groups: [] }),
  }
  await withMcpServer(service, async (url) => {
    const answer = await rpc(url, 'resources/list')
    assert.equal(answer.error.code, -32002)
    assert.equal(answer.error.message, 'Internal server error')
    assert.equal(answer.error.data.code, 'api/internal-error')
    assert.ok(!JSON.stringify(answer).includes('/var/lib'), 'no host filesystem path leaks')
    assert.ok(!JSON.stringify(answer).includes('ENOENT'), 'no raw Node error code leaks')
  })
})

test('MCP resources/list keeps working when storage is healthy', async () => {
  const service = {
    listBots: () => ({ bots: [{ id: 'b1', name: 'Chief' }] }),
    listGroups: () => ({ groups: [{ id: 'g1', name: 'War room' }] }),
  }
  await withMcpServer(service, async (url) => {
    const answer = await rpc(url, 'resources/list')
    assert.equal(answer.error, undefined)
    const uris = answer.result.resources.map(resource => resource.uri)
    assert.ok(uris.includes('dsbot://team/bots'))
    assert.ok(uris.includes('dsbot://team/groups'))
    assert.ok(uris.includes('dsbot://bots/b1/memory'))
    assert.ok(uris.includes('dsbot://groups/g1/memory'))
  })
})

test('MCP error sanitization masks raw errors carrying a 500 or non-HTTP status', async () => {
  // A bare integer status must not promote a raw Error past the gate: neither
  // a 500 (the response already says the server failed; the raw message and
  // slashless code add nothing but leak surface) nor a non-HTTP number like a
  // process exit code. Slash-shaped domain codes keep passing as before,
  // including the 502/503 family.
  const service = {
    listGroups: () => ({ groups: [] }),
    listBots: () => ({ bots: [] }),
    getRun() {
      throw Object.assign(new Error('ENOENT: open /var/lib/ds-bot/runs/state.json'), { code: 'ENOENT', status: 500 })
    },
    cancelRun() {
      throw Object.assign(new Error('killed by signal SIGTERM, exit 1'), { code: 1, status: 1 })
    },
    respondRun() {
      throw Object.assign(new Error('Host is read-only'), { code: 'bot/read-only', status: 503 })
    },
    readBotHistory() {
      throw Object.assign(new Error('Bot not found'), { code: 'bot/not-found', status: 404 })
    },
  }
  await withMcpServer(service, async (url) => {
    const fiveHundred = await rpc(url, 'tools/call', { name: 'dsbot_get_run', arguments: { runId: 'run_x' } })
    const fiveHundredPayload = JSON.parse(fiveHundred.result.content[0].text)
    assert.equal(fiveHundredPayload.error.code, 'api/internal-error', 'a raw 500-status error is masked')
    assert.equal(fiveHundredPayload.error.message, 'Internal server error')
    assert.ok(!JSON.stringify(fiveHundred).includes('/var/lib'))

    const exitCode = await rpc(url, 'tools/call', { name: 'dsbot_cancel_run', arguments: { runId: 'run_x' } })
    const exitPayload = JSON.parse(exitCode.result.content[0].text)
    assert.equal(exitPayload.error.code, 'api/internal-error', 'a non-HTTP status is masked')
    assert.ok(!JSON.stringify(exitCode).includes('SIGTERM'))

    const domain503 = await rpc(url, 'tools/call', { name: 'dsbot_respond_run', arguments: { runId: 'run_x', actionId: 'a' } })
    const domainPayload = JSON.parse(domain503.result.content[0].text)
    assert.equal(domainPayload.error.code, 'bot/read-only', 'slash-shaped 503 domain errors keep passing')
    assert.equal(domainPayload.error.message, 'Host is read-only')

    const clientError = await rpc(url, 'tools/call', { name: 'dsbot_read_history', arguments: { kind: 'bot', id: 'b1' } })
    const clientPayload = JSON.parse(clientError.result.content[0].text)
    assert.equal(clientPayload.error.code, 'bot/not-found', '4xx errors keep passing even without a slash in the code')
  })
})

test('MCP tools/call masks thrown session/log_unreadable domain errors instead of leaking host paths', async () => {
  // The corrupt-session guard throws a slash-shaped domain error whose message
  // carries operator-facing recovery guidance: the decorated form embeds the
  // absolute session-log path inside repair shell commands. Even though its
  // code passes the domain gate, the message must never reach an MCP client.
  const corruptMessage = 'Persisted session log for sess_abc exists on disk but could not be read/indexed\n'
    + 'Session log is corrupt and quarantined read-only; original data was not modified. '
    + 'Quit DS Bot, keep a backup of /Users/<user>/dsh/sessions/abc.jsonl, and run: '
    + 'ds-bot repair-session "/Users/<user>/dsh/sessions/abc.jsonl" "/Users/<user>/dsh/sessions/abc.jsonl.repaired"'
  const service = {
    listGroups: () => ({ groups: [] }),
    listBots: () => ({ bots: [] }),
    getRun() {
      throw Object.assign(new Error(corruptMessage), { code: 'session/log_unreadable' })
    },
    readBotHistory() {
      // A domain error whose message merely embeds a host path keeps its safe
      // prose, with only the path itself scrubbed.
      throw Object.assign(new Error('Restart verification failed while reading /Users/<user>/dsh/sessions/abc.jsonl on disk'), { code: 'api/needs-verification', status: 503 })
    },
  }
  await withMcpServer(service, async (url) => {
    const answer = await rpc(url, 'tools/call', { name: 'dsbot_get_run', arguments: { runId: 'run_x' } })
    const payload = JSON.parse(answer.result.content[0].text)
    assert.equal(payload.error.code, 'session/log_unreadable', 'the domain code stays actable')
    assert.equal(payload.error.message, 'Internal server error', 'the path-carrying guidance is masked wholesale')
    const wire = JSON.stringify(answer)
    assert.ok(!wire.includes('/Users/'), 'no host filesystem path leaks')
    assert.ok(!wire.includes('repair-session'), 'no operator shell guidance leaks')
    assert.ok(!wire.includes('sess_abc'), 'no internal session id leaks')

    const scrubbed = await rpc(url, 'tools/call', { name: 'dsbot_read_history', arguments: { kind: 'bot', id: 'b1' } })
    const scrubbedPayload = JSON.parse(scrubbed.result.content[0].text)
    assert.equal(scrubbedPayload.error.code, 'api/needs-verification')
    assert.match(scrubbedPayload.error.message, /^Restart verification failed while reading /)
    assert.ok(!JSON.stringify(scrubbed).includes('/Users/'), 'paths are scrubbed inside kept domain messages')
  })
})

test('MCP tool results sanitize a path-carrying run.error in dsbot_get_run and dsbot_send_to_group', async () => {
  // run.error rides inside NORMAL tool results — past publicError entirely.
  // Restart reconciliation and turn failures can persist operator-facing
  // messages into the stored error (the corrupt-session guidance embeds the
  // absolute session-log path in repair commands), so the MCP boundary scrubs
  // every error it serializes even when the service returns it raw.
  const corruptMessage = 'Session log is corrupt and quarantined read-only; original data was not modified. '
    + 'Quit DS Bot, keep a backup of /Users/<user>/dsh/sessions/abc.jsonl, and run: '
    + 'ds-bot repair-session "/Users/<user>/dsh/sessions/abc.jsonl"'
  const failedRun = {
    runId: 'run_dead',
    target: { kind: 'group', id: 'r1', name: 'War room' },
    mode: 'chat',
    status: 'failed',
    output: { text: '', truncated: false, fullFileRef: null, messages: [], deliverables: [] },
    pendingAction: null,
    usage: { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, calls: 0 },
    error: { code: 'session/log_unreadable', message: corruptMessage },
  }
  const service = {
    listBots: () => ({ bots: [] }),
    listGroups: () => ({ groups: [{ id: 'r1', name: 'War room' }] }),
    getRun: () => failedRun,
    sendToGroup: async () => ({ run: { ...failedRun, error: { code: 'bot/turn-failed', message: corruptMessage } }, replayed: false }),
  }
  await withMcpServer(service, async (url) => {
    const got = await rpc(url, 'tools/call', { name: 'dsbot_get_run', arguments: { runId: 'run_dead' } })
    assert.equal(got.result.isError, undefined, 'a stored failure is a normal tool result, not a thrown error')
    const run = JSON.parse(got.result.content[0].text)
    assert.equal(run.error.code, 'session/log_unreadable', 'the stored error code survives')
    assert.equal(run.error.message, 'Internal server error', 'the unreadable-log guidance is masked')
    assert.ok(!JSON.stringify(got).includes('/Users/'), 'no host path leaks through dsbot_get_run')

    const sent = await rpc(url, 'tools/call', { name: 'dsbot_send_to_group', arguments: { group: 'r1', text: 'go' } })
    const sentRun = JSON.parse(sent.result.content[0].text)
    assert.equal(sentRun.error.code, 'bot/turn-failed', 'the turn failure code survives')
    assert.ok(!JSON.stringify(sent).includes('/Users/'), 'no host path leaks through dsbot_send_to_group')
    assert.match(sentRun.error.message, /^Session log is corrupt/, 'safe prose is kept, only the path is scrubbed')
  })
})

test('the external HTTP gateway sanitizes unexpected exceptions into a generic 500 end to end', async t => {
  // Not a direct handleMcp drive: a real node:http server through the full
  // onRequest pipeline — rt.refresh(), auth, dispatch — so an unexpected
  // internal exception is proven to leave the process as the generic
  // 'Internal server error' with stripped details, whatever layer threw it.
  const { createRuntime } = await import('../index.js')
  const { fakeContext } = await import('./fake-ctx.js')
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const home = mkdtempSync(join(tmpdir(), 'dsb-mcp500-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['b1'],
    bots: { b1: { id: 'b1', name: 'Chief', createdAt: 1 } },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    revision: 1,
  }))
  const ctx = fakeContext()
  ctx.workspaceRegistry = { get: () => undefined, list: () => [] }
  ctx.sessions = { flush: async () => {}, rename: async () => {} }
  ctx.sessionController = {
    resolveAgent: async sid => ({ agent: { id: sid, session: { id: sid, header: { cwd: home }, snapshotEvents: () => [] }, followup() {}, cancel() {} } }),
    page: async () => ({ records: [], hasMore: false }),
    prompt: async () => {},
  }
  const rt = createRuntime(ctx, { home })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  const view = await rt.apiEndpoint('api-set', { enabled: true, port: 0 })
  const { token } = await rt.apiEndpoint('api-token-create', { name: 'Probe', scopes: ['read', 'message'], targetScope: 'all_public' })
  const post = (path, body) => fetch(`${view.baseUrl}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })

  const assertSanitized500 = async (response, surface) => {
    assert.equal(response.status, 500, `${surface}: unexpected exceptions surface as a bare 500`)
    const body = await response.json()
    assert.equal(body.error.code, 'api/internal-error', `${surface}: raw errors name no internal code`)
    assert.equal(body.error.message, 'Internal server error', `${surface}: the message is generic`)
    assert.deepEqual(body.error.details, {}, `${surface}: details are stripped`)
    assert.ok(!JSON.stringify(body).includes('/private/etc'), `${surface}: no host path leaks`)
    assert.ok(!JSON.stringify(body).includes('ENOENT'), `${surface}: no Node error internals leak`)
  }

  // 1) rt.refresh() blowing up before auth must never leak its internals.
  const realRefresh = rt.refresh
  rt.refresh = async () => {
    throw Object.assign(new Error("ENOENT: no such file or directory, open '/private/etc/secrets/state.json'"), { code: 'ENOENT' })
  }
  try {
    await assertSanitized500(await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'dsbot_list_bots', arguments: {} } }), 'rt.refresh through /mcp')
    await assertSanitized500(await post('/v1/bots/b1/messages', { text: 'hi' }), 'rt.refresh through /v1')
  } finally {
    rt.refresh = realRefresh
  }

  // 2) A crash inside REST/MCP dispatch itself (here: the roster lookup every
  // bot summary depends on) reaches the same generic 500 on the wire.
  const realChatOf = rt.chatOf
  rt.chatOf = () => {
    throw Object.assign(new Error("ENOENT: no such file or directory, open '/private/etc/secrets/chats.json'"), { code: 'ENOENT' })
  }
  try {
    const response = await fetch(`${view.baseUrl}/v1/bots`, { headers: { Authorization: `Bearer ${token}` } })
    await assertSanitized500(response, 'dispatch through /v1/bots')
  } finally {
    rt.chatOf = realChatOf
  }
})
