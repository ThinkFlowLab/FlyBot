// Thin opt-in OpenAI-compatible adapter (/compat/openai/v1/*) backed by the exact same
// Run coordinator, auth, scopes, and privacy filters as /v1/*.
import { createRequestAbortSignal, createSsePacer, httpError, MULTIMODAL_JSON_BODY_LIMIT, readJsonBody, sendJson } from './routes.js'
import { createSseEnder, createSseLeaseManager } from './sse-leases.js'

// Shared no-op 'error' absorber: keeps late EPIPE/ECONNRESET events on torn-down
// SSE responses from surfacing as unhandled 'error' events that crash the host.
function noopErrorListener() {}

const BOT_PREFIX = 'dsbot/bot/'
const GROUP_PREFIX = 'dsbot/group/'
const DEFAULT_SYNC_WAIT_SEC = 180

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

export function createOpenAiHandler({ auth, service, runs, sseClients, sseLeases, onStateChange } = {}) {
  sseLeases ??= createSseLeaseManager()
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
      // A streaming completion occupies the shared SSE connection slot from
      // before the run starts. The lease is acquired inside the service —
      // after target existence, authorization, and attachment validation have
      // all passed, so a 400/403/404 always wins over a 429 — and it is bound
      // to the connection lifecycle at once, so a disconnect during dispatch
      // frees the slot immediately instead of when the dispatch returns.
      let streamLease = null
      const acquireStreamLease = wantsStream
        ? () => {
          const acquired = sseLeases.acquire()
          if (!acquired.ok) throw httpError(acquired.status, acquired.code, acquired.message, acquired.details)
          streamLease = acquired.lease
          streamLease.bind(res, req, abort.signal)
        }
        : undefined
      let run
      try {
        ({ run } = target.kind === 'bot'
          ? await service.sendToBot(principal, target.id, { text, attachments, mode: 'chat', wait }, { idempotencyKey, signal: abort.signal, imagesOnly: true, acquireStreamLease })
          : await service.sendToGroup(principal, target.id, { text, attachments, wait }, { idempotencyKey, signal: abort.signal, imagesOnly: true, acquireStreamLease }))
      } catch (error) {
        // The stream never opened, so no socket lifecycle can free the slot.
        streamLease?.release()
        throw error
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
        // The lease may already be gone: a disconnect during dispatch released
        // it together with the response, or a server drain force-freed it.
        // Either way this response must never become a stream — exit cleanly
        // without SSE headers or a subscription.
        if (streamLease == null || streamLease.released() || res.writableEnded || res.destroyed === true) {
          streamLease?.release()
          return true
        }
        let unsub
        let offTokenChange
        let offSaved
        let expiryTimer
        let cleaned = false
        let pacer
        // The lease taken before the run launched is already bound to the
        // connection lifecycle (first bind wins, so this is a no-op); a
        // writeHead failure releases it manually because such a response may
        // never emit finish/close.
        streamLease.bind(res, req)
        try {
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-store',
            connection: 'keep-alive',
            'x-dsbot-run-id': run.runId,
            'x-dsbot-status': run.status,
          })
        } catch (error) {
          streamLease.release()
          throw error
        }
        // Same handshake discipline as the /v1 streams: headers flush at once
        // instead of waiting for the first completion chunk.
        res.flushHeaders?.()
        const dead = () => cleaned || res.writableEnded || res.destroyed === true
        const canAccessTarget = () => {
          if (run.target?.kind === 'bot') return principal.canAccessBot?.(run.target.id) !== false
          if (run.target?.kind === 'group') return principal.canAccessRoom?.(run.target.id) !== false
          return true
        }
        const authorized = () => principal.isCurrent?.() !== false && canAccessTarget()
        // Every closing path of this stream — normal completion, revocation,
        // expiry, shutdown — goes through this ender so a stalled socket is
        // always destroyed after the grace window and its lease evicted.
        const ender = createSseEnder({ res, req, lease: streamLease, isCurrent: authorized })
        const sendDoneAndEnd = () => {
          if (!res.writableEnded) {
            pacer.writeRaw('data: [DONE]\n\n')
          }
          ender.end()
        }
        // Same two-phase teardown discipline as the /v1 streams (see
        // routes.js openSse): producers stop the instant the stream ends,
        // but the revocation/authorization listeners survive end() for
        // exactly as long as already-committed frames can still flush, so a
        // token revoked mid-flush still reaches client.close() — whose
        // terminate() destroys the response and socket, guaranteeing zero
        // frames reach the revoked client. The response's real end (finish,
        // close, destroy, or the lease release that always accompanies
        // connection death) runs teardown(), which detaches them.
        let tornDown = false
        const teardown = () => {
          if (tornDown) return
          tornDown = true
          if (expiryTimer !== undefined) {
            clearTimeout(expiryTimer)
            expiryTimer = undefined
          }
          offTokenChange?.()
          offTokenChange = undefined
          offSaved?.()
          offSaved = undefined
          res.removeListener?.('finish', teardown)
          res.removeListener?.('close', teardown)
          res.removeListener?.('error', cleanup)
          // A half-closed socket can still emit 'error' (EPIPE/ECONNRESET) after
          // the stream is torn down; absorb it so the host never crashes.
          res.on?.('error', noopErrorListener)
        }
        const cleanup = () => {
          if (cleaned) return
          cleaned = true
          pacer?.reset()
          unsub?.()
          unsub = undefined
          sseClients.delete(client)
          if (res.writableFinished === true || res.destroyed === true || res.closed === true) teardown()
        }
        const client = {
          res,
          close: () => {
            pacer.reset()
            // terminate() runs even when the stream already ended: its bytes
            // may still be unsent (queued behind a pipelined predecessor or
            // flushing on a slow socket), and eviction must retract them
            // instead of letting them reach a revoked or expired client.
            if (!res.writableEnded && !ender.isPreFlush()) {
              pacer.writeRaw('data: [DONE]\n\n')
            }
            ender.terminate()
            cleanup()
          },
        }
        pacer = createSsePacer(res, {
          isDead: dead,
          onCleanup: cleanup,
          isCurrent: authorized,
          onUnauthorized: () => client.close(),
          onDestroy: () => sseLeases.evict(streamLease),
          req,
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
            else if (!tornDown) scheduleExpiry()
          }, delayMs)
          expiryTimer.unref?.()
        }
        scheduleExpiry()
        // The lifecycle listeners are registered once every teardown piece
        // exists; the lease release is the catch-all teardown trigger because
        // it is bound to every connection-death signal, including pipelined
        // shapes whose response object never emits close by itself.
        res.once?.('finish', teardown)
        res.once?.('close', teardown)
        streamLease.onRelease?.(() => {
          cleanup()
          teardown()
        })
        if (!cleaned && !authorized()) {
          client.close()
        } else if (!cleaned) {
          // No req close listener: a consumed POST body closes the request
          // stream on healthy connections, so it is not a disconnect signal.
          res.on?.('error', cleanup)
        }
        sendChunk({ role: 'assistant' })
        if (cleaned || res.writableEnded) {
          cleanup()
          return true
        }
        let sawDelta = false
        pacer.beginReplay()
        // A subscription that fails — null because the run record vanished,
        // or a thrown coordinator error — must end the stream through the
        // same unified teardown as every other closing path: never a 200
        // response left open holding its lease on keepalives forever.
        try {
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
        } catch (error) {
          sendDoneAndEnd()
          cleanup()
          throw error
        }
        if (unsub === null) {
          sendDoneAndEnd()
          cleanup()
          return true
        }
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
