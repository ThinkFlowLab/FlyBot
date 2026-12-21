// A fake Codex app-server for tests: `codex app-server --listen stdio://`
// dialect, newline JSON-RPC. The turn's first text picks the behavior:
//   "ask"      -> an approval request the client must answer
//   "elicit <server> <kind>" -> an MCP tool-call approval (mcpServer/elicitation/request)
//                 from <server>, with _meta.codex_approval_kind <kind>; the answer
//                 comes back as the agentMessage, as JSON
//   "late-elicit <server> <kind>" -> the same request, sent before the turn completes:
//                 the answer then arrives after the turn already ended
//   "late-ask" -> an approval request whose answer likewise arrives after the turn ended
//   "hold-ask" -> an approval request that keeps its turn alive, so the answer steers it
//   otherwise  -> an activity item, an agentMessage, thread/tokenUsage/updated,
//                 turn/completed
// thread/compact/start condenses in a turn of its own. Usage and compaction take the
// shapes Codex 0.166 sends (test/fixtures/recorded/codex-app-server-0.166.json).
// `--exit-after-turn` exits once a turn completes, and `--text-only` sends no
// activity items first: a test can then tell whether the one text event reached
// the client. `--record <file>` appends the params of thread/start and thread/resume,
// so a test can check the shape the client sent without a model call.
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync } from 'node:fs'
import { JsonRpcPeer, wireProcess } from '../../src/host/local-agents/jsonrpc.js'
const exitAfterTurn = process.argv.includes('--exit-after-turn')
const textOnly = process.argv.includes('--text-only')
const holdCompact = process.argv.includes('--hold-compact')
const failResume = process.argv.includes('--fail-resume')
const failStart = process.argv.includes('--fail-start')
const cacheMcpTools = process.argv.includes('--cache-mcp-tools')
const folderHandoff = process.argv.includes('--folder-handoff')
const recordAt = process.argv.indexOf('--record')
const recordPath = recordAt === -1 ? undefined : process.argv[recordAt + 1]
const threadStartGateAt = process.argv.indexOf('--thread-start-gate')
const threadStartGate = threadStartGateAt === -1 ? undefined : process.argv[threadStartGateAt + 1]
const turnErrorAt = process.argv.indexOf('--turn-error')
const turnError = turnErrorAt === -1 ? undefined : JSON.parse(process.argv[turnErrorAt + 1])
const record = (method, params) => {
  if (recordPath !== undefined) appendFileSync(recordPath, `${JSON.stringify({ method, params })}\n`)
}
// The fields Codex 0.166's app-server takes on thread/start and thread/resume
// (from `codex app-server generate-json-schema`). The real server drops any
// other field without a word, so the fake refuses it instead.
const THREAD_START = ['approvalPolicy', 'approvalsReviewer', 'baseInstructions', 'config', 'cwd', 'developerInstructions', 'ephemeral', 'model', 'modelProvider', 'personality', 'sandbox', 'serviceName', 'serviceTier', 'sessionStartSource', 'threadSource']
const THREAD_RESUME = ['approvalPolicy', 'approvalsReviewer', 'baseInstructions', 'config', 'cwd', 'developerInstructions', 'excludeTurns', 'model', 'modelProvider', 'personality', 'sandbox', 'serviceTier', 'threadId']
const unknownField = (params, known) => {
  const extra = Object.keys(params ?? {}).filter(key => !known.includes(key))
  return extra.length === 0 ? undefined : `unknown field ${extra.join(', ')}`
}
const threads = new Map()
let nextId = 0
const requests = new Map()

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`)
const reply = (id, result) => send({ jsonrpc: '2.0', id, result })
const replyError = (id, message) => send({ jsonrpc: '2.0', id, error: { code: -32602, message } })
const fail = (id, message) => send({ jsonrpc: '2.0', id, error: { code: -32601, message } })
const notice = (method, params) => send({ jsonrpc: '2.0', method, params })
const ask = (method, params) => new Promise((resolve) => {
  const id = `srv-${++nextId}`
  requests.set(id, resolve)
  send({ jsonrpc: '2.0', id, method, params })
})

// The shape Codex sends before an MCP tool call when approval_policy is on-request.
async function elicitTurn(thread, turnId, text) {
  const [, serverName, kind] = text.match(/elicit (\S+) (\S+)/)
  const answer = await ask('mcpServer/elicitation/request', {
    threadId: thread.id, turnId, serverName, mode: 'form',
    message: 'Allow the dsbot MCP server to run tool "list_bots"?',
    requestedSchema: { type: 'object', properties: {} },
    _meta: { codex_approval_kind: kind, tool_name: 'list_bots' },
  })
  const shown = answer.error !== undefined ? { error: answer.error.code } : answer.result
  notice('item/completed', { threadId: thread.id, turnId, item: { id: 'i1', type: 'agentMessage', text: JSON.stringify(shown) } })
  thread.turn = undefined
  notice('turn/completed', { threadId: thread.id, turn: { id: turnId, status: 'completed' } })
}

const mcpPeers = new Map()
process.stdin.on('end', () => {
  for (const child of mcpPeers.values()) child.stdin.end()
})

async function mcpRpc(server, id, method, params = {}) {
  if (server.command !== undefined) {
    let child = mcpPeers.get(server)
    if (child === undefined) {
      child = spawn(server.command, server.args, { env: { ...process.env, ...server.env }, stdio: ['pipe', 'pipe', 'inherit'] })
      const peer = child.peer = new JsonRpcPeer(message => child.stdin.write(`${JSON.stringify(message)}\n`))
      wireProcess(child, peer)
      child.on('error', error => peer.close(error))
      child.on('exit', () => peer.close())
      mcpPeers.set(server, child)
    }
    if (id === undefined) { child.peer.notify(method, params); return undefined }
    return { result: await child.peer.request(method, params, { timeout: 5_000 }) }
  }
  const response = await fetch(server.url, {
    method: 'POST',
    headers: { ...server.http_headers, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    signal: AbortSignal.timeout(5_000),
  })
  if (!response.ok) throw new Error(`MCP HTTP ${response.status}`)
  if (id === undefined) return undefined
  if (!response.headers.get('content-type')?.includes('text/event-stream')) return response.json()
  const raw = await response.text()
  const lines = raw.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)))
  return lines.find(item => item.id === id)
}

async function fetchMcpToolsOnce(params) {
  const server = params?.config?.mcp_servers?.dsbot
  if (server === undefined) return []
  await mcpRpc(server, 1, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'fake-codex', version: '1' } })
  await mcpRpc(server, undefined, 'notifications/initialized')
  const listed = await mcpRpc(server, 2, 'tools/list')
  return (listed.result?.tools ?? []).map(tool => tool.name)
}

async function callMcpTool(params, name, args = {}) {
  const server = params?.config?.mcp_servers?.dsbot
  const replyMsg = await mcpRpc(server, 3, 'tools/call', { name, arguments: args })
  return replyMsg?.result?.content?.map(block => block.text ?? '').join('') ?? ''
}

function runTurn(thread, turnId, text, effort, images = []) {
  if (turnError !== undefined) {
    thread.turn = undefined
    notice('turn/completed', { threadId: thread.id, turn: { id: turnId, status: 'failed', error: turnError } })
    return
  }
  if (folderHandoff) {
    const finish = (text) => {
      if (thread.turn !== turnId) return
      notice('item/completed', { threadId: thread.id, turnId, item: { id: 'handoff', type: 'agentMessage', text } })
      thread.turn = undefined
      notice('turn/completed', { threadId: thread.id, turn: { id: turnId, status: 'completed' } })
    }
    if (text.startsWith('You are now writing a handoff note to yourself.')) {
      finish([...text.matchAll(/^## (.+)$/gm)].map(([, name]) => `## ${name}\n- Work continues in the new folder.`).join('\n\n'))
      return
    }
    const folder = text.match(/move-work-dir ([^\r\n]+)/)?.[1]
    const server = thread?.params?.config?.mcp_servers?.dsbot
    if (folder !== undefined && server !== undefined) {
      void callMcpTool(thread.params, 'update_bot', { work_dir: folder }).catch(error => finish(error.message))
      return
    }
  }
  if (text.includes('cached-team-tools')) {
    const finish = out => {
      notice('item/completed', { threadId: thread.id, turnId, item: { id: 'i1', type: 'agentMessage', text: out } })
      thread.turn = undefined
      notice('turn/completed', { threadId: thread.id, turn: { id: turnId, status: 'completed' } })
    }
    void Promise.resolve(thread.cachedTools ?? []).then(
      names => finish(names.join(', ')),
      () => finish('MCP transport error'),
    )
    return
  }
  const callMatch = text.match(/call-team-tool (\S+)/)
  if (callMatch !== null) {
    const toolName = callMatch[1]
    const finish = out => {
      notice('item/completed', { threadId: thread.id, turnId, item: { id: 'i1', type: 'agentMessage', text: out } })
      thread.turn = undefined
      notice('turn/completed', { threadId: thread.id, turn: { id: turnId, status: 'completed' } })
    }
    void Promise.resolve(thread.cachedTools ?? []).then(async (names) => {
      const result = await callMcpTool(thread.params, toolName, {})
      finish(`called:${toolName}:${result}; tools:${names.join(', ')}`)
    }).catch(() => finish('MCP transport error'))
    return
  }
  if (text.includes('list-team-tools')) {
    const finish = text => {
      notice('item/completed', { threadId: thread.id, turnId, item: { id: 'i1', type: 'agentMessage', text } })
      thread.turn = undefined
      notice('turn/completed', { threadId: thread.id, turn: { id: turnId, status: 'completed' } })
    }
    const server = thread.params.config.mcp_servers.dsbot
    void mcpRpc(server, 1, 'tools/list').then(
      result => finish(result.result?.tools.map(tool => tool.name).join(', ') ?? 'MCP error'),
      () => finish('MCP transport error'),
    )
    return
  }
  if (/elicit \S+ \S+/.test(text)) return void elicitTurn(thread, turnId, text)
  // An approval request whose turn stays alive: an answer has to steer this turn.
  if (text.includes('late-double')) {
    for (let i = 0; i < 2; i++) void ask('item/commandExecution/requestApproval', { threadId: thread.id, turnId, reason: `Action ${i}`, availableDecisions: ['accept', 'decline'] })
    thread.turn = undefined
    notice('turn/completed', { threadId: thread.id, turn: { id: turnId, status: 'completed' } })
    return
  }
  // A grant other than plain accept, listed ahead of the refusal.
  if (text.includes('amend-ask')) {
    void ask('item/commandExecution/requestApproval', { threadId: thread.id, turnId, reason: 'amend approval', availableDecisions: ['acceptWithExecpolicyAmendment', 'accept', 'cancel'] }).then((answer) => {
      notice('item/completed', { threadId: thread.id, turnId, item: { id: 'i1', type: 'agentMessage', text: `decision: ${JSON.stringify(answer?.result?.decision)}` } })
      thread.turn = undefined
      notice('turn/completed', { threadId: thread.id, turn: { id: turnId, status: 'completed' } })
    })
    return
  }
  if (text.includes('hold-ask')) {
    void ask('item/commandExecution/requestApproval', { threadId: thread.id, turnId, reason: 'hold approval', availableDecisions: ['accept', 'decline'] })
    return
  }
  // The turn ends while the request is still open: the answer comes late.
  if (text.includes('late-ask')) {
    void ask('item/commandExecution/requestApproval', { threadId: thread.id, turnId, reason: 'late approval', availableDecisions: ['accept', 'decline'] })
    thread.turn = undefined
    notice('turn/completed', { threadId: thread.id, turn: { id: turnId, status: 'completed' } })
    return
  }
  if (/late-elicit \S+ \S+/.test(text)) {
    void elicitTurn(thread, turnId, text.replace(/^late-/, ''))
    thread.turn = undefined
    notice('turn/completed', { threadId: thread.id, turn: { id: turnId, status: 'completed' } })
    return
  }
  if (text.includes('group-buffered-promise')) {
    const promise = "I'll check the logs."
    notice('item/completed', { threadId: thread.id, turnId, item: { id: 'opening', type: 'agentMessage', text: 'I found the build logs.' } })
    notice('item/completed', { threadId: thread.id, turnId, item: { id: 'thought-1', type: 'reasoning', content: ['The build log is the best place to look.'] } })
    notice('item/completed', { threadId: thread.id, turnId, item: { id: 'promise', type: 'agentMessage', text: promise } })
    notice('item/completed', { threadId: thread.id, turnId, item: { id: 'thought-2', type: 'reasoning', content: ['Which log would show the error?'] } })
    notice('item/completed', { threadId: thread.id, turnId, item: { id: 'closing', type: 'agentMessage', text: promise } })
    thread.turn = undefined
    notice('turn/completed', { threadId: thread.id, turn: { id: turnId, status: 'completed' } })
    return
  }
  // What the thread was opened with, for a test that checks the fields.
  if (text.includes('call-secret-card')) {
    void fetchMcpToolsOnce(thread.params)
      .then(() => callMcpTool(thread.params, 'request_secret', { name: 'PPIO_PARTNER_KEY', purpose: 'Test key', delivery: 'file' }))
      .then((content) => {
        if (thread.turn !== turnId) return
        const out = content.includes('Update —') ? `CARD_CONTINUED: ${content}` : `STALE_WAIT: ${content}`
        notice('item/completed', { threadId: thread.id, turnId, item: { id: 'i-secret', type: 'agentMessage', text: out } })
        thread.turn = undefined
        notice('turn/completed', { threadId: thread.id, turn: { id: turnId, status: 'completed' } })
      })
      .catch((error) => {
        if (thread.turn !== turnId) return
        notice('item/completed', { threadId: thread.id, turnId, item: { id: 'i-secret', type: 'agentMessage', text: `tool failed: ${error.message}` } })
        thread.turn = undefined
        notice('turn/completed', { threadId: thread.id, turn: { id: turnId, status: 'completed' } })
      })
    return
  }
  // A turn that stays open until a steer lands on it.
  if (text.includes('hold')) return
  if (text.includes('show-thread')) {
    notice('item/completed', { threadId: thread.id, turnId, item: { id: 'i2', type: 'agentMessage', text: JSON.stringify(thread.params ?? {}) } })
    notice('turn/completed', { threadId: thread.id, turn: { id: turnId, status: 'completed' } })
    return
  }
  if (text.includes('show-shell-env')) {
    const probe = spawnSync(process.execPath, ['-e', `console.log(JSON.stringify({
      granted: process.env.DSH_SECRET_ENV_PROBE === 'scoped-test-value',
      inherited: process.env.DSH_SECRET_ENV_PROBE === 'unscoped-test-value',
      internal: process.env.DSH_CODEX_INTERNAL_PROBE !== undefined,
    }))`], { encoding: 'utf8' })
    notice('item/completed', { threadId: thread.id, turnId, item: { id: 'i2', type: 'agentMessage', text: (probe.stdout ?? '').trim() } })
    thread.turn = undefined
    notice('turn/completed', { threadId: thread.id, turn: { id: turnId, status: 'completed' } })
    return
  }
  if (text.includes('group-promise')) {
    notice('item/completed', { threadId: thread.id, turnId, item: { id: 'promise', type: 'agentMessage', text: "I'll check the logs." } })
    notice('item/completed', { threadId: thread.id, turnId, item: { id: 'thought', type: 'reasoning', content: ['Which log would show the error?'] } })
    thread.turn = undefined
    notice('turn/completed', { threadId: thread.id, turn: { id: turnId, status: 'completed' } })
    return
  }
  if (text.includes('group-progress')) {
    for (let step = 1; step <= 3; step += 1) {
      notice('item/completed', { threadId: thread.id, turnId, item: { id: `text-${step}`, type: 'agentMessage', text: `Starting step ${step}.` } })
      notice('item/started', { threadId: thread.id, turnId, item: { id: `command-${step}`, type: 'commandExecution', command: `echo step-${step}` } })
      notice('item/completed', { threadId: thread.id, turnId, item: { id: `command-${step}`, type: 'commandExecution', exitCode: 0 } })
    }
    notice('item/completed', { threadId: thread.id, turnId, item: { id: 'final', type: 'agentMessage', text: 'All steps completed.' } })
    thread.turn = undefined
    notice('turn/completed', { threadId: thread.id, turn: { id: turnId, status: 'completed' } })
    return
  }
  if (text.includes('group-buffered-written-call')) {
    notice('item/completed', { threadId: thread.id, turnId, item: { id: 'opening', type: 'agentMessage', text: 'I found the build logs.' } })
    notice('item/completed', { threadId: thread.id, turnId, item: { id: 'thought-1', type: 'reasoning', content: ['The build log is the best place to look.'] } })
    notice('item/completed', { threadId: thread.id, turnId, item: { id: 'written', type: 'agentMessage', text: 'Reading the log headers. <tool_call><function=read></function></tool_call>' } })
    notice('item/completed', { threadId: thread.id, turnId, item: { id: 'thought-2', type: 'reasoning', content: ['The header explains the failure.'] } })
    notice('item/completed', { threadId: thread.id, turnId, item: { id: 'closing', type: 'agentMessage', text: 'I checked the latest log.' } })
    thread.turn = undefined
    notice('turn/completed', { threadId: thread.id, turn: { id: turnId, status: 'completed' } })
    return
  }
  if (text.includes('group-written-call-only')) {
    if (text.includes('after-command')) {
      notice('item/started', { threadId: thread.id, turnId, item: { id: 'command', type: 'commandExecution', command: 'ls' } })
      notice('item/completed', { threadId: thread.id, turnId, item: { id: 'command', type: 'commandExecution', exitCode: 0 } })
    }
    if (text.includes('with-progress')) {
      notice('item/completed', { threadId: thread.id, turnId, item: { id: 'opening', type: 'agentMessage', text: 'I found the build logs.' } })
      notice('item/completed', { threadId: thread.id, turnId, item: { id: 'thought-1', type: 'reasoning', content: ['The build log is the best place to look.'] } })
      const lines = ['Reading the log headers.']
      if (text.includes('with-progress-suffix')) lines.push('Checking the build number.', 'Reading the log headers.', 'The logs show a port conflict.')
      else if (text.includes('with-progress-health')) lines.splice(0, 1, 'Healthy.', 'Correction: unhealthy.', 'Healthy.', 'Correction: unhealthy after recheck.')
      else if (text.includes('with-progress-twice')) lines.push('Reading the log headers.')
      for (const [index, line] of lines.entries()) {
        notice('item/completed', { threadId: thread.id, turnId, item: { id: `progress-${index}`, type: 'agentMessage', text: line } })
        notice('item/completed', { threadId: thread.id, turnId, item: { id: `thought-${index + 2}`, type: 'reasoning', content: ['The log headers should show the error.'] } })
      }
    }
    notice('item/completed', { threadId: thread.id, turnId, item: { id: 'written', type: 'agentMessage', text: '<tool_call><function=read></function></tool_call>' } })
    notice('item/completed', { threadId: thread.id, turnId, item: { id: 'thought', type: 'reasoning', content: ['I need to read the logs.'] } })
    thread.turn = undefined
    notice('turn/completed', { threadId: thread.id, turn: { id: turnId, status: 'completed' } })
    return
  }
  if (text.includes('group-health-recheck')) {
    const updates = ['The deployment is healthy.', 'Correction: the deployment is unhealthy.', 'The deployment is healthy.']
    for (const [index, text] of updates.entries()) {
      notice('item/completed', { threadId: thread.id, turnId, item: { id: `update-${index}`, type: 'agentMessage', text } })
      if (index < updates.length - 1) notice('item/completed', { threadId: thread.id, turnId, item: { id: `recheck-${index}`, type: 'reasoning', content: ['Check again.'] } })
    }
    thread.turn = undefined
    notice('turn/completed', { threadId: thread.id, turnId, turn: { id: turnId, status: 'completed' } })
    return
  }
  if (text.includes('group-repeat-progress')) {
    if (text.includes('group-repeat-progress-health')) {
      notice('item/completed', { threadId: thread.id, turnId, item: { id: 'correction', type: 'agentMessage', text: 'Correction: unhealthy.' } })
      notice('item/completed', { threadId: thread.id, turnId, item: { id: 'thought', type: 'reasoning', content: ['Check again.'] } })
      const closing = text.includes('health-pass') ? '[PASS]' : 'Healthy.'
      notice('item/completed', { threadId: thread.id, turnId, item: { id: 'closing', type: 'agentMessage', text: closing } })
      if (text.includes('group-repeat-progress-health-live')) {
        notice('item/completed', { threadId: thread.id, turnId, item: { id: 'last-thought', type: 'reasoning', content: ['Recheck finished.'] } })
      }
    } else if (text.includes('group-repeat-progress-final')) {
      notice('item/completed', { threadId: thread.id, turnId, item: { id: 'closing', type: 'agentMessage', text: 'Reading the log headers.' } })
    } else {
      notice('item/completed', { threadId: thread.id, turnId, item: { id: 'repeat', type: 'agentMessage', text: 'Reading the log headers.' } })
      notice('item/completed', { threadId: thread.id, turnId, item: { id: 'thought', type: 'reasoning', content: ['The header explains the failure.'] } })
      if (text.includes('group-repeat-progress-twice')) {
        notice('item/completed', { threadId: thread.id, turnId, item: { id: 'repeat-2', type: 'agentMessage', text: 'Reading the log headers.' } })
        notice('item/completed', { threadId: thread.id, turnId, item: { id: 'read-again', type: 'reasoning', content: ['Check again.'] } })
      }
      const recheck = text.includes('group-repeat-progress-recheck') || text.includes('group-repeat-progress-corrected')
      if (recheck) {
        notice('item/completed', { threadId: thread.id, turnId, item: { id: 'correction', type: 'agentMessage', text: 'Correction: the headers may be stale.' } })
        notice('item/completed', { threadId: thread.id, turnId, item: { id: 'thought-2', type: 'reasoning', content: ['Check again.'] } })
      }
      const closing = recheck || text.includes('twice-plus-one') ? 'Reading the log headers.' : 'The logs show a port conflict.'
      notice('item/completed', { threadId: thread.id, turnId, item: { id: 'closing', type: 'agentMessage', text: closing } })
    }
    thread.turn = undefined
    notice('turn/completed', { threadId: thread.id, turn: { id: turnId, status: 'completed' } })
    return
  }
  if (!textOnly) {
    notice('item/started', { threadId: thread.id, turnId, item: { id: 'i1', type: 'commandExecution', command: 'ls' } })
    notice('item/completed', { threadId: thread.id, turnId, item: { id: 'i1', type: 'commandExecution', exitCode: 0 } })
  }
  const suffix = images.length > 0 ? ` images=${JSON.stringify(images)}` : ''
  notice('item/completed', { threadId: thread.id, turnId, item: { id: 'i2', type: 'agentMessage', text: `ok: ${text.slice(0, 60)} effort=${effort ?? 'none'}${suffix}` } })
  thread.used = (thread.used ?? 25_000) + 800 + Number(text.match(/grow:(\d+)/)?.[1] ?? 0)
  usage(thread, turnId, { totalTokens: thread.used, inputTokens: thread.used - 6, cachedInputTokens: 12_288, cacheWriteInputTokens: 0, outputTokens: 6, reasoningOutputTokens: 0 })
  thread.turn = undefined
  notice('turn/completed', { threadId: thread.id, turn: { id: turnId, status: 'completed' } })
  if (exitAfterTurn) setTimeout(() => process.exit(0), 50)
}

const ZERO = { totalTokens: 0, inputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 }
function usage(thread, turnId, last) {
  const total = thread.total ?? ZERO
  thread.total = Object.fromEntries(Object.keys(ZERO).map(key => [key, total[key] + last[key]]))
  notice('thread/tokenUsage/updated', { threadId: thread.id, turnId, tokenUsage: { total: thread.total, last, modelContextWindow: 475_000 } })
}

function compactTurn(thread) {
  const turnId = `turn-${++nextId}`
  notice('turn/started', { threadId: thread.id, turn: { id: turnId, status: 'inProgress' } })
  notice('item/started', { threadId: thread.id, turnId, item: { type: 'contextCompaction', id: 'cc1' } })
  thread.used = 29_000
  usage(thread, turnId, { ...ZERO, totalTokens: thread.used })
  notice('item/completed', { threadId: thread.id, turnId, item: { type: 'contextCompaction', id: 'cc1' } })
  notice('turn/completed', { threadId: thread.id, turn: { id: turnId, status: 'completed' } })
}

let rest = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  rest += chunk
  let at
  while ((at = rest.indexOf('\n')) !== -1) {
    const line = rest.slice(0, at).trim()
    rest = rest.slice(at + 1)
    if (line === '') continue
    let message
    try { message = JSON.parse(line) } catch { continue }
    if (message.id !== undefined && (message.result !== undefined || message.error !== undefined)) {
      requests.get(message.id)?.(message)
      requests.delete(message.id)
      continue
    }
    const { id, method, params = {} } = message
    switch (method) {
      case 'initialize': reply(id, { userAgent: 'fake-codex' }); break
      case 'initialized': break
      case 'mcpServerStatus/list': {
        const thread = threads.get(params.threadId)
        void Promise.resolve(thread?.cachedTools ?? []).then(names => reply(id, { tools: names }))
        break
      }
      case 'model/list':
        reply(id, {
          data: [{
            id: 'gpt-5.1-codex',
            displayName: 'GPT-5.1 Codex',
            defaultReasoningEffort: 'low',
            supportedReasoningEfforts: [
              { reasoningEffort: 'low', description: 'Fast responses' },
              { reasoningEffort: 'medium', description: 'Balanced speed and depth' },
              { reasoningEffort: 'high', description: 'Deep reasoning' },
            ],
          }],
        })
        break
      case 'thread/start': {
        record('thread/start', params)
        if (failStart) { replyError(id, 'thread start failed'); break }
        const extra = unknownField(params, THREAD_START)
        if (extra !== undefined) { replyError(id, extra); break }
        const thread = { id: randomUUID(), params }
        if (cacheMcpTools) thread.cachedTools = fetchMcpToolsOnce(params).catch(() => [])
        threads.set(thread.id, thread)
        if (threadStartGate === undefined) reply(id, { thread: { id: thread.id } })
        else {
          const timer = setInterval(() => {
            if (!existsSync(threadStartGate)) return
            clearInterval(timer)
            reply(id, { thread: { id: thread.id } })
            record('thread/start:replied', {})
          }, 10)
        }
        break
      }
      case 'thread/resume': {
        record('thread/resume', params)
        if (failResume) { replyError(id, 'thread not found'); break }
        const extra = unknownField(params, THREAD_RESUME)
        if (extra !== undefined) { replyError(id, extra); break }
        const existing = threads.get(params.threadId)
        const thread = existing ?? { id: params.threadId }
        // A warm resume uses the loaded thread's existing configuration (#2110).
        thread.params ??= params
        if (cacheMcpTools && existing === undefined) thread.cachedTools = fetchMcpToolsOnce(params).catch(() => [])
        threads.set(thread.id, thread)
        reply(id, { thread: { id: params.threadId } })
        break
      }
      case 'thread/inject_items': reply(id, {}); break
      case 'turn/start': {
        record('turn/start', params)
        const input = params.input ?? []
        const badImage = input.find(item => item.type === 'image' && typeof item.url !== 'string' && typeof item.fileId !== 'string')
        if (badImage !== undefined) { replyError(id, 'Invalid image input: missing url or fileId'); break }
        const images = input.filter(item => item.type === 'image').map(item => ({ type: item.type, url: item.url }))
        const thread = threads.get(params.threadId)
        if (folderHandoff && thread?.turn !== undefined) { replyError(id, 'previous turn is still active'); break }
        const turnId = `turn-${++nextId}`
        if (thread !== undefined) thread.turn = turnId
        reply(id, { turn: { id: turnId } })
        const text = input.filter(item => item.type === 'text').map(item => item.text ?? '').join('\n')
        setImmediate(() => runTurn(thread ?? { id: params.threadId }, turnId, text, params.effort, images))
        break
      }
      case 'thread/compact/start': {
        reply(id, {})
        if (holdCompact) break
        const thread = threads.get(params.threadId) ?? { id: params.threadId }
        threads.set(thread.id, thread)
        setImmediate(() => compactTurn(thread))
        break
      }
      case 'turn/interrupt': {
        reply(id, {})
        if (!folderHandoff) break
        record('turn/interrupt', params)
        const thread = threads.get(params.threadId)
        if (thread?.turn !== params.turnId) break
        setTimeout(() => {
          thread.turn = undefined
          notice('turn/completed', { threadId: thread.id, turn: { id: params.turnId, status: 'interrupted' } })
        }, 50)
        break
      }
      case 'turn/steer': {
        // Codex's schema requires the turn being steered; a steer after that turn
        // ended is refused, which is what the adapter must recover from.
        record('turn/steer', params)
        const thread = threads.get(params.threadId)
        if (typeof params.expectedTurnId !== 'string') { replyError(id, 'missing field expectedTurnId'); break }
        if (thread?.turn === undefined || thread.turn !== params.expectedTurnId) { replyError(id, `no live turn ${params.expectedTurnId}`); break }
        const text = (params.input ?? []).map(item => item.text ?? '').join('\n')
        // A late notice for an earlier turn: the turn this thread runs now stays live.
        if (text.startsWith('emit-stale ')) {
          notice('turn/completed', { threadId: thread.id, turn: { id: text.slice('emit-stale '.length), status: 'completed' } })
          reply(id, {})
          break
        }
        // A steer can be refused while the turn ends at the same moment: the client
        // must recover by starting a turn of its own.
        if (text === 'race') {
          replyError(id, `no live turn ${params.expectedTurnId}`)
          thread.turn = undefined
          notice('turn/completed', { threadId: thread.id, turn: { id: params.expectedTurnId, status: 'completed' } })
          break
        }
        notice('item/completed', { threadId: thread.id, turnId: params.expectedTurnId, item: { id: 'steer', type: 'agentMessage', text: `steered: ${text}` } })
        reply(id, {})
        break
      }
      default: if (id !== undefined) fail(id, `method not found: ${method}`)
    }
  }
})
