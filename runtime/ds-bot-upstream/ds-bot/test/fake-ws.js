import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { createServer as createTcpServer } from 'node:net'
import { createServer as createTlsServer } from 'node:tls'

// A minimal RFC 6455 server for adapter tests: the handshake, masked frame
// decode, unmasked send. Text only, no fragmentation beyond reassembly.
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

const encode = (data, opcode = 0x81) => {
  const payload = Buffer.from(data)
  const length = payload.length
  const head = length < 126 ? 2 : length < 65536 ? 4 : 10
  const frame = Buffer.alloc(head + length)
  frame[0] = opcode
  if (length < 126) frame[1] = length
  else if (length < 65536) { frame[1] = 126; frame.writeUInt16BE(length, 2) }
  else { frame[1] = 127; frame.writeBigUInt64BE(BigInt(length), 2) }
  payload.copy(frame, head)
  return frame
}

// onSocket(socket) runs per connection; socket.send(text) / socket.close() and
// socket.on('message'|'close'). checkUpgrade(req) may refuse a handshake by
// returning an HTTP status. Returns { server, url, sockets } once listening.
export function fakeWsServer({ onSocket, onRequest, checkUpgrade } = {}) {
  const sockets = []
  const pending = onRequest ?? (() => undefined)
  const server = createServer((req, res) => {
    const answer = pending(req)
    if (answer === undefined) { res.writeHead(404); res.end(); return }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(answer))
  })
  server.on('upgrade', (req, socket) => {
    const refusal = checkUpgrade?.(req)
    if (typeof refusal === 'number') {
      socket.end(`HTTP/1.1 ${refusal} Upgrade Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
      return
    }
    const key = req.headers['sec-websocket-key'] ?? randomBytes(16).toString('base64')
    const accept = createHash('sha1').update(key + GUID).digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    const ws = {
      send: data => socket.write(encode(data, Buffer.isBuffer(data) ? 0x82 : 0x81)),
      close: () => {
        try { socket.write(encode('', 0x88)) } catch { /* down */ }
        try { socket.destroy() } catch { /* down */ }
      },
      listeners: { message: [], close: [] },
      on(kind, fn) { this.listeners[kind].push(fn) },
    }
    sockets.push(ws)
    let buffer = Buffer.alloc(0)
    const pieces = []
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk])
      while (buffer.length >= 2) {
        const fin = (buffer[0] & 0x80) !== 0
        const opcode = buffer[0] & 0x0f
        const masked = (buffer[1] & 0x80) !== 0
        let length = buffer[1] & 0x7f
        let at = 2
        if (length === 126) { if (buffer.length < 4) break; length = buffer.readUInt16BE(2); at = 4 }
        else if (length === 127) { if (buffer.length < 10) break; length = Number(buffer.readBigUInt64BE(2)); at = 10 }
        const maskAt = at
        if (masked) at += 4
        if (buffer.length < at + length) break
        let payload = buffer.subarray(at, at + length)
        if (masked) {
          const mask = buffer.subarray(maskAt, maskAt + 4)
          payload = Buffer.from(payload)
          for (let index = 0; index < payload.length; index += 1) payload[index] ^= mask[index % 4]
        }
        buffer = buffer.subarray(at + length)
        if (opcode === 8) {
          socket.write(encode('', 0x88))
          socket.end()
          for (const fn of ws.listeners.close) fn()
          continue
        }
        if (opcode === 9) { socket.write(encode('', 0x8a)); continue }
        pieces.push(payload)
        if (!fin) continue
        const joined = Buffer.concat(pieces)
        pieces.length = 0
        const body = opcode === 2 ? joined : joined.toString('utf8')
        for (const fn of ws.listeners.message) fn(body)
      }
    })
    socket.on('close', () => { for (const fn of ws.listeners.close) fn() })
    socket.on('error', () => {})
    onSocket?.(ws)
  })
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => {
    const url = `ws://127.0.0.1:${server.address().port}`
    resolve({ server, url, sockets, close: () => { for (const ws of sockets) try { ws.close() } catch { /* down */ } server.closeAllConnections?.(); server.close() } })
  }))
}

// ---- raw TCP blackhole harness -------------------------------------------

const encodeFrame = (data, opcode) => {
  const payload = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8')
  const length = payload.length
  const head = length < 126 ? 2 : length < 65536 ? 4 : 10
  const frame = Buffer.alloc(head + length)
  frame[0] = 0x80 | opcode
  if (length < 126) frame[1] = length
  else if (length < 65536) { frame[1] = 126; frame.writeUInt16BE(length, 2) }
  else { frame[1] = 127; frame.writeBigUInt64BE(BigInt(length), 2) }
  payload.copy(frame, head)
  return frame
}

// A raw RFC 6455 server on bare TCP, for blackhole tests: unlike fakeWsServer's
// always-polite peer, every connection is driven by the test's own script, and
// close frames are never answered on their own — a script that does nothing is
// exactly a peer that blackholes the close handshake. `script(conn, index)`
// runs once per connection right after the upgrade completes (or, for an index
// listed in `hangUpgrade`, never runs at all: the HTTP request is left
// unanswered, which is a peer stalled inside the WebSocket handshake). The conn
// records `frames` (`{ opcode, payload }`, text as utf8 strings), `closeReceived`,
// `sawUpgrade`, `ended` and `closed`; the test can `conn.send(textOrBuffer)`,
// `conn.sendClose(code)` or flip `conn.blackhole` whenever it wants. `ended`
// is the client FIN arriving: what terminate() provokes even against a peer
// that blackholes everything, while a client that merely close()s never sends
// it. `closed` is the server socket fully closed — with the default FIN echo
// it is the same proof one step later. A script can set `conn.holdOpen = true`
// to model the nastier peer that answers no close frame and withholds its own
// TCP FIN as well: the server's write half stays open, so the client's close
// event cannot come from the transport at all — only terminate() (or the ws
// 30s close timeout) delivers it, with the close frame's real code attached.
export function rawWsServer({ script, hangUpgrade = () => false, credentials } = {}) {
  // allowHalfOpen is essential: Node's default (false) closes the writable
  // side automatically when the client's FIN arrives, answering it whether the
  // script wants to or not — a `holdOpen` conn could never withhold its FIN,
  // and a test asserting a verdict against a blackholed teardown would pass
  // trivially on a teardown that never happened. With half-open allowed, the
  // FIN echo below is the only answer the client ever gets. `credentials`
  // (key/cert) wraps every connection in TLS, which is what a wss: target
  // needs; the framing above TLS is byte-identical.
  const server = credentials
    ? createTlsServer({ allowHalfOpen: true, ...credentials })
    : createTcpServer({ allowHalfOpen: true })
  const connections = []
  server.on(credentials ? 'secureConnection' : 'connection', (tcp) => {
    const conn = {
      index: connections.length,
      tcp,
      frames: [],
      closed: false,
      ended: false,
      holdOpen: false,
      closeReceived: false,
      upgraded: false,
      sawUpgrade: false,
      // A server-side transport error (an RST from a client that destroyed
      // its socket mid-handshake, for one) lands here instead of being
      // swallowed: the graceful-close guard asserts it stays false.
      hadError: false,
      send(data) { if (!tcp.destroyed) tcp.write(encodeFrame(data, Buffer.isBuffer(data) ? 0x82 : 0x81)) },
      sendClose(code = 1000) {
        const payload = Buffer.alloc(2)
        payload.writeUInt16BE(code, 0)
        if (!tcp.destroyed) tcp.write(encodeFrame(payload, 0x88))
      },
    }
    connections.push(conn)
    // Node TCP sockets allow half-open connections: the client's terminate()
    // destroys its end (a FIN arrives here as 'end'), and echoing that end is
    // what a passively-closing server does — only then does 'close' fire. A
    // client that merely close()s a blackholed peer never sends the FIN, so
    // `ended` staying false is exactly the leaked-transport proof. A conn in
    // holdOpen keeps its write half instead: the FIN is acknowledged by
    // `ended` but never answered, leaving the client waiting on a teardown
    // that never comes — the client's close event cannot be delivered by the
    // transport inside the 30s ws close timeout, only by terminate().
    tcp.on('end', () => {
      conn.ended = true
      if (!conn.holdOpen) tcp.end()
    })
    tcp.on('close', () => { conn.closed = true })
    tcp.on('error', () => { conn.hadError = true })
    if (hangUpgrade(conn.index) === true) {
      // Accept TCP, read nothing, answer nothing: the client stays inside the
      // HTTP upgrade forever, or until its own deadline reclaims the socket.
      // The data listener keeps the FIN flowing so the passive close above can
      // complete once the client destroys its end.
      tcp.on('data', () => {})
      return
    }
    let raw = Buffer.alloc(0)
    let upgraded = false
    const pieces = []
    tcp.on('data', (chunk) => {
      raw = Buffer.concat([raw, chunk])
      if (!upgraded) {
        const text = raw.toString('latin1')
        if (!text.includes('\r\n\r\n')) return
        conn.sawUpgrade = /upgrade:\s*websocket/i.test(text)
        const match = /Sec-WebSocket-Key:\s*([^\r\n]+)/i.exec(text)
        const accept = createHash('sha1').update((match?.[1]?.trim() ?? '') + GUID).digest('base64')
        upgraded = true
        conn.upgraded = true
        tcp.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n')
        raw = Buffer.alloc(0)
        script?.(conn, conn.index)
        return
      }
      while (raw.length >= 2) {
        const fin = (raw[0] & 0x80) !== 0
        const opcode = raw[0] & 0x0f
        const masked = (raw[1] & 0x80) !== 0
        let length = raw[1] & 0x7f
        let at = 2
        if (length === 126) { if (raw.length < 4) break; length = raw.readUInt16BE(2); at = 4 }
        else if (length === 127) { if (raw.length < 10) break; length = Number(raw.readBigUInt64BE(2)); at = 10 }
        const maskAt = at
        if (masked) at += 4
        if (raw.length < at + length) break
        let payload = raw.subarray(at, at + length)
        if (masked) {
          const mask = raw.subarray(maskAt, maskAt + 4)
          payload = Buffer.from(payload)
          for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4]
        }
        raw = raw.subarray(at + length)
        if (opcode === 0 || opcode === 1 || opcode === 2) {
          pieces.push(payload)
          if (!fin) continue
          const joined = Buffer.concat(pieces)
          pieces.length = 0
          payload = opcode === 1 ? joined.toString('utf8') : joined
        }
        conn.frames.push({ opcode, payload })
        if (opcode === 8) conn.closeReceived = true
        // onFrame fires for every frame, close frames included: whether a
        // connection answers at all, and when it turns into a blackhole, is the
        // script's own decision.
        conn.onFrame?.({ opcode, payload })
      }
    })
  })
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => {
    const url = `${credentials ? 'wss' : 'ws'}://127.0.0.1:${server.address().port}`
    resolve({
      server,
      url,
      connections,
      close: () => {
        for (const conn of connections) { try { conn.tcp.destroy() } catch { /* down */ } }
        server.close()
      },
    })
  }))
}
