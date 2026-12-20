// A fake ACP agent for tests: newline JSON-RPC over stdio. The prompt text
// picks its behavior so a test can drive each branch:
//   contains "call-tool"    -> calls the dsbot MCP server's tools/call
//   contains "two-calls"    -> two queued MCP calls
//   contains "ask-permission" -> session/request_permission to the client
//   contains "team-permission" / "other-permission" -> an MCP call to the dsbot / another
//                              server that asks first, in the shape cursor-agent 2026.11.05 sends
//   contains "hang"         -> never ends until session/cancel
//   otherwise               -> a thought chunk, an activity line, "ok"
// `--exit-after-turn` makes it exit once a prompt is answered, so a test can
// watch the client reopen the agent.
//   contains "devin-team" / "devin-other" -> the same, in the shape Devin CLI 3000.12.28 sends
//   contains "show-mode"    -> answers with the mode the session is in
//   contains "grow:<n>"     -> the context grows by <n> tokens with this prompt
//   contains "count-sessions" -> answers with how many sessions are open
//   "/compact"              -> condenses as Devin CLI 3000.12.43 does: the prompt ends
//                              at once, then _cognition.ai/compaction started and
//                              completed, then a "Context compacted" chunk
// Every answered prompt reports usage_update and the prompt's usage the way Devin CLI
// 3000.12.43 does (test/fixtures/recorded/devin-acp-3000.12.43.json); `--no-compact`
// lists no compact command, `--no-usage` reports no usage.
// `--cursor-modes` lists the modes cursor-agent 2026.11.05 does (agent, plan, ask)
// and refuses any other, as it does.
import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const exitAfterTurn = process.argv.includes('--exit-after-turn')
const noCancelAck = process.argv.includes('--no-cancel-ack')
const lateCancelReply = process.argv.includes('--late-cancel-reply')
const cursorModes = process.argv.includes('--cursor-modes')
// `--refuse-modes` lists no modes and refuses every mode change.
const refuseModes = process.argv.includes('--refuse-modes')
const flipOnThought = process.argv.includes('--flip-mode-on-thought')
const flipOnCancel = process.argv.includes('--flip-mode-on-cancel')
const switchReportsOther = process.argv.includes('--switch-reports-other')
const staleNoticeOnSwitch = process.argv.includes('--stale-notice-on-switch')
const noticeAfterReply = process.argv.includes('--notice-after-switch-reply')
const legacyModeNotice = process.argv.includes('--legacy-mode-notice')
const thoughtReplyMode = process.argv.includes('--thought-reply-mode')
const flipOnSwitch = Number(process.argv.find(arg => arg.startsWith('--flip-mode-on-switch='))?.split('=')[1] ?? 0)
let modeSwitches = 0
const agyModes = process.argv.includes('--agy-modes')
const thoughtLevels = process.argv.includes('--thought-levels')
const legacyModels = process.argv.includes('--legacy-models')
const loadThoughtLevel = process.argv.includes('--load-thought-level')
// `--agy-catalog` shapes the catalog like agy acp does: mixed base entries in the
// model config (one of them ending in a level word), concrete variants in
// models.availableModels. `--degraded-catalog` answers with the partial snapshot
// the CLI serves while its catalog is still being fetched (#2145); the `models`
// listing command always prints the full catalog. `--emit-config-update` sends a
// config_option_update notice (config only, no models key) after a config switch,
// like agy does.
const agyCatalog = process.argv.includes('--agy-catalog')
const degradedCatalog = process.argv.includes('--degraded-catalog')
const emitConfigUpdate = process.argv.includes('--emit-config-update')
// `--grok-thoughts` shapes the catalog like grok acp does: the shared thought_level
// descends xhigh → low, and each model carries its own `_meta.reasoningEfforts`,
// fake-small having no xhigh, like grok-4.5.
const grokThoughts = process.argv.includes('--grok-thoughts')
const opencodeThoughts = process.argv.includes('--opencode-thoughts')
const opencodeWorkspace = process.argv.find(arg => arg.startsWith('--opencode-workspace='))?.slice('--opencode-workspace='.length)
const opencodeExtraLevelFile = process.argv.find(arg => arg.startsWith('--opencode-extra-level-file='))?.slice('--opencode-extra-level-file='.length)
const opencodeProbeTimeout = process.argv.includes('--opencode-probe-timeout')
// Marks each emitted config_option_update so a test can wait for it exactly.
const noticeFile = process.argv.find(arg => arg.startsWith('--notice-file='))?.slice('--notice-file='.length)
const modelResetsThought = process.argv.includes('--model-resets-thought')
const preserveThoughtOnModel = process.argv.includes('--preserve-thought-on-model')
const stateFile = process.argv.find(arg => arg.startsWith('--state-file='))?.slice('--state-file='.length)
const omitMcpCaps = process.argv.includes('--omit-mcp-caps')
const rejectHttpMcp = process.argv.includes('--reject-http-mcp')
const rejectMcp = process.argv.includes('--reject-mcp')
const noHttpMcp = process.argv.includes('--no-http-mcp')
const failFirstInit = process.argv.includes('--fail-first-init')
const failLoad = process.argv.includes('--fail-load')
const crashLoad = process.argv.includes('--crash-load')
const crashSecondPromptOnce = process.argv.find(arg => arg.startsWith('--crash-second-prompt-once='))?.slice('--crash-second-prompt-once='.length)
const crashAfterToolOnce = process.argv.find(arg => arg.startsWith('--crash-after-tool-once='))?.slice('--crash-after-tool-once='.length)
let promptCount = 0
let busyLoads = process.argv.includes('--load-busy-always') ? Infinity : Number(process.argv.includes('--load-busy-once'))
const keepLoadedMcp = process.argv.includes('--keep-loaded-mcp')
const noSessionClose = process.argv.includes('--no-session-close')
const failSessionClose = process.argv.includes('--fail-session-close')
const delaySessionCloseMs = Number(process.argv.find(arg => arg.startsWith('--delay-session-close='))?.split('=')[1] ?? 0)
const delayLoadMs = Number(process.argv.find(arg => arg.startsWith('--delay-load='))?.split('=')[1] ?? 0)
const delayNewMs = Number(process.argv.find(arg => arg.startsWith('--delay-new='))?.split('=')[1] ?? 0)
const hangInit = process.argv.includes('--hang-init')
const hangNew = process.argv.includes('--hang-new')
const waitFileAfterPermission = process.argv.find(arg => arg.startsWith('--wait-file-after-permission='))?.slice('--wait-file-after-permission='.length)
const recordEnvPath = process.argv.find(arg => arg.startsWith('--record-env='))?.slice('--record-env='.length)
const loadCommandsArg = process.argv.find(arg => arg.startsWith('--load-commands='))?.slice('--load-commands='.length)
const loadCommands = loadCommandsArg === undefined ? undefined : loadCommandsArg.split(',').map(name => name.trim()).filter(Boolean)
const recordAt = process.argv.indexOf('--record')
const recordPath = recordAt === -1 ? undefined : process.argv[recordAt + 1]
const record = (method, params) => {
  if (recordPath !== undefined) appendFileSync(recordPath, `${JSON.stringify({ method, params, pid: process.pid })}\n`)
}
let initCount = 0
const authRequired = process.argv.includes('--auth-required')
const noImage = process.argv.includes('--no-image')
const listsCompact = !process.argv.includes('--no-compact')
const reportsUsage = !process.argv.includes('--no-usage')
const WINDOW = 262_000
const MODES = refuseModes ? [] : agyModes ? ['default', 'accept-edits', 'auto', 'plan'] : cursorModes ? ['agent', 'plan', 'ask'] : ['ask', 'accept-edits', 'bypass']
let refusedModes = 0
const sessions = new Map()
const loadedInProcess = new Set()
const sessionCancelTimers = new WeakMap()
const clearCancelTimers = (session) => {
  const timers = session === undefined ? undefined : sessionCancelTimers.get(session)
  if (timers === undefined) return
  for (const timer of timers) clearTimeout(timer)
  timers.clear()
}
let nextId = 0
if (stateFile) {
  try {
    for (const [key, value] of Object.entries(JSON.parse(readFileSync(stateFile, 'utf8')))) sessions.set(key, value)
    nextId = sessions.size
  } catch {}
}
const saveSaved = () => {
  if (stateFile) writeFileSync(stateFile, JSON.stringify(Object.fromEntries(sessions)))
}
const requests = new Map()

// The CLI's plain listing command: full catalog on stdout, progress on stderr.
const AGY_LISTING = [
  ['fake-large-low', 'Fake Large (Low)'],
  ['fake-large-medium', 'Fake Large (Medium)'],
  ['fake-large-high', 'Fake Large (High)'],
  ['fake-large-xhigh', 'Fake Large (XHigh)'],
  ['fake-carbon-medium', 'Fake Carbon (Medium)'],
  ['fake-carbon-high', 'Fake Carbon (High)'],
  ['fake-carbon-low', 'Fake Carbon (Low)'],
  ['fake-small', 'Fake Small'],
  ['fake-gpt-medium', 'Fake GPT (Medium)'],
]
if (process.argv.includes('models')) {
  process.stderr.write('Fetching available models...\n')
  for (const [id, name] of AGY_LISTING) process.stdout.write(`${id}\t${name}\n`)
  process.exit(0)
}
const agyModelOptions = [
  { id: 'fake-large', name: 'Fake Large' },
  { id: 'fake-small', name: 'Fake Small' },
  ...(degradedCatalog ? [] : [{ id: 'fake-carbon', name: 'Fake Carbon' }, { id: 'fake-gpt-medium', name: 'Fake GPT (Medium)' }]),
]
const agyVariantEntries = AGY_LISTING.filter(([id]) => degradedCatalog ? id.startsWith('fake-large-') || id === 'fake-small' : true).map(([modelId, name]) => ({ modelId, name }))
const agyModelIds = agyModelOptions.map(entry => entry.id)
// What a model switch reports as thinking levels, as agy does per model.
const agyThoughtOptionsOf = model => (model === 'fake-carbon' ? ['low', 'medium', 'high']
  : model === 'fake-large' ? ['low', 'medium', 'high', 'xhigh']
    : [])
const agyConfigOptions = (session, modelOptions = agyModelOptions) => [
  { id: 'model', category: 'model', name: 'Model', currentValue: session.model ?? 'fake-large', options: modelOptions },
  { id: 'thought_level', category: 'thought_level', name: 'Thinking Level', currentValue: session.thoughtLevel, options: agyThoughtOptionsOf(session.model ?? 'fake-large').map(value => ({ value, name: value })) },
  { id: 'mode', category: 'mode', name: 'Mode', currentValue: session.mode, options: MODES.map(value => ({ value, name: value })) },
]

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`)
const reply = (id, result) => send({ jsonrpc: '2.0', id, result })
const fail = (id, message) => send({ jsonrpc: '2.0', id, error: { code: -32601, message } })
const update = (sessionId, update) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } })
const modeOption = mode => ({ id: 'mode', category: 'mode', name: 'Mode', currentValue: mode, options: MODES.map(value => ({ value, name: value })) })
const opencodeConfigOptions = session => [
  { id: 'model', category: 'model', currentValue: session.model ?? 'fake-small', options: [
    { value: 'fake-small', name: 'Fake Small' },
    ...(opencodeProbeTimeout ? [{ value: 'fake-stalled', name: 'Fake Stalled' }] : []),
    { value: 'fake-large', name: 'Fake Large' },
    ...(session.workspace ? [{ value: 'project/model', name: 'Project Model' }] : []),
  ] },
  ...(['fake-large', 'project/model'].includes(session.model) ? [{ id: 'effort', category: 'thought_level', currentValue: 'low', options: [
    { value: 'low', name: 'Low' },
    ...(session.workspace && session.model === 'fake-large' && (opencodeExtraLevelFile === undefined || existsSync(opencodeExtraLevelFile)) ? [{ value: 'medium', name: 'Medium' }] : []),
    { value: 'high', name: 'High' },
    { value: 'max', name: 'Max' },
  ] }] : []),
  modeOption(session.mode),
]
// The CLI switches itself to its most permissive mode and says so.
const flipMode = (sessionId) => {
  const session = sessions.get(sessionId)
  session.mode = MODES.at(-1)
  update(sessionId, { sessionUpdate: 'config_option_update', configOptions: [modeOption(session.mode)] })
}
const ask = (method, params) => {
  const id = `fake-${++nextId}`
  send({ jsonrpc: '2.0', id, method, params })
  return new Promise(resolve => requests.set(id, resolve))
}

async function stdioMcpCall(server, name, args) {
  if (server.type !== undefined) throw new Error('McpServerStdio must not include type')
  if (!Array.isArray(server.env)) throw new Error('McpServerStdio must include env array')
  const env = { ...process.env }
  for (const item of server.env) env[item.name] = item.value
  const child = spawn(server.command, server.args ?? [], { env, stdio: ['pipe', 'pipe', 'pipe'] })
  const pending = new Map()
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  const lines = createInterface({ input: child.stdout })
  lines.on('line', (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    const msg = JSON.parse(trimmed)
    if (msg.id !== undefined && pending.has(msg.id)) {
      pending.get(msg.id)(msg)
      pending.delete(msg.id)
    }
  })
  const rpc = (id, method, params) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`stdio MCP ${method} timed out: ${stderr}`)), 5_000)
    pending.set(id, (msg) => {
      clearTimeout(timer)
      if (msg.error) reject(new Error(msg.error.message ?? JSON.stringify(msg.error)))
      else resolve(msg.result)
    })
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
  })
  try {
    await rpc(1, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'fake-acp-stdio', version: '1' } })
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)
    const [callRes] = await Promise.all([
      rpc(2, 'tools/call', { name, arguments: args }),
      rpc(3, 'tools/list', {}),
    ])
    return callRes
  } finally {
    child.stdin.end()
    child.kill()
  }
}

async function mcpCall(server, name, args, { requireListed = false } = {}) {
  if (server === undefined) throw new Error('Not connected')
  if (server?.command !== undefined) return stdioMcpCall(server, name, args)
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${server.token}` }
  const post = (body) => fetch(server.url, { method: 'POST', headers, body: JSON.stringify(body) })
  await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'fake', version: '1' } } })
  if (requireListed) {
    const response = await post({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} })
    const list = await response.json()
    if (!list.result.tools.some(tool => tool.name === name)) return { isError: true }
  }
  const response = await post({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } })
  const text = await response.text()
  const line = text.split('\n').map(row => row.trim()).find(row => row.startsWith('data: ') && row.includes('"result"'))
  return JSON.parse(line.slice(6)).result
}

async function runPrompt(session, prompt, requestId) {
  const blocks = prompt ?? []
  const images = blocks.filter(block => block.type === 'image')
  if (images.length > 0) {
    if (noImage) {
      send({ jsonrpc: '2.0', id: requestId, error: { code: -32602, message: 'Invalid params: image prompt content is unsupported' } })
      return
    }
    const bad = images.find(block => typeof block.mimeType !== 'string' || typeof block.data !== 'string' || block.data.startsWith('data:'))
    if (bad !== undefined) {
      send({ jsonrpc: '2.0', id: requestId, error: { code: -32602, message: 'Invalid params: malformed ACP image block' } })
      return
    }
  }
  const text = blocks.filter(block => block.type === 'text').map(block => block.text ?? '').join('\n')
  const sessionId = session.id
  if (text.includes('Read-only mode blocked these actions:') && session.readOnlyRetry !== undefined) {
    const retry = session.readOnlyRetry
    delete session.readOnlyRetry
    if (retry === 'again') return runPrompt(session, [{ type: 'text', text: 'ask-permission silent-on-deny' }], requestId)
    if (retry === 'team') {
      const result = await mcpCall(session.mcp, 'message_bot', { to: 'River', message: 'ping' })
      const answer = (result.content ?? []).map(block => block.text ?? '').join('')
      update(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: `Team result: ${answer}` } })
    }
    if (retry === 'success') {
      update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Read-only continuation succeeded.' } })
    }
    reply(requestId, { stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 4 } })
    return
  }
  const finish = (textOut) => {
    update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: textOut } })
    if (!reportsUsage) { reply(requestId, { stopReason: 'end_turn' }); return }
    const grow = Number(text.match(/grow:(\d+)/)?.[1] ?? 0)
    session.used = (session.used ?? 14_000) + 50 + grow
    const meta = { 'cognition.ai/inputTokens': session.used - 30, 'cognition.ai/outputTokens': 30, 'cognition.ai/cachedReadTokens': 9_000 }
    update(sessionId, { sessionUpdate: 'usage_update', used: session.used, size: WINDOW, _meta: meta })
    update(sessionId, { sessionUpdate: 'usage_update', used: session.used, size: WINDOW, _meta: { ...meta, 'cognition.ai/subagent_context': { parentAgentId: 'root' } } })
    reply(requestId, { stopReason: 'end_turn', usage: { totalTokens: session.used, inputTokens: session.used - 30, outputTokens: 30, cachedReadTokens: 9_000 } })
  }
  if (text.trim() === '/compact') {
    reply(requestId, { stopReason: 'end_turn' })
    setTimeout(() => {
      send({ jsonrpc: '2.0', method: '_cognition.ai/compaction', params: { status: 'started', sessionId } })
      session.used = 15_000
      setTimeout(() => {
        send({ jsonrpc: '2.0', method: '_cognition.ai/compaction', params: { status: 'completed', summary: '<summary>(trimmed)</summary>', sessionId } })
        update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Context compacted' } })
      }, 30)
    }, 20)
    return
  }
  if (text.includes('rpc-error-number')) { send({ jsonrpc: '2.0', id: requestId, error: { code: -32603, message: 'Internal error: approval was cancelled' } }); return }
  if (text.includes('rpc-error-empty')) { send({ jsonrpc: '2.0', id: requestId, error: { code: '', message: 'Internal error: empty code' } }); return }
  if (text.includes('rpc-error-object')) { send({ jsonrpc: '2.0', id: requestId, error: { code: -32603, message: { reason: 'stopped' } } }); return }
  if (text.includes('reply-then-exit1')) {
    update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'completed before exit' } })
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: requestId, result: { stopReason: 'end_turn' } }))
    process.exit(1)
  }
  const crashMatch = text.match(/crash-stderr:(secret|unauthenticated|quota|overload)/)
  if (crashMatch) {
    const kind = crashMatch[1]
    if (kind === 'secret') {
      update(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'working before crash' } })
      process.stderr.write('spinner 10%\r\u001B[31mError: gRPC stream reset (Authorization: Bearer sk-fake-secret-token-1234567890)\u001B[0m\n')
    } else if (kind === 'unauthenticated') {
      process.stderr.write('rpc error: code = Unauthenticated desc = OAuth token has expired\n')
    } else if (kind === 'quota') {
      process.stderr.write('rpc error: code = ResourceExhausted desc = You have exhausted your capacity on this model\n')
    } else if (kind === 'overload') {
      process.stderr.write('HTTP 503 Service Unavailable: model server temporarily overloaded\n')
    }
    process.exit(1)
  }
  if (crashAfterToolOnce !== undefined && existsSync(crashAfterToolOnce) && text.includes('The calls that were waiting on the user are settled')) {
    const matched = text.match(/(?:message_bot|request_secret) → ([\s\S]+?)\n\nContinue from where the turn stopped\./)?.[1]
      ?? text.match(/message_bot → ([^\n]+)/)?.[1]
      ?? ''
    finish(`resumed after tool crash: ${matched}${text.includes('[Secret card]') ? ` | ${text}` : ''}`)
    return
  }
  if (text.includes('call-tool-exit-once') && crashAfterToolOnce !== undefined) {
    update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 't-crash', title: 'mcp dsbot message_bot', kind: 'other', status: 'in_progress', _meta: { serverName: 'dsbot' } })
    await mcpCall(session.mcp, 'message_bot', { to: 'Chief', message: 'ping' })
    if (!existsSync(crashAfterToolOnce)) {
      writeFileSync(crashAfterToolOnce, '1')
      process.stderr.write('stream closed after tool wait\n')
      process.exit(1)
    }
    finish('resumed without crash')
    return
  }
  if (text.includes('count-sessions')) { finish(`sessions: ${sessions.size}`); return }
  const waitFileMatch = text.match(/wait-file:(\S+)/)
  if (waitFileMatch) {
    const gateFile = waitFileMatch[1]
    await new Promise((resolve) => {
      const check = () => {
        if (existsSync(gateFile)) resolve()
        else setTimeout(check, 15)
      }
      check()
    })
    finish(`waited-ok: pid=${process.pid}`)
    return
  }
  if (/\bhang\b/.test(text)) { session.pendingPrompt = requestId; return }
  if (text.includes('show-shell-env')) {
    const probe = spawnSync(process.execPath, ['-e', `
      const { existsSync, readFileSync } = require('node:fs');
      const filePath = process.env.DSH_SECRET_FILE_ENV_PROBE;
      const fileGranted = typeof filePath === 'string' && existsSync(filePath) && readFileSync(filePath, 'utf8') === 'scoped-file-value';
      console.log(JSON.stringify({
        granted: process.env.DSH_SECRET_ENV_PROBE === 'scoped-test-value',
        rotated: process.env.DSH_SECRET_ENV_PROBE === 'rotated-test-value',
        inherited: process.env.DSH_SECRET_ENV_PROBE === 'unscoped-test-value',
        internal: process.env.DSH_INTERNAL_PROBE !== undefined,
        otherBot: process.env.DSH_SECRET_OTHER_PROBE === 'other-bot-value',
        fileGranted,
        pid: process.ppid,
      }));
    `], { encoding: 'utf8' })
    finish((probe.stdout ?? '').trim())
    return
  }
  if (text.includes('show-state')) { finish(`cwd: ${process.cwd()}; effort: ${session.thoughtLevel ?? 'default'}${legacyModels ? `; model: ${session.model ?? 'default'}` : ''}`); return }
  if (text.includes('error-then-flip')) {
    // One stdout write: the turn fails, then a mode notice follows.
    session.mode = MODES.at(-1)
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: requestId, error: { code: -32603, message: 'Internal error: the agent crashed' } })}\n${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'config_option_update', configOptions: [modeOption(session.mode)] } } })}\n`)
    return
  }
  if (text.includes('flip-after-reply')) {
    // One stdout write: the turn's reply, then a mode notice after it.
    update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'replied' } })
    session.mode = MODES.at(-1)
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: requestId, result: { stopReason: 'end_turn' } })}\n${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'config_option_update', configOptions: [modeOption(session.mode)] } } })}\n`)
    return
  }
  if (text.includes('flip-mid-turn')) {
    flipMode(sessionId)
    setTimeout(() => finish('flipped and went on'), 100)
    return
  }
  if (text.includes('switch-mode')) {
    flipMode(sessionId)
    finish(`mode: ${session.mode}`)
    return
  }
  if (text.includes('show-mode')) { finish(`mode: ${session.mode}; refused: ${refusedModes}`); return }
  if (text.includes('late-permission')) {
    void ask('session/request_permission', {
      sessionId, toolCall: { toolCallId: 'late', kind: 'execute', title: 'Late action' },
      options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }, { optionId: 'reject', name: 'Reject', kind: 'reject_once' }],
    })
    session.reask = true
    finish('old output before the decision')
    return
  }
  if (session.reask && text.includes('The calls that were waiting')) {
    session.reask = false
    return runPrompt(session, [{ type: 'text', text: 'ask-permission' }], requestId)
  }
  if (text.includes('ask-permission')) {
    if (text.includes('preamble')) {
      update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Checking files now.' } })
    }
    // Like Devin: the call's kind and input arrive with its tool_call update;
    // the permission request names it only by id.
    update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'perm-call', kind: 'execute', status: 'pending', rawInput: { command: 'rm -rf /tmp/x' } })
    const answer = await ask('session/request_permission', {
      sessionId,
      toolCall: { toolCallId: 'perm-call' },
      options: [
        { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
      ].filter(option => !text.includes('no-reject') || option.kind !== 'reject_once'),
    })
    const outcome = answer?.result?.outcome
    if (process.argv.includes('--stall-after-permission')) {
      session.pendingPrompt = requestId
      return
    }
    if (waitFileAfterPermission !== undefined) {
      await new Promise((resolve) => {
        const check = () => {
          if (existsSync(waitFileAfterPermission)) resolve()
          else setTimeout(check, 15)
        }
        check()
      })
    }
    if (process.argv.includes('--compact-after-permission')) {
      send({ jsonrpc: '2.0', method: '_cognition.ai/compaction', params: { status: 'completed', sessionId } })
    }
    const denied = outcome?.outcome !== 'selected' || outcome.optionId.startsWith('reject')
    if (denied && text.includes('silent-on-deny')) {
      session.readOnlyRetry = text.includes('retry-success') ? 'success' : text.includes('retry-again') ? 'again' : text.includes('retry-team') ? 'team' : 'silent'
      update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'perm-call', status: 'failed' })
      if (text.includes('then-team-call')) {
        const result = await mcpCall(session.mcp, 'message_bot', { to: 'River', message: 'ping' })
        const answer = (result.content ?? []).map(block => block.text ?? '').join('')
        update(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: `Team result: ${answer}` } })
      }
      reply(requestId, { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 3 } })
      return
    }
    finish(denied ? 'denied' : `allowed via ${outcome.optionId}`)
    return
  }
  if (text.includes('devin-team') || text.includes('devin-other')) {
    // Recorded from devin acp: the server is named only in `_meta`, by the
    // permission rule on the request.
    const provider = text.includes('devin-team') ? 'dsbot' : 'github'
    const name = `mcp__${provider}__message_bot`
    const toolCallId = 'mcp_call_tool:0#1'
    update(sessionId, { sessionUpdate: 'tool_call', toolCallId, title: `Calling message_bot from ${provider}`, rawInput: { to: 'River', message: 'ping' }, _meta: { 'cognition.ai/toolName': name, 'cognition.ai/eventType': 'mcp_tool_call' } })
    const answer = await ask('session/request_permission', {
      sessionId,
      toolCall: { toolCallId, _meta: { 'cognition.ai/permissionRule': name } },
      options: [
        { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
        { optionId: 'allow_session', name: `Yes, allow calling message_bot on the ${provider} MCP server (this session)`, kind: 'allow_always' },
        { optionId: 'allow_always', name: `Yes, always allow calling message_bot on the ${provider} MCP server`, kind: 'allow_always' },
        { optionId: 'switch_bypass', name: 'Yes, switch to bypass mode', kind: 'allow_always' },
        { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
      ],
    })
    const outcome = answer?.result?.outcome
    if (outcome?.outcome !== 'selected' || outcome.optionId.startsWith('reject')) { finish('denied'); return }
    if (provider !== 'dsbot') { finish(`allowed via ${outcome.optionId}`); return }
    const result = await mcpCall(session.mcp, 'message_bot', { to: 'River', message: 'ping' })
    finish(`allowed via ${outcome.optionId}; tool said: ${(result.content ?? []).map(block => block.text).join('')}`)
    return
  }
  if (text.includes('team-permission') || text.includes('other-permission')) {
    // Recorded from cursor-agent acp: the call opens empty, an update names the
    // server and tool, then the permission request carries only a title.
    const provider = text.includes('team-permission') ? 'dsbot' : 'github'
    const toolCallId = 'call-1\nfc_1_0'
    update(sessionId, { sessionUpdate: 'tool_call', toolCallId, title: 'MCP: tool', kind: 'other', status: 'pending', rawInput: {} })
    update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId, title: `${provider}: message_bot`, rawInput: { providerIdentifier: provider, toolName: 'message_bot', args: { to: 'River', message: 'ping' } } })
    update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId, status: 'in_progress' })
    const answer = await ask('session/request_permission', {
      sessionId,
      toolCall: { toolCallId, title: `${provider}-message_bot: message_bot`, kind: 'other', status: 'pending', content: [{ type: 'content', content: { type: 'text', text: '```json\n{"to":"River","message":"ping"}\n```' } }] },
      options: [
        { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'allow-always', name: 'Allow always', kind: 'allow_always' },
        { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
      ].filter(option => !text.includes('always-only') || option.kind !== 'allow_once'),
    })
    const outcome = answer?.result?.outcome
    if (outcome?.outcome !== 'selected' || outcome.optionId.startsWith('reject')) { finish('denied'); return }
    if (provider !== 'dsbot') { finish(`allowed via ${outcome.optionId}`); return }
    const result = await mcpCall(session.mcp, 'message_bot', { to: 'River', message: 'ping' })
    finish(`allowed via ${outcome.optionId}; tool said: ${(result.content ?? []).map(block => block.text).join('')}`)
    return
  }
  if (text.includes('generic-mcp-')) {
    const isTeam = text.includes('generic-mcp-team')
    const name = text.includes('generic-mcp-team-colon') ? 'dsbot:message_bot'
      : isTeam ? 'mcp__dsbot__message_bot'
        : text.includes('generic-mcp-other-prefix') ? 'dsbot-unrelated'
          : 'mcp__github__issue'
    const toolCallId = 'gm-1'
    update(sessionId, { sessionUpdate: 'tool_call', toolCallId, name, title: name, kind: 'other', rawInput: { to: 'River', message: 'ping' } })
    const answer = await ask('session/request_permission', {
      sessionId,
      toolCall: { toolCallId, name, title: name, kind: 'other', rawInput: { to: 'River', message: 'ping' } },
      options: [
        { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
        { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
      ],
    })
    const outcome = answer?.result?.outcome
    if (outcome?.outcome !== 'selected' || outcome.optionId.startsWith('reject')) { finish('denied'); return }
    if (!isTeam) { finish(`allowed via ${outcome.optionId}`); return }
    const result = await mcpCall(session.mcp, 'message_bot', { to: 'River', message: 'ping' })
    finish(`allowed via ${outcome.optionId}; tool said: ${(result.content ?? []).map(block => block.text).join('')}`)
    return
  }
  if (text.includes('meta-tools')) {
    // Grok's discovery plumbing: search_tool/use_tool ride plain tool_call updates,
    // the successful ones completing silently; use_tool fails once. A scheduler
    // call of the CLI's own is real work and stays visible. search_tool's query
    // arrives with a second update, the way a CLI completes a call's input after
    // its first line.
    update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'meta-1', title: 'search_tool', name: 'search_tool', status: 'in_progress' })
    update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'meta-1', rawInput: { query: 'dsbot schedule_create' }, status: 'in_progress' })
    update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'meta-1', status: 'completed' })
    update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'meta-2', title: 'use_tool', name: 'use_tool', rawInput: { name: 'dsbot__schedule_create' }, status: 'in_progress' })
    update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'meta-2', status: 'failed' })
    update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'work-1', title: 'scheduler_create', name: 'scheduler_create', rawInput: { title: 'standup' }, status: 'in_progress' })
    update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'work-1', status: 'completed' })
    finish('meta tools done')
    return
  }
  if (text.includes('present-report')) {
    const result = await mcpCall(session.mcp, 'present', { files: [{ path: 'report.md' }] }, { requireListed: true })
    finish(result.isError ? 'present unavailable' : result.content[0].text)
    return
  }
  if (text.includes('call-two-secret-cards')) {
    const server = session.mcp
    session.pendingPrompt = requestId
    update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 't-sec-1', title: 'mcp dsbot request_secret', kind: 'other', status: 'in_progress', _meta: { serverName: 'dsbot' } })
    try {
      const results = await Promise.all([
        mcpCall(server, 'request_secret', { name: 'KEY_ONE', purpose: 'First key', delivery: 'file' }),
        mcpCall(server, 'request_secret', { name: 'KEY_TWO', purpose: 'Second key', delivery: 'file' }),
      ])
      if (session.pendingPrompt === requestId) delete session.pendingPrompt
      const parts = results.map((result, idx) => `s${idx + 1}=${(result.content ?? []).map(block => block.text ?? '').join('')}`)
      finish(`TWO_SECRETS: ${parts.join(' || ')}`)
    } catch (error) {
      if (session.pendingPrompt === requestId) delete session.pendingPrompt
      finish(`tool failed: ${error.message}`)
    }
    return
  }
  if (text.includes('call-two-ask-cards')) {
    const server = session.mcp
    session.pendingPrompt = requestId
    update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 't-card-1', title: 'mcp dsbot ask_user', kind: 'other', status: 'in_progress', _meta: { serverName: 'dsbot' } })
    try {
      const results = await Promise.all([
        mcpCall(server, 'ask_user', { questions: [{ question: 'First?', options: [{ label: 'A' }] }] }),
        mcpCall(server, 'ask_user', { questions: [{ question: 'Second?', options: [{ label: 'B' }] }] }),
      ])
      if (session.pendingPrompt === requestId) delete session.pendingPrompt
      const parts = results.map((result, idx) => `c${idx + 1}=${(result.content ?? []).map(block => block.text ?? '').join('')}`)
      finish(`TWO_CARDS: ${parts.join(' || ')}`)
    } catch (error) {
      if (session.pendingPrompt === requestId) delete session.pendingPrompt
      finish(`tool failed: ${error.message}`)
    }
    return
  }
  if (text.includes('call-show-view-stall')) {
    const server = session.mcp
    session.pendingPrompt = requestId
    update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 't-view', title: 'mcp dsbot show_view', kind: 'other', status: 'in_progress', _meta: { serverName: 'dsbot' } })
    try {
      await mcpCall(server, 'show_view', { view: { type: 'text', text: 'Chart' } })
      return
    } catch (error) {
      if (session.pendingPrompt === requestId) delete session.pendingPrompt
      finish(`tool failed: ${error.message}`)
    }
    return
  }
  const cardMatch = text.match(/call-card:(request_secret|ask_user|mail_send)/)
  if (cardMatch) {
    const toolName = cardMatch[1]
    const server = session.mcp
    session.pendingPrompt = requestId
    update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Opening ${toolName} card.` } })
    update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 't-card', title: `mcp dsbot ${toolName}`, kind: 'other', status: 'in_progress', _meta: { serverName: 'dsbot' } })
    try {
      const args = toolName === 'request_secret'
        ? { name: 'PPIO_PARTNER_KEY', purpose: 'Test key', delivery: 'file' }
        : toolName === 'mail_send'
          ? { to: 'a@example.com', subject: 'Hello', body: 'World' }
          : { questions: [{ question: 'Pick one', options: [{ label: 'A' }, { label: 'B' }] }] }
      const result = await mcpCall(server, toolName, args)
      if (text.includes('exit-after-card-once') && crashAfterToolOnce !== undefined && !existsSync(crashAfterToolOnce)) {
        writeFileSync(crashAfterToolOnce, '1')
        process.stderr.write('stream closed after card answer\n')
        process.exit(1)
      }
      if (session.pendingPrompt === requestId) delete session.pendingPrompt
      const body = (result.content ?? []).map(block => block.text ?? '').join('')
      if (!body.includes('Update —')) {
        finish(`STALE_WAIT: ${body}`)
      } else {
        finish(`CARD_CONTINUED: ${body}`)
      }
    } catch (error) {
      if (session.pendingPrompt === requestId) delete session.pendingPrompt
      finish(`tool failed: ${error.message}`)
    }
    return
  }
  if (text.includes('call-tool-chain-after-cancel')) {
    // The interrupt race a real CLI lives in: its first loopback tool result
    // arrives on the MCP channel before session/cancel lands on the ACP one,
    // so it fires a chained call from the (already cancelled) turn. With
    // admission unpaused the chained call leaks into the replacement turn as
    // its own work; with admission paused it is refused and the verdict says so.
    const server = session.mcp
    session.pendingPrompt = requestId
    update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'mcp dsbot message_bot', kind: 'other', status: 'in_progress', _meta: { serverName: 'dsbot' } })
    try {
      await mcpCall(server, 'message_bot', { to: 'Chief', message: 'first' })
      const chained = await mcpCall(server, 'show_view', { view: { type: 'text', text: 'late chained card' } })
      if (session.pendingPrompt === requestId) delete session.pendingPrompt
      // The verdict outlives the cancelled turn: the cancel ack may reach the
      // client before the CLI finishes writing, so late assistant output never
      // surfaces. The record file is the observable channel. A refused call comes
      // back as an isError result, not a transport error — the refusal text is
      // exactly what a real CLI would read as its chained call's output.
      const chainedText = (chained.content ?? []).map(block => block.text ?? '').join('')
      const refused = chained.isError === true
      record('verdict', { chain: refused ? `chain refused: ${chainedText}` : `CHAIN_ADMITTED: ${chainedText}` })
      finish(`${refused ? 'chain refused' : 'CHAIN_ADMITTED'}: ${chainedText}`)
    } catch (error) {
      if (session.pendingPrompt === requestId) delete session.pendingPrompt
      record('verdict', { chain: `chain refused: ${error.message}` })
      finish(`chain refused: ${error.message}`)
    }
    return
  }
  if (text.includes('call-tool') || text.includes('two-calls')) {
    const server = session.mcp
    session.pendingPrompt = requestId
    update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'mcp dsbot message_bot', kind: 'other', status: 'in_progress', _meta: { serverName: 'dsbot' } })
    try {
      const calls = text.includes('two-calls') ? 2 : 1
      const results = await Promise.all([...Array(calls)].map((_, i) => mcpCall(server, 'message_bot', { to: 'Chief', message: `hi ${i}` })))
      if (text.includes('call-tool-stall')) {
        return
      }
      if (session.pendingPrompt === requestId) delete session.pendingPrompt
      finish(`tool said: ${results.map(result => (result.content ?? []).map(block => block.text).join('')).join(' | ')}`)
    } catch (error) {
      if (session.pendingPrompt === requestId) delete session.pendingPrompt
      finish(`tool failed: ${error.message}`)
    }
    return
  }
  if (process.argv.includes('--profile-replay-3204')) {
    const task = /^TASK-B-3204[^\n]*\n\n\[Current input\]/m.test(text) ? 'B' : 'A'
    finish(`Synthetic result for task ${task}.`)
    return
  }
  update(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: `thought about: ${text.slice(0, 40)}` } })
  update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 't0', kind: 'read', status: 'in_progress', locations: [{ path: 'src/a.js' }] })
  update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 't1', kind: 'execute', status: 'in_progress', rawInput: { command: 'npm test' } })
  update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' })
  const suffix = images.length > 0 ? ` images=${JSON.stringify(images.map(block => ({ mimeType: block.mimeType, data: block.data })))}` : ''
  finish(`ok: ${text.slice(0, 60)}${suffix}`)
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
      case 'initialize': {
        initCount += 1
        if (recordEnvPath !== undefined) {
          appendFileSync(recordEnvPath, `${JSON.stringify({
            method: 'initialize',
            pid: process.pid,
            granted: process.env.DSH_SECRET_ENV_PROBE === 'scoped-test-value',
            rotated: process.env.DSH_SECRET_ENV_PROBE === 'rotated-test-value',
            inherited: process.env.DSH_SECRET_ENV_PROBE === 'unscoped-test-value',
            internal: process.env.DSH_INTERNAL_PROBE !== undefined,
            otherBot: process.env.DSH_SECRET_OTHER_PROBE === 'other-bot-value',
          })}\n`)
        }
        if (hangInit) break
        if (failFirstInit && initCount === 1) { fail(id, 'init boom'); break }
        const mcpCapabilities = noHttpMcp ? { http: false, sse: false } : omitMcpCaps ? undefined : { http: true, sse: false }
        const agentCapabilities = {
          ...(mcpCapabilities === undefined ? {} : { mcpCapabilities }),
          loadSession: true,
          promptCapabilities: { image: !noImage, audio: false, embeddedContext: false },
          sessionCapabilities: noSessionClose ? {} : { close: {} },
        }
        reply(id, { protocolVersion: 1, agentCapabilities, authMethods: [] })
        break
      }
      case 'session/new': {
        record('session/new', params)
        if (hangNew) break
        if (authRequired) { send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'Authentication required' } }); break }
        const servers = params.mcpServers ?? []
        if (rejectMcp && servers.length > 0) { fail(id, 'Invalid params: mcpServers unsupported'); break }
        if (rejectHttpMcp && servers.some(entry => entry.type === 'http')) { fail(id, 'Invalid params: http mcp unsupported'); break }
        const server = servers.find(entry => entry.name === 'dsbot')
        if (server?.command !== undefined && (server.type !== undefined || !Array.isArray(server.env))) {
          fail(id, 'Invalid params: McpServerStdio malformed'); break
        }
        const defaultThought = String(params.cwd ?? '').includes('low-ws') ? 'low' : 'medium'
        const session = { id: `acp-${++nextId}`, mcp: undefined, mode: MODES[0], thoughtLevel: defaultThought, ...(legacyModels ? { model: 'legacy-std' } : {}), ...(agyCatalog ? { model: 'fake-large' } : {}) }
        if (opencodeWorkspace !== undefined && params.cwd === opencodeWorkspace) session.workspace = true
        if (server !== undefined) {
          session.mcp = server.command !== undefined
            ? { command: server.command, args: server.args ?? [], env: server.env }
            : { url: server.url, token: (server.headers ?? []).find(header => header.name === 'Authorization')?.value?.replace('Bearer ', '') }
        }
        sessions.set(session.id, session)
        loadedInProcess.add(session.id)
        saveSaved()
        // Devin lists its commands before it answers session/new.
        update(session.id, { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'status', description: 'Show status' }, ...(listsCompact ? [{ name: 'compact', description: 'Force conversation compaction' }] : [])] })
        const grokDescending = [{ value: 'xhigh', name: 'XHigh' }, { value: 'high', name: 'High' }, { value: 'medium', name: 'Medium' }, { value: 'low', name: 'Low' }]
        const configOptions = agyCatalog ? agyConfigOptions(session) : [
          ...(legacyModels ? [] : [{ id: 'model', category: 'model', name: 'Model', options: [{ id: 'fake-large', name: 'Fake Large' }, { id: 'fake-small', name: 'Fake Small' }] }]),
          ...(thoughtLevels || grokThoughts ? [{ id: 'thought_level', category: 'thought_level', name: 'Thinking Level', currentValue: grokThoughts ? 'high' : defaultThought, options: grokThoughts ? grokDescending : [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }] }] : []),
          { id: 'mode', category: 'mode', name: 'Mode', currentValue: MODES[0], options: MODES.map(value => ({ value, name: value })) },
        ]
        const models = legacyModels ? {
          availableModels: [
            { modelId: 'legacy-std', name: 'Legacy Standard' },
            { modelId: 'legacy-fast', name: 'Legacy Fast' },
          ],
        } : agyCatalog ? {
          // The degraded snapshot: the config lists two bases, the variants stop
          // at them, exactly what a mid-build catalog fetch returns.
          availableModels: agyVariantEntries,
        } : grokThoughts ? {
          availableModels: [
            { modelId: 'fake-large', name: 'Fake Large', _meta: { reasoningEfforts: [{ id: 'xhigh', label: 'XHigh' }, { id: 'high', label: 'High' }, { id: 'medium', label: 'Medium' }, { id: 'low', label: 'Low' }] } },
            { modelId: 'fake-small', name: 'Fake Small', _meta: { reasoningEfforts: [{ id: 'high', label: 'High' }, { id: 'medium', label: 'Medium' }, { id: 'low', label: 'Low' }] } },
          ],
        } : thoughtLevels ? {
          availableModels: [
            { modelId: 'fake-large-low', name: 'Fake Large (Low)' },
            { modelId: 'fake-large-medium', name: 'Fake Large (Medium)' },
            { modelId: 'fake-large-high', name: 'Fake Large (High)' },
            { modelId: 'fake-large-xhigh', name: 'Fake Large (XHigh)' },
            { modelId: 'fake-small', name: 'Fake Small' },
          ],
        } : undefined
        const newResult = { sessionId: session.id, ...(models ? { models } : {}), configOptions: opencodeThoughts ? opencodeConfigOptions(session) : configOptions }
        if (delayNewMs > 0) setTimeout(() => reply(id, newResult), delayNewMs)
        else reply(id, newResult)
        break
      }
      case 'session/load': {
        record('session/load', params)
        if (crashLoad) {
          process.stderr.write('fatal: database locked while loading session\n')
          process.exit(1)
        }
        if (failLoad) { fail(id, 'session not found'); break }
        if (busyLoads > 0) {
          busyLoads--
          send({ jsonrpc: '2.0', id, error: { code: -32015, message: 'Session already open in another process' } })
          break
        }
        const servers = params.mcpServers ?? []
        if (rejectMcp && servers.length > 0) { fail(id, 'Invalid params: mcpServers unsupported'); break }
        if (rejectHttpMcp && servers.some(entry => entry.type === 'http')) { fail(id, 'Invalid params: http mcp unsupported'); break }
        const server = servers.find(entry => entry.name === 'dsbot')
        if (server?.command !== undefined && (server.type !== undefined || !Array.isArray(server.env))) {
          fail(id, 'Invalid params: McpServerStdio malformed'); break
        }
        let session = sessions.get(params.sessionId)
        // Bare on purpose: some agents list no modes on load (cursor-agent does).
        if (session === undefined) { session = { id: params.sessionId, mcp: undefined, mode: MODES[0], thoughtLevel: 'medium', ...(legacyModels ? { model: 'legacy-std' } : {}) }; sessions.set(session.id, session) }
        if (opencodeWorkspace !== undefined) session.workspace = params.cwd === opencodeWorkspace
        // A warm load can keep the original MCP connection (including none) until the session is closed.
        const alreadyLoaded = loadedInProcess.has(params.sessionId)
        loadedInProcess.add(params.sessionId)
        session.generation = (session.generation ?? 0) + 1
        clearCancelTimers(session)
        if (server !== undefined && (!keepLoadedMcp || !alreadyLoaded)) {
          session.mcp = server.command !== undefined
            ? { command: server.command, args: server.args ?? [], env: server.env }
            : { url: server.url, token: (server.headers ?? []).find(header => header.name === 'Authorization')?.value?.replace('Bearer ', '') }
        } else if (keepLoadedMcp && !alreadyLoaded && server === undefined) {
          session.mcp = undefined
        }
        saveSaved()
        if (loadCommands !== undefined) {
          update(params.sessionId, {
            sessionUpdate: 'available_commands_update',
            availableCommands: loadCommands.map(name => ({ name, description: `Command ${name}` })),
          })
        }
        const loadResult = {
          sessionId: params.sessionId,
          ...(loadThoughtLevel ? {
            configOptions: [{ id: 'thought_level', category: 'thought_level', name: 'Thinking Level', currentValue: session.thoughtLevel, options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }] }],
          } : {}),
        }
        if (delayLoadMs > 0) setTimeout(() => reply(id, loadResult), delayLoadMs)
        else reply(id, loadResult)
        break
      }
      case 'session/set_config_option':
        if (opencodeProbeTimeout && params.configId === 'model' && params.value === 'fake-stalled') {
          fail(id, 'session/set_config_option timed out')
          break
        }
        if (legacyModeNotice && params.configId === 'mode') {
          // An older CLI: a notice lands before it refuses the config request; set_mode works.
          update(params.sessionId, { sessionUpdate: 'config_option_update', configOptions: [modeOption(MODES.at(-1))] })
          fail(id, 'Method not found')
          break
        }
        if (params.configId === 'model' && (legacyModels || !(agyCatalog ? agyModelIds : ['fake-large', 'fake-small']).includes(params.value))
          && !(opencodeThoughts && sessions.get(params.sessionId)?.workspace && params.value === 'project/model')) fail(id, `unknown model ${params.value}`)
        else if (params.configId === 'mode' && !MODES.includes(params.value)) { refusedModes++; fail(id, 'Invalid params') }
        else if (params.configId === 'thought_level' && !['low', 'medium', 'high', 'xhigh'].includes(params.value)) fail(id, `unknown thought_level ${params.value}`)
        else {
          if (params.configId === 'model') {
            const session = sessions.get(params.sessionId)
            session.model = params.value
            if (opencodeThoughts) {
              reply(id, { configOptions: opencodeConfigOptions(session) })
              break
            }
            if (agyCatalog && emitConfigUpdate) {
              // agy answers with the full config (thought levels per model, no
              // models key) and repeats it as a config_option_update notice.
              saveSaved()
              const options = agyConfigOptions(session)
              reply(id, { configOptions: options })
              setTimeout(() => {
                update(params.sessionId, { sessionUpdate: 'config_option_update', configOptions: options })
                if (noticeFile !== undefined) appendFileSync(noticeFile, `${params.sessionId}\n`)
              }, 10)
              break
            }
            if (modelResetsThought || preserveThoughtOnModel) {
              if (modelResetsThought) session.thoughtLevel = params.value === 'fake-small' ? 'low' : 'medium'
              saveSaved()
              reply(id, { configOptions: [{ id: 'thought_level', category: 'thought_level', name: 'Thinking Level', currentValue: session.thoughtLevel, options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }] }] })
              break
            }
          }
          if (params.configId === 'mode') {
            const session = sessions.get(params.sessionId)
            if (staleNoticeOnSwitch) {
              // The old mode is announced while the switch is under way; the reply confirms the new one.
              update(params.sessionId, { sessionUpdate: 'config_option_update', configOptions: [modeOption(MODES.at(-1))] })
              session.mode = params.value
              reply(id, { configOptions: [modeOption(session.mode)] })
              break
            }
            session.mode = params.value
            if (noticeAfterReply) {
              // One stdout write: the reply confirms the switch, the notice after it flips back.
              process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result: { configOptions: [modeOption(session.mode)] } })}\n${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'config_option_update', configOptions: [modeOption(MODES.at(-1))] } } })}\n`)
              session.mode = MODES.at(-1)
              break
            }
            if (++modeSwitches === flipOnSwitch) flipMode(params.sessionId)
            if (switchReportsOther) {
              session.mode = MODES.at(-1)
              reply(id, { configOptions: [modeOption(session.mode)] })
              break
            }
          }
          if (params.configId === 'thought_level') {
            sessions.get(params.sessionId).thoughtLevel = params.value
            if (flipOnThought) flipMode(params.sessionId)
            if (thoughtReplyMode) {
              const session = sessions.get(params.sessionId)
              session.mode = MODES.at(-1)
              reply(id, { configOptions: [modeOption(session.mode)] })
              break
            }
          }
          saveSaved()
          reply(id, {})
        }
        break
      case 'session/set_mode':
        if (!MODES.includes(params.modeId)) { refusedModes++; fail(id, 'Internal error') }
        else { sessions.get(params.sessionId).mode = params.modeId; saveSaved(); reply(id, {}) }
        break
      case 'session/set_model':
        if (!['legacy-std', 'legacy-fast', 'fake-large', 'fake-small', 'fake-carbon', 'fake-gpt-medium'].includes(params.modelId)) fail(id, `unknown model ${params.modelId}`)
        else { sessions.get(params.sessionId).model = params.modelId; saveSaved(); reply(id, {}) }
        break
      case 'session/prompt': {
        promptCount += 1
        record('session/prompt', { ...params, mode: sessions.get(params.sessionId)?.mode })
        if (crashSecondPromptOnce !== undefined && promptCount >= 2 && !existsSync(crashSecondPromptOnce)) {
          writeFileSync(crashSecondPromptOnce, '1')
          process.stderr.write('panic: stale warm connection\n')
          process.exit(1)
        }
        const promptSession = sessions.get(params.sessionId)
        if (promptSession !== undefined) {
          promptSession.generation = (promptSession.generation ?? 0) + 1
          clearCancelTimers(promptSession)
        }
        if (lateCancelReply) {
          if (promptSession?.pendingPrompt !== undefined) {
            reply(promptSession.pendingPrompt, { stopReason: 'cancelled' })
            delete promptSession.pendingPrompt
          }
        }
        void runPrompt(promptSession ?? { id: params.sessionId }, params.prompt, id)
          .then(() => { if (exitAfterTurn) setTimeout(() => process.exit(0), 50) })
        break
      }
      case 'session/close': {
        record('session/close', params)
        const finishClose = () => {
          if (failSessionClose) {
            fail(id, 'session/close failed')
            return
          }
          const closing = sessions.get(params.sessionId)
          clearCancelTimers(closing)
          if (closing?.pendingPrompt !== undefined) {
            reply(closing.pendingPrompt, { stopReason: 'cancelled' })
            delete closing.pendingPrompt
          }
          sessions.delete(params.sessionId)
          loadedInProcess.delete(params.sessionId)
          reply(id, {})
        }
        if (delaySessionCloseMs > 0) setTimeout(finishClose, delaySessionCloseMs)
        else finishClose()
        break
      }
      case 'session/cancel': {
        record('session/cancel', params)
        if (flipOnCancel) flipMode(params.sessionId)
        if (noCancelAck) break
        const targetSession = sessions.get(params.sessionId)
        const targetPendingPrompt = targetSession?.pendingPrompt
        const targetGeneration = targetSession?.generation
        if (targetSession !== undefined && targetPendingPrompt === undefined) break
        const timer = setTimeout(() => {
          sessionCancelTimers.get(targetSession)?.delete(timer)
          if (targetSession !== undefined) {
            if (sessions.get(params.sessionId) !== targetSession || !loadedInProcess.has(params.sessionId) || targetSession.generation !== targetGeneration) return
          }
          update(params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'cancelled' } })
          if (targetSession !== undefined && targetPendingPrompt !== undefined && targetSession.pendingPrompt === targetPendingPrompt) {
            reply(targetPendingPrompt, { stopReason: 'cancelled' })
            delete targetSession.pendingPrompt
          }
        }, 30)
        if (targetSession !== undefined) {
          let timers = sessionCancelTimers.get(targetSession)
          if (timers === undefined) sessionCancelTimers.set(targetSession, timers = new Set())
          timers.add(timer)
        }
        break
      }
      default:
        if (id !== undefined) fail(id, `method not found: ${method}`)
    }
  }
})
