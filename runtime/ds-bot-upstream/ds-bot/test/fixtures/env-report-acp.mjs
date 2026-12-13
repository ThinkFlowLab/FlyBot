// A minimal fake ACP server that reports the child process's own environment
// into a file: on the first session/prompt it appends one JSON line with the
// variables ENV_REPORT_NAMES names (comma-separated) to ENV_REPORT_FILE, then
// completes the turn normally. Tests use it to prove exactly which environment
// the engine handed to the child — no parsing of stream events needed.
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

const names = (process.env.ENV_REPORT_NAMES ?? '').split(',').filter(Boolean)
const reportFile = process.env.ENV_REPORT_FILE ?? ''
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
      const sessionId = params.sessionId ?? `envrep-${process.pid}-${sessionCounter}`
      send({ jsonrpc: '2.0', id, result: { sessionId } })
    } else if (method === 'session/prompt') {
      if (reportFile !== '') {
        try {
          mkdirSync(dirname(reportFile), { recursive: true })
          appendFileSync(reportFile, `${JSON.stringify(Object.fromEntries(names.map(name => [name, process.env[name] ?? null])))}\n`)
        } catch {}
      }
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
    } else if (method === 'session/cancel') {
      if (id !== undefined) send({ jsonrpc: '2.0', id, result: {} })
    } else if (id !== undefined) {
      send({ jsonrpc: '2.0', id, result: {} })
    }
  }
})
process.stdin.on('end', () => process.exit(0))
