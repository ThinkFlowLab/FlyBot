// A fake ACP server whose prompt never ends on its own: it answers
// initialize/session/new immediately and acknowledges each session/prompt with
// one text chunk, but the turn's result (stopReason) only arrives once the gate
// file named in HANG_ACP_GATE exists. Tests use it to reproduce an active,
// CLI-unconfirmed turn: the prompt is out, no end-of-turn has come back.
// HANG_ACP_MARKER logs start/end lines with the pid, like the login fixtures.
import { appendFileSync, existsSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

const gate = process.env.HANG_ACP_GATE ?? ''
const marker = process.env.HANG_ACP_MARKER ?? ''
if (marker !== '') {
  mkdirSync(dirname(marker), { recursive: true })
  appendFileSync(marker, `start ${process.pid}\n`)
  process.on('exit', () => {
    try { appendFileSync(marker, `end ${process.pid}\n`) } catch {}
  })
}

const send = message => process.stdout.write(`${JSON.stringify(message)}\n`)
let sessionCounter = 0
const openPrompts = new Map() // request id -> sessionId

async function waitGate() {
  while (!existsSync(gate)) await new Promise(r => setTimeout(r, 40))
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
      const sessionId = params.sessionId ?? `hang-${process.pid}-${sessionCounter}`
      send({ jsonrpc: '2.0', id, result: { sessionId } })
    } else if (method === 'session/prompt') {
      // One chunk arrives at once so the client knows the prompt landed; the
      // turn itself stays open until the gate file appears.
      send({
        jsonrpc: '2.0', method: 'session/update',
        params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working…' } } },
      })
      if (id !== undefined) {
        openPrompts.set(id, params.sessionId)
        void waitGate().then(() => {
          if (!openPrompts.has(id)) return
          openPrompts.delete(id)
          send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
        })
      }
    } else if (method === 'session/cancel') {
      if (id !== undefined) send({ jsonrpc: '2.0', id, result: {} })
    } else if (id !== undefined) {
      send({ jsonrpc: '2.0', id, result: {} })
    }
  }
})
process.stdin.on('end', () => process.exit(0))
