// A fake Claude Code for tests: stream-json both ways. Prints the init system
// line, then answers each user message with thinking + text + result events.
//
// Turn fidelity: like the real CLI, user input that arrives while the process
// waits on a tool_result is NOT consumed mid-turn — the real CLI never reads
// stdin in that state, so anything written then is invisible to it until it
// loops back to reading input. This fixture mimics that with an explicit
// input queue: mid-tool-wait input waits for the turn boundary, exactly the
// window #1170 is about. A test can additionally pass --drop-mid-tool-input
// to model the input falling on the floor entirely (the failure mode the fix
// must no longer trigger).
import { spawnSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'

const sessionId = `claude-${Math.random().toString(36).slice(2)}`
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`)

const dropMidToolInput = process.argv.includes('--drop-mid-tool-input')
const recordAt = process.argv.indexOf('--record-stdin')
const recordStdinPath = recordAt === -1 ? undefined : process.argv[recordAt + 1]

// The MCP config arrives as a single JSON argument after --mcp-config.
const mcpConfigAt = process.argv.indexOf('--mcp-config')
let mcpServer
if (mcpConfigAt !== -1) {
  try { mcpServer = JSON.parse(process.argv[mcpConfigAt + 1])?.mcpServers?.dsbot } catch {}
}
async function mcpCall(name, args) {
  if (mcpServer?.url === undefined) throw new Error('no mcp server')
  const headers = { 'content-type': 'application/json', authorization: mcpServer.headers?.Authorization ?? '' }
  const post = (body) => fetch(mcpServer.url, { method: 'POST', headers, body: JSON.stringify(body) })
  await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'fake-claude', version: '1' } } })
  const response = await post({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } })
  const text = await response.text()
  const line = text.split('\n').map(row => row.trim()).find(row => row.startsWith('data: ') && row.includes('"result"'))
  return JSON.parse(line.slice(6)).result
}

send({ type: 'system', subtype: 'init', session_id: sessionId })

// stdin lines queue behind an open tool wait: the CLI only consumes them once
// its turn closes. With --drop-mid-tool-input they are discarded instead —
// the pre-fix failure mode.
let waitingToolUse = null
const inputQueue = []

function handle(message) {
    if (message.type === 'control_request' && message.request?.subtype === 'interrupt') {
      send({ type: 'result', subtype: 'success', session_id: sessionId, result: 'interrupted', usage: { input_tokens: 1, output_tokens: 1 } })
      return
    }
    if (message.type === 'control_response') {
      const res = message.response?.response
      const textOut = `perm:${JSON.stringify(res)}`
      send({ type: 'assistant', message: { content: [{ type: 'text', text: textOut }] } })
      send({ type: 'result', subtype: 'success', session_id: sessionId, result: textOut, usage: { input_tokens: 10, output_tokens: 5 } })
      return
    }
    if (message.type !== 'user') return
    const blocks = message.message?.content ?? []
    if (!Array.isArray(blocks) || blocks.length === 0) {
      send({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: sessionId, result: 'empty user message content' })
      return
    }
    if (blocks.length > 1 && blocks.some(block => block.type === 'text' && block.text === '')) {
      send({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: sessionId, result: 'text content blocks must be non-empty' })
      return
    }
    const badImage = blocks.find(block => block.type === 'image' && (block.source?.type !== 'base64' || typeof block.source?.media_type !== 'string' || typeof block.source?.data !== 'string' || block.source.data.startsWith('data:')))
    if (badImage !== undefined) {
      send({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: sessionId, result: 'invalid anthropic image block' })
      return
    }
    const images = blocks.filter(block => block.type === 'image').map(block => ({ mediaType: block.source.media_type, data: block.source.data }))
    const text = blocks.filter(block => block.type === 'text').map(block => block.text ?? '').join('\n')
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
      const textOut = (probe.stdout ?? '').trim()
      send({ type: 'assistant', message: { content: [{ type: 'text', text: textOut }] } })
      send({ type: 'result', subtype: 'success', session_id: sessionId, result: textOut, usage: { input_tokens: 10, output_tokens: 5 } })
      return
    }
    if (text.includes('stall-claude-tool')) {
      send({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash' }] } })
      if (text.includes('after-result')) {
        send({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'done' }] } })
      }
      return
    }
    if (text.includes('call-secret-card')) {
      send({ type: 'assistant', parent_tool_use_id: null, message: { id: 'm-secret-call', content: [{ type: 'tool_use', id: 'toolu_secret', name: 'mcp__dsbot__request_secret', input: { name: 'PPIO_PARTNER_KEY', purpose: 'Test key', delivery: 'file' } }], stop_reason: 'tool_use' } })
      waitingToolUse = 'toolu_secret'
      void mcpCall('request_secret', { name: 'PPIO_PARTNER_KEY', purpose: 'Test key', delivery: 'file' }).then((result) => {
        const content = (result?.content ?? []).map(block => block.text ?? '').join('') || 'no result'
        send({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_secret', content }] } })
        const textOut = content.includes('Update —') ? `CARD_CONTINUED: ${content}` : `STALE_WAIT: ${content}`
        send({ type: 'assistant', parent_tool_use_id: null, message: { id: 'm-secret-answer', content: [{ type: 'text', text: textOut }], stop_reason: 'end_turn' } })
        send({ type: 'result', subtype: 'success', is_error: false, session_id: sessionId, result: textOut, usage: { input_tokens: 10, output_tokens: 5 } })
        waitingToolUse = null
      })
      return
    }
    if (text.includes('call-tool')) {
      // The CLI invokes DS Bot's loopback MCP server: the turn parks until the
      // tool result comes back. Input written to stdin in that window must not
      // be consumed yet — queued, and only handled once the turn closes.
      send({ type: 'assistant', parent_tool_use_id: null, message: { id: 'm-mcp-call', content: [{ type: 'tool_use', id: 'toolu_mcp', name: 'mcp__dsbot__message_bot', input: { to: 'River', message: 'ping' } }], stop_reason: 'tool_use' } })
      waitingToolUse = 'toolu_mcp'
      void mcpCall('message_bot', { to: 'River', message: 'ping' }).then((result) => {
        const content = (result?.content ?? []).map(block => block.text ?? '').join('') || 'no result'
        send({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_mcp', content }] } })
        const textOut = `tool said: ${content}`
        send({ type: 'assistant', parent_tool_use_id: null, message: { id: 'm-mcp-answer', content: [{ type: 'text', text: textOut }], stop_reason: 'end_turn' } })
        send({ type: 'result', subtype: 'success', is_error: false, session_id: sessionId, result: textOut, usage: { input_tokens: 10, output_tokens: 5 } })
        waitingToolUse = null
        // The turn is over: whatever queued on stdin while the CLI waited is
        // read now, in order.
        while (inputQueue.length > 0) handle(inputQueue.shift())
      }, () => {
        send({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_mcp', content: 'mcp call failed', is_error: true }] } })
        send({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: sessionId, result: 'mcp call failed' })
        waitingToolUse = null
        while (inputQueue.length > 0) handle(inputQueue.shift())
      })
      return
    }
    if (text.includes('ask-claude-perm')) {
      send({ type: 'control_request', request_id: 'cr-1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'rm -rf /tmp/test' } } })
      return
    }
    if (text.includes('hang-tool-use')) {
      send({ type: 'assistant', parent_tool_use_id: null, message: { id: 'm-tool-hang', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'sleep 660' } }], stop_reason: 'tool_use' } })
      return
    }
    if (text.includes('tool-result-then-hang')) {
      send({ type: 'assistant', parent_tool_use_id: null, message: { id: 'm-tool-done-hang', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'echo hi' } }], stop_reason: 'tool_use' } })
      setTimeout(() => {
        send({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'hi' }] } })
      }, 40)
      return
    }
    if (text.includes('tool-result-complete-late')) {
      send({ type: 'assistant', parent_tool_use_id: null, message: { id: 'm-tool-late', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'sleep 1' } }], stop_reason: 'tool_use' } })
      setTimeout(() => {
        send({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'finished' }] } })
        send({ type: 'assistant', parent_tool_use_id: null, message: { id: 'm-tool-late-2', content: [{ type: 'text', text: 'done after long tool' }], stop_reason: 'end_turn' } })
        send({ type: 'result', subtype: 'success', is_error: false, session_id: sessionId, result: 'done after long tool', usage: { input_tokens: 10, output_tokens: 5 } })
      }, 700)
      return
    }
    if (text.includes('tool-result-near-idle-then-finish')) {
      send({ type: 'assistant', parent_tool_use_id: null, message: { id: 'm-tool-near', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'echo near' } }], stop_reason: 'tool_use' } })
      setTimeout(() => {
        send({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'near-done' }] } })
      }, 300)
      setTimeout(() => {
        send({ type: 'assistant', parent_tool_use_id: null, message: { id: 'm-tool-near-2', content: [{ type: 'text', text: 'done after idle reset' }], stop_reason: 'end_turn' } })
        send({ type: 'result', subtype: 'success', is_error: false, session_id: sessionId, result: 'done after idle reset', usage: { input_tokens: 10, output_tokens: 5 } })
      }, 550)
      return
    }
    if (text.includes('tool-result-past-idle-then-finish')) {
      send({ type: 'assistant', parent_tool_use_id: null, message: { id: 'm-tool-past', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'echo past' } }], stop_reason: 'tool_use' } })
      setTimeout(() => {
        send({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'past-done' }] } })
      }, 550)
      setTimeout(() => {
        send({ type: 'assistant', parent_tool_use_id: null, message: { id: 'm-tool-past-2', content: [{ type: 'text', text: 'done after late tool_result' }], stop_reason: 'end_turn' } })
        send({ type: 'result', subtype: 'success', is_error: false, session_id: sessionId, result: 'done after late tool_result', usage: { input_tokens: 10, output_tokens: 5 } })
      }, 750)
      return
    }
    if (text.includes('hang-api-retry')) {
      let attempt = 1
      send({ type: 'system', subtype: 'api_retry', attempt })
      const timer = setInterval(() => {
        attempt += 1
        send({ type: 'system', subtype: 'api_retry', attempt })
      }, 120)
      timer.unref?.()
      return
    }
    if (text.includes('api-retry-then-hang-after-stream')) {
      send({ type: 'system', subtype: 'api_retry', attempt: 1 })
      setTimeout(() => {
        send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: 'm-retry-cleared', usage: { input_tokens: 5, output_tokens: 1 } } } })
        send({ type: 'assistant', parent_tool_use_id: null, message: { id: 'm-retry-cleared', content: [{ type: 'text', text: 'partial' }], stop_reason: null } })
      }, 40)
      return
    }
    if (text.includes('api-retry-clear-after-idle-then-hang')) {
      send({ type: 'system', subtype: 'api_retry', attempt: 1 })
      setTimeout(() => {
        send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: 'm-retry-late-clear' } } })
      }, 500)
      return
    }
    if (text.includes('result-success-is-error')) {
      send({ type: 'result', subtype: 'success', is_error: true, session_id: sessionId, result: 'API Error: 529 overloaded_error' })
      return
    }
    const suffix = images.length > 0 ? ` images=${JSON.stringify(images)}` : ''
    // "meta-claude" narrates discovery plumbing among real work: search_tool/use_tool
    // are the transient noise, Read and Write the visible activity.
    const tools = text.includes('meta-claude')
      ? [{ type: 'tool_use', name: 'search_tool', input: { query: 'dsbot schedule_create' } }, { type: 'tool_use', name: 'use_tool', input: { description: 'dsbot__schedule_create' } }, { type: 'tool_use', name: 'Read' }, { type: 'tool_use', name: 'Write', input: { file_path: 'src/b.js' } }]
      : [{ type: 'tool_use', name: 'Read' }]
    send({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: `thought about: ${text.slice(0, 40)}` }, ...tools, { type: 'text', text: `ok: ${text.slice(0, 60)}${suffix}` }] } })
    send({ type: 'result', subtype: 'success', session_id: sessionId, result: `ok: ${text.slice(0, 60)}${suffix}`, usage: { input_tokens: 10, output_tokens: 5 } })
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
    if (recordStdinPath !== undefined) {
      try { appendFileSync(recordStdinPath, `${line}\n`) } catch {}
    }
    // While the CLI waits on a tool_result it is not reading stdin: the input
    // either queues for the next turn boundary or — with the drop flag — is
    // lost entirely. Control responses must pass through: they ARE the result.
    if (waitingToolUse !== null && message.type === 'user'
      && !(message.message?.content ?? []).some(block => block?.type === 'tool_result')) {
      if (!dropMidToolInput) inputQueue.push(message)
      continue
    }
    handle(message)
  }
})