import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { ClaudeEngine } from '../src/host/local-agents/claude.js'

const user = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })

function writeFakeClaude(dir, name = 'fake-claude-askuser.mjs') {
  const scriptPath = join(dir, name)
  writeFileSync(scriptPath, `import { appendFileSync } from 'node:fs'

const args = process.argv.slice(2)
const logPath = process.env.FAKE_CLAUDE_LOG
if (logPath) appendFileSync(logPath, JSON.stringify({ argv: args }) + '\\n')

if (process.env.REJECT_DISALLOWED_TOOLS === '1' && args.includes('--disallowedTools')) {
  process.stderr.write("error: unknown option '--disallowedTools'\\n")
  process.exit(1)
}

if (process.env.ALWAYS_FAIL_DISALLOWED_STDERR === '1') {
  process.stderr.write("error: unknown option '--disallowedTools'\\n")
  process.exit(1)
}

const sessionId = 'claude-test-' + Math.random().toString(36).slice(2)
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n')
send({ type: 'system', subtype: 'init', session_id: sessionId })

let rest = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  rest += chunk
  let at
  while ((at = rest.indexOf('\\n')) !== -1) {
    const line = rest.slice(0, at).trim()
    rest = rest.slice(at + 1)
    if (!line) continue
    let msg
    try { msg = JSON.parse(line) } catch { continue }

    if (msg.type === 'control_response') {
      const res = msg.response?.response
      const textOut = 'control_response:' + JSON.stringify({ request_id: msg.response?.request_id, response: res })
      send({ type: 'assistant', message: { content: [{ type: 'text', text: textOut }] } })
      send({ type: 'result', subtype: 'success', session_id: sessionId, result: textOut, usage: { input_tokens: 5, output_tokens: 3 } })
      continue
    }

    if (msg.type !== 'user') continue
    const blocks = msg.message?.content ?? []
    const text = blocks.filter(b => b.type === 'text').map(b => b.text ?? '').join('\\n')

    if (text.includes('trigger-ask-user-question')) {
      send({
        type: 'control_request',
        request_id: 'cr-ask-1',
        request: {
          subtype: 'can_use_tool',
          tool_name: 'AskUserQuestion',
          input: { questions: [{ question: 'Which option?', header: 'Option', options: [{ label: 'A', description: 'Option A' }] }] },
        },
      })
      continue
    }

    if (text.includes('trigger-bash')) {
      send({
        type: 'control_request',
        request_id: 'cr-bash-1',
        request: {
          subtype: 'can_use_tool',
          tool_name: 'Bash',
          input: { command: 'echo hello' },
        },
      })
      continue
    }

    if (text.includes('trigger-edit')) {
      send({
        type: 'control_request',
        request_id: 'cr-edit-1',
        request: {
          subtype: 'can_use_tool',
          tool_name: 'Edit',
          input: { file_path: 'README.md', old_string: 'a', new_string: 'b' },
        },
      })
      continue
    }

    const out = 'argv:' + JSON.stringify(args)
    send({ type: 'assistant', message: { content: [{ type: 'text', text: out }] } })
    send({ type: 'result', subtype: 'success', session_id: sessionId, result: out, usage: { input_tokens: 5, output_tokens: 3 } })
  }
})
`)
  return scriptPath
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

function makeClaudeAdapter({ scriptPath, cwd, preset = 'workspace-write', env = {} }) {
  const records = {}
  const adapter = new LocalAgentAdapter({
    rt: { warn: () => {} },
    findExecutable: path => path,
    spawnEngine: (_kind, route, spec) => new ClaudeEngine(
      route,
      { ...spec, command: process.execPath, args: [scriptPath], env },
      { findExecutable: path => path },
    ),
    record: sessionId => records[sessionId],
    saveRecord: (sessionId, record) => { records[sessionId] = record },
    presetFor: () => preset,
    reviewFor: () => false,
    cwdFor: async () => cwd,
    probeCwd: () => cwd,
    toolsFor: () => [{
      name: 'ask_user',
      description: 'Ask the user a structured question',
      parameters: { type: 'object', properties: { prompt: { type: 'string' } } },
    }],
  })
  return { adapter, records }
}

const toolResult = (id, callId, text, isError = false) => ({
  id,
  role: 'tool',
  content: [{ type: 'text', text }],
  toolCallId: callId,
  isError,
  source: { kind: 'tool', callId },
})

// Node's own rmSync retries are nearly useless on Windows: the C++ retry loop
// computes its sleep as `Sleep(i * retryDelay / 1000)` — integer math in whole
// seconds, so every retry under ~20 attempts x 50ms sleeps ZERO milliseconds.
// Meanwhile engine.close()/adapter.dispose() only ASK the CLI child to die
// (taskkill on Windows): the process still holds files in the temp directory
// briefly after disposal resolves, and a recursive delete hits EPERM. A real
// asynchronous backoff loop is the only retry that actually waits the process
// out — which is also why every teardown in this file disposes BEFORE it
// removes: node:test runs t.after hooks FIFO, in registration order, so the
// removal must be registered after (or inside the same hook as) every disposer.
const RM_RETRY_MS = 5_000
async function rmrf(path) {
  const deadline = Date.now() + RM_RETRY_MS
  for (;;) {
    try {
      rmSync(path, { recursive: true, force: true })
      return
    } catch (error) {
      if (!['EPERM', 'EBUSY', 'ENOTEMPTY', 'EACCES'].includes(error?.code) || Date.now() >= deadline) throw error
      await new Promise(resolve => setTimeout(resolve, 50))
    }
  }
}

async function teardown(disposers, dir) {
  let firstError
  for (const dispose of disposers) {
    try {
      await dispose()
    } catch (error) {
      firstError ??= error
    }
  }
  try {
    await rmrf(dir)
  } catch (error) {
    firstError ??= error
  }
  if (firstError !== undefined) throw firstError
}

test('claude: spawn argv includes --disallowedTools AskUserQuestion with and without MCP (#3315)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-claude-askuser-argv-'))
  const scriptPath = writeFakeClaude(dir)
  const engine = new ClaudeEngine(
    'local-claude-code',
    { name: 'Claude Code', kind: 'claude', command: process.execPath, args: [scriptPath] },
    { findExecutable: path => path },
  )
  t.after(() => teardown([() => engine.close()], dir))

  // Case 1: with MCP configured
  const sWithMcp = await engine.open('s-with-mcp', {
    cwd: dir,
    mcp: { url: 'http://127.0.0.1:4321/mcp', token: 'secret-token' },
  })
  await engine.prompt(sWithMcp, [{ type: 'text', text: 'check-args' }])
  let textWithMcp = ''
  for (;;) {
    const event = await sWithMcp.next()
    if (event.type === 'text') textWithMcp += event.text
    if (event.type === 'done' || event.type === 'error') break
  }
  const argvWithMcp = JSON.parse(textWithMcp.replace(/^argv:/, ''))
  assert.equal(argvWithMcp[argvWithMcp.indexOf('--permission-prompt-tool') + 1], 'stdio')
  assert.equal(argvWithMcp[argvWithMcp.indexOf('--disallowedTools') + 1], 'AskUserQuestion')
  assert.equal(argvWithMcp[argvWithMcp.indexOf('--allowedTools') + 1], 'mcp__dsbot')

  // Case 2: without MCP (still headless --print mode, so AskUserQuestion must be disallowed)
  const sNoMcp = await engine.open('s-no-mcp', { cwd: dir, mcp: undefined })
  await engine.prompt(sNoMcp, [{ type: 'text', text: 'check-args' }])
  let textNoMcp = ''
  for (;;) {
    const event = await sNoMcp.next()
    if (event.type === 'text') textNoMcp += event.text
    if (event.type === 'done' || event.type === 'error') break
  }
  const argvNoMcp = JSON.parse(textNoMcp.replace(/^argv:/, ''))
  assert.equal(argvNoMcp[argvNoMcp.indexOf('--disallowedTools') + 1], 'AskUserQuestion')
  assert.equal(argvNoMcp.includes('--allowedTools'), false)
})

test('claude: older CLI rejecting --disallowedTools falls back cleanly once without looping (#3315)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-claude-askuser-fallback-'))
  const logPath = join(dir, 'spawns.jsonl')
  const scriptPath = writeFakeClaude(dir)
  const { adapter } = makeClaudeAdapter({
    scriptPath,
    cwd: dir,
    env: { REJECT_DISALLOWED_TOOLS: '1', FAKE_CLAUDE_LOG: logPath },
  })
  const fallbackDisposers = [() => adapter.dispose()]
  t.after(() => teardown(fallbackDisposers, dir))

  const out = await collect(adapter.stream({
    provider: 'local-claude-code',
    model: 'default',
    sessionId: 's-fallback',
    messages: [user('m1', 'hello')],
    tools: [{ name: 'ask_user' }],
    signal: AbortSignal.timeout(15_000),
  }))

  assert.equal(out.finish?.kind, 'stop')
  const engine = adapter.engines.get('local-claude-code')
  assert.equal(engine.noDisallowedTools, true)

  const spawns = readFileSync(logPath, 'utf8').trim().split('\n').map(line => JSON.parse(line).argv)
  assert.equal(spawns.length, 2, 'must spawn once with --disallowedTools and retry once without it')
  assert.equal(spawns[0][spawns[0].indexOf('--disallowedTools') + 1], 'AskUserQuestion')
  assert.equal(spawns[1].includes('--disallowedTools'), false)

  // Verify non-looping: once engine.noDisallowedTools is true, a later error mentioning
  // --disallowedTools on stderr does NOT set cliFlagUnsupported again.
  const loopEngine = new ClaudeEngine(
    'local-claude-code',
    {
      name: 'Claude Code',
      kind: 'claude',
      command: process.execPath,
      args: [scriptPath],
      env: { ALWAYS_FAIL_DISALLOWED_STDERR: '1' },
    },
    { findExecutable: path => path },
  )
  fallbackDisposers.push(() => loopEngine.close())
  loopEngine.noDisallowedTools = true
  const session = await loopEngine.open('s-no-loop', { cwd: dir })
  let errEvent
  for (;;) {
    const event = await session.next()
    if (event.type === 'error') { errEvent = event; break }
  }
  assert.ok(errEvent)
  assert.notEqual(session.cliFlagUnsupported, true)
})

test('claude: can_use_tool for AskUserQuestion is denied immediately without an approval card (#3315)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-claude-askuser-deny-'))
  const scriptPath = writeFakeClaude(dir)
  const engine = new ClaudeEngine(
    'local-claude-code',
    { name: 'Claude Code', kind: 'claude', command: process.execPath, args: [scriptPath] },
    { findExecutable: path => path },
  )
  t.after(() => teardown([() => engine.close()], dir))

  // Case 1: MCP active — denies with guidance to use ask_user (mcp__dsbot__ask_user)
  const sMcp = await engine.open('s-mcp', {
    cwd: dir,
    mcp: { url: 'http://127.0.0.1:4321/mcp', token: 'tok' },
  })
  await engine.prompt(sMcp, [{ type: 'text', text: 'trigger-ask-user-question' }])
  const mcpEvents = []
  for (;;) {
    const event = await sMcp.next()
    mcpEvents.push(event)
    if (event.type === 'done' || event.type === 'error') break
  }
  assert.equal(mcpEvents.some(e => e.type === 'permission'), false, 'must not emit a permission card for AskUserQuestion')
  assert.equal(sMcp.pendingPermissions.size, 0)
  const mcpText = mcpEvents.filter(e => e.type === 'text').map(e => e.text).join('')
  const mcpResp = JSON.parse(mcpText.replace(/^control_response:/, ''))
  assert.equal(mcpResp.request_id, 'cr-ask-1')
  assert.equal(mcpResp.response.behavior, 'deny')
  assert.match(mcpResp.response.message, /ask_user/)
  assert.match(mcpResp.response.message, /headless/i)

  // Case 2: MCP inactive — denies with guidance to ask in plain text (no ask_user tool hint)
  const sNoMcp = await engine.open('s-no-mcp', { cwd: dir, mcp: undefined })
  await engine.prompt(sNoMcp, [{ type: 'text', text: 'trigger-ask-user-question' }])
  const noMcpEvents = []
  for (;;) {
    const event = await sNoMcp.next()
    noMcpEvents.push(event)
    if (event.type === 'done' || event.type === 'error') break
  }
  assert.equal(noMcpEvents.some(e => e.type === 'permission'), false)
  assert.equal(sNoMcp.pendingPermissions.size, 0)
  const noMcpText = noMcpEvents.filter(e => e.type === 'text').map(e => e.text).join('')
  const noMcpResp = JSON.parse(noMcpText.replace(/^control_response:/, ''))
  assert.equal(noMcpResp.request_id, 'cr-ask-1')
  assert.equal(noMcpResp.response.behavior, 'deny')
  assert.doesNotMatch(noMcpResp.response.message, /ask_user/)
  assert.match(noMcpResp.response.message, /plain text/i)
})

test('claude: adapter denies AskUserQuestion even under workspace-write and full-access presets (#3315)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-claude-askuser-presets-'))
  const scriptPath = writeFakeClaude(dir)
  // t.after hooks run FIFO in registration order: the adapters are disposed
  // FIRST and the directory is removed LAST, inside this one hook, so Windows
  // never sees a live CLI child pinning the directory during the delete.
  const disposers = []
  t.after(() => teardown(disposers, dir))

  for (const preset of ['workspace-write', 'full-access']) {
    const { adapter } = makeClaudeAdapter({
      scriptPath,
      cwd: dir,
      preset,
      env: { REJECT_DISALLOWED_TOOLS: '1' },
    })
    disposers.push(() => adapter.dispose())

    const out = await collect(adapter.stream({
      provider: 'local-claude-code',
      model: 'default',
      sessionId: `s-${preset}`,
      messages: [user('m1', 'trigger-ask-user-question')],
      tools: [{ name: 'ask_user' }],
      signal: AbortSignal.timeout(15_000),
    }))
    assert.equal(out.finish?.kind, 'stop', `preset=${preset} must finish without emitting approval card`)
    assert.equal(out.calls.length, 0, `preset=${preset} must not emit approve_agent_action`)
    const resp = JSON.parse(out.text.replace(/^control_response:/, ''))
    assert.equal(resp.response.behavior, 'deny')
    assert.match(resp.response.message, /ask_user/)
  }
})

test('claude: normal tool can_use_tool requests (Bash, Edit) still emit permission cards (#3315)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-claude-askuser-normal-'))
  const scriptPath = writeFakeClaude(dir)
  const { adapter } = makeClaudeAdapter({ scriptPath, cwd: dir, preset: 'workspace-write' })
  t.after(() => teardown([() => adapter.dispose()], dir))

  // Bash -> approve_agent_action -> allow
  const bashAsk = await collect(adapter.stream({
    provider: 'local-claude-code',
    model: 'default',
    sessionId: 's-bash',
    messages: [user('m1', 'trigger-bash')],
    tools: [{ name: 'ask_user' }],
    signal: AbortSignal.timeout(15_000),
  }))
  assert.equal(bashAsk.finish?.kind, 'tool-calls')
  assert.equal(bashAsk.calls.length, 1)
  assert.equal(bashAsk.calls[0].name, 'approve_agent_action')
  const bashAllowed = await collect(adapter.stream({
    provider: 'local-claude-code',
    model: 'default',
    sessionId: 's-bash',
    messages: [user('m1', 'trigger-bash'), toolResult('m2', bashAsk.calls[0].id, JSON.stringify({ decision: 'allow' }))],
    tools: [{ name: 'ask_user' }],
    signal: AbortSignal.timeout(15_000),
  }))
  assert.equal(bashAllowed.finish?.kind, 'stop')
  const bashResp = JSON.parse(bashAllowed.text.replace(/^control_response:/, ''))
  assert.equal(bashResp.response.behavior, 'allow')
  assert.deepEqual(bashResp.response.updatedInput, { command: 'echo hello' })

  // Edit -> approve_agent_action -> deny
  const editAsk = await collect(adapter.stream({
    provider: 'local-claude-code',
    model: 'default',
    sessionId: 's-edit',
    messages: [user('m1', 'trigger-edit')],
    tools: [{ name: 'ask_user' }],
    signal: AbortSignal.timeout(15_000),
  }))
  assert.equal(editAsk.finish?.kind, 'tool-calls')
  assert.equal(editAsk.calls.length, 1)
  assert.equal(editAsk.calls[0].name, 'approve_agent_action')
  const editDenied = await collect(adapter.stream({
    provider: 'local-claude-code',
    model: 'default',
    sessionId: 's-edit',
    messages: [user('m1', 'trigger-edit'), toolResult('m2', editAsk.calls[0].id, 'denied', true)],
    tools: [{ name: 'ask_user' }],
    signal: AbortSignal.timeout(15_000),
  }))
  assert.equal(editDenied.finish?.kind, 'stop')
  const editResp = JSON.parse(editDenied.text.replace(/^control_response:/, ''))
  assert.equal(editResp.response.behavior, 'deny')
  assert.equal(editResp.response.message, 'The user denied this action.')
})
