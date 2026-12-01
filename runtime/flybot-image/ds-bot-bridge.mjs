// Native FlyBot services run inside the user's DS-Bot plugin. Its model
// provider holds a per-boot placeholder token and talks to this loopback proxy.
// Only the proxy resolves the user's model settings or the operator startup
// file and forwards the configured model name and secret to the upstream.
import { randomBytes } from 'node:crypto'
import { createServer, request as httpRequest } from 'node:http'
import { readFileSync, writeFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { splitRef } from '../ds-bot-upstream/ds-bot/src/host/text.js'
import { addPrivateChat, livePrivateChat, PrivateSteer } from '../flybot-workspace-web/lib/native-chat.js'
import { request as httpsRequest } from 'node:https'
import { STREAM_LIMIT, streamHttpTask, validateModelEndpoint } from './model-http-policy.mjs'
import { loadModelApi, redact } from './model-api.js'

// diag8: trace which await the isolated gateway never returns from. Probes must
// never throw or await, so a hang is reported instead of being masked.
const b1 = (stage, detail = '') => { try {
  const at = Date.now()
  if (globalThis.__b1Since === undefined) globalThis.__b1Since = at
  globalThis.__b1Stage = stage
  console.error(`B1 ${stage}${detail ? ': ' + detail : ''} elapsed=${at - globalThis.__b1Since}ms turn=${globalThis.__b1Turn ?? 'none'} at=${at}`)
} catch {} }
const b1watch = (tag, ticks = 5) => { try {
  let left = ticks
  const timer = setInterval(() => { try {
    if (left-- <= 0) { clearInterval(timer); return }
    console.error(`B1 wait: stage=${globalThis.__b1Stage ?? 'none'} elapsed=${Date.now() - (globalThis.__b1Since ?? Date.now())}ms turn=${globalThis.__b1Turn ?? 'none'} tag=${tag}`)
  } catch {} }, 60_000)
  timer.unref?.()
  return timer
} catch { return undefined } }

export const MODEL_OVERRIDE = Symbol.for('flybot-workspace.model-api.override')
export function userModelOverride(scope = globalThis) {
  const resolve = scope[MODEL_OVERRIDE]
  if (typeof resolve !== 'function') return null
  try { return resolve() || null } catch { return null }
}
export const PROVIDER = 'flybot-workspace'
export const MODEL_ID = 'flybot-workspace-model'
const MODEL_REF = `${PROVIDER}/${MODEL_ID}`
function modelInput(modelApi) {
  const model = String(modelApi?.model || '').toLowerCase()
  const isDeepSeekFlash = model === 'deepseek-flash' || model === 'deepseek-v4-flash-vision-exp'
    || /^deepseek-v4\.1-flash(?:-\d{4,8})?$/.test(model)
  return isDeepSeekFlash ? ['text','image'] : ['text']
}

function providerModel(input) {
  return {id:MODEL_ID,name:'FlyBot model',contextWindow:128000,maxTokens:8192,input}
}

export const DEFAULT_PORT = 18731
const BODY_LIMIT = 24 * 1024 * 1024

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', chunk => {
      size += chunk.length
      if (size > BODY_LIMIT) { reject(Object.assign(new Error('body too large'), { status: 413 })); req.destroy(); return }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

function sendJson(res, status, value) {
  const body = Buffer.from(JSON.stringify(value))
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': body.length, 'Cache-Control': 'no-store' })
  res.end(body)
}

// Forward one OpenAI chat-completions request to the configured upstream. The
// model name and credential always come from modelApi, never from DS-Bot.
export async function forwardModel(modelApi, raw, res, { httpRequester = httpRequest, httpsRequester = httpsRequest } = {}) {
  const httpTask = validateModelEndpoint(modelApi?.base_url, modelApi?.http_endpoint_grant)
  const base = httpTask ? modelApi.base_url : String(modelApi.base_url || '').replace(/\/+$/, '')
  let parsed
  try { parsed = JSON.parse(raw.toString('utf8')) } catch { return sendJson(res, 400, { error: { message: 'invalid JSON body' } }) }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return sendJson(res, 400, { error: { message: 'invalid body' } })
  parsed.model = modelApi.model
  const body = Buffer.from(JSON.stringify(parsed))
  const headers = {
    'Authorization': 'Bearer ' + modelApi.api_key,
    'Content-Type': 'application/json',
    'Accept': parsed.stream ? 'text/event-stream' : 'application/json',
    'Content-Length': body.length,
  }
  const relay = (status, upstreamHeaders, stream) => new Promise(resolve => {
    res.writeHead(status, { 'Content-Type': upstreamHeaders['content-type'] || 'application/json', 'Cache-Control': 'no-store' })
    let bytes = 0
    stream.on('data', chunk => { bytes += chunk.length; if (bytes > STREAM_LIMIT) stream.destroy(new Error('model response too large')) })
    res.on('close', () => { if (!res.writableFinished) stream.destroy() })
    stream.pipe(res)
    stream.on('end', resolve)
    stream.on('error', () => { res.destroy(); resolve() })
    stream.on('close', resolve)
  })
  const downstream = new AbortController()
  const closed = () => { if (!res.writableFinished) downstream.abort() }
  res.once?.('close', closed)
  if (res.destroyed) closed()
  const signal = AbortSignal.any([downstream.signal, AbortSignal.timeout(180000)])
  try {
    if (httpTask) {
      return await streamHttpTask(base, modelApi.http_endpoint_grant, { method: 'POST', redirect: 'error', headers, body, signal }, relay, httpRequester)
    }
    const url = new URL(base + '/chat/completions')
    const requester = url.protocol === 'https:' ? httpsRequester : httpRequester
    return await new Promise((resolve, reject) => {
      const req = requester(url, { method: 'POST', headers, agent: false, signal }, response => {
        if (response.statusCode >= 300 && response.statusCode < 400) { response.destroy(); reject(new Error('Model redirect rejected')); return }
        resolve(relay(response.statusCode, response.headers, response))
      })
      req.on('error', () => reject(new Error('model request failed')))
      req.end(body)
    })
  } finally { res.off?.('close', closed) }
}

// Loopback model server for the native DS-Bot provider.
export function createBridgeServer(state, { log = () => {}, forward = forwardModel } = {}) {
  return createServer(async (req, res) => {
    try {
      // Browsers attach Origin; nothing legitimate here does (DNS-rebinding guard).
      if (req.headers.origin !== undefined) return sendJson(res, 403, { error: { message: 'forbidden' } })
      const path = (req.url || '').split('?')[0]
      if (path === '/v1/models' && req.method === 'GET') {
        if (req.headers.authorization !== 'Bearer ' + state.token) return sendJson(res, 401, { error: { message: 'unauthorized' } })
        return sendJson(res, 200, { object: 'list', data: [{ id: MODEL_ID, object: 'model', owned_by: 'flybot-workspace' }] })
      }
      if (path === '/v1/chat/completions' && req.method === 'POST') {
        if (req.headers.authorization !== 'Bearer ' + state.token) return sendJson(res, 401, { error: { message: 'unauthorized' } })
        const raw = await readBody(req)
        const modelApi = state.startupModel()
        if (!modelApi) return sendJson(res, 503, { error: { message: 'No model is configured for this FlyBot runtime yet.' } })
        try { await forward(modelApi, raw, res) } catch (error) {
          if (res.destroyed) return
          log('ds-bot-bridge: model upstream failed: ' + redact(error?.message || 'error'))
          if (!res.headersSent) sendJson(res, 502, { error: { message: 'upstream model request failed' } })
          else res.destroy()
        }
        return
      }
      sendJson(res, 404, { error: { message: 'not found' } })
    } catch (error) {
      if (!res.headersSent) sendJson(res, error?.status || 400, { error: { message: 'bad request' } })
    }
  })
}

const PROGRESS_TEXT_LIMIT = 20_000
const PROGRESS_INTERVAL_MS = 50

async function streamedCompletion(body, onProgress) {
  if (!body) throw new Error('Text inference did not return a stream')
  let pending = '', text = ''
  for await (const chunk of body.pipeThrough(new TextDecoderStream())) {
    pending += chunk
    let frame
    while ((frame = /\r?\n\r?\n/.exec(pending))) {
      const data = pending.slice(0, frame.index).split(/\r?\n/)
        .filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')
      pending = pending.slice(frame.index + frame[0].length)
      if (!data) continue
      if (data === '[DONE]') return text
      const payload = JSON.parse(data)
      if (payload.error) throw new Error('Text inference stream failed')
      const choice = payload.choices?.[0]
      const next = choice?.delta?.content
      if (typeof next === 'string' && next) {
        text += next.slice(0, PROGRESS_TEXT_LIMIT - text.length)
        onProgress(text.toWellFormed())
      }
      if (choice?.finish_reason === 'stop' || choice?.finish_reason === 'length' ||
          text.length === PROGRESS_TEXT_LIMIT) return text
    }
    if (pending.length > 512 * 1024) throw new Error('Text inference event is too large')
  }
  throw new Error('Text inference stream ended early')
}

export async function textOnlyCompletion(bridge, prompt, {system, onProgress, signal} = {}) {
  await bridge.setup()
  const stream = typeof onProgress === 'function'
  const timeout = AbortSignal.timeout(170000)
  const messages = [...(system ? [{role:'system', content:system}] : []), {role:'user', content:prompt}]
  const response = await fetch(bridge.baseURL + '/chat/completions', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + bridge.state.token },
    body: JSON.stringify({ model: MODEL_ID, messages, stream }),
    signal: signal ? AbortSignal.any([timeout, signal]) : timeout, redirect: 'error',
  })
  if (!response.ok) throw new Error('Text-only model inference failed')
  const text = stream && response.headers.get('content-type')?.includes('text/event-stream')
    ? await streamedCompletion(response.body, onProgress)
    : (await response.json()).choices?.[0]?.message?.content
  if (typeof text !== 'string' || !text.trim()) throw new Error('Text-only model returned no text')
  return text.slice(0, PROGRESS_TEXT_LIMIT).toWellFormed()
}

function turnProgress(onProgress) {
  if (typeof onProgress !== 'function') return
  let committed = '', draft = '', sent = ''
  let timer, nextSend = 0
  function send() {
    clearTimeout(timer)
    timer = undefined
    const snapshot = (committed && draft ? committed + '\n\n' + draft : committed || draft).trimStart()
    if (snapshot === sent) return
    sent = snapshot
    nextSend = Date.now() + PROGRESS_INTERVAL_MS
    try { void Promise.resolve(onProgress(snapshot)).catch(() => {}) } catch {}
  }
  return {
    append(text) {
      const remaining = PROGRESS_TEXT_LIMIT - committed.length - draft.length - (committed ? 2 : 0)
      if (!text || remaining <= 0) return
      draft += text.slice(0, remaining)
      if (timer !== undefined) return
      const wait = nextSend - Date.now()
      if (wait <= 0) send()
      else timer = setTimeout(send, wait)
    },
    commit(texts) {
      const writing = sent || draft
      for (const text of texts) {
        const remaining = PROGRESS_TEXT_LIMIT - committed.length - (committed ? 2 : 0)
        if (remaining <= 0) break
        committed += (committed ? '\n\n' : '') + text.slice(0, remaining)
      }
      draft = ''
      if (writing) send()
    },
    discard() {
      draft = ''
      send()
    },
    reset() {
      committed = ''
      draft = ''
      send()
    },
    dispose() { clearTimeout(timer) },
  }
}

function ownsLiveChat(rt, botId, sessionId) {
  return livePrivateChat(rt, botId, sessionId) === sessionId
}

const PRIVATE_TURN_SCAN_LIMIT = 2048
const privateReplyBindings = new WeakMap()
function privateBindings(rt) {
  let bindings = privateReplyBindings.get(rt)
  if (!bindings) {
    bindings = new Map()
    privateReplyBindings.set(rt, bindings)
    rt.flybotPrivateReplyForTurn = (sessionId, turn) => {
      const current = bindings.get(sessionId)
      return current?.turn === turn ? current?.requestId : undefined
    }
  }
  return bindings
}

export async function prepareNativeChat(rt, botId, savedSessionId) {
  const bot = rt.botOf(botId)
  const sessionId = livePrivateChat(rt, botId, savedSessionId)
  if (!sessionId) throw new Error('Mapped native chat is no longer active')
  if (rt.flybotWorkspaceApps && (rt.isMain?.(botId) || bot.capabilities?.includes('ot-apps'))) {
    try { await rt.flybotWorkspaceApps.sync() }
    catch { rt.warn?.('FlyBot app tools could not be refreshed before this turn') }
  }
  const ref = await rt.applyModel(bot)
  const route = splitRef(ref)
  if (route) {
    // A session's own composer can select a different model independently.
    // Reapply the Bot's route only to the part receiving this message.
    const effort = bot.appliedEffort
    await rt.selectSessionModel(sessionId, {...route, ...(effort === undefined ? {} : {reasoningEffort:effort})})
  }
  if (rt.chatOf(botId) !== sessionId) await rt.applyPermission(bot, sessionId, undefined)
  return sessionId
}

// Join progress to the native request echo and durable turn. The settled display
// items remain the source of truth for the returned reply.
export function runTurn(rt, ctx, botId, text, requestId, timeoutMs = 170000, files = [], {
  onProgress, onPhase, sessionId, signal, managedGroup = false, interactive = false, steer, maySteer = true,
} = {}) {
  if (signal?.aborted) return Promise.reject(signal.reason)
  if (typeof requestId !== 'string' || !requestId) return Promise.reject(new Error('DS-Bot request identifier is required'))
  if (sessionId !== undefined && !ownsLiveChat(rt, botId, sessionId)) return Promise.reject(new Error('Mapped native chat is no longer active'))
  sessionId ??= rt.chatOf(botId)
  const admissionOnly = interactive && !managedGroup
  const bindings = admissionOnly ? privateBindings(rt) : undefined
  const activeSessionId = () => admissionOnly ? livePrivateChat(rt, botId, sessionId) : sessionId
  const predecessor = steer?.native
  const useSteer = predecessor?.botId === botId && predecessor.session.id === sessionId && predecessor.current()
  b1('prompt@enter', `bot=${botId} session=${sessionId} req=${requestId}`)
  const b1timer = b1watch('runTurn')
  return new Promise((resolve, reject) => {
    const progress = turnProgress(onProgress)
    let observedTurn, observedSession, boundTurn, boundSession, attempt, lastAgent
    let stopping, stopDeadline, stopTimer, binding, awaitingHandoff
    let timer, admitted = false, partOffset = 0
    let revision = 0
    let phase = 'preparing'
    // diag9: live snapshots relative to the ack. Two frames are needed - one while a
    // driver would still be starting, one long after - so "never started" and
    // "started and waiting" cannot be confused. Never throws, never awaited.
    const b1snap = (tag) => { try {
      const at = Date.now()
      // Mirror host serviceOf(): cordis ctx.get(name) first, plain property second.
      let agentsSvc
      try { const found = ctx.get?.('agents'); agentsSvc = found !== undefined ? found : ctx.agents } catch { try { agentsSvc = ctx.agents } catch {} }
      const ids = []
      for (const id of [boundSession?.id, activeSessionId(), sessionId]) {
        if (typeof id === 'string' && id !== '' && !ids.includes(id)) ids.push(id)
      }
      if (!ids.length) console.error(`B1 snap@${tag}: no session`)
      for (const id of ids) {
        try {
          const agent = agentsSvc?.get?.(id)
          let lastTurn = 'na'
          try {
            const boundary = agentsSvc?.turnBoundaryOf?.(agent?.session)
            if (boundary?.lastTurn !== undefined) lastTurn = String(boundary.lastTurn)
            else if (rt.live?.get?.(id)?.turn !== undefined) lastTurn = String(rt.live.get(id).turn)
          } catch {}
          console.error(`B1 snap@${tag}: session=${id} agent=${agent === undefined ? 'none' : 'yes'} status=${agent?.status ?? 'na'} phase=${agent?.phase?.kind ?? phase} nextTurn=${agent?.inbox?.nextTurn?.length ?? 'na'} nextStep=${agent?.inbox?.nextStep?.length ?? 'na'} lastTurn=${lastTurn} bound=${boundTurn ?? 'none'} settled=${settled} elapsed=${at - (globalThis.__b1Since ?? at)}ms turn=${globalThis.__b1Turn ?? 'none'} at=${at}`)
        } catch (error) {
          console.error(`B1 snap@${tag}: session=${id} probe-error=${String(error?.message ?? error)}`)
        }
      }
    } catch {} }
    const b1snapTimers = []
    const b1schedule = () => { try {
      for (const delay of [2000, 45000]) {
        const handle = setTimeout(() => { try { b1snap(`ack+${delay / 1000}s`) } catch {} }, delay)
        handle.unref?.()
        b1snapTimers.push(handle)
      }
    } catch {} }
    function emitPhase(next) {
      if (next === phase || typeof onPhase !== 'function') return
      phase = next
      try { void Promise.resolve(onPhase(next)).catch(() => {}) } catch {}
    }
    let settled = false
    const parts = []
    const listeners = []
    const finish = (error, value) => {
      if (settled) return
      settled = true
      b1('prompt@finish', error ? `error=${error?.code ?? error?.name ?? 'error'}` : 'ok')
      clearInterval(b1timer)
      clearTimeout(timer)
      for (const handle of b1snapTimers) { try { clearTimeout(handle) } catch {} }
      progress?.dispose()
      signal?.removeEventListener('abort', cancelNative)
      releaseBinding()
      for (const listener of listeners) {
        try {
          if (typeof listener === 'function') listener()
          else listener?.dispose?.()
        } catch {}
      }
      const complete = () => {
        clearTimeout(stopTimer)
        if (error) reject(error)
        else resolve(value)
      }
      if (stopping) void (stopDeadline ? Promise.race([stopping, stopDeadline]) : stopping).then(complete, complete)
      else complete()
    }
    const emptyReply = () => Object.assign(new Error('DS-Bot turn ended without a reply'), {code:'agents/empty-reply'})
    function releaseBinding() {
      if (binding && bindings.get(binding.sessionId) === binding) bindings.delete(binding.sessionId)
      binding = undefined
    }
    function resuming(originSessionId) {
      if (!admissionOnly || (originSessionId !== undefined && rt.isSwitchingPart?.(originSessionId) !== true)) return false
      for (const job of rt.switchJobs?.() ?? []) {
        if (job.resume === true && job.flybotPrivateReply === requestId) return true
      }
      return false
    }
    function sourceMatches(source) {
      return source?.rpcId === requestId || (source?.resume === true && source.flybotPrivateReply === requestId)
    }
    function completeTurn(session, event) {
      const reason = event.data?.reason
      b1('prompt@complete', `reason=${JSON.stringify(reason ?? null)} parts=${parts.length} turn=${event.data?.turnId ?? event.turnId ?? 'none'}`)
      if ((reason?.kind !== 'completed' || !parts.length) && resuming(session.id)) {
        resetTurn(true)
        if (signal?.aborted) cancelQueued()
        return
      }
      if (signal?.aborted) { finish(signal.reason); return }
      if (admissionOnly && reason?.kind === 'blocked') {
        finish(Object.assign(new Error('DS-Bot blocked the reply before it finished'), {code:'agents/reply-blocked'}))
        return
      }
      const disposed = reason?.kind === 'aborted' && reason.reason?.kind === 'disposed'
      if ((managedGroup || admissionOnly) && disposed) { finish(emptyReply()); return }
      const reply = parts.join('\n\n').trim()
      if (reply) finish(null, {text:reply, sessionId:session.id, turnId:event.data?.turnId ?? event.turnId ?? null})
      else if (event.data?.error || (managedGroup && reason && reason.kind !== 'completed')) finish(new Error('DS-Bot turn failed'))
      else finish(emptyReply())
    }
    function recoverPrivateTurn(sessionId) {
      const head = activeSessionId()
      if (!sessionId || !head || livePrivateChat(rt,botId,sessionId) !== head) return false
      const session = ctx.sessions?.get?.(sessionId) ?? (boundSession?.id === sessionId ? boundSession : null)
      if (session?.id !== sessionId || !Number.isSafeInteger(session.seq) || typeof session.eventAt !== 'function') return false
      // Replay only the physical part and the exact request. A native fork can
      // contain inherited events from an earlier Session or another turn.
      const floor = Math.max(session.inheritedEventCount ?? 0,session.seq - PRIVATE_TURN_SCAN_LIMIT)
      let turn, exact = false, recovered = []
      for (let seq = floor; seq < session.seq; seq += 1) {
        const event = session.eventAt(seq)
        if (!event || event.seq !== seq) return false
        if (event.type === 'turn/start') {
          turn = event.data?.turn
          exact = false
          recovered = []
        } else if (event.type === 'user/message' && Number.isSafeInteger(turn) &&
            (boundSession?.id !== sessionId || boundTurn === undefined || turn === boundTurn) && sourceMatches(event.data?.source)) exact = true
        else if (exact && (event.data?.turn === undefined || event.data.turn === turn)) {
          if (event.type === 'turn/end' && event.data?.turn === turn) {
            parts.length = partOffset
            parts.push(...recovered)
            completeTurn(session,event)
            return true
          }
          for (const item of rt.displayItems(sessionId,[event]) ?? []) {
            if (item?.kind === 'bot' && typeof item.text === 'string' && item.text.trim()) recovered.push(item.text)
          }
        }
      }
      return false
    }
    function armWatchdog() {
      clearTimeout(timer)
      timer = setTimeout(() => {
        if (signal?.aborted && admissionOnly) { finish(signal.reason); return }
        if (!admissionOnly || !admitted) { finish(new Error('DS-Bot turn timed out')); return }
        const sessionId = boundSession?.id ?? activeSessionId()
        const live = rt.live?.get(sessionId)?.turn
        // Native admission does not mean the model has started. Keep waiting
        // while the native queue is behind an active turn, or our own exact
        // turn/continuation still has a native owner.
        if ((live !== undefined && (boundTurn === undefined || live === boundTurn)) || resuming(boundSession?.id)) {
          armWatchdog()
          return
        }
        try {
          const head = activeSessionId()
          if (head !== sessionId && recoverPrivateTurn(head)) return
          if (recoverPrivateTurn(sessionId)) return
        } catch {}
        finish(Object.assign(new Error('DS-Bot reply stopped delivering events'), {code:'agents/reply-interrupted'}))
      }, timeoutMs)
    }
    armWatchdog()
    function cancelQueued() {
      const head = activeSessionId()
      if (!admissionOnly || head === undefined || rt.isSwitchingPart?.(head)) return
      void Promise.resolve().then(() => rt.resolveAgent(head)).then(agent => {
        if (settled || boundSession || activeSessionId() !== head || rt.isSwitchingPart?.(head)) return
        const message = [...(agent?.inbox?.nextStep ?? []), ...(agent?.inbox?.nextTurn ?? [])]
          .find(item => sourceMatches(item.source))
        if (message && agent.inbox.remove(message.id)) finish(signal.reason)
      }).catch(() => {})
    }
    function cancelNative() {
      if (settled || stopping) return
      const replacement = signal?.reason
      if (admissionOnly && maySteer && replacement instanceof PrivateSteer && boundSession &&
          boundTurn !== undefined && typeof ctx.sessionController?.prompt === 'function') {
        const session = boundSession, turn = boundTurn
        const ownsTurn = () => activeSessionId() === session.id && rt.live?.get(session.id)?.turn === turn &&
          !rt.isSwitchingPart?.(session.id) && !rt.isHandingOff?.(session.id)
        const current = () => ownsTurn() && !rt.shouldMoveForeground?.(rt.botOf(botId),session.id)
        if (current()) {
          replacement.native = {botId,session,turn,current, async cancel() {
            try {
              const agent = await rt.resolveAgent(session.id)
              if (agent?.session !== session || !ownsTurn()) return
              const children = rt.stopSubagents?.(session.id)
              agent.cancel({kind:'user'})
              await children
            } catch {}
          }}
          // The next send will use DS-Bot's next-step input while this turn
          // is still running. Release only FlyBot's reply observer and lock.
          finish(replacement)
          return
        }
      }
      if (admissionOnly && !stopDeadline) {
        // Bound the wait for native cancellation even between parts, where
        // neither the old active turn nor the next inbox entry may exist.
        stopDeadline = new Promise(done => { stopTimer = setTimeout(done, 30_000) })
        void stopDeadline.then(() => finish(signal.reason))
      }
      if (!boundSession) { cancelQueued(); return }
      if (boundTurn === undefined) return
      const session = boundSession, turn = boundTurn
      if (resuming(session.id)) return
      stopping = Promise.resolve().then(() => rt.resolveAgent(session.id)).then(agent => {
        // A handoff may replace this binding while the native lookup is pending.
        if (settled || boundSession !== session || boundTurn !== turn || resuming(session.id)) return
        if (agent?.session !== session || rt.live?.get(session.id)?.turn !== turn ||
            !ownsLiveChat(rt, botId, session.id)) {
          if (admissionOnly) finish(signal.reason)
          return
        }
        const children = rt.stopSubagents?.(session.id)
        agent.cancel({kind:'user'})
        return children
      }).catch(() => {
        if (admissionOnly && boundSession === session && boundTurn === turn && !resuming(session.id)) finish(signal.reason)
      })
    }
    signal?.addEventListener('abort', cancelNative, {once:true})
    function discardAttempt() {
      attempt = undefined
      progress?.discard()
      emitPhase(boundSession ? 'thinking' : 'preparing')
    }
    function resetTurn(handoff = false) {
      releaseBinding()
      boundSession = undefined
      boundTurn = undefined
      observedTurn = undefined
      observedSession = undefined
      attempt = undefined
      if (handoff) {
        stopping = undefined
        partOffset = parts.length
        progress?.discard()
        armWatchdog()
      } else {
        parts.length = 0
        partOffset = 0
        progress?.reset()
      }
      awaitingHandoff = handoff
      emitPhase(handoff ? 'thinking' : 'preparing')
    }
    try {
      listeners.push(ctx.on('session/event', (session, event) => {
        if (settled || !event || !session?.id || (boundSession ? session !== boundSession
          : session.id !== (activeSessionId() ?? sessionId))) return
        const turn = event.data?.turn
        if (event.type === 'turn/start' && Number.isSafeInteger(turn)) {
          if (session === observedSession && turn <= observedTurn) return
          if (boundTurn !== undefined && turn !== boundTurn) {
            if (admissionOnly) { finish(signal?.aborted ? signal.reason : emptyReply()); return }
            resetTurn()
          }
          observedTurn = turn
          observedSession = session
          return
        }
        const source = event.type === 'user/message' ? event.data?.source : undefined
        const handoff = awaitingHandoff && source?.resume === true && source.flybotPrivateReply === requestId
        if (source?.rpcId === requestId || handoff) {
          boundSession = session
          boundTurn = session === observedSession ? observedTurn
            : useSteer && session === predecessor.session ? rt.live?.get(session.id)?.turn : undefined
          if (useSteer && steer.native === predecessor) steer.take()
          if (admissionOnly && boundTurn !== undefined) {
            b1('prompt@admitted', `turn=${boundTurn}`)
            admitted = true
            armWatchdog()
            binding = {sessionId:session.id, turn:boundTurn, requestId}
            bindings.set(session.id,binding)
            awaitingHandoff = false
            emitPhase('thinking')
          }
          if (signal?.aborted) cancelNative()
          return
        }
        if (!boundSession) {
          if (event.type === 'turn/end' && session === observedSession && turn === observedTurn) {
            observedTurn = undefined
            observedSession = undefined
          }
          return
        }
        if (boundTurn !== undefined && turn !== undefined && turn !== boundTurn) return
        if (attempt && attempt.step === event.data?.step && (event.type === 'assistant/attempt' || event.type === 'llm/retry-started')) {
          discardAttempt()
        }
        const start = parts.length
        for (const item of rt.displayItems(session.id, [event]) ?? []) {
          if (item?.kind === 'bot' && typeof item.text === 'string' && item.text.trim()) parts.push(item.text)
        }
        if (event.type === 'assistant/message') {
          if (attempt?.step === event.data?.step) attempt = undefined
          progress?.commit(parts.slice(start))
        }
        if (event.type === 'turn/end') completeTurn(session,event)
      }))
      // diag9: capped, unfiltered turn/step/error view for the bound session. The
      // filtered listener above cannot tell a filtered event from a missing one.
      let b1eventLeft = 40
      const b1listen = (name, callback) => { try { listeners.push(ctx.on(name, callback)) } catch {} }
      b1listen('session/event', (session, event) => {
        try {
          if (settled || !event || typeof event.type !== 'string' || b1eventLeft <= 0) return
          const id = session?.id
          const target = boundSession?.id ?? activeSessionId() ?? sessionId
          if (!id || id !== target) return
          const type = event.type
          if (type.includes('delta')) return
          if (!(type.startsWith('turn/') || type.startsWith('step/') || type.includes('error'))) return
          b1eventLeft--
          console.error(`B1 event: session=${id} type=${type} turn=${event.data?.turn ?? 'none'} step=${event.data?.step ?? 'none'} seq=${event.seq ?? 'none'} bound=${boundTurn ?? 'none'} elapsed=${Date.now() - (globalThis.__b1Since ?? Date.now())}ms at=${Date.now()}`)
        } catch {}
      })
      // diag9: the driver swallows its own failure (kick() has an empty catch), so a
      // driver-side throw is only observable here.
      // diag10: the throw site is what names the bad shape, so the first frames are
      // printed too. The stack read is guarded on its own - a throwing getter must
      // not cost us the line.
      const b1frames = (error) => { try {
        const raw = typeof error?.stack === 'string' ? error.stack : ''
        if (!raw) return 'none'
        const picked = []
        for (const line of raw.split('\n')) {
          const text = line.trim()
          if (!text.startsWith('at ')) continue
          picked.push(text.slice(0, 200))
          if (picked.length >= 10) break
        }
        return picked.length ? picked.join(' <- ') : 'none'
      } catch { return 'none' } }
      b1listen('agent/error', (...args) => {
        try {
          const payload = args.length > 1 ? args[args.length - 1] : args[0]
          const agent = payload?.agent ?? args[0]?.agent
          const error = payload?.error ?? payload
          console.error(`B1 error: session=${agent?.session?.id ?? agent?.id ?? 'none'} turn=${payload?.turn ?? 'none'} step=${payload?.step ?? 'none'} msg=${String(error?.message ?? error).slice(0, 300)} code=${error?.code ?? 'none'} stack=${b1frames(error)} elapsed=${Date.now() - (globalThis.__b1Since ?? Date.now())}ms at=${Date.now()}`)
        } catch {}
      })
      if (progress || typeof onPhase === 'function') {
        listeners.push(ctx.on('agent/assistant-stream', ({ agent, frame }) => {
          if (settled || !boundSession || boundTurn === undefined || agent?.id !== boundSession.id || agent?.session !== boundSession
              || !Number.isSafeInteger(frame?.revision)) return
          if (frame.type === 'start') {
            if (frame.turn !== boundTurn || typeof frame.attemptId !== 'string' || !frame.attemptId || !Number.isSafeInteger(frame.step)
                || rt.state?.exchangeTurns?.[boundSession.id]?.includes(boundTurn)) return
            if (lastAgent === agent && (frame.revision <= revision || frame.attemptId === attempt?.id)) return
            if (attempt) discardAttempt()
            lastAgent = agent
            revision = frame.revision
            attempt = { id: frame.attemptId, step: frame.step }
            return
          }
          if (!attempt || lastAgent !== agent || frame.attemptId !== attempt.id || frame.revision <= revision) return
          revision = frame.revision
          if (frame.type === 'end') {
            discardAttempt()
          } else if (frame.type === 'chunk' && frame.chunk?.type === 'text-delta' && typeof frame.chunk.text === 'string') {
            progress?.append(frame.chunk.text)
            emitPhase('writing')
          } else if (frame.type === 'chunk' && frame.chunk?.type === 'reasoning-delta') {
            emitPhase('thinking')
          }
        }, { global: true }))
      }
      if (admissionOnly || progress || typeof onPhase === 'function') {
        listeners.push(ctx.on('agent/disposed', ({ agent }) => {
          if ((managedGroup || admissionOnly) && boundSession && agent?.session === boundSession && !settled) {
            if (resuming(boundSession.id)) {
              resetTurn(true)
              if (signal?.aborted) cancelQueued()
              return
            }
            finish(signal?.aborted ? signal.reason : emptyReply())
          } else if (agent === lastAgent && !settled && !awaitingHandoff) {
            resetTurn()
            lastAgent = undefined
          }
        }, { global: true }))
      }
      const content = [{type:'text',text}, ...files]
      const timeout = useSteer ? AbortSignal.timeout(30_000) : undefined
      const submit = useSteer
        ? ctx.sessionController.prompt({sessionId,content,requestId,mode:'steer'},
          signal ? AbortSignal.any([signal,timeout]) : timeout)
        : rt.sendUser({sessionId,content,requestId})
      b1('prompt@submit', `steer=${useSteer} session=${sessionId}`)
      Promise.resolve(submit)
        .then(() => {
          b1('prompt@ack', `settled=${settled} admitted=${admitted} bound=${boundTurn ?? 'none'}`)
          b1schedule()
          // Acknowledgment alone does not prove that the input started.
          if (admissionOnly && !settled) {
            admitted = true
            if (signal?.aborted && !boundSession) cancelQueued()
          }
        })
        .catch(error => finish(error instanceof Error ? error : new Error('DS-Bot rejected the message')))
    } catch (error) {
      finish(error instanceof Error ? error : new Error('DS-Bot rejected the message'))
    }
  })
}

export function createBridge(rt, { env = process.env, port } = {}) {
  const bootstrapNative = rt.bootstrap.bind(rt)
  const state = {
    token: randomBytes(24).toString('hex'),
    // The account's own model settings (B4 @flybot-workspace/web model-api feature,
    // in-process, sealed at rest) win over the manager-mounted startup file.
    startupModel: () => { try { return userModelOverride() || loadModelApi(env) || null } catch { return null } },
  }
  const listenPort = port ?? (Number(env.FLYBOT_WORKSPACE_BRIDGE_PORT) || DEFAULT_PORT)
  const baseURL = `http://127.0.0.1:${listenPort}/v1`
  let ready = null
  let hasImageInput
  let botId = null
  const chatsPath = join(env.DSH_HOME || '/data', 'flybot-workspace-chats.json')
  let chats
  const loadChats = () => {
    if (chats) return chats
    try { chats = JSON.parse(readFileSync(chatsPath, 'utf8')) } catch (error) { if (error.code !== 'ENOENT') throw error; chats = {} }
    return chats
  }
  async function protectLegacyForeground(bot) {
    // Older automation and skill bridge chats were tracked outside the roster.
    // Bind the one foreground chain, if owned, before native task handoff.
    let legacy
    try { legacy = loadChats() } catch { return }
    if (!legacy || typeof legacy !== 'object' || Array.isArray(legacy)) return
    const foreground = rt.chatOf(bot.id)
    if (!foreground) return
    const keys = bot.flybotWorkspace?.sessionKeys ?? {}
    const additions = Object.entries(legacy).filter(([key, id]) =>
      typeof id === 'string' && !Object.hasOwn(keys, key) && livePrivateChat(rt, bot.id, id) === foreground)
    if (!additions.length) return
    bot.flybotWorkspace ??= {}
    bot.flybotWorkspace.managedOpenParts = true
    bot.flybotWorkspace.sessionKeys = {...keys, ...Object.fromEntries(additions)}
    await rt.save()
  }
  async function selectConversation(id) {
    if (!id) return
    const map = loadChats()
    if (Object.hasOwn(map, id)) return prepareNativeChat(rt, botId, map[id])
    // Each FlyBot conversation gets a separate native DS-Bot chat/session.
    const bot = rt.botOf(botId)
    const freshId = await rt.createSession(bot.name, { dir: rt.workDirOf({ botId }) })
    addPrivateChat(rt, bot, {sessionId: freshId, segments: [], startedAt: Date.now()})
    await rt.save()
    const next = {...map, [id]: freshId}
    writeFileSync(chatsPath + '.tmp', JSON.stringify(next), { mode: 0o600 })
    renameSync(chatsPath + '.tmp', chatsPath)
    chats = next
    return prepareNativeChat(rt, botId, freshId)
  }

  function effectiveInput() {
    return modelInput(state.startupModel())
  }

  async function saveInput(input) {
    await rt.saveProviderModels({provider:PROVIDER,models:[providerModel(input)]})
    hasImageInput = input.includes('image')
  }

  async function setup() {
    const input = effectiveInput()
    try {
      await rt.addProvider({ provider: PROVIDER, custom: true, api: 'openai-completions', name: 'FlyBot', baseURL,
        models:[providerModel(input)],key:state.token })
      hasImageInput = input.includes('image')
    } catch (error) {
      if (!/already set up/.test(String(error?.message))) throw error
      await rt.setProviderKey(PROVIDER,state.token)
      await saveInput(input)
    }
    await bootstrapNative()
    botId = rt.state.mainBotIds.find(id => rt.botOf(id))
    if (!botId) throw new Error('DS-Bot has no Main Bot')
    // Remove the generated capability for the retired task MCP endpoint. The
    // native connector plugin manages its own separate capability (ot-apps).
    const retiredTools = rt.state.capabilities?.items?.['ot-tools']
    if (retiredTools?.kind === 'mcp' && retiredTools.transport === 'streamable-http'
      && /^http:\/\/127\.0\.0\.1:\d+\/mcp\?catalog=[a-f0-9]{16}$/.test(retiredTools.url)) {
      await rt.capabilityDelete('ot-tools', { ui: true })
    }
    const bot = rt.botOf(botId)
    await protectLegacyForeground(bot)
    if (bot.model !== MODEL_REF) await rt.updateBot(botId, { model: MODEL_REF })
    return botId
  }
  const ensureSetup = () => (ready ??= setup().catch(error => { ready = null; throw error }))

  let modelUpdates = Promise.resolve()
  function prepareModel() {
    const update = modelUpdates.then(async () => {
      await ensureSetup()
      const input = effectiveInput()
      if (input.includes('image') !== hasImageInput) await saveInput(input)
    })
    modelUpdates = update.catch(() => {})
    return update
  }

  function requireModel(botId) {
    const model = rt.botOf(botId)?.model
    if ((!model || model === MODEL_ID || model === MODEL_REF) && !state.startupModel()) {
      throw Object.assign(new Error('Configure a model API for this FlyBot runtime.'), {
        code: 'agents/model-unconfigured', status: 503,
      })
    }
  }

  // Turns and model configuration share a Bot. Operations that move a
  // thread between Bots still wait for the whole roster to be idle.
  const botTurns = new Map()
  let rosterWork = Promise.resolve()
  function exclusive(fn, botId) {
    const pending = botId ? [botTurns.get(botId)] : [...botTurns.values()]
    const run = Promise.all([rosterWork, ...pending]).then(() => fn())
    const wait = run.catch(() => {})
    if (botId) {
      botTurns.set(botId, wait)
      void wait.then(() => {
        if (botTurns.get(botId) === wait) botTurns.delete(botId)
      })
    } else {
      rosterWork = wait
    }
    return run
  }
  return {
    state, setup: ensureSetup, prepareModel, requireModel, exclusive, selectConversation,
    legacySession: key => loadChats()[key], port: listenPort, baseURL, get botId() { return botId },
  }
}

// Plugin entry: start the model proxy on the loopback interface.
export function startBridge(rt, ctx, options = {}) {
  const log = options.log ?? console.error
  const bridge = createBridge(rt, options)
  const bootstrapNative = rt.bootstrap.bind(rt)
  // Native roster entry must finish the same provider setup as FlyBot.
  // The bridge captures the original bootstrap above, so it can create Chief
  // after registering the authenticated provider without re-entering setup.
  rt.bootstrap = () => bridge.state.startupModel() ? bridge.setup() : bootstrapNative()
  const server = createBridgeServer(bridge.state, { log })
  server.on('error', error => log('ds-bot-bridge: loopback server error: ' + redact(error?.message || 'error')))
  server.listen(bridge.port, '127.0.0.1', () => {
    void Promise.resolve().then(async () => {
      await rt.load()
      // A restarted runtime can receive native Bot messages before either Web
      // client opens. Fresh runtimes still bootstrap on their ordinary entry.
      if (bridge.state.startupModel() && rt.readOnly?.() === undefined && rt.state.mainBotIds.some(id => rt.botOf(id))) await bridge.setup()
    }).catch(() => log('ds-bot-bridge: native provider setup will retry on the next request'))
  })
  const dispose = () => server.close()
  ctx.on?.('dispose', dispose)
  return { bridge, server, dispose }
}
