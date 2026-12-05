// Thin opt-in OpenAI-compatible adapter (/compat/openai/v1/*) backed by the exact same
// Run coordinator, auth, scopes, and privacy filters as /v1/*.
import { createRequestAbortSignal, createSsePacer, httpError, MULTIMODAL_JSON_BODY_LIMIT, readJsonBody, sendJson } from './routes.js'

// Shared no-op 'error' absorber: keeps late EPIPE/ECONNRESET events on torn-down
// SSE responses from surfacing as unhandled 'error' events that crash the host.
function noopErrorListener() {}

const BOT_PREFIX = 'dsbot/bot/'
const GROUP_PREFIX = 'dsbot/group/'
const DEFAULT_SYNC_WAIT_SEC = 180
// Same teardown grace as the /v1 SSE streams: a torn-down end() must actually disconnect.
const SSE_DESTROY_GRACE_MS = 1_500

function extractLastUserInput(messages) {
  if (!Array.isArray(messages)) return { text: '', attachments: [] }
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]
    if (msg?.role !== 'user') continue
    if (typeof msg.content === 'string') return { text: msg.content.trim(), attachments: [] }
    if (Array.isArray(msg.content)) {
      const texts = []
      const attachments = []
      for (const part of msg.content) {
        if (!part || typeof part !== 'object') continue
        if ((part.type === 'text' || part.type === 'input_text') && typeof part.text === 'string') {
          texts.push(part.text)
        } else if (part.type === 'image_url' || part.type === 'input_image') {
          const rawUrl = typeof part.image_url === 'string'
            ? part.image_url
            : typeof part.image_url?.url === 'string'
              ? part.image_url.url
              : null
          if (rawUrl === null || rawUrl.trim() === '') {
            throw httpError(400, 'api/invalid-attachment', 'image_url content part must contain a non-empty url')
          }
          attachments.push({
            url: rawUrl,
            ...(typeof part.name === 'string' && part.name.trim() !== '' ? { name: part.name } : {}),
          })
        } else {
          throw httpError(400, 'api/invalid-attachment', `Unsupported content part type "${String(part.type ?? '')}"; supported types are text and image_url`)
        }
      }
      return { text: texts.join('\n').trim(), attachments }
    }
  }
  return { text: '', attachments: [] }
}

function parseModelTarget(model) {
  const raw = String(model ?? '').trim()
  if (raw.startsWith(BOT_PREFIX)) return { kind: 'bot', id: raw.slice(BOT_PREFIX.length) }
  if (raw.startsWith(GROUP_PREFIX)) return { kind: 'group', id: raw.slice(GROUP_PREFIX.length) }
  return null
}

function waitingNotice(run) {
  const action = run.pendingAction
  if (!action) return '[DS Bot paused: waiting for human input]'
  return `[DS Bot paused (waiting_human · ${action.kind}): ${action.summary}. Run ID: ${run.runId}]`
}

export function createOpenAiHandler({ auth, service, runs, sseClients, onStateChange }) {
  async function handleOpenAi(req, res, url, principal, audit) {
    if (!url.pathname.startsWith('/compat/openai/v1/')) return false
    if (auth.getConfig().openaiCompat !== true) {
      throw httpError(404, 'api/compat-disabled', 'OpenAI compatibility layer is disabled in Settings → API')
    }

    const sub = url.pathname.slice('/compat/openai/v1/'.length)
    if (req.method === 'GET' && sub === 'models') {
      const { bots } = service.listBots(principal)
      const { groups } = service.listGroups(principal)
      const now = Math.floor(Date.now() / 1000)
      const data = [
        ...bots.map(bot => ({
          id: `${BOT_PREFIX}${bot.id}`,
          object: 'model',
          created: now,
          owned_by: 'ds-bot',
          metadata: { kind: 'bot', name: bot.name, role: bot.role },
        })),
        ...groups.map(group => ({
          id: `${GROUP_PREFIX}${group.id}`,
          object: 'model',
          created: now,
          owned_by: 'ds-bot',
          metadata: { kind: 'group', name: group.name },
        })),
      ]
      sendJson(res, 200, { object: 'list', data })
      return true
    }

    if (req.method === 'POST' && sub === 'chat/completions') {
      if (!principal.hasScope('message')) {
        throw httpError(403, 'api/scope-required', 'This endpoint requires the "message" scope')
      }
      const body = await readJsonBody(req, MULTIMODAL_JSON_BODY_LIMIT)
      const target = parseModelTarget(body.model)
      if (target === null) {
        throw httpError(400, 'api/invalid-model', 'model must be "dsbot/bot/<id>" or "dsbot/group/<id>"')
      }
      const { text, attachments } = extractLastUserInput(body.messages)
      if (text === '' && attachments.length === 0) {
        throw httpError(400, 'api/invalid', 'messages must contain at least one non-empty user message')
      }
      const idempotencyKey = req.headers['idempotency-key'] ? String(req.headers['idempotency-key']) : undefined
      const wantsStream = body.stream === true
      const created = Math.floor(Date.now() / 1000)
      const wait = wantsStream ? 0 : DEFAULT_SYNC_WAIT_SEC
      const abort = createRequestAbortSignal(req, res)
      let run
      try {
        ({ run } = target.kind === 'bot'
          ? await service.sendToBot(principal, target.id, { text, attachments, mode: 'chat', wait }, { idempotencyKey, signal: abort.signal, imagesOnly: true })
          : await service.sendToGroup(principal, target.id, { text, attachments, wait }, { idempotencyKey, signal: abort.signal, imagesOnly: true }))
      } finally {
        abort.cleanup()
      }

      audit.targetKind = run.target.kind
      audit.targetId = run.target.id
      audit.targetName = run.target.name
      audit.runId = run.runId

      const modelId = `${target.kind === 'bot' ? BOT_PREFIX : GROUP_PREFIX}${run.target.id}`
      const chatId = `chatcmpl-${run.runId}`

      if (wantsStream) {
        let unsub
        let offTokenChange
        let offSaved
        let expiryTimer
        let cleaned = false
        let pacer
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
          connection: 'keep-alive',
          'x-dsbot-run-id': run.runId,
          'x-dsbot-status': run.status,
        })
        const dead = () => cleaned || res.writableEnded || res.destroyed === true
        const canAccessTarget = () => {
          if (run.target?.kind === 'bot') return principal.canAccessBot?.(run.target.id) !== false
          if (run.target?.kind === 'group') return principal.canAccessRoom?.(run.target.id) !== false
          return true
        }
        const authorized = () => principal.isCurrent?.() !== false && canAccessTarget()
        const sendDoneAndEnd = () => {
          if (!res.writableEnded) {
            pacer.writeRaw('data: [DONE]\n\n')
            try { res.end() } catch { /* half-closed socket */ }
          }
        }
        const cleanup = () => {
          if (cleaned) return
          cleaned = true
          pacer?.reset()
          if (expiryTimer !== undefined) {
            clearTimeout(expiryTimer)
            expiryTimer = undefined
          }
          offTokenChange?.()
          offTokenChange = undefined
          offSaved?.()
          offSaved = undefined
          unsub?.()
          unsub = undefined
          sseClients.delete(client)
          req.removeListener?.('close', cleanup)
          res.removeListener?.('close', cleanup)
          res.removeListener?.('error', cleanup)
          // A half-closed socket can still emit 'error' (EPIPE/ECONNRESET) after
          // the stream is torn down; absorb it so the host never crashes.
          res.on?.('error', noopErrorListener)
        }
        const client = {
          res,
          close: () => {
            pacer.reset()
            const hadEnded = res.writableEnded
            sendDoneAndEnd()
            if (!hadEnded) {
              // A slow or stalled socket can swallow end() without ever flushing
              // or closing; guarantee a revoked/expired stream actually disconnects.
              const fallback = setTimeout(() => {
                try { res.destroy?.() } catch { /* already gone */ }
              }, SSE_DESTROY_GRACE_MS)
              fallback.unref?.()
              const cancel = () => clearTimeout(fallback)
              res.once?.('finish', cancel)
              res.once?.('close', cancel)
            }
            cleanup()
          },
        }
        pacer = createSsePacer(res, {
          isDead: dead,
          onCleanup: cleanup,
          isCurrent: authorized,
          onUnauthorized: () => client.close(),
        })
        const sendChunk = (delta, finishReason = null, opts) => {
          if (!authorized()) { client.close(); return }
          if (dead()) { cleanup(); return }
          pacer.enqueue(`data: ${JSON.stringify({
            id: chatId,
            object: 'chat.completion.chunk',
            created,
            model: modelId,
            choices: [{ index: 0, delta, finish_reason: finishReason }],
          })}\n\n`, opts)
        }
        sseClients.add(client)
        offTokenChange = auth?.onTokenChange?.(() => {
          if (!authorized()) client.close()
        })
        offSaved = onStateChange?.(() => {
          if (!authorized()) client.close()
        })
        const scheduleExpiry = () => {
          if (typeof principal?.expiresAt !== 'number' || !Number.isFinite(principal.expiresAt)) return
          const remaining = principal.expiresAt - Date.now()
          if (remaining <= 0) {
            client.close()
            return
          }
          const delayMs = Math.min(2_147_483_647, remaining)
          expiryTimer = setTimeout(() => {
            expiryTimer = undefined
            if (!authorized()) client.close()
            else scheduleExpiry()
          }, delayMs)
          expiryTimer.unref?.()
        }
        scheduleExpiry()
        if (!cleaned && !authorized()) {
          client.close()
        } else if (!cleaned) {
          req.on?.('close', cleanup)
          res.on?.('close', cleanup)
          res.on?.('error', cleanup)
        }
        sendChunk({ role: 'assistant' })
        if (cleaned || res.writableEnded) {
          cleanup()
          return true
        }
        let sawDelta = false
        pacer.beginReplay()
        unsub = runs.subscribeRun(run.runId, (entry) => {
          if (!authorized()) { client.close(); return }
          if (entry.event === 'delta' && typeof entry.data?.text === 'string') {
            sawDelta = true
            sendChunk({ content: entry.data.text })
          } else if (entry.event === 'group.message' && entry.data?.message) {
            sawDelta = true
            sendChunk({ content: `${entry.data.message.name}: ${entry.data.message.text}\n\n` })
          } else if (entry.event === 'human.required') {
            const latest = runs.getRunForPrincipal(run.runId, principal)
            if (!latest.ok) { client.close(); return }
            sendChunk({ content: `\n${waitingNotice(latest.run)}` }, 'stop', {
              afterWrite: () => {
                sendDoneAndEnd()
                cleanup()
              },
            })
          } else if (entry.event === 'run.completed' || entry.event === 'run.failed' || entry.event === 'run.stopped') {
            if (!sawDelta && entry.data?.output?.text) {
              sendChunk({ content: entry.data.output.text })
            }
            sendChunk({}, 'stop', {
              afterWrite: () => {
                sendDoneAndEnd()
                cleanup()
              },
            })
          }
        })
        pacer.endReplay()
        if (cleaned || res.writableEnded) {
          unsub?.()
          unsub = undefined
          cleanup()
        }
        return true
      }

      if (run.status === 'failed') {
        throw httpError(502, run.error?.code ?? 'bot/turn-failed', run.error?.message ?? 'Bot run failed')
      }
      const content = run.status === 'waiting_human'
        ? `${run.output.text ? `${run.output.text}\n\n` : ''}${waitingNotice(run)}`
        : (run.output.text || '')

      sendJson(res, 200, {
        id: chatId,
        object: 'chat.completion',
        created,
        model: modelId,
        choices: [{
          index: 0,
          message: { role: 'assistant', content },
          finish_reason: 'stop',
        }],
        usage: {
          prompt_tokens: run.usage.inputTokens,
          completion_tokens: run.usage.outputTokens,
          total_tokens: run.usage.inputTokens + run.usage.outputTokens,
        },
      }, {
        'x-dsbot-run-id': run.runId,
        'x-dsbot-status': run.status,
      })
      return true
    }

    return false
  }

  return { handleOpenAi }
}
