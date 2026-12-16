// Standard MCP Streamable HTTP endpoint (/mcp) sharing the exact same Bearer auth,
// scopes, target whitelist, privacy filters, and Run coordinator as /v1/*.
import { readFileSync } from 'node:fs'
import { assertPrincipalCurrent, createRequestAbortSignal, httpError, IMAGE_MIMES, JSON_BODY_LIMIT, MULTIMODAL_JSON_BODY_LIMIT, readJsonBody, sanitizeErrorMessage, sanitizeRunError, sendJson } from './routes.js'

const PKG = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'))
const MCP_PROTOCOL_VERSION = '2025-03-26'
const MCP_MAX_IMAGE_BYTES = 16 * 1024 * 1024 // 16 MiB
const MCP_MAX_TEXT_BYTES = 256 * 1024 // 256 KiB

const ATTACHMENT_ITEMS_SCHEMA = {
  type: 'object',
  properties: {
    uploadId: { type: 'string', description: 'uploadId returned by POST /v1/uploads' },
    name: { type: 'string', description: 'Optional filename when passing inline base64 data' },
    data: { type: 'string', description: 'Base64 string or data:<mime>;base64,... URL (PNG/JPEG/WebP/GIF images or files)' },
  },
  additionalProperties: false,
}

function isTextMime(mime) {
  const base = String(mime ?? '').split(';')[0].trim().toLowerCase()
  return base.startsWith('text/')
    || base === 'application/json'
    || base === 'application/xml'
    || base === 'application/javascript'
}

const TOOL_SPECS = [
  {
    name: 'dsbot_list_bots',
    scope: 'read',
    description: 'List DS Bot team members authorized for this token, including roles, workspaces, and busy state.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'dsbot_list_groups',
    scope: 'read',
    description: 'List DS Bot group chats authorized for this token, including members and Goal status.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'dsbot_send_to_bot',
    scope: 'message',
    description: 'Send a message (with optional image or file attachments) to an authorized Bot. Supports waitSeconds to wait synchronously for completion or waiting_human.',
    inputSchema: {
      type: 'object',
      properties: {
        bot: { type: 'string', description: 'Bot ID or exact name' },
        text: { type: 'string', description: 'Message instructions (optional when attachments are provided)' },
        attachments: {
          type: 'array',
          description: 'Optional image or file attachments via uploadId (from POST /v1/uploads) or inline base64 data (32 MiB total limit)',
          items: ATTACHMENT_ITEMS_SCHEMA,
        },
        mode: { type: 'string', enum: ['chat'], description: 'chat (default)' },
        waitSeconds: { type: 'number', description: 'Seconds to wait before returning (default 0, max 300)' },
        idempotencyKey: { type: 'string', description: 'Optional idempotency key to prevent duplicate execution on retries' },
      },
      required: ['bot'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsbot_send_to_group',
    scope: 'message',
    description: 'Post a message (with optional image or file attachments) to an authorized group chat and track the group collaboration batch as a Run.',
    inputSchema: {
      type: 'object',
      properties: {
        group: { type: 'string', description: 'Group ID or exact name' },
        text: { type: 'string', description: 'Message to post (optional when attachments are provided)' },
        attachments: {
          type: 'array',
          description: 'Optional image or file attachments via uploadId (from POST /v1/uploads) or inline base64 data (32 MiB total limit)',
          items: ATTACHMENT_ITEMS_SCHEMA,
        },
        mentions: { type: 'array', items: { type: 'string' }, description: 'Optional member IDs or names to @mention' },
        waitSeconds: { type: 'number', description: 'Seconds to wait for the group batch to settle (default 0, max 300)' },
        idempotencyKey: { type: 'string', description: 'Optional idempotency key' },
      },
      required: ['group'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsbot_get_run',
    scope: 'read',
    description: 'Inspect a Run status, final output, deliverables, usage, and any pendingAction requiring human input.',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'Run ID returned by dsbot_send_to_bot or dsbot_send_to_group' },
      },
      required: ['runId'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsbot_cancel_run',
    scope: 'message',
    description: 'Cancel a running or queued Run (stops the Bot turn, background task, or group round).',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'Run ID to cancel' },
      },
      required: ['runId'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsbot_respond_run',
    scope: 'message',
    description: 'Respond to a waiting_human Run (answer an ask_user question or interactive view; requires approval scope for tool approvals).',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'Run ID currently in waiting_human state' },
        actionId: { type: 'string', description: 'Required pendingAction.actionId to guard against stale replies' },
        choice: { type: 'string', enum: ['allow', 'reject'], description: 'For approval actions (requires approval scope)' },
        answer: { description: 'Answer text or selection for question actions' },
        action: { type: 'string', description: 'Action name for interactive view cards' },
        values: { type: 'object', description: 'Form values for interactive view cards' },
      },
      required: ['runId', 'actionId'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsbot_read_history',
    scope: 'read',
    description: 'Read recent conversation history of an authorized Bot or group chat.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['bot', 'group'], description: 'Target kind' },
        id: { type: 'string', description: 'Bot or group ID or exact name' },
        limit: { type: 'number', description: 'Maximum items to return (default 40, max 200)' },
      },
      required: ['kind', 'id'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsbot_read_file',
    scope: 'read',
    description: 'Read an image or file referenced by a fileRef from run deliverables or conversation history.',
    inputSchema: {
      type: 'object',
      properties: {
        fileRef: { type: 'string', description: 'File reference (file_...) returned by dsbot_get_run or dsbot_read_history' },
      },
      required: ['fileRef'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsbot_read_memory',
    scope: 'memory:read',
    description: 'Read or search long-term memory of an authorized Bot, group, or the shared team.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['bot', 'group', 'team'], description: 'Memory scope kind' },
        id: { type: 'string', description: 'Bot or group ID/name (omit when kind is team)' },
        q: { type: 'string', description: 'Optional substring query filter' },
      },
      required: ['kind'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsbot_write_memory',
    scope: 'memory:write',
    description: 'Add, update, or delete an entry in an authorized Bot, group, or team memory.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['add', 'edit', 'delete'], description: 'Operation to perform (default add)' },
        kind: { type: 'string', enum: ['bot', 'group', 'team'], description: 'Memory scope kind' },
        id: { type: 'string', description: 'Bot or group ID/name (omit when kind is team)' },
        entryId: { type: 'string', description: 'Entry ID required for edit and delete' },
        text: { type: 'string', description: 'Memory text required for add and edit' },
        topic: { type: 'string', description: 'Optional topic name when adding' },
      },
      required: ['kind'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsbot_emit_event',
    scope: 'event:ingest',
    description: 'Submit an external untrusted event into the DS Bot event ledger.',
    inputSchema: {
      type: 'object',
      properties: {
        source: { type: 'string', description: 'Source identifier (e.g. ci, stock-watcher)' },
        eventId: { type: 'string', description: 'Unique event ID for deduplication' },
        type: { type: 'string', description: 'Event type name' },
        threadKey: { type: 'string', description: 'Optional thread grouping key' },
        title: { type: 'string', description: 'Short headline' },
        summary: { type: 'string', description: 'Summary text' },
        payload: { description: 'Structured external payload (treated as untrusted data)' },
        target: {
          type: 'object',
          properties: {
            kind: { type: 'string', enum: ['bot', 'group'] },
            id: { type: 'string' },
          },
        },
        dryRun: { type: 'boolean', description: 'Record in ledger without waking any Bot' },
      },
      required: ['source', 'type'],
      additionalProperties: false,
    },
  },
]

function rpcResult(id, result) {
  return { jsonrpc: '2.0', id, result }
}

function rpcError(id, code, message, data) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data !== undefined ? { data } : {}) } }
}

function toolOk(data) {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }], structuredContent: data }
}

// Only intentional domain errors may name themselves to the client: the same
// sanitization the REST gateway's sendError applies to 500s. An unexpected
// internal failure (a Node runtime error like ENOENT, EACCES, or a raw Error
// carrying host filesystem paths in its message) surfaces as a generic
// 'api/internal-error' instead of leaking host internals through the MCP
// channel. An error proves it is intentional one of two ways: a slash-shaped
// 'domain/code' (every httpError() in the host uses one, including the 502/503
// 'bot/read-only', 'api/shutting-down' and 'bot/turn-failed' family), or a
// client-facing 4xx status — the only statuses whose raw message is written
// for the caller. A bare integer status of 500 or a non-HTTP number must not
// promote a raw Error's message and code past this gate.
// Even a domain error's message is scrubbed before it leaves the process:
// internal I/O failures (the corrupt-session guidance family) are masked
// wholesale, and every other message passes the diagnostics cleaner so host
// filesystem paths, file URIs, and credential-shaped strings never ride a
// legitimate error code out to the client.
function publicError(error) {
  const code = error?.code
  const domain = typeof code === 'string' && code.length > 0
    && (code.includes('/') || (Number.isInteger(error?.status) && error.status >= 400 && error.status < 500))
  if (!domain) return { code: 'api/internal-error', message: 'Internal server error' }
  return { code, message: sanitizeErrorMessage(code, error?.message) }
}

// A Run serialized into an MCP tool result must never expose the raw stored
// error: restart reconciliation and turn failures can persist operator-facing
// messages carrying absolute session-log paths into `run.error`, and unlike
// thrown errors those ride inside normal tool results — past publicError. The
// Run coordinator already sanitizes its public view; this is the MCP boundary's
// own defense in depth so no service implementation detail can bypass it.
function sanitizeRun(run) {
  if (run === null || typeof run !== 'object' || run.error === null || typeof run.error !== 'object') return run
  return { ...run, error: sanitizeRunError(run.error) }
}

function toolErr(error) {
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify({ error: publicError(error) }) }],
  }
}

export function createMcpHandler({ auth, service }) {
  const legacySends = new Map()
  let legacyAfter = 0
  function allowedTools(principal) {
    return TOOL_SPECS
      .filter(spec => {
        if (spec.name === 'dsbot_respond_run') {
          return principal.hasScope('card:respond')
        }
        return principal.hasScope(spec.scope)
      })
      .map(({ scope: _scope, ...tool }) => tool)
  }

  function listResources(principal) {
    if (!principal.hasScope('read')) return []
    const { bots } = service.listBots(principal)
    const { groups } = service.listGroups(principal)
    return [
      { uri: 'dsbot://team/bots', name: 'Authorized Bots', mimeType: 'application/json' },
      { uri: 'dsbot://team/groups', name: 'Authorized Groups', mimeType: 'application/json' },
      ...(principal.hasScope('memory:read') ? bots : []).map(bot => ({
        uri: `dsbot://bots/${encodeURIComponent(bot.id)}/memory`,
        name: `${bot.name} memory`,
        mimeType: 'application/json',
      })),
      ...(principal.hasScope('memory:read') ? groups : []).map(group => ({
        uri: `dsbot://groups/${encodeURIComponent(group.id)}/memory`,
        name: `${group.name} memory`,
        mimeType: 'application/json',
      })),
    ]
  }

  async function readResource(principal, uri) {
    if (!principal.hasScope('read')) throw httpError(403, 'api/scope-required', 'The "read" scope is required')
    const raw = String(uri ?? '')
    if (raw === 'dsbot://team/bots') {
      return { contents: [{ uri: raw, mimeType: 'application/json', text: JSON.stringify(service.listBots(principal), null, 2) }] }
    }
    if (raw === 'dsbot://team/groups') {
      return { contents: [{ uri: raw, mimeType: 'application/json', text: JSON.stringify(service.listGroups(principal), null, 2) }] }
    }
    const botMatch = /^dsbot:\/\/bots\/([^/]+)\/memory$/.exec(raw)
    if (botMatch) {
      if (!principal.hasScope('memory:read')) throw httpError(403, 'api/scope-required', 'Memory access requires a newly authorized token')
      const botId = decodeURIComponent(botMatch[1])
      const mem = await service.readMemory(principal, { kind: 'bot', targetId: botId })
      return { contents: [{ uri: raw, mimeType: 'application/json', text: JSON.stringify(mem, null, 2) }] }
    }
    const groupMatch = /^dsbot:\/\/groups\/([^/]+)\/memory$/.exec(raw)
    if (groupMatch) {
      if (!principal.hasScope('memory:read')) throw httpError(403, 'api/scope-required', 'Memory access requires a newly authorized token')
      const groupId = decodeURIComponent(groupMatch[1])
      const mem = await service.readMemory(principal, { kind: 'group', targetId: groupId })
      return { contents: [{ uri: raw, mimeType: 'application/json', text: JSON.stringify(mem, null, 2) }] }
    }
    throw httpError(404, 'mcp/resource-not-found', `Unknown resource URI: ${raw}`)
  }

  async function callTool(principal, name, args = {}, audit, { signal } = {}) {
    if (name === 'send_to_bot' || name === 'send_to_group') {
      const mapped = name === 'send_to_bot' ? 'dsbot_send_to_bot' : 'dsbot_send_to_group'
      const result = await callTool(principal, mapped, args, audit, { signal })
      const run = result.structuredContent
      const after = legacyAfter = Math.max(Date.now(), legacyAfter + 1)
      const key = JSON.stringify([principal.keyId, after])
      legacySends.set(key, { runId: run.runId })
      if (legacySends.size > 1024) legacySends.delete(legacySends.keys().next().value)
      return toolOk({ sent: true, after, runId: run.runId })
    }
    if (name === 'wait_for_reply') {
      const saved = legacySends.get(JSON.stringify([principal.keyId, args.after]))
      const runId = args.runId ?? saved?.runId
      if (typeof runId !== 'string') throw httpError(400, 'mcp/legacy-handle-expired', 'Unknown legacy wait handle; use the runId returned by send_to_bot')
      if (!principal.hasScope('read')) throw httpError(403, 'api/scope-required', 'Waiting requires read access')
      const timeout = Math.min(50, Math.max(0, Number(args.timeout ?? 50) || 0)) * 1000
      const deadline = Date.now() + timeout
      let run
      do {
        if (signal?.aborted) throw httpError(499, 'api/client-closed', 'Client closed request')
        await auth?.reloadTokensAsync?.()
        assertPrincipalCurrent(principal)
        run = service.getRun(principal, runId)
        if (['completed', 'failed', 'stopped', 'waiting_human'].includes(run.status) || Date.now() >= deadline) break
        await new Promise((resolve) => {
          let settled = false
          const wake = () => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            offChange?.()
            signal?.removeEventListener?.('abort', wake)
            resolve()
          }
          const offChange = auth?.onTokenChange?.(() => {
            if (principal.isCurrent?.() === false) wake()
          })
          signal?.addEventListener?.('abort', wake, { once: true })
          const timer = setTimeout(wake, Math.min(100, Math.max(0, deadline - Date.now())))
          timer.unref?.()
          if (principal.isCurrent?.() === false) wake()
        })
      } while (true)
      audit.runId = runId
      return toolOk({
        done: ['completed', 'failed', 'stopped'].includes(run.status),
        working: ['queued', 'running'].includes(run.status),
        messages: run.output?.messages ?? [],
        after: args.after,
        runId,
      })
    }
    const aliases = { list_bots: 'dsbot_list_bots', list_groups: 'dsbot_list_groups' }
    name = aliases[name] ?? name
    const allowed = allowedTools(principal)
    if (!allowed.some(tool => tool.name === name)) {
      throw httpError(403, 'api/scope-required', `Tool "${name}" is not available for this token`)
    }
    audit.action = `mcp:${name}`
    switch (name) {
      case 'dsbot_list_bots':
        return toolOk(service.listBots(principal))
      case 'dsbot_list_groups':
        return toolOk(service.listGroups(principal))
      case 'dsbot_send_to_bot': {
        const { run } = await service.sendToBot(principal, args.bot, {
          text: args.text,
          attachments: args.attachments,
          mode: args.mode,
          title: args.title,
          wait: args.waitSeconds ?? 0,
        }, { idempotencyKey: args.idempotencyKey, signal })
        audit.targetKind = 'bot'
        audit.targetId = run.target.id
        audit.targetName = run.target.name
        audit.runId = run.runId
        return toolOk(sanitizeRun(run))
      }
      case 'dsbot_send_to_group': {
        const { run } = await service.sendToGroup(principal, args.group, {
          text: args.text,
          attachments: args.attachments,
          mentions: args.mentions,
          wait: args.waitSeconds ?? 0,
        }, { idempotencyKey: args.idempotencyKey, signal })
        audit.targetKind = 'group'
        audit.targetId = run.target.id
        audit.targetName = run.target.name
        audit.runId = run.runId
        return toolOk(sanitizeRun(run))
      }
      case 'dsbot_get_run': {
        const run = service.getRun(principal, args.runId)
        audit.runId = run.runId
        return toolOk(sanitizeRun(run))
      }
      case 'dsbot_cancel_run': {
        const run = await service.cancelRun(principal, args.runId)
        audit.runId = run.runId
        return toolOk(sanitizeRun(run))
      }
      case 'dsbot_respond_run': {
        const run = await service.respondRun(principal, args.runId, {
          actionId: args.actionId,
          choice: args.choice,
          answer: args.answer,
          action: args.action,
          values: args.values,
        })
        audit.runId = run.runId
        return toolOk(sanitizeRun(run))
      }
      case 'dsbot_read_history': {
        if (args.kind === 'group') {
          const hist = await service.readGroupHistory(principal, args.id, { limit: args.limit ?? 40 })
          audit.targetKind = 'group'
          audit.targetId = hist.groupId
          return toolOk(hist)
        }
        const hist = await service.readBotHistory(principal, args.id, { limit: args.limit ?? 40 })
        audit.targetKind = 'bot'
        audit.targetId = hist.botId
        return toolOk(hist)
      }
      case 'dsbot_read_file': {
        if (typeof args.fileRef !== 'string' || args.fileRef.trim() === '') {
          throw httpError(400, 'api/invalid', 'fileRef is required')
        }
        const fileRef = args.fileRef.trim()
        const { bytes, mime, sniffedImageMime, name } = await service.readFile(principal, fileRef)
        const declaredBase = String(mime ?? '').split(';')[0].trim().toLowerCase()
        const effectiveMime = sniffedImageMime ?? (IMAGE_MIMES.has(declaredBase) ? 'application/octet-stream' : mime)
        const meta = { fileRef, name, mime: effectiveMime, size: bytes.length }
        if (sniffedImageMime !== null && bytes.length <= MCP_MAX_IMAGE_BYTES) {
          return {
            content: [
              { type: 'image', data: bytes.toString('base64'), mimeType: sniffedImageMime },
              { type: 'text', text: JSON.stringify(meta, null, 2) },
            ],
            structuredContent: meta,
          }
        }
        if (isTextMime(effectiveMime) && bytes.length <= MCP_MAX_TEXT_BYTES) {
          const text = bytes.toString('utf8')
          return {
            content: [{ type: 'text', text }],
            structuredContent: { ...meta, text },
          }
        }
        const downloadPath = `/v1/files/${encodeURIComponent(fileRef)}`
        return toolOk({
          ...meta,
          downloadPath,
          note: 'File is binary or too large to inline in MCP; download it via GET /v1/files/{fileRef}.',
        })
      }
      case 'dsbot_read_memory': {
        const mem = await service.readMemory(principal, { kind: args.kind, targetId: args.id, q: args.q })
        return toolOk(mem)
      }
      case 'dsbot_write_memory': {
        const op = args.action ?? 'add'
        if (op === 'edit') {
          return toolOk(await service.editMemory(principal, { kind: args.kind, targetId: args.id, entryId: args.entryId, text: args.text }))
        }
        if (op === 'delete') {
          return toolOk(await service.deleteMemory(principal, { kind: args.kind, targetId: args.id, entryId: args.entryId }))
        }
        return toolOk(await service.addMemory(principal, { kind: args.kind, targetId: args.id, text: args.text, topic: args.topic }))
      }
      case 'dsbot_emit_event': {
        const out = await service.ingestEvent(principal, args, { idempotencyKey: args.eventId })
        return toolOk(out)
      }
      default:
        throw httpError(404, 'mcp/unknown-tool', `Unknown tool "${name}"`)
    }
  }

  async function processMessage(msg, principal, audit, { signal } = {}) {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return rpcError(msg?.id, -32600, 'Invalid JSON-RPC request')
    }
    const isNotification = msg.id === undefined
    const method = msg.method
    const params = msg.params ?? {}

    if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
      return null
    }
    if (method === 'initialize') {
      return rpcResult(msg.id, {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {
          tools: { listChanged: false },
          resources: { listChanged: false },
        },
        serverInfo: { name: 'ds-bot', version: PKG.version },
      })
    }
    if (method === 'ping') {
      return rpcResult(msg.id, {})
    }
    if (method === 'tools/list') {
      return rpcResult(msg.id, { tools: allowedTools(principal) })
    }
    if (method === 'tools/call') {
      try {
        const result = await callTool(principal, String(params.name ?? ''), params.arguments ?? {}, audit, { signal })
        return isNotification ? null : rpcResult(msg.id, result)
      } catch (error) {
        return isNotification ? null : rpcResult(msg.id, toolErr(error))
      }
    }
    if (method === 'resources/list') {
      // Listing enumerates bots and groups from storage: an unexpected internal
      // failure here must be sanitized through publicError exactly like
      // resources/read and tools/call, or a raw Node error (ENOENT, host
      // filesystem paths) would ride the JSON-RPC error back to the client.
      try {
        return rpcResult(msg.id, { resources: listResources(principal) })
      } catch (error) {
        const safe = publicError(error)
        return isNotification ? null : rpcError(msg.id, -32002, safe.message, { code: safe.code })
      }
    }
    if (method === 'resources/read') {
      try {
        const result = await readResource(principal, params.uri)
        return isNotification ? null : rpcResult(msg.id, result)
      } catch (error) {
        const safe = publicError(error)
        return isNotification ? null : rpcError(msg.id, -32002, safe.message, { code: safe.code })
      }
    }
    return isNotification ? null : rpcError(msg.id, -32601, `Method not found: ${method}`)
  }

  async function handleMcp(req, res, url, principal, audit) {
    if (url.pathname !== '/mcp') return false
    if (req.method === 'DELETE') {
      res.writeHead(204)
      res.end()
      return true
    }
    if (req.method !== 'POST') {
      throw httpError(405, 'api/method-not-allowed', 'Use POST for MCP Streamable HTTP')
    }
    const maxBody = principal.hasScope('message') ? MULTIMODAL_JSON_BODY_LIMIT : JSON_BODY_LIMIT
    const raw = await readJsonBody(req, maxBody)
    await auth?.reloadTokensAsync?.()
    assertPrincipalCurrent(principal)
    const abort = createRequestAbortSignal(req, res)
    let response
    try {
      response = await processMessage(raw, principal, audit, { signal: abort.signal })
    } finally {
      abort.cleanup()
    }
    if (response === null) {
      res.writeHead(202)
      res.end()
      return true
    }
    sendJson(res, 200, response)
    return true
  }

  return { handleMcp }
}
