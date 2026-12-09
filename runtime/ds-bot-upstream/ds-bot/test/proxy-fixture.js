// Shared harness for the IM socket proxy tests: the environment variables the
// production socket reads, and a real loopback HTTP CONNECT proxy that records
// every tunnel request. The proxy resolves CONNECT targets itself — every
// authority dialed to 127.0.0.1 on the authority's own port — exactly the
// contract a real CONNECT proxy offers: the client never resolves the target
// name, so a `.test` hostname that cannot resolve on the client still
// connects through the tunnel, and any direct dial of the same URL fails fast
// with ENOTFOUND. That asymmetry is what proves the socket went through the
// proxy: the CONNECT hits recorded here are the only way the connection could
// have happened at all.
import { connect as connectTcp, createServer as createTcpServer } from 'node:net'
import { createServer as createTlsServer } from 'node:tls'

export const PROXY_ENV_NAMES = [
  'http_proxy', 'HTTP_PROXY', 'https_proxy', 'HTTPS_PROXY',
  'no_proxy', 'NO_PROXY', 'all_proxy', 'ALL_PROXY',
]

// Removes every proxy variable from the process environment. Tests of the
// production socket run against real loopback connections; a developer
// machine or CI worker that exports a corporate proxy must not rewrite where
// they connect, so every file that exercises real sockets clears the
// environment once at import time and then sets exactly what each test needs
// through withProxyEnv.
export function clearProxyEnv() {
  for (const name of PROXY_ENV_NAMES) delete process.env[name]
}

// Sets exactly the given proxy variables for one test and restores the
// previous state afterwards, whichever way the test ends. Node runs a file's
// top-level tests sequentially, so the mutation never leaks sideways inside
// the file; the restore keeps it from leaking out of it.
export function withProxyEnv(t, vars) {
  const saved = {}
  for (const name of PROXY_ENV_NAMES) saved[name] = process.env[name]
  for (const name of PROXY_ENV_NAMES) delete process.env[name]
  for (const [name, value] of Object.entries(vars)) {
    if (value !== undefined) process.env[name] = value
  }
  t.after(() => {
    for (const name of PROXY_ENV_NAMES) {
      if (saved[name] === undefined) delete process.env[name]
      else process.env[name] = saved[name]
    }
  })
}

const parseAuthority = (raw) => {
  const match = raw.startsWith('[')
    ? /^\[([^\]]+)\]:(\d+)$/u.exec(raw)
    : /^([^:]+):(\d+)$/u.exec(raw)
  if (!match) return undefined
  return { host: match[1], port: Number(match[2]) }
}

// A real CONNECT proxy on loopback. `connects` records every CONNECT line and
// its headers (Proxy-Authorization included); `clientSockets` and
// `upstreamSockets` track live transports so a test can prove an aborted
// handshake destroys the proxy socket at once. The behavior switches model
// the failure modes the client must survive: `stall` never answers the
// CONNECT (a blackholed handshake), `rejectStatus` answers it with a non-200
// (a 407 or 502), and `requireAuth` answers 407 unless the exact expected
// Basic credentials arrive. `credentials` puts the proxy itself behind TLS
// (an https: proxy URL). The tunnel upstream is always plain TCP on loopback:
// the proxy tunnels bytes and does not care what they carry.
export function connectProxy({ stall = false, rejectStatus, requireAuth, credentials } = {}) {
  // allowHalfOpen is load-bearing: Node's default (false) answers a client
  // FIN with an automatic FIN of the proxy's own, which is not what a real
  // tunneling proxy does — a CONNECT tunnel forwards half-closes
  // directionally and nothing more. With the default, a test withholding the
  // target server's FIN would watch the proxy itself complete the teardown
  // and never exercise the client's own terminate path at all.
  const server = credentials
    ? createTlsServer({ allowHalfOpen: true, ...credentials })
    : createTcpServer({ allowHalfOpen: true })
  const state = {
    server,
    connects: [],
    clientSockets: new Set(),
    upstreamSockets: new Set(),
    port: 0,
    url: '',
    close() {
      for (const socket of state.clientSockets) socket.destroy()
      for (const socket of state.upstreamSockets) socket.destroy()
      server.close()
    },
  }
  const onClient = (client) => {
    state.clientSockets.add(client)
    client.once('close', () => state.clientSockets.delete(client))
    client.on('error', () => {})
    client.setNoDelay(true)
    let buf = Buffer.alloc(0)
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk])
      const text = buf.toString('latin1')
      const end = text.indexOf('\r\n\r\n')
      if (end === -1) return
      client.off('data', onData)
      const rest = buf.subarray(end + 4)
      const [line, ...headerLines] = text.slice(0, end).split('\r\n')
      const match = /^CONNECT (\S+) HTTP\/1\.1$/u.exec(line)
      const headers = {}
      for (const header of headerLines) {
        const at = header.indexOf(':')
        if (at > 0) headers[header.slice(0, at).toLowerCase()] = header.slice(at + 1).trim()
      }
      const authority = match ? parseAuthority(match[1]) : undefined
      state.connects.push({
        line,
        authority: match?.[1],
        host: authority?.host,
        port: authority?.port,
        headers,
      })
      if (authority === undefined) {
        client.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
        return
      }
      if (requireAuth !== undefined) {
        const expected = `Basic ${Buffer.from(requireAuth).toString('base64')}`
        if (headers['proxy-authorization'] !== expected) {
          client.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="fixture"\r\nConnection: close\r\n\r\n')
          return
        }
      }
      if (rejectStatus !== undefined) {
        client.end(`HTTP/1.1 ${rejectStatus} Rejected\r\nConnection: close\r\n\r\n`)
        return
      }
      if (stall) return
      const upstream = connectTcp({ host: '127.0.0.1', port: authority.port })
      state.upstreamSockets.add(upstream)
      upstream.once('close', () => state.upstreamSockets.delete(upstream))
      upstream.on('error', () => client.destroy())
      upstream.once('connect', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (rest.length > 0) upstream.write(rest)
        client.pipe(upstream)
        upstream.pipe(client)
      })
      client.on('close', () => upstream.destroy())
    }
    client.on('data', onData)
  }
  // A TLS server emits both 'connection' (raw accept) and 'secureConnection'
  // (handshake done); only one of them may adopt the client or the CONNECT
  // parser would be attached twice on the same socket.
  server.on(credentials ? 'secureConnection' : 'connection', onClient)
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      state.port = server.address().port
      state.url = `${credentials ? 'https' : 'http'}://127.0.0.1:${state.port}`
      resolve(state)
    })
  })
}
