// The loopback MCP server: one per CLI session, Streamable HTTP on 127.0.0.1
// with a random port and a per-session bearer token. It serves only the DS
// Bot team tools; every call is handed to the adapter, which emits it as a
// DSH tool call and answers here once the result arrives.
import { constants as bufferConstants } from 'node:buffer'
import { createServer } from 'node:http'
import { randomBytes, randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import { plainToolSchema } from '../tool-schema.js'

// DNS-rebinding guard for the loopback server, mirroring the external API's
// isLoopbackHost parsing but stricter on the port: a Host header that carries
// a port must carry THIS server's listen port. A browser page pointed at this
// server through a rebound attacker-controlled hostname fails the loopback
// hostname test, and a cross-origin fetch from any non-loopback page is
// refused by the Origin test below — the bearer token alone is never enough
// for a web page to reach the team tools.
const HOST_HEADER_RE = /^(?:\[([^\]]+)\]|([^:\s/\\?#@]+))(?::([0-9]+))?$/
function isLoopbackHostHeader(host, exactPort) {
  const clean = String(host ?? '').toLowerCase()
  if (clean === '::1') return true
  const match = HOST_HEADER_RE.exec(clean)
  if (!match || (match[3] !== undefined && Number(match[3]) > 65535)) return false
  if (exactPort !== undefined && match[3] !== undefined && Number(match[3]) !== exactPort) return false
  const hostname = match[1] ?? match[2]
  if (match[1] !== undefined) return hostname === '::1'
  return hostname === 'localhost' || (isIP(hostname) === 4 && hostname.startsWith('127.'))
}

// An absent or empty Origin is a non-browser client and passes. A present
// Origin must itself be a loopback http(s) origin (a local MCP inspector page
// on another loopback port is legitimate); anything else — an attacker web
// origin, a non-web scheme, an opaque 'null' — is refused. The value must also
// BE canonical: a real Origin header serializes exactly as scheme://host[:port]
// with no userinfo, path, query or fragment. Smuggling any of those past the
// parser ('http://evil.com@localhost:3000', 'http://localhost:3000/path', an
// unusable port 0) leaves url.host looking loopback while the header itself is
// nothing a browser would ever send, so the raw value must round-trip the URL
// parser unchanged.
function isLoopbackOrigin(origin) {
  if (origin === undefined) return true
  const trimmed = String(origin).trim()
  if (trimmed === '') return true
  let url
  try { url = new URL(trimmed) } catch { return false }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
  if (trimmed !== url.origin) return false
  if (url.port !== '' && Number(url.port) === 0) return false
  return isLoopbackHostHeader(url.host)
}

const PROTOCOL_VERSION = '2025-03-26'
const KEEPALIVE_MS = 20_000
// One JSON-RPC POST can legitimately carry large tool arguments (diffs, file
// contents), so the cap is generous; it exists to stop an unbounded string from
// growing until the host runs out of memory. The read deadline is a total
// deadline, not an idle one: a client trickling one byte at a time (slowloris)
// must not hold the request open forever.
export const DEFAULT_MAX_BODY_BYTES = 16 * 1024 * 1024
export const DEFAULT_BODY_TIMEOUT_MS = 30_000
const BODY_SLAB_BYTES = 64 * 1024
const MAX_TIMEOUT_MS = 0x7fffffff
const MAX_BODY_LIMIT_BYTES = Math.min(bufferConstants.MAX_STRING_LENGTH, 256 * 1024 * 1024)
export const META_LIST_TOOLS = 'dsbot_list_tools'
export const META_CALL_TOOL = 'dsbot_call_tool'
export const toolSignature = tools => (Array.isArray(tools) ? tools : []).map(tool => tool?.name).filter(Boolean).sort().join('\0')
const INLINE_DEFERRED_NAMES_MAX_BYTES = 600
const LIST_SUMMARY_MAX_CHARS = 180
const LIST_QUERY_FULL_SCHEMA_LIMIT = 5

// Priority order when a client's dynamic MCP schema budget forces progressive
// disclosure (#2212): keep high-frequency coordination, memory, and approval
// tools directly callable in one step before deferring larger/rarer tools.
const DEFAULT_CORE_TOOLS = [
  'approve_agent_action',
  'delegate_work',
  'ask_back',
  'answer_work',
  'note_bot',
  'list_bots',
  'post_to_group',
  'present',
  'read_group_chat',
  'group_task',
  'bot_recall',
  'bot_remember',
  'ask_user',
  'read_own_chat',
  'group_goal',
  'group_schedule_create',
  'schedule_create',
  'schedule_list',
]

// Several CLIs refuse schemas with unions, refs or const, so every schema is
// flattened to plain JSON Schema before tools/list — the same normalization the
// provider side uses, so no array type union survives either way (#2261).
export function flattenSchema(node) {
  if (node === null || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(flattenSchema)
  return plainToolSchema(node)
}

const jsonBytes = value => Buffer.byteLength(JSON.stringify(value), 'utf8')
const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

const formatTool = tool => ({
  name: tool.name,
  description: tool.description ?? '',
  inputSchema: flattenSchema(tool.parameters ?? { type: 'object', properties: {} }),
})

const summarizeDescription = (description) => {
  const oneLine = String(description ?? '').replace(/\s+/gu, ' ').trim()
  if (oneLine.length <= LIST_SUMMARY_MAX_CHARS) return oneLine
  return `${oneLine.slice(0, LIST_SUMMARY_MAX_CHARS - 1)}…`
}

const CALL_META_TOOL = {
  name: META_CALL_TOOL,
  description: 'Invoke a deferred DS Bot team tool by exact name and JSON arguments object. Use dsbot_list_tools first if you need its schema.',
  inputSchema: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Exact DS Bot tool name to invoke' },
      arguments: { type: 'object', description: 'JSON object of arguments for the tool' },
    },
    required: ['name'],
  },
}

const LIST_TOOL_BASE_DESC = 'List deferred DS Bot team tools or inspect a tool\'s full JSON schema before calling dsbot_call_tool.'

function buildListMetaTool(deferredNames, maxToolBytes) {
  const schema = {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Exact tool name to inspect its full JSON schema' },
      query: { type: 'string', description: 'Keyword to filter available tools by name or description' },
    },
  }
  const bare = { name: META_LIST_TOOLS, description: LIST_TOOL_BASE_DESC, inputSchema: schema }
  if (deferredNames.length === 0) return bare
  const budget = Math.min(maxToolBytes, jsonBytes(bare) + INLINE_DEFERRED_NAMES_MAX_BYTES)
  const formatDesc = (names) => {
    const remaining = deferredNames.length - names.length
    const suffix = remaining > 0 ? ` (+${remaining} more)` : ''
    return `${LIST_TOOL_BASE_DESC} Deferred (${deferredNames.length}): ${names.join(', ')}.${suffix}`
  }
  const shown = []
  for (let i = 0; i < deferredNames.length; i += 1) {
    const candidateNames = [...shown, deferredNames[i]]
    const candidate = { ...bare, description: formatDesc(candidateNames) }
    if (jsonBytes(candidate) > budget) break
    shown.push(deferredNames[i])
  }
  if (shown.length === 0) return bare
  return { ...bare, description: formatDesc(shown) }
}

export function packMcpTools(listed, { schemaBudget, coreTools = DEFAULT_CORE_TOOLS } = {}) {
  const entries = (Array.isArray(listed) ? listed : []).map(formatTool)
  if (!(schemaBudget > 0)) return { tools: entries, deferred: [] }
  const sizes = entries.map(jsonBytes)
  const totalBytes = sizes.reduce((sum, size) => sum + size, 0)
  if (totalBytes <= schemaBudget) return { tools: entries, deferred: [] }

  const callBytes = jsonBytes(CALL_META_TOOL)
  const bareListTool = buildListMetaTool([], 0)
  const bareListBytes = jsonBytes(bareListTool)
  const metaBaseBytes = callBytes + bareListBytes
  if (metaBaseBytes >= schemaBudget) {
    return {
      tools: [bareListTool, CALL_META_TOOL],
      deferred: entries,
    }
  }

  const inlineReserve = Math.min(INLINE_DEFERRED_NAMES_MAX_BYTES, Math.floor((schemaBudget - metaBaseBytes) / 4))
  const directBudget = schemaBudget - metaBaseBytes - inlineReserve
  const byName = new Map(entries.map((entry, index) => [entry.name, { entry, size: sizes[index], index }]))
  const picked = new Set()
  let usedBytes = 0

  for (const name of coreTools) {
    const item = byName.get(name)
    if (item === undefined || picked.has(item.index)) continue
    if (usedBytes + item.size <= directBudget) {
      picked.add(item.index)
      usedBytes += item.size
    }
  }

  const remaining = entries
    .map((entry, index) => ({ entry, size: sizes[index], index }))
    .filter(item => !picked.has(item.index))
    .sort((a, b) => a.size - b.size || a.index - b.index)
  for (const item of remaining) {
    if (usedBytes + item.size <= directBudget) {
      picked.add(item.index)
      usedBytes += item.size
    }
  }

  const direct = entries.filter((_, index) => picked.has(index))
  const deferred = entries.filter((_, index) => !picked.has(index))
  const listMaxBytes = Math.max(bareListBytes, schemaBudget - usedBytes - callBytes)
  const listTool = buildListMetaTool(deferred.map(entry => entry.name), listMaxBytes)
  return {
    tools: [...direct, listTool, CALL_META_TOOL],
    deferred,
  }
}

export class LoopbackMcp {
  // onCall(name, args) -> Promise<{text, isError}> runs while the adapter waits
  // for the DSH result; it resolves when the tool call settles.
  constructor(tools, onCall, { onToolsListed, onStreamsEmpty, onCallClosed, schemaBudget, coreTools, maxBodyBytes, bodyTimeoutMs } = {}) {
    this.token = randomBytes(32).toString('hex')
    this.tools = tools
    this.onCall = onCall
    this.onToolsListed = onToolsListed
    this.onStreamsEmpty = onStreamsEmpty
    this.onCallClosed = onCallClosed
    this.schemaBudget = Number.isSafeInteger(schemaBudget) && schemaBudget > 0 ? schemaBudget : undefined
    this.coreTools = Array.isArray(coreTools) ? coreTools : DEFAULT_CORE_TOOLS
    this.maxBodyBytes = Number.isSafeInteger(maxBodyBytes) && maxBodyBytes > 0 && maxBodyBytes <= MAX_BODY_LIMIT_BYTES
      ? maxBodyBytes
      : DEFAULT_MAX_BODY_BYTES
    this.bodyTimeoutMs = Number.isSafeInteger(bodyTimeoutMs) && bodyTimeoutMs > 0 && bodyTimeoutMs <= MAX_TIMEOUT_MS
      ? bodyTimeoutMs
      : DEFAULT_BODY_TIMEOUT_MS
    this.calls = new Map()
    this.streams = new Set()
    this.closed = false
    this.detached = false
    this.bindingEpoch = 0
    this.admissionEpoch = 0
    this.admissionClosedReason = undefined
    this.lastAdmissionCloseReason = undefined
    this.lastServedToolSig = undefined
    this.server = createServer((request, response) => void this.serve(request, response).catch(() => {
      try {
        if (!response.headersSent && !response.destroyed) response.writeHead(500)
        response.end()
      } catch {}
    }))
    this.url = undefined
  }

  async listen() {
    if (this.closed) throw new Error('the session closed')
    await new Promise((resolve, reject) => this.server.listen(0, '127.0.0.1', () => resolve()).once('error', reject))
    if (this.closed) {
      this.server.close(() => {})
      this.server.closeAllConnections?.()
      throw new Error('the session closed')
    }
    const { port } = this.server.address()
    this.port = port
    this.url = `http://127.0.0.1:${port}/mcp`
    return this.url
  }

  // A queued or in-flight tool call that the CLI cancelled, or that an abort
  // must fail instead of leaving the agent waiting.
  failAll(error) {
    for (const call of this.calls.values()) call.settle({ isError: true, text: error.message ?? String(error) })
    this.calls.clear()
  }

  // Notify connected MCP clients (Streamable HTTP GET SSE streams) that the
  // Bot's scoped team tool list changed so they refresh tools/list without restart.
  // Returns the number of open SSE streams that received the notification.
  notifyToolsChanged() {
    const payload = `data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })}\n\n`
    let notified = 0
    for (const stream of [...this.streams]) {
      try {
        stream.response.write(payload)
        notified += 1
      } catch {
        stream.close()
      }
    }
    return notified
  }

  // Invalidates every in-flight HTTP request whose headers arrived before
  // cancellation and blocks new tools/call admission until openAdmission().
  closeAdmission(reason = 'the turn was stopped') {
    this.admissionEpoch += 1
    this.admissionClosedReason = String(reason ?? 'the turn was stopped')
    this.lastAdmissionCloseReason = this.admissionClosedReason
    return this.admissionEpoch
  }

  // Opens a fresh admission epoch for the replacement prompt. Requests
  // captured in an earlier (pre-cancel or closed) epoch stay rejected.
  openAdmission() {
    this.admissionEpoch += 1
    this.admissionClosedReason = undefined
    return this.admissionEpoch
  }

  admissionError(epoch) {
    if (this.admissionClosedReason !== undefined || epoch !== this.admissionEpoch) {
      const reason = this.admissionClosedReason ?? this.lastAdmissionCloseReason ?? 'the turn was stopped'
      return { isError: true, text: `${reason}. This tool call belongs to the cancelled turn and was not run; the replacement prompt starts over.` }
    }
    return undefined
  }

  // Detaches the loopback server from an idle live session while keeping its
  // listener, bearer token, and open SSE streams alive for a shared CLI process.
  detach() {
    if (this.closed) return
    let snapshot = []
    try {
      snapshot = [...this.liveTools()]
    } catch {
      snapshot = []
    }
    this.bindingEpoch += 1
    this.admissionEpoch += 1
    this.admissionClosedReason = undefined
    this.lastAdmissionCloseReason = undefined
    this.detached = true
    this.onToolsListed = undefined
    this.onStreamsEmpty = undefined
    this.onCallClosed = undefined
    this.tools = () => snapshot
    this.onCall = async () => ({ isError: true, text: 'The session is idle and not accepting tool calls.' })
    this.failAll(new Error('the session closed'))
  }

  // Rebinds a retained loopback server to a resumed live session's callbacks.
  rebind(tools, onCall, { onToolsListed, onStreamsEmpty, onCallClosed, schemaBudget, coreTools } = {}) {
    if (this.closed) return
    this.bindingEpoch += 1
    this.admissionEpoch += 1
    this.admissionClosedReason = undefined
    this.lastAdmissionCloseReason = undefined
    this.detached = false
    this.tools = tools
    this.onCall = onCall
    this.onToolsListed = onToolsListed
    this.onStreamsEmpty = onStreamsEmpty
    this.onCallClosed = onCallClosed
    this.schemaBudget = Number.isSafeInteger(schemaBudget) && schemaBudget > 0 ? schemaBudget : undefined
    this.coreTools = Array.isArray(coreTools) ? coreTools : DEFAULT_CORE_TOOLS
  }

  close() {
    if (this.closed) return
    this.closed = true
    this.detached = false
    this.bindingEpoch += 1
    this.admissionEpoch += 1
    this.admissionClosedReason = undefined
    this.lastAdmissionCloseReason = undefined
    this.onToolsListed = undefined
    this.onStreamsEmpty = undefined
    this.onCallClosed = undefined
    this.tools = () => []
    this.onCall = async () => ({ isError: true, text: 'the session closed' })
    this.failAll(new Error('the session closed'))
    for (const stream of [...this.streams]) stream.close()
    this.streams.clear()
    if (this.server.listening) {
      this.server.close(() => {})
      this.server.closeIdleConnections?.()
      const timer = setTimeout(() => this.server.closeAllConnections?.(), 50)
      timer.unref?.()
      this.server.once('close', () => clearTimeout(timer))
    }
  }

  serveStream(response) {
    if (this.closed) {
      response.writeHead(503)
      response.end()
      return
    }
    response.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    })
    response.flushHeaders?.()
    let closed = false
    const stream = {
      response,
      close: () => {
        if (closed) return
        closed = true
        clearInterval(timer)
        this.streams.delete(stream)
        if (this.streams.size === 0) this.onStreamsEmpty?.()
        try { response.end() } catch {}
      },
    }
    const timer = setInterval(() => {
      try { response.write(': keepalive\n\n') } catch { stream.close() }
    }, KEEPALIVE_MS)
    timer.unref?.()
    response.on('close', stream.close)
    this.streams.add(stream)
  }

  async serve(request, response) {
    // Transport-level DNS-rebinding and cross-site checks run before auth: a
    // web page must not even probe token validity through this server.
    const hostHeader = request.headers.host
    const originHeader = request.headers.origin
    if ((hostHeader !== undefined && hostHeader !== '' && !isLoopbackHostHeader(hostHeader, this.port))
      || !isLoopbackOrigin(originHeader)) {
      response.writeHead(403, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32003, message: 'forbidden' } }))
      return
    }
    const auth = request.headers.authorization
    if (auth !== `Bearer ${this.token}`) {
      response.writeHead(401, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'unauthorized' } }))
      return
    }
    if (request.method === 'GET') {
      this.serveStream(response)
      return
    }
    if (request.method !== 'POST') { response.writeHead(405); response.end(); return }
    // Capture both bindingEpoch and admissionEpoch before reading the body so a
    // request that started while detached, bound to a previous live, or before
    // a turn cancellation cannot dispatch into a rebound live or a replacement
    // turn even if its body finishes streaming after admission reopens.
    const epoch = this.bindingEpoch
    const admissionEpoch = this.admissionEpoch
    let body
    try {
      body = await readBody(request, this.maxBodyBytes, this.bodyTimeoutMs)
    } catch (error) {
      // A body that cannot be read never reaches JSON parsing. When the client
      // already went away the response is destroyed and there is nothing to
      // write to; otherwise the failure is answered like any other request.
      if (response.destroyed || response.writableEnded) return
      const status = error?.code === 'BODY_TOO_LARGE' ? 413 : error?.code === 'BODY_TIMEOUT' ? 408 : 400
      const text = status === 413 ? 'request body too large' : status === 408 ? 'request body timeout' : 'request body read failed'
      const incomplete = !request.closed && !request.destroyed && !request.readableEnded
      response.writeHead(status, {
        'content-type': 'application/json',
        ...(incomplete ? { connection: 'close' } : {}),
      })
      response.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message: text } }))
      // When the request body is still arriving, Connection: close tells node
      // to close the connection cleanly once the error response flushes rather
      // than racing an immediate socket.destroy() against a TCP RST. Keep a
      // bounded fallback timer in case the peer stalls indefinitely, and clear
      // it as soon as the request or underlying socket closes.
      if (incomplete) {
        const socket = request.socket
        const clearDrain = () => {
          clearTimeout(drainTimer)
          request.removeListener('end', clearDrain)
          request.removeListener('close', clearDrain)
          socket?.removeListener('close', clearDrain)
        }
        const drainTimer = setTimeout(() => {
          clearDrain()
          socket?.destroy()
        }, this.bodyTimeoutMs)
        drainTimer.unref?.()
        request.once('end', clearDrain)
        request.once('close', clearDrain)
        socket?.once('close', clearDrain)
      }
      return
    }
    let message
    try { message = JSON.parse(body) } catch { response.writeHead(400); response.end(); return }
    const messages = Array.isArray(message) ? message : [message]
    // Notifications and responses get 202 with no body, per the spec.
    const calls = messages.filter(item => item?.method !== undefined && item?.id !== undefined)
    if (calls.length === 0) { response.writeHead(202); response.end(); return }
    if (this.closed || epoch !== this.bindingEpoch) {
      const errMessage = this.closed ? 'the session closed' : 'The session state changed while handling the request.'
      const replies = calls.map(item => ({ jsonrpc: '2.0', id: item.id, error: { code: -32000, message: errMessage } }))
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify(Array.isArray(message) ? replies : replies[0]))
      return
    }
    const toolsCall = calls.find(item => item.method === 'tools/call')
    if (toolsCall !== undefined) {
      this.serveCall(toolsCall, response, epoch, admissionEpoch)
      return
    }
    const replies = calls.map(item => this.answer(item)).filter(Boolean)
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify(Array.isArray(message) ? replies : replies[0]))
  }

  liveTools() {
    const listed = this.tools?.()
    return Array.isArray(listed) ? listed : []
  }

  handleListTools(rawArgs) {
    const listed = this.liveTools()
    const { deferred } = packMcpTools(listed, { schemaBudget: this.schemaBudget, coreTools: this.coreTools })
    const deferredNames = new Set(deferred.map(tool => tool.name))
    const args = isPlainObject(rawArgs) ? rawArgs : {}

    const wantedName = typeof args.name === 'string' ? args.name.trim() : ''
    if (wantedName !== '') {
      const tool = listed.find(item => item?.name === wantedName)
      if (tool === undefined) {
        return { isError: true, text: `Tool "${wantedName}" is not available in this session. Call ${META_LIST_TOOLS} without arguments to see available tools.` }
      }
      return { isError: false, text: JSON.stringify(formatTool(tool)) }
    }

    const query = typeof args.query === 'string' ? args.query.trim() : ''
    if (query !== '') {
      const needle = query.toLowerCase()
      const matches = listed.filter(tool =>
        String(tool?.name ?? '').toLowerCase().includes(needle)
        || String(tool?.description ?? '').toLowerCase().includes(needle))
      if (matches.length === 0) {
        return { isError: false, text: `No DS Bot tools matched "${query}". Call ${META_LIST_TOOLS} without arguments to list available tools.` }
      }
      if (matches.length <= LIST_QUERY_FULL_SCHEMA_LIMIT) {
        return {
          isError: false,
          text: JSON.stringify({
            tools: matches.map(formatTool),
            note: `Invoke deferred tools with ${META_CALL_TOOL}({ name, arguments }).`,
          }),
        }
      }
      return {
        isError: false,
        text: JSON.stringify({
          tools: matches.map(tool => ({
            name: tool.name,
            deferred: deferredNames.has(tool.name),
            summary: summarizeDescription(tool.description),
          })),
          note: `Call ${META_LIST_TOOLS}({ name }) for full inputSchema, then ${META_CALL_TOOL}({ name, arguments }) to invoke.`,
        }),
      }
    }

    const catalog = deferred.length > 0 ? deferred : listed
    return {
      isError: false,
      text: JSON.stringify({
        tools: catalog.map(tool => ({
          name: tool.name,
          summary: summarizeDescription(tool.description),
        })),
        note: `Call ${META_LIST_TOOLS}({ name }) for full inputSchema, then ${META_CALL_TOOL}({ name, arguments }) to invoke.`,
      }),
    }
  }

  resolveDelegatedCall(rawArgs) {
    if (!isPlainObject(rawArgs)) {
      return { isError: true, text: `${META_CALL_TOOL} requires a JSON object with "name" and optional "arguments".` }
    }
    const targetName = typeof rawArgs.name === 'string' ? rawArgs.name.trim() : ''
    if (targetName === '') {
      return { isError: true, text: `${META_CALL_TOOL} requires a non-empty string "name".` }
    }
    if (targetName === META_LIST_TOOLS || targetName === META_CALL_TOOL) {
      return { isError: true, text: `Cannot invoke meta-tool "${targetName}" via ${META_CALL_TOOL}.` }
    }
    const listed = this.liveTools()
    if (!listed.some(item => item?.name === targetName)) {
      return { isError: true, text: `Tool "${targetName}" is not available in this session.` }
    }
    const rawToolArgs = rawArgs.arguments
    let targetArgs
    if (rawToolArgs === undefined || rawToolArgs === null) {
      targetArgs = {}
    } else if (isPlainObject(rawToolArgs)) {
      targetArgs = rawToolArgs
    } else if (typeof rawToolArgs === 'string') {
      const trimmed = rawToolArgs.trim()
      if (trimmed === '') {
        targetArgs = {}
      } else {
        try {
          const parsed = JSON.parse(trimmed)
          if (!isPlainObject(parsed)) {
            return { isError: true, text: `${META_CALL_TOOL} "arguments" must be a JSON object.` }
          }
          targetArgs = parsed
        } catch {
          return { isError: true, text: `${META_CALL_TOOL} "arguments" must be a JSON object.` }
        }
      }
    } else {
      return { isError: true, text: `${META_CALL_TOOL} "arguments" must be a JSON object.` }
    }
    return { isError: false, name: targetName, arguments: targetArgs }
  }

  answer({ id, method, params }) {
    switch (method) {
      case 'initialize':
        return { jsonrpc: '2.0', id, result: { protocolVersion: params?.protocolVersion ?? PROTOCOL_VERSION, capabilities: { tools: { listChanged: true } }, serverInfo: { name: 'ds-bot', version: '1' } } }
      case 'ping':
        return { jsonrpc: '2.0', id, result: {} }
      case 'tools/list': {
        const listed = this.liveTools()
        this.lastServedToolSig = toolSignature(listed)
        this.onToolsListed?.(listed)
        const { tools } = packMcpTools(listed, { schemaBudget: this.schemaBudget, coreTools: this.coreTools })
        return { jsonrpc: '2.0', id, result: { tools } }
      }
      default:
        return { jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } }
    }
  }

  // tools/call answers on an SSE stream: progress notifications keep the agent
  // patient while DSH runs the call, then the result arrives on the same stream.
  serveCall({ id, params }, response, epoch = this.bindingEpoch, admissionEpoch = this.admissionEpoch) {
    const callId = `mcp-${randomUUID()}`
    const progressToken = params?._meta?.progressToken ?? callId
    const onCall = this.onCall
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    const send = (value) => { try { response.write(`data: ${JSON.stringify(value)}\n\n`) } catch {} }
    const respondImmediately = (result) => {
      send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: result.text }], isError: result.isError === true } })
      response.end()
    }
    if (this.closed || epoch !== this.bindingEpoch) {
      respondImmediately({ isError: true, text: this.closed ? 'the session closed' : 'The session state changed while handling the request.' })
      return
    }
    const gated = this.admissionError(admissionEpoch)
    if (gated !== undefined) {
      respondImmediately(gated)
      return
    }

    let targetName = params?.name
    let targetArgs = params?.arguments ?? {}
    if (this.schemaBudget !== undefined && (targetName === META_LIST_TOOLS || targetName === META_CALL_TOOL)) {
      const shadowed = this.liveTools().some(item => item?.name === targetName)
      if (!shadowed) {
        if (targetName === META_LIST_TOOLS) {
          respondImmediately(this.handleListTools(params?.arguments))
          return
        }
        const resolved = this.resolveDelegatedCall(params?.arguments)
        if (resolved.isError) {
          respondImmediately(resolved)
          return
        }
        targetName = resolved.name
        targetArgs = resolved.arguments
      }
    }

    let settled = false
    const cleanup = () => {
      if (settled) return
      settled = true
      clearInterval(timer)
      this.calls.delete(callId)
    }
    const entry = {
      progress: 0,
      settle: (result) => {
        if (settled) return
        cleanup()
        send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: result.text }], isError: result.isError === true } })
        response.end()
      },
      cancel: () => {
        if (settled) return
        cleanup()
        send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'the call was cancelled' }], isError: true } })
        response.end()
      },
    }
    const timer = setInterval(() => {
      entry.progress += 1
      send({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken, progress: entry.progress * KEEPALIVE_MS, message: 'waiting for the tool result' } })
    }, KEEPALIVE_MS)
    timer.unref?.()
    response.on('close', () => {
      if (settled) return
      cleanup()
      if (epoch === this.bindingEpoch) this.onCallClosed?.(callId)
    })
    this.calls.set(callId, entry)
    Promise.resolve()
      .then(() => {
        if (this.closed || epoch !== this.bindingEpoch) {
          return { isError: true, text: this.closed ? 'the session closed' : 'The session state changed while handling the request.' }
        }
        const gatedNow = this.admissionError(admissionEpoch)
        if (gatedNow !== undefined) return gatedNow
        return onCall({ name: targetName, arguments: targetArgs, callId, admissionEpoch })
      })
      .then(entry.settle, error => entry.settle({ isError: true, text: error?.message ?? String(error) }))
  }
}

const bodyReadError = (code, message) => Object.assign(new Error(message), { code })

// Reads one request body with a hard byte ceiling and a total (not idle)
// deadline. Incoming bytes are copied into fixed-size slabs bounded by
// maxBytes so heavily fragmented bodies cannot retain unbounded Buffer
// wrapper objects. The body is decoded once at the end so multi-byte UTF-8
// characters cannot slip past the cap through UTF-16 lengths or split across
// chunk boundaries. A valid oversized Content-Length fails before the first
// byte; a missing or misleading one is caught by the streaming byte count.
const readBody = (request, maxBytes, timeoutMs) => new Promise((resolve, reject) => {
  let slabs = null
  let slab = null
  let slabOffset = 0
  let total = 0
  let ended = false
  let settled = false
  let timer
  const cleanup = () => {
    clearTimeout(timer)
    request.removeListener('data', onData)
    request.removeListener('end', onEnd)
    request.removeListener('error', onError)
    request.removeListener('close', onClose)
    slabs = null
    slab = null
    slabOffset = 0
  }
  const fail = (error) => {
    if (settled) return
    settled = true
    cleanup()
    // Keep the stream flowing with no listeners so node discards the rest of
    // the body instead of leaving it unread in the socket buffer; whoever
    // answers the request can then close or reuse the connection cleanly.
    request.resume()
    reject(error)
  }
  const onData = (chunk) => {
    // Chunks that arrive in the same tick as a failure must not reach the
    // slab list: cleanup() already dropped it.
    if (settled) return
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    const len = buf.length
    if (len === 0) return
    if (len > maxBytes - total) {
      fail(bodyReadError('BODY_TOO_LARGE', `request body exceeds the ${maxBytes} byte limit`))
      return
    }
    let srcOffset = 0
    while (srcOffset < len) {
      if (slab === null || slabOffset === slab.length) {
        const remainingCap = maxBytes - total
        const allocSize = Math.min(BODY_SLAB_BYTES, remainingCap)
        slab = Buffer.allocUnsafe(allocSize)
        slabOffset = 0
        slabs.push(slab)
      }
      const copyLen = Math.min(len - srcOffset, slab.length - slabOffset)
      buf.copy(slab, slabOffset, srcOffset, srcOffset + copyLen)
      slabOffset += copyLen
      srcOffset += copyLen
      total += copyLen
    }
  }
  const onEnd = () => {
    if (settled) return
    ended = true
    settled = true
    const filledSlabs = slabs
    const lastOffset = slabOffset
    const byteCount = total
    cleanup()
    try {
      if (byteCount === 0 || filledSlabs === null || filledSlabs.length === 0) {
        resolve('')
        return
      }
      if (filledSlabs.length === 1) {
        resolve(filledSlabs[0].toString('utf8', 0, lastOffset))
        return
      }
      filledSlabs[filledSlabs.length - 1] = filledSlabs[filledSlabs.length - 1].subarray(0, lastOffset)
      resolve(Buffer.concat(filledSlabs, byteCount).toString('utf8'))
    } catch (error) {
      reject(error)
    }
  }
  const onError = error => fail(error)
  // 'close' fires after a completed body too; only a close before 'end' means
  // the client went away mid-body and the bytes can never complete.
  const onClose = () => {
    if (!ended) fail(bodyReadError('BODY_INCOMPLETE', 'the connection closed before the request body completed'))
  }
  // Header names are lowercase in node. Any plain decimal non-negative integer
  // exceeding maxBytes (including arbitrarily long digit strings) fails before
  // reading; non-numeric values fall through to the authoritative byte count.
  const contentLength = request.headers['content-length']
  if (typeof contentLength === 'string' && /^\d+$/.test(contentLength) && BigInt(contentLength) > BigInt(maxBytes)) {
    fail(bodyReadError('BODY_TOO_LARGE', `request body exceeds the ${maxBytes} byte limit`))
    return
  }
  slabs = []
  timer = setTimeout(() => fail(bodyReadError('BODY_TIMEOUT', `request body did not complete within ${timeoutMs} ms`)), timeoutMs)
  timer.unref?.()
  request.on('data', onData)
  request.on('end', onEnd)
  request.on('error', onError)
  request.on('close', onClose)
})
