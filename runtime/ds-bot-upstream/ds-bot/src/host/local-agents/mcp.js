// The loopback MCP server: one per CLI session, Streamable HTTP on 127.0.0.1
// with a random port and a per-session bearer token. It serves only the DS
// Bot team tools; every call is handed to the adapter, which emits it as a
// DSH tool call and answers here once the result arrives.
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
export const META_LIST_TOOLS = 'dsbot_list_tools'
export const META_CALL_TOOL = 'dsbot_call_tool'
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
  'read_group_chat',
  'group_task',
  'bot_recall',
  'bot_remember',
  'ask_user',
  'read_own_chat',
  'group_goal',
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
  constructor(tools, onCall, { onToolsListed, onStreamsEmpty, onCallClosed, schemaBudget, coreTools } = {}) {
    this.token = randomBytes(32).toString('hex')
    this.tools = tools
    this.onCall = onCall
    this.onToolsListed = onToolsListed
    this.onStreamsEmpty = onStreamsEmpty
    this.onCallClosed = onCallClosed
    this.schemaBudget = Number.isSafeInteger(schemaBudget) && schemaBudget > 0 ? schemaBudget : undefined
    this.coreTools = Array.isArray(coreTools) ? coreTools : DEFAULT_CORE_TOOLS
    this.calls = new Map()
    this.streams = new Set()
    this.server = createServer((request, response) => void this.serve(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(500)
      response.end()
    }))
    this.url = undefined
  }

  async listen() {
    await new Promise((resolve, reject) => this.server.listen(0, '127.0.0.1', () => resolve()).once('error', reject))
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

  close() {
    this.failAll(new Error('the session closed'))
    for (const stream of [...this.streams]) stream.close()
    this.streams.clear()
    this.server.close()
    this.server.closeIdleConnections?.()
    const timer = setTimeout(() => this.server.closeAllConnections?.(), 50)
    timer.unref?.()
    this.server.once('close', () => clearTimeout(timer))
  }

  serveStream(response) {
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
    const body = await readBody(request)
    let message
    try { message = JSON.parse(body) } catch { response.writeHead(400); response.end(); return }
    const messages = Array.isArray(message) ? message : [message]
    // Notifications and responses get 202 with no body, per the spec.
    const calls = messages.filter(item => item?.method !== undefined && item?.id !== undefined)
    if (calls.length === 0) { response.writeHead(202); response.end(); return }
    const toolsCall = calls.find(item => item.method === 'tools/call')
    if (toolsCall !== undefined) {
      this.serveCall(toolsCall, response)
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
  serveCall({ id, params }, response) {
    const callId = `mcp-${randomUUID()}`
    const progressToken = params?._meta?.progressToken ?? callId
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    const send = (value) => { try { response.write(`data: ${JSON.stringify(value)}\n\n`) } catch {} }
    const respondImmediately = (result) => {
      send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: result.text }], isError: result.isError === true } })
      response.end()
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
      this.onCallClosed?.(callId)
    })
    this.calls.set(callId, entry)
    Promise.resolve()
      .then(() => this.onCall({ name: targetName, arguments: targetArgs, callId }))
      .then(entry.settle, error => entry.settle({ isError: true, text: error?.message ?? String(error) }))
  }
}

const readBody = (request) => new Promise((resolve, reject) => {
  let body = ''
  request.setEncoding('utf8')
  request.on('data', chunk => { body += chunk })
  request.on('end', () => resolve(body))
  request.on('error', reject)
})
