// A fake Claude Code for tests: stream-json both ways. Prints the init system
// line, then answers each user message with thinking + text + result events.
const sessionId = `claude-${Math.random().toString(36).slice(2)}`
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`)

send({ type: 'system', subtype: 'init', session_id: sessionId })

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
    if (message.type === 'control_request' && message.request?.subtype === 'interrupt') {
      send({ type: 'result', subtype: 'success', session_id: sessionId, result: 'interrupted', usage: { input_tokens: 1, output_tokens: 1 } })
      continue
    }
    if (message.type === 'control_response') {
      const res = message.response?.response
      const textOut = `perm:${JSON.stringify(res)}`
      send({ type: 'assistant', message: { content: [{ type: 'text', text: textOut }] } })
      send({ type: 'result', subtype: 'success', session_id: sessionId, result: textOut, usage: { input_tokens: 10, output_tokens: 5 } })
      continue
    }
    if (message.type !== 'user') continue
    const blocks = message.message?.content ?? []
    if (!Array.isArray(blocks) || blocks.length === 0) {
      send({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: sessionId, result: 'empty user message content' })
      continue
    }
    if (blocks.length > 1 && blocks.some(block => block.type === 'text' && block.text === '')) {
      send({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: sessionId, result: 'text content blocks must be non-empty' })
      continue
    }
    const badImage = blocks.find(block => block.type === 'image' && (block.source?.type !== 'base64' || typeof block.source?.media_type !== 'string' || typeof block.source?.data !== 'string' || block.source.data.startsWith('data:')))
    if (badImage !== undefined) {
      send({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: sessionId, result: 'invalid anthropic image block' })
      continue
    }
    const images = blocks.filter(block => block.type === 'image').map(block => ({ mediaType: block.source.media_type, data: block.source.data }))
    const text = blocks.filter(block => block.type === 'text').map(block => block.text ?? '').join('\n')
    if (text.includes('stall-claude-tool')) {
      send({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash' }] } })
      if (text.includes('after-result')) {
        send({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'done' }] } })
      }
      continue
    }
    if (text.includes('ask-claude-perm')) {
      send({ type: 'control_request', request_id: 'cr-1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'rm -rf /tmp/test' } } })
      continue
    }
    if (text.includes('hang-tool-use')) {
      send({ type: 'assistant', parent_tool_use_id: null, message: { id: 'm-tool-hang', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'sleep 660' } }], stop_reason: 'tool_use' } })
      continue
    }
    if (text.includes('tool-result-then-hang')) {
      send({ type: 'assistant', parent_tool_use_id: null, message: { id: 'm-tool-done-hang', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'echo hi' } }], stop_reason: 'tool_use' } })
      setTimeout(() => {
        send({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'hi' }] } })
      }, 40)
      continue
    }
    if (text.includes('tool-result-complete-late')) {
      send({ type: 'assistant', parent_tool_use_id: null, message: { id: 'm-tool-late', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'sleep 1' } }], stop_reason: 'tool_use' } })
      setTimeout(() => {
        send({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'finished' }] } })
        send({ type: 'assistant', parent_tool_use_id: null, message: { id: 'm-tool-late-2', content: [{ type: 'text', text: 'done after long tool' }], stop_reason: 'end_turn' } })
        send({ type: 'result', subtype: 'success', is_error: false, session_id: sessionId, result: 'done after long tool', usage: { input_tokens: 10, output_tokens: 5 } })
      }, 700)
      continue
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
      continue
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
      continue
    }
    if (text.includes('hang-api-retry')) {
      let attempt = 1
      send({ type: 'system', subtype: 'api_retry', attempt })
      const timer = setInterval(() => {
        attempt += 1
        send({ type: 'system', subtype: 'api_retry', attempt })
      }, 120)
      timer.unref?.()
      continue
    }
    if (text.includes('api-retry-then-hang-after-stream')) {
      send({ type: 'system', subtype: 'api_retry', attempt: 1 })
      setTimeout(() => {
        send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: 'm-retry-cleared', usage: { input_tokens: 5, output_tokens: 1 } } } })
        send({ type: 'assistant', parent_tool_use_id: null, message: { id: 'm-retry-cleared', content: [{ type: 'text', text: 'partial' }], stop_reason: null } })
      }, 40)
      continue
    }
    if (text.includes('api-retry-clear-after-idle-then-hang')) {
      send({ type: 'system', subtype: 'api_retry', attempt: 1 })
      setTimeout(() => {
        send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: 'm-retry-late-clear' } } })
      }, 500)
      continue
    }
    if (text.includes('result-success-is-error')) {
      send({ type: 'result', subtype: 'success', is_error: true, session_id: sessionId, result: 'API Error: 529 overloaded_error' })
      continue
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
})
