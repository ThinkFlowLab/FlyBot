// A minimal fake ACP server: newline JSON-RPC over stdio. It answers
// initialize/session/new and completes each session/prompt with a single text
// chunk naming its own pid and selected env/argv material — enough for tests
// that need to prove process identity and isolation, nothing more.
// ECHO_ACP_PID_ENV picks the environment variables the reply reports.
const names = (process.env.ECHO_ACP_PID_ENV ?? '').split(',').filter(Boolean)
const send = message => process.stdout.write(`${JSON.stringify(message)}\n`)
let sessionCounter = 0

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
    const { id, method, params = {} } = message
    if (method === 'initialize') {
      send({
        jsonrpc: '2.0', id,
        result: {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true, promptCapabilities: { image: false, audio: false, embeddedContext: false } },
          authMethods: [],
        },
      })
    } else if (method === 'session/new' || method === 'session/load') {
      sessionCounter += 1
      const sessionId = params.sessionId ?? `echo-${process.pid}-${sessionCounter}`
      send({ jsonrpc: '2.0', id, result: { sessionId } })
    } else if (method === 'session/prompt') {
      const payload = JSON.stringify({
        pid: process.pid,
        argv: process.argv.slice(2),
        env: Object.fromEntries(names.map(name => [name, process.env[name] ?? null])),
      })
      send({
        jsonrpc: '2.0', method: 'session/update',
        params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: payload } } },
      })
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
    } else if (method === 'session/cancel') {
      if (id !== undefined) send({ jsonrpc: '2.0', id, result: {} })
    } else if (id !== undefined) {
      send({ jsonrpc: '2.0', id, result: {} })
    }
  }
})
process.stdin.on('end', () => process.exit(0))
