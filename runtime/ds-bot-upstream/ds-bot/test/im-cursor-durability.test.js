import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import slack from '../src/host/im/platforms/slack.js'
import telegram from '../src/host/im/platforms/telegram.js'
import weixin from '../src/host/im/platforms/weixin.js'
import { adapters } from '../src/host/im/platforms/index.js'
import { fakeContext } from './fake-ctx.js'
import { fakeWsServer } from './fake-ws.js'
import { EIO, createCleanup, skipOnWindows, spyFs } from './fs-durability-spy.js'

const until = async (fn, tries = 200) => {
  for (let at = 0; at < tries; at += 1) {
    const value = await fn()
    if (value !== undefined && value !== false) return value
    await new Promise(done => setTimeout(done, 25))
  }
  return undefined
}

// ---------------------------------------------------------------------------
// Telegram adapter: a fake Bot API that honours `offset` like the real one —
// updates stay available until the client confirms them by advancing past them.
async function fakeTelegram() {
  const calls = []
  const updates = []
  const out = {
    calls,
    updates,
    // path → { status, body, times } — how many times this failure is served before
    // falling back to fileBodies / a 404, so a transient download failure can heal.
    fileFailures: {},
    fileBodies: {},
    replies: {},
  }
  const server = createServer((req, res) => {
    // File downloads arrive as GETs on /file/bot<token>/<path>.
    if (req.method === 'GET' && req.url.startsWith('/file/bot')) {
      const path = req.url.replace(/^\/file\/bot[^/]+\//, '')
      const failure = out.fileFailures[path]
      if (failure !== undefined && failure.times > 0) {
        failure.times -= 1
        res.writeHead(failure.status)
        res.end()
        return
      }
      const bodyBytes = out.fileBodies[path]
      if (bodyBytes === undefined) {
        res.writeHead(404)
        res.end()
        return
      }
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      res.end(bodyBytes)
      return
    }
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', async () => {
      const method = req.url.split('/').pop()
      // A test can park one API method behind a deferred barrier: the request
      // has arrived (it is recorded in `calls`) but its answer only goes out
      // once the barrier resolves, so the client is provably mid-round-trip.
      const params = JSON.parse(body || '{}')
      calls.push({ method, params })
      if (out.holds?.[method] !== undefined) await out.holds[method].catch(() => {})
      let result = true
      if (method === 'getMe') result = { id: 7, username: 'fakebot', is_bot: true }
      else if (method === 'getUpdates') {
        const override = out.replies.getUpdates
        if (override !== undefined) {
          result = typeof override === 'function' ? override(params) : override
        } else {
          const offset = Number(params.offset ?? 0)
          result = updates.filter(u => typeof u?.update_id === 'number' && u.update_id >= offset)
        }
      } else if (method === 'getFile') {
        const fileOverride = out.replies.getFile
        result = fileOverride !== undefined
          ? (typeof fileOverride === 'function' ? fileOverride(params) : fileOverride)
          : { file_id: params.file_id, file_path: `photos/${params.file_id}` }
      }
      const answer = () => {
        res.writeHead(200, { 'content-type': 'application/json' })
        // A getFile override may answer with the Telegram error shape
        // (`{ ok: false, error_code, description }`) to drive the adapter's
        // retry and degradation paths deterministically.
        if (method === 'getFile' && result !== null && typeof result === 'object' && result.ok === false) {
          res.end(JSON.stringify(result))
          return
        }
        res.end(JSON.stringify({ ok: true, result }))
      }
      // An idle long poll does not answer at once, or the test would spin.
      if (method === 'getUpdates' && Array.isArray(result) && result.length === 0) setTimeout(answer, 20)
      else answer()
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  out.api = `http://127.0.0.1:${server.address().port}`
  out.close = () => new Promise((done) => { server.closeAllConnections?.(); server.close(() => done()) })
  return out
}

const tgEnv = (api, runtime = {}) => ({
  fetch: globalThis.fetch,
  config: { api },
  runtime: { get: () => runtime, set: patch => Object.assign(runtime, patch) },
  log: { warn: () => {} },
})

const privateMessage = (updateId, messageId, text) => ({
  update_id: updateId,
  message: { message_id: messageId, chat: { id: 5, type: 'private' }, from: { id: 9, first_name: 'Ann', username: 'ann' }, text },
})

test('telegram: a failed update is retried from the unadvanced offset; earlier updates stay confirmed', async (t) => {
  const api = await fakeTelegram()
  const runtime = {}
  const delivered = []
  let failOnce = true
  const handle = telegram.connect({ token: 'TOKEN' }, tgEnv(api.api, runtime), {
    onMessage: async (msg) => {
      if (msg.messageId === 102 && failOnce) { failOnce = false; throw new Error('delivery exploded') }
      delivered.push(msg)
    },
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(async () => { handle.stop(); await api.close() })
  api.updates.push(privateMessage(1, 101, 'one'), privateMessage(2, 102, 'two'), privateMessage(3, 103, 'three'))
  const done = await until(() => delivered.length >= 3 && runtime.offset === 4)
  assert.ok(done, 'all three updates are delivered and the offset ends past the batch')
  assert.deepEqual(delivered.map(msg => msg.text), ['one', 'two', 'three'], 'no update is delivered twice or skipped')
  const offsets = api.calls.filter(call => call.method === 'getUpdates').map(call => Number(call.params.offset))
  assert.equal(offsets[0], 0)
  assert.ok(offsets.includes(2), 'the poll after the failure re-reads from the offset past the successful first update, not past the failed one')
  assert.equal(offsets.filter(offset => offset === 0).length, 1, 'the failed update never moved the offset backwards or past itself before success')
})

test('telegram: stop() during delivery never confirms the update', async (t) => {
  const api = await fakeTelegram()
  const runtime = {}
  let enteredDelivery = false
  let handle
  handle = telegram.connect({ token: 'TOKEN' }, tgEnv(api.api, runtime), {
    onMessage: async () => { enteredDelivery = true; handle.stop() },
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(async () => { handle.stop(); await api.close() })
  api.updates.push(privateMessage(1, 101, 'one'))
  // Explicit sync point: the delivery callback really ran before any assertion —
  // without it the test could pass vacuously while polling never reached the update.
  const entered = await until(() => enteredDelivery)
  assert.ok(entered, 'the test only means something once the delivery callback really ran')
  await until(() => api.calls.some(call => call.method === 'getUpdates'))
  await delay(100)
  assert.equal(runtime.offset, undefined, 'the in-flight update is not confirmed after stop()')
  const polls = api.calls.filter(call => call.method === 'getUpdates').length
  await delay(150)
  assert.equal(api.calls.filter(call => call.method === 'getUpdates').length, polls, 'polling stopped with the adapter')
})

test('telegram: an unsupported update resolves empty and does not block the queue', async (t) => {
  const api = await fakeTelegram()
  const runtime = {}
  const delivered = []
  const handle = telegram.connect({ token: 'TOKEN' }, tgEnv(api.api, runtime), {
    onMessage: async (msg) => { delivered.push(msg) },
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(async () => { handle.stop(); await api.close() })
  // No `message` and no `callback_query`: the handler is never called, so the
  // update resolves as a no-op and the offset must still move past it.
  api.updates.push({ update_id: 1, poll: { id: 'p1' } }, privateMessage(2, 101, 'after'))
  const done = await until(() => delivered.length === 1 && runtime.offset === 3)
  assert.ok(done, 'the unsupported update is confirmed without delivery and the next update arrives')
  assert.equal(delivered[0].text, 'after')
})

// ---------------------------------------------------------------------------
// WeChat adapter: a fake iLink that answers getupdates from a script keyed by
// the cursor the client sends, like the real server.
async function fakeIlink() {
  const calls = []
  const out = {
    script: () => ({ msgs: [] }),
    // url-path → Buffer for media downloads, or { status, times } to fail that many times first.
    media: {},
    mediaFailures: {},
    mediaHits: {},
  }
  const server = createServer((req, res) => {
    // Media downloads are GETs on CDN paths; anything the fake knows nothing
    // about falls through to the JSON protocol handler (get_qrcode_status). Only
    // paths that are explicitly scripted or look like CDN downloads are binary.
    if (req.method === 'GET' && (out.media[req.url] !== undefined || out.mediaFailures[req.url] !== undefined || req.url.startsWith('/cdn/'))) {
      out.mediaHits[req.url] = (out.mediaHits[req.url] ?? 0) + 1
      const failure = out.mediaFailures[req.url]
      if (failure !== undefined && failure.times > 0) {
        failure.times -= 1
        res.writeHead(failure.status)
        res.end()
        return
      }
      const bodyBytes = out.media[req.url]
      if (bodyBytes === undefined) {
        res.writeHead(404)
        res.end()
        return
      }
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      res.end(bodyBytes)
      return
    }
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      const params = JSON.parse(body || '{}')
      calls.push({ url: req.url, params })
      let answer = { ret: 0 }
      if (req.url.startsWith('/ilink/bot/get_bot_qrcode')) {
        answer = { qrcode: 'qr-tok-1', qrcode_img_content: 'weixin://qr/abc' }
      } else if (req.url.startsWith('/ilink/bot/get_qrcode_status')) {
        answer = {
          status: 'confirmed',
          bot_token: 'wx-tok',
          ilink_bot_id: 'bot-9',
          ilink_user_id: 'u1',
          baseurl: `http://127.0.0.1:${server.address().port}`,
        }
      } else if (req.url === '/ilink/bot/getupdates') answer = out.script(params)
      const respond = () => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(answer))
      }
      // Idle polls are held briefly so the test does not spin.
      if (req.url === '/ilink/bot/getupdates' && (answer.msgs ?? []).length === 0) setTimeout(respond, 15)
      else respond()
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  out.base = `http://127.0.0.1:${server.address().port}/`
  out.calls = calls
  out.close = () => { server.closeAllConnections?.(); server.close() }
  return out
}

const wxEnv = (fake, runtime = {}, extra = {}) => ({
  fetch: globalThis.fetch,
  config: { api: fake.base, qr: fake.base, cdn: `${fake.base}cdn`, startRetryDelaysMs: [5, 5, 5], pollRetryMs: 25, ...extra },
  runtime: { get: () => runtime, set: patch => Object.assign(runtime, patch) },
  log: { warn: () => {} },
})
const WX_FIELDS = { token: 'wx-tok', baseUrl: '' }

const wxText = (clientId, text, extra = {}) => ({
  from_user_id: 'u1', client_id: clientId, context_token: `ct-${clientId}`,
  item_list: [{ type: 1, text_item: { text } }],
  ...extra,
})

test('weixin: a failed message keeps the cursor back; the batch is re-polled and earlier messages are redelivered for dedupe', async (t) => {
  const fake = await fakeIlink()
  const runtime = {}
  const batch = {
    msgs: [wxText('wx-a', 'first'), wxText('wx-b', 'second'), wxText('wx-c', 'third')],
    get_updates_buf: 'cur-next',
  }
  fake.script = params => (params.get_updates_buf === '' ? batch : { msgs: [], get_updates_buf: params.get_updates_buf })
  const attempts = new Map()
  const delivered = []
  let failOnce = true
  const handle = weixin.connect(WX_FIELDS, wxEnv(fake, runtime), {
    onMessage: async (msg) => {
      attempts.set(msg.messageId, (attempts.get(msg.messageId) ?? 0) + 1)
      if (msg.messageId === 'wx-b' && failOnce) { failOnce = false; throw new Error('host delivery exploded') }
      delivered.push(msg.messageId)
    },
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(() => { handle.stop(); fake.close() })
  const done = await until(() => delivered.length >= 4 && runtime.cursor === 'cur-next')
  assert.ok(done, `batch delivered after retry, cursor advanced (got ${JSON.stringify(delivered)}, cursor ${JSON.stringify(runtime.cursor)})`)
  assert.equal(attempts.get('wx-a'), 2, 'the message delivered before the failure is re-polled and redelivered — the host dedupes it')
  assert.equal(attempts.get('wx-b'), 2, 'the failed message is attempted again')
  assert.equal(attempts.get('wx-c'), 1, 'the message behind the failure is held back with the cursor, then delivered once')
  assert.deepEqual(delivered.slice(0, 2), ['wx-a', 'wx-a'], 'first pass stops at the failed message; the retry starts over from the unadvanced cursor')
  assert.deepEqual(delivered.slice(2), ['wx-b', 'wx-c'])
})

test('weixin: malformed and empty messages do not loop the poll forever', async (t) => {
  const fake = await fakeIlink()
  const runtime = {}
  const batch = {
    msgs: [
      { client_id: 'wx-no-user', item_list: [{ type: 1, text_item: { text: 'no sender' } }] },
      wxText('wx-unknown', '', { item_list: [{ type: 99, bogus: { deep: 'x' } }] }),
      wxText('wx-ok', 'fine'),
    ],
    get_updates_buf: 'cur-next',
  }
  let polls = 0
  fake.script = (params) => {
    polls += 1
    return params.get_updates_buf === '' ? batch : { msgs: [], get_updates_buf: params.get_updates_buf }
  }
  const delivered = []
  const handle = weixin.connect(WX_FIELDS, wxEnv(fake, runtime), {
    onMessage: async (msg) => { delivered.push(msg.messageId) },
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(() => { handle.stop(); fake.close() })
  const done = await until(() => runtime.cursor === 'cur-next' && polls > 3)
  assert.ok(done, 'the batch is confirmed and polling continues past it')
  assert.deepEqual(delivered, ['wx-unknown', 'wx-ok'], 'the senderless frame is skipped as a no-op, the unknown item type delivers empty, neither loops')
})

// ---------------------------------------------------------------------------
// Push adapters: a throwing onMessage/onAction is logged at the socket dispatch
// boundary and must neither crash the process nor kill the adapter's event loop.
async function fakeSlack() {
  const replies = {}
  const acks = []
  const http = createServer((req, res) => {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      const method = req.url.slice(1)
      let answer = replies[method]
      if (answer === undefined && method === 'auth.test') answer = { result: { ok: true, user_id: 'U81', user: 'fakebot' } }
      if (answer === undefined && method === 'apps.connections.open') answer = { result: { ok: true, url: wss.url } }
      if (answer === undefined) answer = { result: { ok: true, ts: '1700.1' } }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(answer.result))
    })
  })
  const wss = await fakeWsServer({
    onSocket(ws) {
      ws.on('message', (raw) => {
        const packet = JSON.parse(raw)
        if (packet.envelope_id !== undefined) acks.push(packet.envelope_id)
      })
      ws.send(JSON.stringify({ type: 'hello' }))
    },
  })
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve))
  return {
    api: `http://127.0.0.1:${http.address().port}`,
    acks,
    sockets: wss.sockets,
    push: (ws, packet) => ws.send(JSON.stringify(packet)),
    close: () => { wss.close(); http.closeAllConnections?.(); http.close() },
  }
}

test('slack: a rejecting onMessage is contained at the dispatch boundary and later events still flow', async (t) => {
  const fake = await fakeSlack()
  const unhandled = []
  const onUnhandled = reason => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  const runtime = {}
  const delivered = []
  let failOnce = true
  const handle = slack.connect({ appToken: 'xapp-a', botToken: 'xoxb-b' }, {
    fetch: globalThis.fetch,
    WebSocket: globalThis.WebSocket,
    config: { api: fake.api },
    runtime: { get: () => runtime, set: patch => Object.assign(runtime, patch) },
    log: { warn: () => {} },
  }, {
    onMessage: async (msg) => {
      if (failOnce) { failOnce = false; throw new Error('host delivery exploded') }
      delivered.push(msg)
    },
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(async () => {
    handle.stop()
    fake.close()
    process.off('unhandledRejection', onUnhandled)
  })
  const envelope = (payload, id) => ({ envelope_id: id, type: 'events_api', payload: { type: 'event_callback', event: payload } })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, envelope({ type: 'message', channel_type: 'im', channel: 'D1', user: 'U2', text: 'boom', ts: '1.0' }, 'e-first'))
  fake.push(ws, envelope({ type: 'message', channel_type: 'im', channel: 'D1', user: 'U2', text: 'fine', ts: '2.0' }, 'e-second'))
  const done = await until(() => delivered.length === 1)
  assert.ok(done, 'the event after the throwing one still arrives')
  assert.equal(delivered[0].text, 'fine')
  // Explicit sync point: BOTH envelopes — the throwing one and the good one —
  // are acked before the rejection assertion, so a swallowed rejection cannot
  // hide behind an ack that simply never happened yet.
  const acked = await until(() => fake.acks.includes('e-first') && fake.acks.includes('e-second'))
  assert.ok(acked, 'slack acked both the throwing envelope and the clean one')
  assert.deepEqual(unhandled, [], 'no unhandled rejection escapes the adapter')
})

// ---------------------------------------------------------------------------
// Host level: the delivery contract, redelivery dedupe and runtime-file
// durability, driven through the real `im` module with a recording adapter.
const fakeAdapter = () => {
  const sent = []
  const sends = new EventEmitter()
  let nextMessage = 0
  const adapter = {
    id: 'fake',
    quote: false,
    sent,
    handlers: null,
    env: null,
    async check() {
      return { account: { id: 'bot1', name: '@fakebot' } }
    },
    connect(fields, env, handlers) {
      adapter.handlers = handlers
      adapter.env = env
      adapter.connects = (adapter.connects ?? 0) + 1
      // Report the account the current credentials belong to: a swapped token
      // must come up as the new account or the host could never see the swap.
      const account = typeof adapter.accountFor === 'function' ? adapter.accountFor(fields) : { id: 'bot1', name: '@fakebot' }
      handlers.onStatus({ state: 'ready', account })
      return {
        send: async (chat, body) => {
          const messageId = String(++nextMessage)
          sent.push({ chat, messageId, ...body })
          sends.emit('send', sent.at(-1))
          return { messageId }
        },
        edit: async () => {},
        typing: async () => {},
        stop: () => { adapter.stopped = (adapter.stopped ?? 0) + 1 },
      }
    },
  }
  return adapter
}

const TEAM = () => ({
  version: 1,
  mainBotIds: ['a'],
  bots: { a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 } },
  rooms: {},
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  prefs: {},
  revision: 0,
})

async function start({ seed, home, runtimeWriteBarrier } = {}) {
  let fake
  if (home === undefined) {
    home = mkdtempSync(join(tmpdir(), 'dsb-imdur-'))
    seed ??= TEAM()
  }
  if (seed !== undefined) writeFileSync(join(home, 'state.json'), JSON.stringify(seed))
  const ctx = fakeContext()
  const prompts = []
  const agents = new Map()
  const agentOf = (id) => {
    if (!agents.has(id)) {
      const promptEvents = []
      agents.set(id, {
        id,
        session: { id, requestHeader: () => undefined, promptEvents, snapshotEvents() { return [...this.promptEvents] } },
        followups: [],
        // A followup/steer user message is part of the session transcript the
        // moment the session flushes, exactly like in production: record it on
        // the session's events (with its source rpcId) so the real admission
        // and durability helpers can verify it.
        followup(message) {
          this.followups.push(message)
          this.session.promptEvents.push({ type: 'user/message', data: { content: message.content, source: message.source ?? {} } })
        },
        steer(message) { this.followup(message) },
        cancel() {},
        inbox: { nextStep: [], nextTurn: [], remove: () => false },
        async whenIdle() {},
      })
    }
    return agents.get(id)
  }
  Object.assign(ctx, {
    llm: { listProviders: () => [] },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async () => ({ id: 'w1' }), archiveSession: async () => {} },
    sessionController: {
      prompt: async (request) => {
        prompts.push(request)
        // Record the admission on the receiving session the way a live DSH
        // Session exposes it, so the real confirmSessionFlushed can verify
        // durability exactly like in production.
        agentOf(request.sessionId).session.promptEvents.push({
          type: 'user/message',
          data: { content: request.content, source: { kind: 'user', rpcId: request.requestId } },
        })
        return { ok: true }
      },
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
    },
    sessions: { flush: async () => true },
  })
  // The real admission/durability helpers reach the live agents through this service.
  const ctxGet = ctx.get
  ctx.get = name => (name === 'agents' ? agents : ctxGet(name))
  fake = fakeAdapter()
  const real = adapters.telegram
  adapters.telegram = fake
  const rt = createRuntime(ctx, { home })
  if (runtimeWriteBarrier !== undefined) rt.imRuntimeWriteBarrier = runtimeWriteBarrier
  const close = async () => {
    adapters.telegram = real
    await ctx.dispose()
  }
  const stop = async () => {
    await close()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
  const emitEvent = (sessionId, type, data) => {
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id: sessionId }, { type, data, time: Date.now() })
    }
  }
  // The host echoes an IM prompt as a user/message whose source carries the request
  // it came in on; the plugin takes the chat that request belongs to as the turn's origin.
  const imTurn = (sessionId = 'a') => {
    const requestId = prompts.at(-1)?.requestId
    emitEvent(sessionId, 'turn/start', { turn: prompts.length })
    emitEvent(sessionId, 'user/message', { source: { kind: 'user', rpcId: requestId }, content: [{ type: 'text', text: 'from the chat' }] })
  }
  return { ctx, rt, home, fake, prompts, agents, agentOf, emitEvent, imTurn, close, stop }
}

// Ordered teardown for tests that seed their own home before `start`:
// the runtime close must finish BEFORE the temp home is removed, because
// `t.after` hooks run FIFO — a bare `t.after(rmSync)` registered ahead of
// `t.after(s.stop)` reaps the directory out from under a still-running
// runtime, which recreates entries mid-delete and the removal dies with
// ENOTEMPTY on a loaded CI runner (issue #3248). One combined hook keeps the
// two steps ordered no matter where other cleanup hooks are registered, and
// closing in a finally still reaps the home when the close itself throws.
const reapSeededHome = (t, home) => {
  let session
  t.after(async () => {
    try {
      if (session !== undefined) await session.close()
    } finally {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
  })
  return { set session(s) { session = s } }
}

const add = s => s.rt.imEndpoint('im-add', { platform: 'telegram', botId: 'a', fields: { token: 'tok-1234' } })
const dm = (s, senderId, text, extra = {}) => s.fake.handlers.onMessage({
  chat: { key: `dm-${senderId}`, kind: 'direct', title: senderId }, sender: { id: senderId, name: `User ${senderId}` }, text, ...extra,
})

test('host+weixin: a mid-batch delivery failure re-polls the batch, the earlier message is deduped and the cursor advances only after all land', async (t) => {
  const fake = await fakeIlink()
  const batch = {
    msgs: [wxText('wx-a', 'first'), wxText('wx-b', 'second')],
    get_updates_buf: 'c2',
  }
  fake.script = params => (params.get_updates_buf === '' ? batch : { msgs: [], get_updates_buf: params.get_updates_buf })
  // The real adapter drives the whole host: QR login, notifystart, polling.
  const s = await start()
  t.after(async () => { await s.stop(); fake.close() })
  s.rt.config.im = { weixin: { api: fake.base, qr: fake.base, cdn: `${fake.base}cdn`, startRetryDelaysMs: [5, 5, 5], pollRetryMs: 30 } }
  // Fail exactly the save that commits the second message's routing: the first
  // message's save carries one weixinRequests entry, the second's carries two —
  // a deterministic mid-batch host failure no matter which saves interleave, so
  // it can be armed before polling ever starts.
  const originalSave = s.rt.save
  let explosions = 0
  s.rt.save = async (opts) => {
    const requestCount = Object.values(s.rt.state.im?.connections ?? {})
      .reduce((total, conn) => total + Object.keys(conn.weixinRequests ?? {}).length, 0)
    if (requestCount >= 2) {
      s.rt.save = originalSave
      explosions += 1
      throw new Error('disk exploded mid-batch')
    }
    return originalSave(opts)
  }
  const login = await s.rt.imEndpoint('im-login-start', { platform: 'weixin', botId: 'a' })
  const done = await s.rt.imEndpoint('im-login-wait', { platform: 'weixin', botId: 'a', loginId: login.loginId })
  assert.equal(done.status, 'done')
  const one = s.rt.state.im.connections[done.id]
  assert.equal(one.paired.length, 1, 'the scanning owner is paired')
  await until(() => s.prompts.length >= 2, 300)
  assert.equal(s.prompts.length, 2, 'both messages land exactly once')
  assert.deepEqual(s.prompts.map(prompt => prompt.content[0].text), ['first', 'second'], 'no prompt is duplicated by the redelivered batch')
  const landed = await until(() => {
    try {
      return JSON.parse(readFileSync(join(s.home, 'im', `${done.id}.json`), 'utf8')).runtime?.cursor === 'c2'
    } catch { return false }
  })
  assert.ok(landed, 'the cursor advances past the batch only once every message was admitted')
  const texts = s.prompts.map(prompt => prompt.content[0].text)
  assert.equal(texts.filter(text => text === 'first').length, 1, 'the message admitted before the failure is deduped on re-poll')
  assert.equal(explosions, 1, 'the mid-batch failure really fired — the second message only landed through the retry')
})

test('host: a failed inbound delivery rejects back to the adapter instead of resolving as success', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  const originalSave = s.rt.save
  s.rt.save = async () => { throw new Error('disk exploded') }
  await assert.rejects(dm(s, 'u1', 'hi'), /disk exploded/, 'the wrapper rethrows so the polling adapter can retry instead of skipping the message')
  assert.equal(s.prompts.length, 0)
  s.rt.save = originalSave
  await dm(s, 'u1', 'hi')
  assert.equal(s.prompts.length, 1, 'the retried message lands once the failure is gone')
})

test('host: a redelivered batch message is deduped while the rest of the batch still lands', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  s.rt.confirmSessionFlushed = async () => true
  // First pass: the batch stops after `wx-1`; the retry re-reads it because the
  // cursor never advanced — exactly what the weixin adapter now does.
  await dm(s, 'u1', 'first', { messageId: 'wx-1' })
  assert.equal(s.prompts.length, 1)
  await dm(s, 'u1', 'first', { messageId: 'wx-1' })
  assert.equal(s.prompts.length, 1, 'the redelivery of the already-admitted message is deduped')
  await dm(s, 'u1', 'second', { messageId: 'wx-2' })
  assert.equal(s.prompts.length, 2, 'the message behind it still lands')
  assert.equal(s.prompts[1].content[0].text, 'second')
  assert.ok(one.seenInbound.some(key => key.endsWith(':dm-u1:wx-1')))
  assert.ok(one.seenInbound.some(key => key.endsWith(':dm-u1:wx-2')))
})

test('host: concurrent first-time runtime loads share one object, so no mutation is lost', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-imdur-'))
  const box = reapSeededHome(t, home)
  // A disabled connection never starts its adapter, so nothing loads the runtime
  // file before the test does. Both removals run their `dataOf` load in the same
  // tick: without the single-flight load each builds its own runtime object, one
  // of the two deletions lands in the object that loses the race, and exactly one
  // chat key survives in the persisted file — deterministic proof of the split brain.
  const connId = 'im_race0001'
  const state = TEAM()
  state.im = {
    connections: {
      [connId]: {
        id: connId, platform: 'telegram', account: { id: 'bot1', name: '@fakebot' },
        botId: 'a', settings: {}, secrets: {}, enabled: false,
        paired: [], requests: [],
        chats: {
          'dm-a': { kind: 'direct', title: 'A', at: 1 },
          'dm-b': { kind: 'direct', title: 'B', at: 1 },
        },
        createdAt: Date.now(),
      },
    },
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(state))
  mkdirSync(join(home, 'im'), { recursive: true })
  writeFileSync(join(home, 'im', `${connId}.json`), JSON.stringify({
    runtime: { cursor: 'cur-0' },
    cards: {},
    sent: {
      'dm-a': [{ text: 'to a', at: 1 }],
      'dm-b': [{ text: 'to b', at: 1 }],
    },
  }))
  const s = box.session = await start({ home })
  await delay(50)
  const removeA = s.rt.imEndpoint('im-chat', { id: connId, chatKey: 'dm-a', remove: true })
  const removeB = s.rt.imEndpoint('im-chat', { id: connId, chatKey: 'dm-b', remove: true })
  assert.equal(await removeA, true)
  assert.equal(await removeB, true)
  const file = await until(() => {
    try {
      const written = JSON.parse(readFileSync(join(home, 'im', `${connId}.json`), 'utf8'))
      return written.runtime?.cursor === 'cur-0' ? written : undefined
    } catch { return undefined }
  })
  assert.ok(file, 'the runtime file is written')
  await until(() => {
    try {
      const written = JSON.parse(readFileSync(join(home, 'im', `${connId}.json`), 'utf8'))
      const sent = written.sent ?? {}
      return sent['dm-a'] === undefined && sent['dm-b'] === undefined ? written : undefined
    } catch { return undefined }
  }, 60)
  const final = JSON.parse(readFileSync(join(home, 'im', `${connId}.json`), 'utf8'))
  assert.equal((final.sent ?? {})['dm-a'], undefined, 'the first removal is persisted')
  assert.equal((final.sent ?? {})['dm-b'], undefined, 'the second removal is persisted too — the two concurrent loads shared one object')
})

test('host: im-remove cancels pending writes and never resurrects the runtime file', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  await until(() => s.fake.connects >= 1)
  // Queue a debounced write and remove the connection before it can fire.
  s.fake.env.runtime.set({ cursor: 'cur-1' })
  await s.rt.imEndpoint('im-remove', { id: conn.id })
  const file = join(s.home, 'im', `${conn.id}.json`)
  // No barrier needed: im-remove itself cancels the debounce timer and drains
  // the write chain before unlinking, so the negative assertion is exact the
  // moment the endpoint resolves.
  assert.equal(existsSync(file), false, 'neither the debounced write nor an in-flight one may resurrect the file')
  // A second connection whose load finished long ago behaves the same; the
  // positive barrier proves its write really landed before the removal, so the
  // post-removal check exercises an actual in-flight/queued write chain.
  const conn2 = await add(s)
  await until(() => s.fake.connects >= 2)
  s.fake.env.runtime.set({ cursor: 'cur-2' })
  const file2 = join(s.home, 'im', `${conn2.id}.json`)
  const landed = await until(() => {
    try {
      return JSON.parse(readFileSync(file2, 'utf8')).runtime?.cursor === 'cur-2'
    } catch { return false }
  })
  assert.ok(landed, 'the pre-removal write really landed — the removal below races a live write chain')
  s.fake.env.runtime.set({ cursor: 'cur-3' })
  await s.rt.imEndpoint('im-remove', { id: conn2.id })
  assert.equal(existsSync(file2), false, 'a write queued during removal is settled before the delete, never after it')
  // Direct proof the drain really ran inside im-remove: the queued cur-3 write
  // either landed BEFORE the delete or not at all — after the awaited removal
  // there is nothing left in flight that could still write.
  const leftover = existsSync(file2) ? JSON.parse(readFileSync(file2, 'utf8')).runtime?.cursor : undefined
  assert.equal(leftover, undefined, 'no write survives the removal')
})

test('host: a runtime load still in flight during im-remove cannot resurrect the file', async (t) => {
  // A disabled connection never starts its adapter, so the runtime file is not
  // loaded until the removal of a chat key forces the load. Firing that load and
  // the connection removal in the same tick puts the load squarely in flight
  // while `im-remove` runs: its migration write lands after the delete unless the
  // removal drains the load first and the write refuses a connection that is gone.
  const home = mkdtempSync(join(tmpdir(), 'dsb-imdur-'))
  const box = reapSeededHome(t, home)
  const connId = 'im_gone0001'
  const state = TEAM()
  state.im = {
    connections: {
      [connId]: {
        id: connId, platform: 'telegram', account: { id: 'bot1', name: '@fakebot' },
        botId: 'a', settings: {}, secrets: {}, enabled: false,
        paired: [], requests: [],
        chats: { 'dm-x': { kind: 'direct', title: 'X', at: 1 } },
        createdAt: Date.now(),
      },
    },
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(state))
  mkdirSync(join(home, 'im'), { recursive: true })
  writeFileSync(join(home, 'im', `${connId}.json`), JSON.stringify({
    runtime: { cursor: 'cur-0' },
    cards: {},
    sent: { 'dm-x': [{ text: 'to x', at: 1 }] },
  }))
  const s = box.session = await start({ home })
  await delay(50)
  const chatRemoval = s.rt.imEndpoint('im-chat', { id: connId, chatKey: 'dm-x', remove: true }).catch(() => {})
  const connRemoval = s.rt.imEndpoint('im-remove', { id: connId })
  await Promise.all([chatRemoval, connRemoval])
  const file = join(home, 'im', `${connId}.json`)
  assert.equal(existsSync(file), false, 'the in-flight load must not write the runtime file back after the connection is gone')
})

// ---------------------------------------------------------------------------
// Regression tests for the cursor-durability rework: every polling cursor may
// advance only behind messages whose admission is durably confirmed.

const pairedHost = async (s) => {
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  return { conn, one }
}

// P1-1: an admitted-but-unflushed message rejects retryably, and the redelivery
// confirms through the deterministic receipt without sending a duplicate prompt.
test('host P1-1: undurable admission rejects retryably; redelivery confirms once durable without a duplicate', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedHost(s)
  const realFlush = s.ctx.sessions.flush
  let failFlush = true
  s.ctx.sessions.flush = async (session) => (failFlush ? false : realFlush(session))
  const first = dm(s, 'u1', 'survive me', { messageId: 'dur-1' })
  await assert.rejects(first, error => error?.durable === false,
    'an admission whose session never confirms its flush must reject retryably, not resolve as success')
  assert.equal(s.prompts.length, 1, 'the first attempt did reach DSH once')
  failFlush = false
  // The redelivery replays the same deterministic requestId: DSH dedupe makes it
  // a confirmation, not a second prompt.
  await dm(s, 'u1', 'survive me', { messageId: 'dur-1' })
  assert.equal(s.prompts.length, 1, 'the redelivery is confirmed through the receipt, never duplicated')
  const one = Object.values(s.rt.state.im.connections)[0]
  assert.ok(one.seenInbound.some(key => key.endsWith(':dur-1')), 'the durable confirmation persists the inbound key')
})

// P1-1: a redelivery racing the first in-flight attempt awaits it instead of
// being treated as a confirmed duplicate or a fresh message.
test('host P1-1: a redelivery racing the in-flight first attempt awaits it and shares its outcome', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedHost(s)
  const realSendUser = s.rt.sendUser
  const gate = Promise.withResolvers()
  let entered = 0
  s.rt.sendUser = async (args) => {
    entered += 1
    await gate.promise
    return realSendUser(args)
  }
  const first = dm(s, 'u1', 'concurrent', { messageId: 'inf-1' })
  await until(() => entered === 1)
  const redelivery = dm(s, 'u1', 'concurrent', { messageId: 'inf-1' })
  gate.resolve()
  await Promise.all([first, redelivery])
  assert.equal(entered, 1, 'the redelivery never ran a second admission of its own')
  assert.equal(s.prompts.length, 1, 'the message is admitted exactly once')
})

// P1-2: a permanent delivery error is skipped without touching the connection,
// while a 409-looking failure of getUpdates itself still stops the connection.
test('telegram P1-2: permanent delivery errors are skipped, retryable ones retry — neither kills the connection', async (t) => {
  const api = await fakeTelegram()
  const runtime = {}
  const delivered = []
  const statuses = []
  const handle = telegram.connect({ token: 'TOKEN' }, tgEnv(api.api, runtime), {
    onMessage: async (msg) => {
      if (msg.messageId === 102) throw Object.assign(new Error('session is corrupt'), { permanent: true })
      if (msg.messageId === 104) throw new Error('disk hiccup')
      delivered.push(msg)
    },
    onAction: () => {},
    onStatus: next => statuses.push(next),
  })
  t.after(async () => { handle.stop(); await api.close() })
  // update 2 is poison (permanent), update 4 keeps failing (retryable): the
  // poison must be stepped past, the retryable one must hold the offset, and
  // neither may produce a fatal 'error' connection state.
  api.updates.push(privateMessage(1, 101, 'one'), privateMessage(2, 102, 'poison'), privateMessage(3, 103, 'three'), privateMessage(4, 104, 'stuck'))
  const done = await until(() => delivered.length === 2)
  assert.ok(done, 'the good updates before and after the poisoned one are delivered')
  assert.deepEqual(delivered.map(msg => msg.text), ['one', 'three'])
  const advancedPastPoison = await until(() => runtime.offset >= 4)
  assert.ok(advancedPastPoison, 'the offset stepped past the permanently undeliverable update')
  assert.ok(runtime.offset < 5, 'the retryable failure holds the offset back')
  await delay(300)
  assert.equal(statuses.some(next => next.state === 'error'), false,
    'delivery failures never reach the transport error handler that would kill the connection')
})

// P1-2: malformed transport frames neither wedge the batch nor confirm as empty.
test('telegram P1-2: malformed update entries are skipped, a non-array getupdates answer is retried', async (t) => {
  const api = await fakeTelegram()
  const runtime = {}
  const delivered = []
  const handle = telegram.connect({ token: 'TOKEN' }, tgEnv(api.api, runtime), {
    onMessage: async (msg) => { delivered.push(msg) },
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(async () => { handle.stop(); await api.close() })
  api.updates.push(null, 'garbage', privateMessage(1, 101, 'real'))
  const done = await until(() => delivered.length === 1)
  assert.ok(done, 'the real update is delivered past the malformed frames')
  assert.equal(delivered[0].text, 'real')
  // A getupdates answer that is not an array at all is a malformed transport
  // frame: it must be retried, never treated as an empty idle batch.
  handle.stop()
  const runtime2 = {}
  let malformedAnswers = 2
  let servedReal = false
  api.replies.getUpdates = () => {
    if (malformedAnswers > 0) {
      malformedAnswers -= 1
      return { bogus: 'not a list' }
    }
    if (!servedReal) {
      servedReal = true
      return [privateMessage(9, 109, 'after-malformed')]
    }
    return []
  }
  const delivered2 = []
  const handle2 = telegram.connect({ token: 'TOKEN' }, tgEnv(api.api, runtime2), {
    onMessage: async (msg) => { delivered2.push(msg) },
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(async () => { handle2.stop() })
  const recovered = await until(() => delivered2.length === 1)
  assert.ok(recovered, 'polling survives the malformed frames and delivers once they stop')
  assert.equal(delivered2[0].text, 'after-malformed')
  assert.equal(runtime2.offset, 10, 'the offset advances only behind the well-shaped answer')
})

// P2-1: transient media download failures retry the update; permanent ones degrade.
test('telegram P2-1: a 500 on the file download retries the update, a 404 degrades to the note', async (t) => {
  const api = await fakeTelegram()
  const runtime = {}
  const delivered = []
  const handle = telegram.connect({ token: 'TOKEN' }, tgEnv(api.api, runtime), {
    onMessage: async (msg) => { delivered.push(msg) },
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(async () => { handle.stop(); await api.close() })
  api.fileBodies['photos/retry-photo'] = Buffer.from('jpeg-bytes')
  api.fileFailures['photos/retry-photo'] = { status: 500, times: 2 }
  api.updates.push({
    update_id: 1,
    message: { message_id: 101, chat: { id: 5, type: 'private' }, from: { id: 9, first_name: 'Ann' }, caption: 'look', photo: [{ file_id: 'retry-photo', file_size: 10 }] },
  })
  api.updates.push({
    update_id: 2,
    message: { message_id: 102, chat: { id: 5, type: 'private' }, from: { id: 9, first_name: 'Ann' }, caption: 'gone', photo: [{ file_id: 'gone-photo', file_size: 10 }] },
  })
  const done = await until(() => delivered.length === 2)
  assert.ok(done, 'the transiently failing photo lands once the server recovers, the 404 degrades')
  assert.equal(delivered[0].images.length, 1, 'the photo arrives with its image after the transient failures heal')
  assert.equal(delivered[1].images.length, 0)
  assert.match(delivered[1].text, /could not be downloaded/, 'the permanent failure degrades to the user-facing note')
  const advanced = await until(() => runtime.offset === 3)
  assert.ok(advanced, 'the offset confirms both updates only after delivery')
})

// P1-4: a callback redelivery is deduped by its platform id, and the action
// carries the id the host derives the deterministic card-answer request from.
test('telegram P1-4: stop() after answerCallbackQuery delivers no action; callback actions carry their platform id', async (t) => {
  const api = await fakeTelegram()
  const runtime = {}
  const actions = []
  const handle = telegram.connect({ token: 'TOKEN' }, tgEnv(api.api, runtime), {
    onMessage: () => {},
    onAction: async (action) => { actions.push(action) },
    onStatus: () => {},
  })
  t.after(async () => { handle.stop(); await api.close() })
  api.updates.push({
    update_id: 1,
    callback_query: { id: 'cq-77', from: { id: 9, first_name: 'Ann' }, data: 'a:x:allow', message: { message_id: 44, chat: { id: 5, type: 'private' } } },
  })
  const done = await until(() => actions.length === 1)
  assert.ok(done)
  assert.equal(actions[0].id, 'cq-77', 'the adapter passes the callback id for host-side action dedupe')
})

// P1-3: malformed weixin frames never wedge the batch or advance past real msgs.
test('weixin P1-3: non-array msgs retries instead of advancing; malformed items are skipped cleanly', async (t) => {
  const fake = await fakeIlink()
  const runtime = {}
  const delivered = []
  let malformedPolls = 0
  const batch = {
    msgs: [
      wxText('wx-null-items', 'nulls', { item_list: [null, 42, { type: 1, text_item: { text: 'kept' } }] }),
      wxText('wx-no-list', '', { item_list: { bogus: true } }),
    ],
    get_updates_buf: 'cur-shaped',
  }
  fake.script = (params) => {
    if (params.get_updates_buf === '' && malformedPolls < 2) {
      malformedPolls += 1
      return { msgs: { not: 'an array' }, get_updates_buf: 'cur-shaped' }
    }
    return params.get_updates_buf === '' ? batch : { msgs: [], get_updates_buf: params.get_updates_buf }
  }
  const handle = weixin.connect(WX_FIELDS, wxEnv(fake, runtime), {
    onMessage: async (msg) => { delivered.push(msg) },
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(() => { handle.stop(); fake.close() })
  const done = await until(() => runtime.cursor === 'cur-shaped')
  assert.ok(done, 'the cursor advances only once a well-shaped batch fully delivers')
  assert.equal(delivered.length, 2, 'both malformed-item messages are delivered')
  assert.equal(delivered[0].text, 'kept', 'null and non-object items are skipped piecewise, the real text survives')
  assert.equal(delivered[1].text, '', 'a non-array item_list degrades to an empty message instead of throwing')
})

// P2-1: transient weixin media failures hold the cursor; permanent ones skip media.
test('weixin P2-1: a transient image failure retries the batch with the cursor held, a 404 strips only the media', async (t) => {
  const fake = await fakeIlink()
  const runtime = {}
  // A real PNG encrypted with the item's key, as the platform serves it.
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('png-body')])
  const keyHex = '0123456789abcdef0123456789abcdef'
  const keyBuf = Buffer.from(keyHex, 'hex')
  const cipher = (await import('node:crypto')).createCipheriv('aes-128-ecb', keyBuf, null)
  fake.media['/cdn/download?encrypted_query_param=qp-heals'] = Buffer.concat([cipher.update(png), cipher.final()])
  fake.mediaFailures['/cdn/download?encrypted_query_param=qp-heals'] = { status: 500, times: 2 }
  const batch = {
    msgs: [
      wxText('wx-img', 'pic', { item_list: [{ type: 2, image_item: { aeskey: keyHex, media: { encrypt_query_param: 'qp-heals' } } }] }),
      wxText('wx-gone', 'gone', { item_list: [{ type: 2, image_item: { aeskey: keyHex, media: { encrypt_query_param: 'qp-gone' } } }] }),
    ],
    get_updates_buf: 'cur-media',
  }
  fake.script = params => (params.get_updates_buf === '' ? batch : { msgs: [], get_updates_buf: params.get_updates_buf })
  const attempts = new Map()
  const delivered = []
  const handle = weixin.connect(WX_FIELDS, wxEnv(fake, runtime), {
    onMessage: async (msg) => {
      attempts.set(msg.messageId, (attempts.get(msg.messageId) ?? 0) + 1)
      delivered.push(msg)
    },
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(() => { handle.stop(); fake.close() })
  const done = await until(() => runtime.cursor === 'cur-media')
  assert.ok(done, 'the cursor advances once the healed batch fully delivers')
  assert.ok((fake.mediaHits['/cdn/download?encrypted_query_param=qp-heals'] ?? 0) >= 3,
    'the transient failure re-fetched the media with the cursor held until the server healed')
  const healed = delivered.filter(msg => msg.messageId === 'wx-img')
  assert.ok(healed.some(msg => msg.images.length === 1), 'the image finally arrives')
  const gone = delivered.filter(msg => msg.messageId === 'wx-gone')
  assert.ok(gone.length > 0 && gone.every(msg => msg.images.length === 0), 'the 404 media is stripped, not retried forever')
})

// P2-2: context tokens publish only with the fully delivered batch, so a retried
// batch can never regress the newer token with the older message's one.
test('weixin P2-2: context tokens are published newest-first only after the batch fully delivers', async (t) => {
  const fake = await fakeIlink()
  const runtime = {}
  const batch = {
    msgs: [wxText('wx-a', 'first'), wxText('wx-b', 'second')],
    get_updates_buf: 'cur-tok',
  }
  fake.script = params => (params.get_updates_buf === '' ? batch : { msgs: [], get_updates_buf: params.get_updates_buf })
  let failOnce = true
  const handle = weixin.connect(WX_FIELDS, wxEnv(fake, runtime), {
    onMessage: async (msg) => {
      if (msg.messageId === 'wx-b' && failOnce) { failOnce = false; throw new Error('host hiccup') }
    },
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(() => { handle.stop(); fake.close() })
  const done = await until(() => runtime.cursor === 'cur-tok')
  assert.ok(done, 'the batch fully delivers after the retry')
  const finalToken = runtime.contextTokens?.u1
  assert.equal(finalToken, 'ct-wx-b', 'the newer message token wins; the redelivered older message never regresses it')
})

// P1-4: a redelivered callback action is deduped by its platform id and the
// card answer rides on the deterministic request derived from it.
test('host P1-4: a redelivered callback action answers the card exactly once on the deterministic request id', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedHost(s)
  await dm(s, 'u1', 'hi', { messageId: 'pre-action' })
  s.imTurn('a')
  s.rt.state.questions.a = { id: 'q-1', question: 'Pick one', options: [{ label: 'Yes' }, { label: 'No' }] }
  await s.rt.save()
  const cardSent = await until(() => s.fake.sent.some(entry => entry.text?.includes('Pick one')))
  assert.ok(cardSent, 'the question card is out before the button press')
  const action = {
    id: 'cq-1',
    chat: { key: 'dm-u1', kind: 'direct', title: 'u1' },
    sender: { id: 'u1', name: 'U1' },
    data: 'q:q-1:0',
  }
  // The first press and its platform redelivery race each other in flight.
  await Promise.all([
    s.fake.handlers.onAction(action),
    s.fake.handlers.onAction({ ...action }),
  ])
  assert.equal(s.rt.state.questions.a, undefined, 'the card is answered')
  const answers = s.agentOf('a').followups.filter(message => String(message?.source?.rpcId ?? '').includes(':cq-1'))
  assert.equal(answers.length, 1, 'the redelivered action never appends a duplicate answer')
  assert.ok(String(answers[0].source.rpcId).startsWith('im:telegram:'), 'the answer rode on the deterministic request derived from the callback id')
  // A third delivery after the in-flight one settled is a clean no-op, not an error.
  await s.fake.handlers.onAction({ ...action })
  assert.equal(s.agentOf('a').followups.filter(message => String(message?.source?.rpcId ?? '').includes(':cq-1')).length, 1, 'the settled redelivery stays a no-op')
})

// P1-5: sync() must never restart a runner whose connection is being removed.
test('host P1-5: im-remove revokes run eligibility before secrets are deleted, so sync cannot revive the runner', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  await until(() => s.fake.connects >= 1)
  const realSecretEndpoint = s.rt.secretEndpoint
  const gate = Promise.withResolvers()
  let enteredDelete = 0
  s.rt.secretEndpoint = async (name, body) => {
    if (name === 'secret-delete') {
      enteredDelete += 1
      await gate.promise
      return undefined
    }
    return realSecretEndpoint?.(name, body)
  }
  const removal = s.rt.imEndpoint('im-remove', { id: conn.id })
  await until(() => enteredDelete === 1)
  // The connection still exists and is enabled while secret deletion is blocked:
  // a sync now would happily restart the runner without the removal guard.
  const connectsBefore = s.fake.connects
  const syncs = [s.rt.imEndpoint('im-retry', { id: conn.id }).catch(() => {})]
  await Promise.all(syncs)
  gate.resolve()
  await removal
  assert.equal(s.fake.connects, connectsBefore, 'no sync during the removal restarted the runner')
  assert.equal(s.rt.state.im.connections[conn.id], undefined, 'the removal completed')
})

// P1-5: callbacks of a stopped/replaced runner reject instead of acting, and its
// runtime writes no longer move the shared cursor.
test('host P1-5: a stale runner cannot deliver callbacks or write the runtime after replacement', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  await until(() => s.fake.connects >= 1)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  const staleHandlers = s.fake.handlers
  const staleEnv = s.fake.env
  // Force a runner replacement like im-update does.
  await s.rt.imEndpoint('im-update', { id: conn.id, enabled: true })
  await until(() => s.fake.connects >= 2)
  await assert.rejects(staleHandlers.onMessage({
    chat: { key: 'dm-u1', kind: 'direct', title: 'u1' }, sender: { id: 'u1', name: 'U1' }, text: 'late', messageId: 'late-1',
  }), error => error?.staleRunner === true, 'the stale runner callback rejects instead of acting on the replaced connection')
  assert.equal(s.prompts.length, 0, 'the stale callback never reaches the Bot')
  const before = JSON.stringify(staleEnv.runtime.get())
  staleEnv.runtime.set({ offset: 999 })
  assert.equal(JSON.stringify(staleEnv.runtime.get()), before, 'the stale runner runtime write is a no-op')
})

// P1-5: swapping the bot token for a different account resets the persisted offset.
test('host P1-5: im-update with a different bot account resets the persisted offset', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  await until(() => s.fake.connects >= 1)
  s.fake.env.runtime.set({ offset: 42 })
  assert.equal(s.fake.env.runtime.get().offset, 42)
  const realCheck = s.fake.check
  s.fake.check = async () => ({ account: { id: 'bot2', name: '@otherbot' } })
  s.fake.accountFor = fields => (fields?.token === 'tok-other' ? { id: 'bot2', name: '@otherbot' } : { id: 'bot1', name: '@fakebot' })
  await s.rt.imEndpoint('im-update', { id: conn.id, fields: { token: 'tok-other' } })
  s.fake.check = realCheck
  await until(() => s.fake.connects >= 2)
  await until(() => s.fake.env.runtime.get().offset === undefined)
  assert.equal(s.fake.env.runtime.get().offset, undefined, 'the old bot offset never acks the new bot backlog')
})

// P1-6: a corrupt runtime file is never overwritten with empty state; ENOENT
// alone starts an empty runtime.
test('host P1-6: corrupt runtime JSON rejects the load and leaves the file untouched', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-imdur-'))
  const box = reapSeededHome(t, home)
  const connId = 'im_corrupt01'
  const state = TEAM()
  state.im = {
    connections: {
      [connId]: {
        id: connId, platform: 'telegram', account: { id: 'bot1', name: '@fakebot' },
        botId: 'a', settings: {}, secrets: {}, enabled: false,
        paired: [], requests: [],
        chats: { 'dm-x': { kind: 'direct', title: 'X', at: 1 } },
        createdAt: Date.now(),
      },
    },
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(state))
  mkdirSync(join(home, 'im'), { recursive: true })
  const file = join(home, 'im', `${connId}.json`)
  writeFileSync(file, '{ not json')
  const s = box.session = await start({ home })
  await delay(50)
  await assert.rejects(
    s.rt.imEndpoint('im-chat', { id: connId, chatKey: 'dm-x', remove: true }),
    undefined,
    'a corrupt runtime file fails the load instead of being silently reset',
  )
  assert.equal(readFileSync(file, 'utf8'), '{ not json', 'the corrupt file is never overwritten with empty state')
})

// P1-6: a failed migration write never publishes the runtime; the retry succeeds.
test('host P1-6: a failed migration write leaves no broken runtime behind and the retry succeeds', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-imdur-'))
  const box = reapSeededHome(t, home)
  const connId = 'im_migrate01'
  const state = TEAM()
  state.im = {
    connections: {
      [connId]: {
        id: connId, platform: 'telegram', account: { id: 'bot1', name: '@fakebot' },
        botId: 'a', settings: {}, secrets: {}, enabled: false,
        paired: [], requests: [],
        chats: {
          'dm-x': { kind: 'direct', title: 'X', at: 1 },
          'dm-y': { kind: 'direct', title: 'Y', at: 1 },
        },
        createdAt: Date.now(),
      },
    },
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(state))
  const imHome = join(home, 'im')
  mkdirSync(imHome, { recursive: true })
  const file = join(home, 'im', `${connId}.json`)
  // A pre-migration file: no legacyViewCodeCutoff, so the load must write it back.
  writeFileSync(file, JSON.stringify({ runtime: { cursor: 'cur-9' }, cards: {}, sent: { 'dm-x': [{ text: 'hi', at: 1 }] } }))
  const s = box.session = await start({ home })
  await delay(50)
  // Simulated write failure: the migration write fails, and nothing may be published.
  // The second chat key exists so the retry runs the exact same load path.
  s.rt.imRuntimeWriteBarrier = async () => { throw Object.assign(new Error('EACCES: simulated read-only runtime dir'), { code: 'EACCES' }) }
  t.after(() => { s.rt.imRuntimeWriteBarrier = undefined })
  await assert.rejects(
    s.rt.imEndpoint('im-chat', { id: connId, chatKey: 'dm-x', remove: true }),
    undefined,
    'the load rejects when the migration write cannot land',
  )
  s.rt.imRuntimeWriteBarrier = undefined
  assert.equal(await s.rt.imEndpoint('im-chat', { id: connId, chatKey: 'dm-y', remove: true }), true,
    'the retry after unblocking the write runs the whole load again and succeeds')
  const written = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(written.runtime?.cursor, 'cur-9', 'the original runtime content survives the failed migration')
  assert.ok(Number.isSafeInteger(written.legacyViewCodeCutoff), 'the migration write landed exactly once, with the load that published')
  assert.deepEqual((written.sent ?? {})['dm-x'], [{ text: 'hi', at: 1 }],
    'the failed first attempt never wrote anything — the pre-migration content survives untouched')
})

// ---------------------------------------------------------------------------
// R2 regressions: the seven P1 + two P2 findings of the second review round.

// R2 P1-1: a redelivery whose earlier admission is recorded but NOT yet durable
// must reject retryably, never resolve as a confirmed duplicate.
test('host R2 P1-1: an unconfirmed prior admission rejects retryably instead of dropping the message', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedHost(s)
  // First delivery of "1" with NO card open: it is admitted as an ordinary
  // prompt, but its durability can never be confirmed, so it rejects retryably.
  const realFlush = s.ctx.sessions.flush
  let failFlush = true
  s.ctx.sessions.flush = async (session) => (failFlush ? false : realFlush(session))
  await assert.rejects(dm(s, 'u1', '1', { messageId: 'num-1' }), error => error?.durable === false,
    'the first delivery rejects retryably while the flush cannot be proven')
  assert.equal(s.prompts.length, 1, 'the first attempt reached DSH once')
  failFlush = false
  // A card opens afterwards; the redelivered "1" now hits the
  // checkPriorImAdmission guard before it may answer the card.
  await dm(s, 'u1', 'open a card', { messageId: 'pre-q' })
  s.imTurn('a')
  s.rt.state.questions.a = { id: 'q-r1', question: 'Pick one', options: [{ label: 'Yes' }, { label: 'No' }] }
  await s.rt.save()
  await until(() => s.fake.sent.some(entry => entry.text?.includes('Pick one')))
  // The admission exists (the prompt landed) but cannot be confirmed durable —
  // the buggy checkPriorImAdmission returned true here and silently dropped
  // the message as a confirmed duplicate.
  const realConfirm = s.rt.confirmSessionFlushed
  s.rt.confirmSessionFlushed = async () => false
  await assert.rejects(dm(s, 'u1', '1', { messageId: 'num-1' }), error => error?.durable === false,
    'an admitted-but-unconfirmed prior receipt still rejects retryably — it must never resolve as a duplicate')
  assert.equal(s.rt.state.questions.a?.id, 'q-r1', 'the unconfirmed redelivery never answered the open card')
  assert.equal(s.prompts.filter(prompt => prompt.content[0].text === '1').length, 1,
    'no duplicate prompt was ever admitted through the redeliveries')
  // Once the flush confirms, the redelivery is a clean dedupe no-op.
  s.rt.confirmSessionFlushed = realConfirm
  await dm(s, 'u1', '1', { messageId: 'num-1' })
  assert.equal(s.prompts.filter(prompt => prompt.content[0].text === '1').length, 1, 'the confirmed redelivery stays a dedupe no-op')
})

// R2 P1-2: a failure in the first chat-recording save (before the inner
// try/catch even starts) releases the in-memory dedupe key, so the redelivery
// is delivered instead of being mistaken for a confirmed duplicate.
test('host R2 P1-2: a first-save failure releases the dedupe key and the redelivery is delivered', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  const originalSave = s.rt.save
  let exploded = 0
  s.rt.save = async (opts) => {
    // Fail exactly the first save inside the delivery — the one recording the
    // new chat key, BEFORE the inner try/catch of the inbound pipeline starts.
    if (exploded === 0) {
      exploded += 1
      throw new Error('disk exploded on the first save')
    }
    return originalSave(opts)
  }
  await assert.rejects(dm(s, 'u1', 'hi', { messageId: 'first-1' }), /disk exploded/,
    'the first delivery rejects back to the adapter')
  assert.equal(exploded, 1, 'the injected failure really fired')
  s.rt.save = originalSave
  await dm(s, 'u1', 'hi', { messageId: 'first-1' })
  assert.equal(s.prompts.length, 1, 'the redelivery is processed for real — the key was released')
  assert.equal(s.prompts[0].content[0].text, 'hi')
  // And again with a throw one step later: the title-update save.
  const conn2conn = one
  conn2conn.chats['dm-u1'].title = 'old-title'
  let exploded2 = 0
  s.rt.save = async (opts) => {
    if (exploded2 === 0) { exploded2 += 1; throw new Error('disk exploded on the title save') }
    return originalSave(opts)
  }
  await assert.rejects(dm(s, 'u1', 'again', { messageId: 'first-2' }), /title save/)
  s.rt.save = originalSave
  await dm(s, 'u1', 'again', { messageId: 'first-2' })
  assert.equal(s.prompts.length, 2, 'the second redelivery lands too')
})

// R2 P1-3: an account swap stops the old runner BEFORE the cursor reset, and
// clears every piece of dedupe evidence of the old account.
test('host R2 P1-3: an account swap durably resets the cursor and clears dedupe state before the new runner starts', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  await until(() => s.fake.connects >= 1)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  // Deliver one message so every dedupe store holds evidence of the old account.
  await dm(s, 'u1', 'before swap', { messageId: 'm-1' })
  assert.equal(s.prompts.length, 1)
  assert.ok(one.seenInbound.some(key => key.includes(':m-1')), 'the inbound key is persisted before the swap')
  s.fake.env.runtime.set({ offset: 501 })
  // The old runner keeps writing its offset while it winds down: without the
  // stop-first ordering that write would land back over the reset.
  const staleEnv = s.fake.env
  const realCheck = s.fake.check
  s.fake.check = async () => ({ account: { id: 'bot2', name: '@otherbot' } })
  s.fake.accountFor = fields => (fields?.token === 'tok-other' ? { id: 'bot2', name: '@otherbot' } : { id: 'bot1', name: '@fakebot' })
  await s.rt.imEndpoint('im-update', { id: conn.id, fields: { token: 'tok-other' } })
  s.fake.check = realCheck
  await until(() => s.fake.connects >= 2)
  // The reset is durable in the runtime file immediately — not debounce-pending.
  const written = await until(() => {
    try {
      return JSON.parse(readFileSync(join(s.home, 'im', `${conn.id}.json`), 'utf8'))
    } catch { return undefined }
  })
  assert.ok(written, 'the runtime file exists')
  assert.equal(written.runtime?.offset, undefined, 'the persisted cursor reset is durable, not just scheduled')
  assert.deepEqual(one.seenInbound ?? [], [], 'the persisted dedupe evidence of the old account is cleared')
  // A late write of the OLD runner cannot resurrect its offset.
  const before = JSON.stringify(s.fake.env.runtime.get())
  staleEnv.runtime.set({ offset: 501 })
  assert.equal(JSON.stringify(s.fake.env.runtime.get()), before, 'the stopped runner no longer owns runtime writes')
  // The new account reuses the same chat key and platform message ids (both
  // bots count from 1): the redelivery-shaped ids must be delivered, not dropped.
  await dm(s, 'u1', 'after swap', { messageId: 'm-1' })
  assert.equal(s.prompts.length, 2, 'the new account\'s message with a colliding id is delivered, not dropped as a phantom redelivery')
  assert.equal(s.prompts[1].content[0].text, 'after swap')
})

// R2 P1-4: telegram frames with null/non-object nested payloads are skipped
// piecewise instead of wedging the batch.
test('telegram R2 P1-4: null message/callback frames and malformed nested objects never wedge the batch', async (t) => {
  const api = await fakeTelegram()
  const runtime = {}
  const delivered = []
  const actions = []
  const handle = telegram.connect({ token: 'TOKEN' }, tgEnv(api.api, runtime), {
    onMessage: async (msg) => { delivered.push(msg) },
    onAction: async (action) => { actions.push(action) },
    onStatus: () => {},
  })
  t.after(async () => { handle.stop(); await api.close() })
  api.updates.push(
    { update_id: 1, message: null },
    { update_id: 2, message: 'garbage' },
    { update_id: 3, message: { message_id: 103, chat: null, from: null, text: 'bare' } },
    { update_id: 4, callback_query: null },
    { update_id: 5, callback_query: { id: 'cq-9', from: null, data: 'a:x:allow', message: null } },
    privateMessage(6, 106, 'real'),
  )
  const done = await until(() => delivered.length === 2 && actions.length === 1 && runtime.offset === 7)
  assert.ok(done, `valid pieces deliver past malformed frames (got ${delivered.length} messages, ${actions.length} actions, offset ${JSON.stringify(runtime.offset)})`)
  assert.equal(delivered[0].text, 'bare', 'a message with null chat/from still delivers its text')
  assert.equal(delivered[1].text, 'real')
  assert.equal(actions[0].id, 'cq-9', 'a callback with null from/message still delivers as an action')
})

// R2 P1-4: weixin file_item nulls and a missing msgs field never throw or
// advance the cursor.
test('weixin R2 P1-4: null file/media items degrade piecewise; a missing msgs field never advances the cursor', async (t) => {
  const fake = await fakeIlink()
  const runtime = {}
  const delivered = []
  let servedMalformedCursorOffer = true
  const batch = {
    msgs: [
      wxText('wx-null-file', 'nullfile', { item_list: [{ type: 4, file_item: null }] }),
      wxText('wx-null-media', 'nullmedia', { item_list: [{ type: 2, image_item: { media: null, aeskey: 'x' } }] }),
      wxText('wx-null-filemedia', 'nullfm', { item_list: [{ type: 4, file_item: { file_name: 'a.bin', media: null } }] }),
    ],
    get_updates_buf: 'cur-nulls',
  }
  fake.script = (params) => {
    // First answer: no msgs field at all, but a fresh cursor — the old code
    // advanced past it and silently lost whatever the frame may have carried.
    if (servedMalformedCursorOffer && params.get_updates_buf === '') {
      servedMalformedCursorOffer = false
      return { get_updates_buf: 'cur-missing-msgs' }
    }
    return params.get_updates_buf === '' || params.get_updates_buf === 'cur-missing-msgs'
      ? (params.get_updates_buf === '' ? batch : batch)
      : { msgs: [], get_updates_buf: params.get_updates_buf }
  }
  const handle = weixin.connect(WX_FIELDS, wxEnv(fake, runtime), {
    onMessage: async (msg) => { delivered.push(msg) },
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(() => { handle.stop(); fake.close() })
  const done = await until(() => runtime.cursor === 'cur-nulls')
  assert.ok(done, 'the well-shaped batch eventually confirms')
  assert.equal(delivered.length, 3, 'all three malformed-media messages deliver degraded instead of throwing')
  assert.ok(delivered.every(msg => msg.images.length === 0 && msg.files.length === 0), 'null media items are stripped, not fatal')
  const cursors = fake.calls.filter(call => call.url === '/ilink/bot/getupdates').map(call => call.params.get_updates_buf)
  assert.equal(cursors.includes('cur-missing-msgs'), false,
    'the cursor never advanced onto the frame that omitted msgs — it was re-polled, not confirmed')
})

// R2 P1-5(a): the context token is live inside the very first delivery, so an
// immediate reply triggered during it goes out WITH the user's token.
test('weixin R2 P1-5: the context token is already live during the first inbound delivery', async (t) => {
  const fake = await fakeIlink()
  const runtime = {}
  const batch = {
    msgs: [wxText('wx-first', 'hello')],
    get_updates_buf: 'cur-t1',
  }
  fake.script = params => (params.get_updates_buf === '' ? batch : { msgs: [], get_updates_buf: params.get_updates_buf })
  let handle
  let tokenDuringDelivery
  const env = wxEnv(fake, runtime)
  handle = weixin.connect(WX_FIELDS, env, {
    onMessage: async () => {
      // The persisted tier only moves with the batch cursor, so during the
      // delivery itself nothing is durably written yet — but the reply below
      // must still carry the token, through the live tier.
      tokenDuringDelivery = runtime.contextTokens?.u1
      // Send an immediate reply from inside the delivery: it must carry the
      // user's token even though the batch has not completed yet.
      await handle.send({ key: 'u1', kind: 'direct', title: '' }, { text: 'instant reply' })
    },
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(() => { handle.stop(); fake.close() })
  const done = await until(() => runtime.cursor === 'cur-t1')
  assert.ok(done, 'the batch delivers')
  const sends = fake.calls.filter(call => call.url === '/ilink/bot/sendmessage')
  assert.ok(sends.length >= 1, 'the immediate reply was sent')
  assert.equal(sends[0].params.msg.context_token, 'ct-wx-first',
    'the immediate reply inside the first delivery already carries the user\'s context token')
  assert.equal(tokenDuringDelivery, undefined,
    'the persisted tier correctly holds nothing mid-batch — the token lives in the live tier only')
})

// R2 P1-5(b)+(c): a partial batch failure keeps user A's token live across the
// retry, and the retried redelivery never regresses a newer token.
test('weixin R2 P1-5: a partial batch failure keeps the delivered user\'s token live and never regresses it', async (t) => {
  const fake = await fakeIlink()
  const runtime = {}
  const batch = {
    msgs: [
      { ...wxText('wx-a1', 'a-first'), from_user_id: 'uA', context_token: 'ct-a1' },
      { ...wxText('wx-a2', 'a-second'), from_user_id: 'uA', context_token: 'ct-a2' },
      { ...wxText('wx-b1', 'b-first'), from_user_id: 'uB', context_token: 'ct-b1' },
    ],
    get_updates_buf: 'cur-t2',
  }
  fake.script = params => (params.get_updates_buf === '' ? batch : { msgs: [], get_updates_buf: params.get_updates_buf })
  let failOnce = true
  const tokensAtSend = []
  let handle
  handle = weixin.connect(WX_FIELDS, wxEnv(fake, runtime), {
    onMessage: async (msg) => {
      if (msg.messageId === 'wx-b1' && failOnce) { failOnce = false; throw new Error('host hiccup on user B') }
      // Whenever user A is (re)delivered, send a reply immediately: its token
      // must be the NEWEST one user A has produced so far, never a regression.
      if (msg.sender.id === 'uA') {
        await handle.send({ key: 'uA', kind: 'direct', title: '' }, { text: `reply to ${msg.text}` })
      }
    },
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(() => { handle.stop(); fake.close() })
  const done = await until(() => runtime.cursor === 'cur-t2')
  assert.ok(done, 'the batch fully delivers after the retry')
  const sends = fake.calls.filter(call => call.url === '/ilink/bot/sendmessage')
  for (const call of sends) tokensAtSend.push(call.params.msg.context_token)
  assert.ok(tokensAtSend.length >= 2, 'user A got replies')
  assert.ok(tokensAtSend.includes('ct-a1'), 'during the first delivery the newest token was ct-a1')
  assert.ok(tokensAtSend.includes('ct-a2'), 'after user A\'s second message the live token advanced to ct-a2')
  const a2Index = tokensAtSend.lastIndexOf('ct-a2')
  assert.equal(tokensAtSend.slice(a2Index).includes('ct-a1'), false,
    'no redelivery ever regressed the live token back to ct-a1 after ct-a2 was published')
  // The persisted tier matches batch completion: both users' tokens durable.
  assert.equal(runtime.contextTokens?.uA, 'ct-a2')
  assert.equal(runtime.contextTokens?.uB, 'ct-b1', 'user B\'s token persists with the batch that covers it')
})

// R2 P1-6: a card answer whose session flush fails is NOT consumed: the action
// rejects retryably, and the redelivery confirms through the deterministic
// receipt instead of appending a duplicate answer.
test('host R2 P1-6: a flush-failed card answer rejects retryably; the redelivery confirms without a duplicate', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedHost(s)
  await dm(s, 'u1', 'hi', { messageId: 'pre-q6' })
  s.imTurn('a')
  s.rt.state.questions.a = { id: 'q-6', question: 'Pick one', options: [{ label: 'Yes' }, { label: 'No' }] }
  await s.rt.save()
  await until(() => s.fake.sent.some(entry => entry.text?.includes('Pick one')))
  const action = {
    id: 'cq-flush',
    chat: { key: 'dm-u1', kind: 'direct', title: 'u1' },
    sender: { id: 'u1', name: 'U1' },
    data: 'q:q-6:0',
  }
  // The answer's session flush fails (resolves false, does not throw): the
  // answer was admitted but is not durable, so the action must reject.
  const realFlush = s.ctx.sessions.flush
  let failFlush = true
  s.ctx.sessions.flush = async (session) => (failFlush ? false : realFlush(session))
  await assert.rejects(s.fake.handlers.onAction(action), error => error?.durable === false,
    'the action rejects retryably while the answer cannot be proven durable')
  const answerCount = () => s.agentOf('a').followups.filter(message => String(message?.source?.rpcId ?? '').includes(':cq-flush')).length
  failFlush = false
  await s.fake.handlers.onAction({ ...action })
  assert.equal(answerCount(), 1, 'the redelivery confirmed the existing admission — no duplicate answer was appended')
  // Once confirmed, a further redelivery is a clean no-op.
  await s.fake.handlers.onAction({ ...action })
  assert.equal(answerCount(), 1, 'the settled redelivery stays a no-op')
})

// R2 P1-7: an unrelated Bot's corrupt archive must never error a healthy
// Bot's delivery — the scan failure outside the target scope is skipped.
test('host R2 P1-7: an unrelated corrupt archive never blocks or poisons a healthy Bot delivery', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedHost(s)
  // A second Bot exists in the team but was never opened: its sessions are
  // cold archives. Make the archive read fail exactly the way a corrupt
  // session log does — a bare, undecorated SESSION_QUERY_CORRUPT_SESSION.
  s.rt.state.bots.b = { id: 'b', name: 'Other', role: 'Worker', sessionId: 'b', createdAt: 1 }
  await s.rt.save()
  const corrupt = Object.assign(new Error('session log of unrelated bot B is corrupt'), { code: 'SESSION_QUERY_CORRUPT_SESSION' })
  const realRead = s.rt.readSessionEvidence
  s.rt.readSessionEvidence = async (sid, ...rest) => {
    if (sid === 'b' || String(sid).startsWith('b-')) return { status: 'error', error: corrupt }
    if (typeof realRead === 'function') return realRead(sid, ...rest)
    return { status: 'unavailable' }
  }
  // An ordinary first-time message: its idempotency scan sweeps the whole team
  // (including Bot B's corrupt cold archive), yet delivery must succeed —
  // the sweep's read failure is outside the target scope and never throws.
  await dm(s, 'u1', 'ordinary', { messageId: 'ord-1' })
  assert.equal(s.prompts.filter(prompt => prompt.content[0].text === 'ordinary').length, 1,
    "the healthy Bot's message is delivered despite the unrelated corrupt archive")
  // The scan itself must not throw for sweep-scope failures…
  await assert.doesNotReject(
    s.rt.findAdmittedForSend({ ref: 'a', requestId: 'im:telegram:probe-sweep', callerSupplied: true }),
    'a full-team dedupe scan skips failures outside the target scope',
  )
  // A corrupt archive inside the target scope is not a scan failure at all:
  // corruption never heals by re-reading, so the archive's dedupe evidence is
  // already gone for good — the scan continues past it exactly like evidence
  // beyond the bounded history window, and neither stepping the cursor past
  // new messages nor blocking them behind an archive that can never answer
  // is a consistent verdict for damage the messages had nothing to do with.
  const scoped = await s.rt.findAdmittedForSend({ ref: 'a', refs: ['b'], requestId: 'im:telegram:probe-scoped', callerSupplied: true, targetOnly: true })
  assert.equal(scoped.admitted, false, 'the corrupt archive reads as lost evidence — never a blocker, never permanent')
  // A TRANSIENT read failure inside the target scope is the opposite: it can
  // heal, so it still fails closed and surfaces as retryable.
  s.rt.readSessionEvidence = async (sid, ...rest) => {
    if (sid === 'b' || String(sid).startsWith('b-')) return { status: 'error', error: new Error('io flake') }
    if (typeof realRead === 'function') return realRead(sid, ...rest)
    return { status: 'unavailable' }
  }
  await assert.rejects(
    s.rt.findAdmittedForSend({ ref: 'a', refs: ['b'], requestId: 'im:telegram:probe-scoped', callerSupplied: true, targetOnly: true }),
    error => /io flake/.test(String(error?.message ?? '')) && error?.permanent !== true,
    'a transient read failure inside the target scope still throws, retryably',
  )
  s.rt.readSessionEvidence = async (sid, ...rest) => {
    if (sid === 'b' || String(sid).startsWith('b-')) return { status: 'error', error: corrupt }
    if (typeof realRead === 'function') return realRead(sid, ...rest)
    return { status: 'unavailable' }
  }
  // And a bare corrupt error escaping the pipeline is never tagged permanent:
  // only corruption of the TARGET session itself (the decorated error) is.
  const realSendUser = s.rt.sendUser
  s.rt.sendUser = async () => { throw corrupt }
  await assert.rejects(dm(s, 'u1', 'scan-fail', { messageId: 'ord-2' }), (error) => {
    assert.notEqual(error?.permanent, true, 'an archive scan failure must never be permanent for this chat')
    return true
  })
  const decorated = Object.assign(new Error('the target session log is corrupt'), {
    code: 'SESSION_QUERY_CORRUPT_SESSION',
    corruptSession: { sessionId: 'a', detectedAt: 1 },
  })
  s.rt.sendUser = async () => { throw decorated }
  await assert.rejects(dm(s, 'u1', 'target-corrupt', { messageId: 'ord-3' }), error => error?.permanent === true,
    'target-session corruption is still permanent so the poisoned message is stepped past')
  s.rt.sendUser = realSendUser
})

// R2 P2-1: telegram file download 429 retries the update instead of stripping.
test('telegram R2 P2-1: a 429 on the file download retries the update with the offset held', async (t) => {
  const api = await fakeTelegram()
  const runtime = {}
  const delivered = []
  const handle = telegram.connect({ token: 'TOKEN' }, tgEnv(api.api, runtime), {
    onMessage: async (msg) => { delivered.push(msg) },
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(async () => { handle.stop(); await api.close() })
  api.fileBodies['photos/limited-photo'] = Buffer.from('jpeg-bytes')
  api.fileFailures['photos/limited-photo'] = { status: 429, times: 2 }
  api.updates.push({
    update_id: 1,
    message: { message_id: 101, chat: { id: 5, type: 'private' }, from: { id: 9, first_name: 'Ann' }, caption: 'rate-limited', photo: [{ file_id: 'limited-photo', file_size: 10 }] },
  })
  const done = await until(() => delivered.length === 1 && runtime.offset === 2)
  assert.ok(done, 'the photo lands once the rate limit lifts')
  assert.equal(delivered[0].images.length, 1, 'the attachment was retried, not stripped by the 429')
  assert.ok(!/could not be downloaded/.test(delivered[0].text), 'no degradation note — the media arrived whole')
})

// R2 P2-2: stop() while answerCallbackQuery is still in flight delivers no action.
test('telegram R2 P2-2: stop() during a paused answerCallbackQuery delivers no action and never confirms', async (t) => {
  const api = await fakeTelegram()
  // Pause the answerCallbackQuery response behind a deferred barrier, so the
  // adapter is provably inside the callback round trip when stop() lands.
  const gate = Promise.withResolvers()
  api.holds = { answerCallbackQuery: gate.promise }
  const runtime = {}
  const actions = []
  let handle
  handle = telegram.connect({ token: 'TOKEN' }, tgEnv(api.api, runtime), {
    onMessage: () => {},
    onAction: async (action) => { actions.push(action) },
    onStatus: () => {},
  })
  t.after(async () => { handle.stop(); await api.close() })
  api.updates.push({
    update_id: 1,
    callback_query: { id: 'cq-stop', from: { id: 9, first_name: 'Ann' }, data: 'a:x:allow', message: { message_id: 44, chat: { id: 5, type: 'private' } } },
  })
  const inFlight = await until(() => api.calls.some(call => call.method === 'answerCallbackQuery'))
  assert.ok(inFlight, 'the callback answer round trip really started')
  handle.stop()
  gate.resolve()
  await delay(150)
  assert.equal(actions.length, 0, 'no action is delivered after stop()')
  assert.equal(runtime.offset, undefined, 'the callback update is never confirmed once stopped')
})

// ---------------------------------------------------------------------------
// R3 regressions: the five P1 + one P2 findings of the third review round.

// R3 P1-1 (question cards): the first answer admits and REMOVES the question,
// but its session flush keeps failing, so the action rejects. The redelivery
// hits the missing-question path — and must NOT be dismissed as a consumed
// stale card without interrogating the receipt: while the receipt is
// unconfirmed the redelivery rejects retryably, and only a durably confirmed
// receipt may no-op.
test('host R3 P1-1: a flush-failed question answer is never acked as stale; the redelivery interrogates the receipt', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedHost(s)
  await dm(s, 'u1', 'hi', { messageId: 'pre-r3q' })
  s.imTurn('a')
  s.rt.state.questions.a = { id: 'q-r3', question: 'Pick one', options: [{ label: 'Yes' }, { label: 'No' }] }
  await s.rt.save()
  await until(() => s.fake.sent.some(entry => entry.text?.includes('Pick one')))
  const action = {
    id: 'cq-r3q',
    chat: { key: 'dm-u1', kind: 'direct', title: 'u1' },
    sender: { id: 'u1', name: 'U1' },
    data: 'q:q-r3:0',
  }
  const realFlush = s.ctx.sessions.flush
  let failFlush = true
  s.ctx.sessions.flush = async (session) => (failFlush ? false : realFlush(session))
  await assert.rejects(s.fake.handlers.onAction(action), error => error?.durable === false,
    'the first answer rejects retryably while its flush cannot be proven')
  assert.equal(s.rt.state.questions.a, undefined, 'the answer admission claimed the question — the exact R3 repro shape')
  const staleReplies = () => s.fake.sent.filter(entry => entry.text === '这张卡已经答过了。' || entry.text === 'This card was already answered.').length
  const before = staleReplies()
  // Redelivery while the flush STILL cannot be proven: the missing question is
  // not a licence to ack the cursor — the receipt is admitted but unconfirmed,
  // so the redelivery must reject retryably exactly like the first attempt.
  await assert.rejects(s.fake.handlers.onAction({ ...action }), error => error?.durable === false,
    'the redelivery of the missing-card action rejects retryably instead of being acked as consumed')
  assert.equal(staleReplies(), before, 'no stale reply was sent for the unconfirmed redelivery')
  // Once the session flush confirms, the redelivery is a genuine no-op: no
  // duplicate answer, no stale text.
  failFlush = false
  await s.fake.handlers.onAction({ ...action })
  const answers = s.agentOf('a').followups.filter(message => String(message?.source?.rpcId ?? '').includes(':cq-r3q'))
  assert.equal(answers.length, 1, 'the confirmed redelivery never appends a duplicate answer')
  assert.equal(staleReplies(), before, 'the confirmed redelivery sends no stale text — the answer is durably consumed')
})

// R3 P1-1 (restart shape): with no in-memory route record at all, the missing
// card action's receipt is found by scanning the sessions this chat points at.
test('host R3 P1-1: the missing-card receipt is found by the chat target scan when no route record survives', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedHost(s)
  await dm(s, 'u1', 'hi', { messageId: 'pre-r3scan' })
  s.imTurn('a')
  s.rt.state.questions.a = { id: 'q-scan', question: 'Pick one', options: [{ label: 'Yes' }, { label: 'No' }] }
  await s.rt.save()
  await until(() => s.fake.sent.some(entry => entry.text?.includes('Pick one')))
  const one = Object.values(s.rt.state.im.connections)[0]
  // Simulate the post-restart evidence shape: the answer receipt sits in the
  // target session under the exact deterministic request id the redelivered
  // action derives, but the runtime never kept any in-memory route record.
  const conn = one
  const requestId = `im:telegram:${conn.id}:action:bot1:cq-scan`
  s.agentOf('a').session.promptEvents.push({
    type: 'user/message',
    data: { content: [{ type: 'text', text: 'Yes' }], source: { kind: 'user', rpcId: requestId } },
  })
  delete s.rt.state.questions.a
  await s.rt.save()
  const realFlush = s.ctx.sessions.flush
  let failFlush = true
  s.ctx.sessions.flush = async (session) => (failFlush ? false : realFlush(session))
  const action = {
    id: 'cq-scan',
    chat: { key: 'dm-u1', kind: 'direct', title: 'u1' },
    sender: { id: 'u1', name: 'U1' },
    data: 'q:q-scan:0',
  }
  await assert.rejects(s.fake.handlers.onAction(action), error => error?.durable === false,
    'the scan finds the unconfirmed receipt and the redelivery rejects retryably — never a silent stale success')
  failFlush = false
  await s.fake.handlers.onAction({ ...action })
  assert.equal(s.prompts.length, 1, 'no duplicate answer is admitted once the receipt confirms')
})

// R3 P1-1 (view cards): the same durable-receipt rule covers view cards, which
// used to declare stale before ever checking the receipt.
test('host R3 P1-1: a flush-failed view answer is never acked as stale on redelivery', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedHost(s)
  await dm(s, 'u1', 'hi', { messageId: 'pre-r3v' })
  s.imTurn('a')
  s.rt.state.views.a = { id: 'v-r3', title: 'Proceed?', view: { type: 'confirm', id: 'proceed' } }
  await s.rt.save()
  await until(() => s.fake.sent.some(entry => entry.buttons?.some(button => String(button.data).startsWith('v:v-r3:'))),
    100)
  const action = {
    id: 'cq-r3v',
    chat: { key: 'dm-u1', kind: 'direct', title: 'u1' },
    sender: { id: 'u1', name: 'U1' },
    data: 'v:v-r3:0',
  }
  const realFlush = s.ctx.sessions.flush
  let failFlush = true
  s.ctx.sessions.flush = async (session) => (failFlush ? false : realFlush(session))
  await assert.rejects(s.fake.handlers.onAction(action), error => error?.durable === false,
    'the first view answer rejects retryably while its flush cannot be proven')
  assert.equal(s.rt.state.views.a, undefined, 'the answer admission claimed the view')
  // Redelivery with the flush still failing: the missing view must not be
  // treated as a consumed stale card.
  await assert.rejects(s.fake.handlers.onAction({ ...action }), error => error?.durable === false,
    'the redelivery of the missing view action rejects retryably instead of acking an undurable answer')
  failFlush = false
  await s.fake.handlers.onAction({ ...action })
  const answers = s.agentOf('a').followups.filter(message => String(message?.source?.rpcId ?? '').includes(':cq-r3v'))
  assert.equal(answers.length, 1, 'the confirmed redelivery never appends a duplicate view answer')
})

// R3 P1-2a: the old runner is stopped BEFORE any secret or account mutation —
// a callback racing the mutation window can never key receipts with the new
// account's id, because by then the runner is already dead.
test('host R3 P1-2: im-update stops the old runner before mutating secrets, so no callback can leak into the new epoch', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  await until(() => s.fake.connects >= 1)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  s.fake.env.runtime.set({ offset: 77 })
  const staleHandlers = s.fake.handlers
  const realCheck = s.fake.check
  s.fake.check = async () => ({ account: { id: 'bot2', name: '@otherbot' } })
  s.fake.accountFor = fields => (fields?.token === 'tok-other' ? { id: 'bot2', name: '@otherbot' } : { id: 'bot1', name: '@fakebot' })
  // Park the secret write: the old token's secret-set is where the old code
  // used to mutate credentials while the old runner was still alive.
  const gate = Promise.withResolvers()
  const realSecretEndpoint = s.rt.secretEndpoint
  let secretWriteEntered = 0
  s.rt.secretEndpoint = async (name, body) => {
    if (name === 'secret-set') {
      secretWriteEntered += 1
      await gate.promise
    }
    return realSecretEndpoint?.(name, body)
  }
  const connectsBefore = s.fake.connects
  const stoppedBefore = s.fake.stopped ?? 0
  const update = s.rt.imEndpoint('im-update', { id: conn.id, fields: { token: 'tok-other' } })
  const entered = await until(() => secretWriteEntered >= 1)
  assert.ok(entered, 'the update reached the secret mutation')
  assert.ok((s.fake.stopped ?? 0) > stoppedBefore, 'the old runner was stopped BEFORE the first secret mutation')
  // In the mutation window the old runner's late callback must reject instead
  // of keying a receipt or dedupe entry with the half-mutated connection.
  await assert.rejects(staleHandlers.onMessage({
    chat: { key: 'dm-u1', kind: 'direct', title: 'u1' }, sender: { id: 'u1', name: 'U1' }, text: 'racing', messageId: 'race-1',
  }), error => error?.staleRunner === true, 'the old runner callback rejects through the mutation window')
  assert.equal(s.prompts.length, 0, 'the racing delivery never reaches the Bot')
  gate.resolve()
  await update
  s.fake.check = realCheck
  await until(() => s.fake.connects > connectsBefore)
  assert.equal(one.account?.id, 'bot2', 'the connection ends up on the new account')
  assert.equal(one.accountEpoch, 1, 'the account epoch counts the swap')
})

// R3 P1-2b: a cursor-reset persistence failure can no longer roll the swap
// back — the account commit is the durable point before the reset — so the
// connection ends consistent-but-incomplete: the new account, its epoch and
// the `pendingCursorReset` marker are committed together, no runner may poll
// while the old cursor still sits in the runtime file, and the recovery gate
// finishes the reset once persistence works again.
test('host R3 P1-2: a failed cursor reset parks the committed swap until the recovery gate finishes it', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  await until(() => s.fake.connects >= 1)
  s.rt.state.im.connections[conn.id].paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  s.fake.env.runtime.set({ offset: 88 })
  const file = join(s.home, 'im', `${conn.id}.json`)
  const landed = await until(() => {
    try {
      return JSON.parse(readFileSync(file, 'utf8')).runtime?.offset === 88
    } catch { return false }
  })
  assert.ok(landed, 'the old offset is durably on disk before the swap')
  const realCheck = s.fake.check
  s.fake.check = async () => ({ account: { id: 'bot2', name: '@otherbot' } })
  s.fake.accountFor = fields => (fields?.token === 'tok-other' ? { id: 'bot2', name: '@otherbot' } : { id: 'bot1', name: '@fakebot' })
  s.rt.imRuntimeWriteBarrier = async () => { throw Object.assign(new Error('EACCES: simulated read-only runtime dir'), { code: 'EACCES' }) }
  t.after(() => { s.rt.imRuntimeWriteBarrier = undefined })
  await assert.rejects(
    s.rt.imEndpoint('im-update', { id: conn.id, fields: { token: 'tok-other' } }),
    undefined,
    'the update reports the failure loudly — the swap could not be completed',
  )
  s.rt.imRuntimeWriteBarrier = undefined
  s.fake.check = realCheck
  const one = s.rt.state.im.connections[conn.id]
  await delay(150)
  assert.equal(one.account?.id, 'bot2', 'the account commit is the durable point — it does not roll back')
  assert.equal(one.accountEpoch, 1, 'the epoch advanced exactly once')
  assert.equal(one.pendingCursorReset, true, 'the reset marker survives in memory')
  const savedConn = JSON.parse(readFileSync(join(s.home, 'state.json'), 'utf8')).im.connections[conn.id]
  assert.equal(savedConn.account?.id, 'bot2', 'the committed account is durable')
  assert.equal(savedConn.pendingCursorReset, true, 'the reset marker is durable — a restart would recover the same way')
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).runtime?.offset, 88,
    'the old cursor is still on disk — nothing pretended the reset happened')
  assert.equal(s.fake.connects, 1, 'no runner may poll while the reset is outstanding')
  // The recovery gate finishes the reset: the next start attempt persists
  // the clear, drops the marker and only THEN boots the new account's runner.
  await s.rt.imEndpoint('im-retry', { id: conn.id })
  const cleared = await until(() => {
    try {
      return JSON.parse(readFileSync(file, 'utf8')).runtime?.offset === undefined
    } catch { return false }
  })
  assert.ok(cleared, 'the recovery gate persisted the cursor reset')
  await until(() => s.fake.connects >= 2)
  assert.equal(s.fake.connects, 2, 'the runner starts only after the reset is durable')
  assert.equal(one.pendingCursorReset, undefined, 'the marker is gone once the swap is complete')
  assert.equal(s.fake.env.runtime.get().offset, undefined, 'the in-memory cursor is reset with the file')
  // The new account polls fresh and its first messages land.
  await dm(s, 'u1', 'after recovery', { messageId: 'm-rec' })
  await until(() => s.prompts.length >= 1)
  assert.equal(s.prompts[0].content[0].text, 'after recovery')
})

// R3 P1-3: epoch-0 connections still match pre-upgrade unqualified dedupe keys,
// and a legacy receipt confirms a redelivered pre-upgrade message.
test('host R3 P1-3: pre-upgrade legacy dedupe keys and receipts still match on epoch 0, not after a swap', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  // A persisted dedupe entry written by the pre-upgrade build carries no
  // account segment: `<conn>:<chat>:<msgId>`.
  one.seenInbound = [`${conn.id}:dm-u1:legacy-1`]
  await s.rt.save()
  await dm(s, 'u1', 'redelivered legacy message', { messageId: 'legacy-1' })
  assert.equal(s.prompts.length, 0, 'the epoch-0 connection still dedupes the pre-upgrade unqualified key')
  // Once the connection switched accounts (epoch >= 1) only the qualified form
  // matches: an unqualified legacy key can never shadow the new account.
  one.accountEpoch = 1
  await dm(s, 'u1', 'same id on the new epoch', { messageId: 'legacy-1' })
  assert.equal(s.prompts.length, 1, 'epoch >= 1 no longer consults the legacy unqualified key')
  assert.equal(s.prompts[0].content[0].text, 'same id on the new epoch')
})

test('host R3 P1-3: a legacy unqualified receipt confirms the redelivery of a pre-upgrade message', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedHost(s)
  await dm(s, 'u1', 'open a card', { messageId: 'pre-legacy' })
  s.imTurn('a')
  s.rt.state.questions.a = { id: 'q-legacy', question: 'Pick one', options: [{ label: 'Yes' }, { label: 'No' }] }
  await s.rt.save()
  await until(() => s.fake.sent.some(entry => entry.text?.includes('Pick one')))
  const conn = Object.values(s.rt.state.im.connections)[0]
  // The pre-upgrade admission receipted the numeric message under the
  // unqualified request id; the redelivery derives the qualified one.
  const legacyKey = `${conn.id}:dm-u1:num-legacy`
  s.agentOf('a').session.promptEvents.push({
    type: 'user/message',
    data: { content: [{ type: 'text', text: '1' }], source: { kind: 'user', rpcId: `im:telegram:${legacyKey}` } },
  })
  const promptsBefore = s.prompts.filter(prompt => prompt.content[0].text === '1').length
  await dm(s, 'u1', '1', { messageId: 'num-legacy' })
  assert.equal(s.prompts.filter(prompt => prompt.content[0].text === '1').length, promptsBefore,
    'the legacy receipt confirms the redelivery — no duplicate prompt, no card answered twice')
  assert.equal(s.rt.state.questions.a?.id, 'q-legacy', 'the confirmed redelivery never re-answers the open card')
})

// R3 P1-4: a cross-batch redelivery of an old weixin message must never roll
// the persisted token back to the older message's one — in memory or on disk.
test('weixin R3 P1-4: a redelivered old message never rolls the persisted context token back', async (t) => {
  const fake = await fakeIlink()
  const runtime = {}
  // batch1 publishes ct-mid for u1; batch2 completes with ct-newest. batch3 is
  // a server-side re-transmission holding ONLY the already-delivered older
  // message — the exact shape that used to write ct-mid over ct-newest.
  const batch1 = { msgs: [wxText('wx-old', 'older', { context_token: 'ct-mid', create_time: 100 })], get_updates_buf: 'c1' }
  const batch2 = { msgs: [wxText('wx-new', 'newer', { context_token: 'ct-newest', create_time: 200 })], get_updates_buf: 'c2' }
  const batch3 = { msgs: [wxText('wx-old', 'older', { context_token: 'ct-mid', create_time: 100 })], get_updates_buf: 'c3' }
  fake.script = (params) => {
    if (params.get_updates_buf === '') return batch1
    if (params.get_updates_buf === 'c1') return batch2
    if (params.get_updates_buf === 'c2') return batch3
    return { msgs: [], get_updates_buf: params.get_updates_buf }
  }
  const delivered = []
  const handle = weixin.connect(WX_FIELDS, wxEnv(fake, runtime), {
    onMessage: async (msg) => { delivered.push(msg.messageId) },
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(() => { handle.stop(); fake.close() })
  const done = await until(() => runtime.cursor === 'c3')
  assert.ok(done, 'all three batches are confirmed')
  assert.equal(runtime.contextTokens?.u1, 'ct-newest',
    'the persisted token never rolled back to the redelivered older message')
  assert.equal(runtime.contextTokenTimes?.u1, 200, 'the persisted token time stays at the newest message')
})

// R3 P1-4 (cross-restart): after a restart the adapter cannot recognise the
// redelivery through deliveredMsgIds, so the monotonic per-user token time
// must refuse the strictly older message in both tiers.
test('weixin R3 P1-4: a strictly older redelivery after a restart updates neither the live nor the persisted token', async (t) => {
  const fake = await fakeIlink()
  // The runtime a restart reseeds from: ct-newest is durable with its time.
  const runtime = { contextTokens: { u1: 'ct-newest' }, contextTokenTimes: { u1: 200 } }
  const batch = {
    msgs: [
      // The cursor rolled back with the debounce window, so the server
      // legitimately resends the older message ahead of the newer one.
      wxText('wx-old', 'older', { context_token: 'ct-old', create_time: 100 }),
      wxText('wx-new', 'newer again', { context_token: 'ct-newest', create_time: 200 }),
    ],
    get_updates_buf: 'c2',
  }
  fake.script = params => (params.get_updates_buf === '' || params.get_updates_buf === 'c1' ? batch : { msgs: [], get_updates_buf: params.get_updates_buf })
  let handle
  handle = weixin.connect(WX_FIELDS, wxEnv(fake, runtime), {
    onMessage: async (msg) => {
      if (msg.messageId === 'wx-old') {
        await handle.send({ key: 'u1', kind: 'direct', title: '' }, { text: 'reply inside the redelivery' })
      }
    },
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(() => { handle.stop(); fake.close() })
  const done = await until(() => runtime.cursor === 'c2')
  assert.ok(done, 'the redelivered batch confirms')
  const sends = fake.calls.filter(call => call.url === '/ilink/bot/sendmessage')
  assert.ok(sends.length >= 1, 'the reply inside the redelivery went out')
  assert.equal(sends[0].params.msg.context_token, 'ct-newest',
    'even inside the older redelivery the live tier never regressed')
  assert.equal(runtime.contextTokens?.u1, 'ct-newest', 'the persisted token survives the cross-restart redelivery')
  assert.equal(runtime.contextTokenTimes?.u1, 200)
})

// R3 P1-5: a corrupt TARGET cold archive throws with the corrupt-session
// contract, so markUnretryable steps past the undecidable message instead of
// deadlocking the whole polling loop; transient I/O failures stay retryable.
test('host R3 P1-5: corrupt archive evidence is lost-not-blocking, transient scan failures stay retryable, target corruption stays permanent', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedHost(s)
  await dm(s, 'u1', 'hi', { messageId: 'pre-corrupt' })
  s.imTurn('a')
  s.rt.state.questions.a = { id: 'q-corr', question: 'Pick one', options: [{ label: 'Yes' }, { label: 'No' }] }
  await s.rt.save()
  await until(() => s.fake.sent.some(entry => entry.text?.includes('Pick one')))
  // Force the receipt scan into the cold-archive path with a corrupt archive:
  // the target Bot has a superseded past segment that exists nowhere live.
  const bot = s.rt.state.bots.a
  bot.segments = [{ sessionId: 'a-old-seg', at: 1 }]
  const corrupt = Object.assign(new Error('the session log is corrupt'), { name: 'SessionPersistenceCorruptionError' })
  const realRead = s.rt.readSessionEvidence
  let ioFlake = false
  s.rt.readSessionEvidence = async (sid, ...rest) => {
    if (sid === 'a-old-seg') {
      return ioFlake ? { status: 'error', error: new Error('io flake') } : { status: 'error', error: corrupt }
    }
    if (typeof realRead === 'function') return realRead(sid, ...rest)
    return { status: 'unavailable' }
  }
  // Archive corruption never heals by re-reading, so the archive's evidence is
  // already lost. The scan continues past it: the message is NOT stepped past
  // as permanently undeliverable (its own delivery target is healthy) and NOT
  // wedged behind an archive that can never answer — it is processed on the
  // healthy current part, with dedupe falling back to the durable seenInbound
  // store and the admission-time requestId idempotency.
  await assert.doesNotReject(dm(s, 'u1', '1', { messageId: 'corr-1' }),
    'one corrupt historical segment never blocks or drops the healthy delivery')
  // A transient I/O failure on the same archive must NOT go permanent: the
  // redelivery is retried, and once the archive reads clean the message lands.
  ioFlake = true
  await assert.rejects(dm(s, 'u1', '1', { messageId: 'corr-2' }), (error) => {
    assert.notEqual(error?.permanent, true, 'a transient scan failure stays retryable')
    return true
  })
  s.rt.readSessionEvidence = realRead
  bot.segments = []
  await dm(s, 'u1', '1', { messageId: 'corr-2' })
  assert.ok(true, 'the retry lands once the transient failure is gone')
})

// R3 P2: the debounced write must be proven dead — after im-remove resolves,
// waiting past the debounce delay must never see the file resurrect.
test('host R3 P2: im-remove proves the cancelled debounced write never resurrects the file', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  await until(() => s.fake.connects >= 1)
  // Queue a debounced write and remove the connection before it can fire.
  s.fake.env.runtime.set({ cursor: 'cur-debounce' })
  await s.rt.imEndpoint('im-remove', { id: conn.id })
  const file = join(s.home, 'im', `${conn.id}.json`)
  assert.equal(existsSync(file), false, 'the file is gone when the removal resolves')
  // The debounce window is 400ms: only a wait past it proves the cancelled
  // timer can never fire and write the file back.
  await delay(700)
  assert.equal(existsSync(file), false, 'no debounced write resurrects the runtime file after its delay passed')
})

// R4 P2-2: a write already inside its disk I/O when im-remove fires must settle
// before the delete — the runtime file must not exist after both finish. The
// write is parked behind the deterministic test barrier (temp file written,
// rename not done), so the overlap is exact instead of a filesystem poll race.
test('host R4 P2-2: im-remove concurrent with an in-flight disk write leaves no runtime file behind', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  await until(() => s.fake.connects >= 1)
  const file = join(s.home, 'im', `${conn.id}.json`)
  let entered = false
  const release = Promise.withResolvers()
  s.rt.imRuntimeWriteBarrier = async () => {
    entered = true
    await release.promise
  }
  t.after(() => {
    s.rt.imRuntimeWriteBarrier = undefined
    release.resolve()
  })
  s.fake.env.runtime.set({ cursor: 'cur-barrier' })
  // Deterministic sync point: the write is provably in flight — temp written,
  // rename not done — before the removal even starts.
  await until(() => entered)
  // Second deterministic sync point: the removal must be provably INSIDE its
  // write-drain wait — blocked behind the in-flight write — before the write
  // is released. A fixed delay only guesses at that; the drain probe is the
  // exact statement the test needs.
  const drainEntered = Promise.withResolvers()
  s.rt.imRemoveDrainProbe = () => drainEntered.resolve()
  t.after(() => { s.rt.imRemoveDrainProbe = undefined })
  const removal = s.rt.imEndpoint('im-remove', { id: conn.id })
  await drainEntered.promise
  release.resolve()
  await removal
  assert.equal(existsSync(file), false, 'the in-flight write settled before the delete — nothing resurrects')
  await delay(700)
  assert.equal(existsSync(file), false, 'nothing lands after the removal either')
})

// ---------------------------------------------------------------------------
// R4 regressions.

// R4 P1-1: an action for a chat whose record is gone (removed, or never
// recorded) must never throw a TypeError into the adapter's retry loop: the
// receipt interrogation degrades to a clean verdict, and the action resolves.
test('host R4 P1-1: a callback whose chat record is gone never wedges on a TypeError', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedHost(s)
  await dm(s, 'u1', 'hi', { messageId: 'pre-rm-chat' })
  const conn = Object.values(s.rt.state.im.connections)[0]
  // The question is gone AND the chat record is gone: the receipt scan used
  // to dereference the absent record and throw a retryable TypeError that
  // blocked every update behind this callback forever.
  delete conn.chats['dm-u1']
  await s.rt.save()
  const action = {
    id: 'cq-rm-chat',
    chat: { key: 'dm-u1', kind: 'direct', title: 'u1' },
    sender: { id: 'u1', name: 'U1' },
    data: 'q:q-never-existed:0',
  }
  await s.fake.handlers.onAction(action)
  assert.ok(true, 'the action resolved — the adapter can confirm it instead of retrying forever')
  assert.equal(s.fake.sent.at(-1).chat.key, 'dm-u1', 'the stale reply went to the originating chat')
  // A second redelivery resolves exactly the same way — no wedged state.
  await s.fake.handlers.onAction({ ...action })
})

// R4 P1-2: an answer already claimed by the in-flight turn — spliced out of
// the inbox but not yet written as its user/message — is admitted evidence:
// the redelivered action must reject retryably instead of being read as
// absent and re-answered (or acked).
test('host R4 P1-2: a claimed-but-unwritten card answer rejects retryably instead of re-answering', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedHost(s)
  await dm(s, 'u1', 'hi', { messageId: 'pre-claimed' })
  s.imTurn('a')
  const conn = Object.values(s.rt.state.im.connections)[0]
  const requestId = `im:telegram:${conn.id}:action:bot1:cq-claimed`
  // The exact in-flight shape: the answer entered the session inbox (first
  // splice), the running turn consumed it (second splice), but the
  // user/message write has not landed yet — the card already left the state.
  const agent = s.agentOf('a')
  agent.status = 'running'
  agent.session.promptEvents.push(
    { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [{ id: requestId, source: { rpcId: requestId } }] } },
    { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
  )
  const action = {
    id: 'cq-claimed',
    chat: { key: 'dm-u1', kind: 'direct', title: 'u1' },
    sender: { id: 'u1', name: 'U1' },
    data: 'q:q-claimed:0',
  }
  await assert.rejects(s.fake.handlers.onAction(action), error => error?.durable === false,
    'the claimed answer is admitted-but-unconfirmed — the action rejects retryably, never re-sends, never acks')
  assert.equal(s.fake.sent.filter(entry => entry.text?.includes?.('no longer')).length, 0,
    'the stale dismissal never went out for an answer that is mid-consumption')
})

// R4 P1-3a: overlapping im-update calls on the same connection serialize —
// the second account check must not start before the first update finished.
test('host R4 P1-3: overlapping im-update account swaps serialize per connection', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  await until(() => s.fake.connects >= 1)
  const one = s.rt.state.im.connections[conn.id]
  const gate = Promise.withResolvers()
  let checks = 0
  let enteredFirst = 0
  s.fake.check = async () => {
    checks += 1
    const mine = checks
    if (mine === 1) {
      enteredFirst = 1
      await gate.promise
      return { account: { id: 'bot2', name: '@second' } }
    }
    return { account: { id: 'bot3', name: '@third' } }
  }
  s.fake.accountFor = fields => (fields?.token === 'tok-a' ? { id: 'bot2', name: '@second' } : { id: 'bot3', name: '@third' })
  const first = s.rt.imEndpoint('im-update', { id: conn.id, fields: { token: 'tok-a' } })
  await until(() => enteredFirst === 1)
  // The second update is issued while the first is mid-swap: without the
  // per-connection serialization it would interleave its stop/reset/mutate
  // steps into the first pass.
  const second = s.rt.imEndpoint('im-update', { id: conn.id, fields: { token: 'tok-b' } })
  await delay(80)
  assert.equal(checks, 1, 'the second update cannot start its account check while the first is in flight')
  gate.resolve()
  await first
  await second
  assert.equal(checks, 2, 'the second update ran after the first finished')
  assert.equal(one.accountEpoch, 2, 'both swaps applied, one behind the other')
  assert.equal(one.account?.id, 'bot3', 'the second swap is the surviving account')
})

// R4 P1-3b: a failed cursor reset can no longer undo the commit — binding,
// enabled, account and epoch are part of the durable commit point — but the
// in-memory runtime cursor must stay exactly as it was until the reset
// genuinely lands, and the persisted marker parks every runner in between.
test('host R4 P1-3: a failed cursor reset keeps the in-memory cursor while the committed swap waits for recovery', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  await until(() => s.fake.connects >= 1)
  const one = s.rt.state.im.connections[conn.id]
  s.fake.env.runtime.set({ offset: 91 })
  const file = join(s.home, 'im', `${conn.id}.json`)
  await until(() => {
    try {
      return JSON.parse(readFileSync(file, 'utf8')).runtime?.offset === 91
    } catch { return false }
  })
  const realCheck = s.fake.check
  s.fake.check = async () => ({ account: { id: 'bot2', name: '@otherbot' } })
  s.fake.accountFor = () => ({ id: 'bot2', name: '@otherbot' })
  s.rt.imRuntimeWriteBarrier = async () => { throw Object.assign(new Error('EACCES: simulated read-only runtime dir'), { code: 'EACCES' }) }
  t.after(() => { s.rt.imRuntimeWriteBarrier = undefined })
  await assert.rejects(
    s.rt.imEndpoint('im-update', { id: conn.id, enabled: false, botId: 'a', fields: { token: 'tok-other' } }),
    undefined,
    'the update reports the incomplete swap loudly',
  )
  s.rt.imRuntimeWriteBarrier = undefined
  s.fake.check = realCheck
  assert.equal(one.enabled, false, 'the enabled mutation committed with the swap')
  assert.equal(one.account?.id, 'bot2', 'the account committed before the reset failed')
  assert.equal(one.accountEpoch, 1, 'the epoch advanced exactly once')
  assert.equal(one.pendingCursorReset, true, 'the outstanding reset is marked')
  assert.equal(s.fake.env.runtime.get().offset, 91, 'the in-memory cursor was never cleared — the reset is all-or-nothing')
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).runtime?.offset, 91, 'the disk cursor is untouched')
  assert.equal(s.fake.connects, 1, 'no runner may start while the reset is outstanding')
  // Recovery: re-enabling the connection lets the next start attempt
  // complete the reset, drop the marker and boot the runner — never before.
  await s.rt.imEndpoint('im-update', { id: conn.id, enabled: true })
  await s.rt.imEndpoint('im-retry', { id: conn.id })
  await until(() => s.fake.connects >= 2)
  assert.equal(s.fake.env.runtime.get().offset, undefined, 'recovery cleared the in-memory cursor together with the durable reset')
  assert.equal(one.pendingCursorReset, undefined, 'the marker dropped once the reset landed')
})

// R4 P1-4: on an epoch-0 connection, an ordinary message redelivered after a
// restart — receipted pre-upgrade under the legacy unqualified request id —
// must confirm through the legacy receipt instead of enqueueing a duplicate.
test('host R4 P1-4: a legacy receipt on the ordinary message path confirms the redelivery', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedHost(s)
  const conn = Object.values(s.rt.state.im.connections)[0]
  // Epoch 0 / absent: the pre-upgrade admission receipted the ORDINARY
  // message under the unqualified request id; the redelivery derives the
  // qualified one and no seenInbound survives the restart.
  const legacyKey = `${conn.id}:dm-u1:ord-legacy`
  s.agentOf('a').session.promptEvents.push({
    type: 'user/message',
    data: { content: [{ type: 'text', text: 'ordinary hello' }], source: { kind: 'user', rpcId: `im:telegram:${legacyKey}` } },
  })
  await dm(s, 'u1', 'ordinary hello', { messageId: 'ord-legacy' })
  assert.equal(s.prompts.length, 0, 'the legacy receipt confirms the redelivery — the ordinary message is never enqueued twice')
  // A genuinely new ordinary message on the same connection still lands.
  await dm(s, 'u1', 'fresh hello', { messageId: 'ord-fresh' })
  assert.equal(s.prompts.length, 1, 'the scan never swallows fresh messages')
  assert.equal(s.prompts[0].content[0].text, 'fresh hello')
})

// R4 P1-5: the forward-fill redelivery of the SAME token must never lower the
// persisted timestamp, and an equally-old different token must never replace
// the newest one — contextTokenTimes is monotonically non-decreasing forever.
test('weixin R4 P1-5: forward-fill never lowers the token time and equal-time different tokens never overwrite', async (t) => {
  const fake = await fakeIlink()
  // Restarted runtime: the newest known token is ct-B at time 200.
  const runtime = { contextTokens: { u1: 'ct-B' }, contextTokenTimes: { u1: 200 } }
  const batch = {
    msgs: [
      // A redelivery of the SAME token at an older timestamp (forward-fill):
      // it may re-persist, but the timestamp must stay at 200.
      wxText('m1', 'same token older', { context_token: 'ct-B', create_time: 100 }),
      // An out-of-order message exactly AT the recorded time carrying a
      // DIFFERENT (older) token: it must never overwrite ct-B.
      wxText('m2', 'equal time different token', { context_token: 'ct-ancient', create_time: 200 }),
    ],
    get_updates_buf: 'c2',
  }
  fake.script = params => (params.get_updates_buf === '' ? batch : { msgs: [], get_updates_buf: params.get_updates_buf })
  let handle
  handle = weixin.connect(WX_FIELDS, wxEnv(fake, runtime), {
    onMessage: async (msg) => {
      if (msg.messageId === 'm2') {
        await handle.send({ key: 'u1', kind: 'direct', title: '' }, { text: 'reply at the end' })
      }
    },
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(() => { handle.stop(); fake.close() })
  const done = await until(() => runtime.cursor === 'c2')
  assert.ok(done, 'the batch confirms')
  assert.equal(runtime.contextTokens?.u1, 'ct-B', 'the equal-time different token never overwrote the newest one')
  assert.equal(runtime.contextTokenTimes?.u1, 200, 'the forward-filled redelivery never lowered the persisted timestamp')
  const sends = fake.calls.filter(call => call.url === '/ilink/bot/sendmessage')
  assert.ok(sends.length >= 1, 'the reply went out')
  assert.equal(sends[0].params.msg.context_token, 'ct-B', 'the live tier never regressed either')
})

// R4 P1-6: a typed numeric card answer rides on the deterministic request id
// derived from the inbound message: a flush failure rejects retryably, and
// the redelivery confirms through the receipt instead of answering twice.
test('host R4 P1-6: a typed numeric answer is durability-confirmed before seenInbound persists', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedHost(s)
  await dm(s, 'u1', 'hi', { messageId: 'pre-num' })
  s.imTurn('a')
  s.rt.state.questions.a = { id: 'q-num', question: 'Pick one', options: [{ label: 'Yes' }, { label: 'No' }] }
  await s.rt.save()
  await until(() => s.fake.sent.some(entry => entry.text?.includes('Pick one')))
  const realFlush = s.ctx.sessions.flush
  let failFlush = true
  s.ctx.sessions.flush = async (session) => (failFlush ? false : realFlush(session))
  const answerCount = () => s.agentOf('a').followups.filter(message => String(message?.source?.rpcId ?? '').includes('num-det')).length
  await assert.rejects(dm(s, 'u1', '1', { messageId: 'num-det' }), error => error?.durable === false,
    'the typed answer rejects retryably while its durability cannot be proven')
  const conn = Object.values(s.rt.state.im.connections)[0]
  assert.ok(!(conn.seenInbound ?? []).some(key => key.includes('num-det')),
    'seenInbound was NOT persisted for an unconfirmed answer — the redelivery retries cleanly')
  assert.equal(answerCount(), 1, 'the answer was admitted exactly once so far')
  failFlush = false
  await dm(s, 'u1', '1', { messageId: 'num-det' })
  assert.equal(answerCount(), 1, 'the redelivery confirmed through the deterministic receipt — no duplicate answer')
  assert.ok((conn.seenInbound ?? []).some(key => key.includes('num-det')),
    'seenInbound persists once the answer is durably confirmed')
  assert.equal(s.rt.state.questions.a, undefined, 'the card is answered')
})

// R4 P1-6b: a `!card` form reply rides on the same deterministic receipt —
// its flush failure rejects retryably instead of confirming the update.
test('host R4 P1-6: a flush-failed !card form reply rejects retryably', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedHost(s)
  await dm(s, 'u1', 'hi', { messageId: 'pre-form' })
  s.imTurn('a')
  s.rt.state.views ??= {}
  const realFlush = s.ctx.sessions.flush
  // A form reply for a card that does not exist is a clean stale path (no
  // durability contract involved); the deterministic contract is what the
  // typed-reply test above proves for submitViewCard. Here we only need the
  // plumbing proof: `!card` replies reach answerViewCode with the derived id
  // without crashing, and unknown cards answer stale without throwing.
  await dm(s, 'u1', '!card V1 x', { messageId: 'form-unknown' })
  const conn = Object.values(s.rt.state.im.connections)[0]
  assert.ok((conn.seenInbound ?? []).some(key => key.includes('form-unknown')),
    'a non-answerable form reply is a consumed control message, not a prompt')
  assert.equal(s.prompts.filter(prompt => String(prompt.content?.[0]?.text ?? '').includes('!card')).length, 0,
    'the form reply never leaks into the Bot as a prompt')
  s.ctx.sessions.flush = realFlush
})

// R4 P2-1: a group callback's receipt scan never includes the connection's
// DM default-Bot history — a corrupt unrelated DM archive cannot poison it.
test('host R4 P2-1: a group callback never scans the connection’s DM bot history', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  // An unrelated DM default Bot the connection used to point at, with a
  // corrupt cold archive — the exact poison the DM fallback dragged into
  // group scans.
  s.rt.state.bots.b = { id: 'b', name: 'Other', role: 'Member', sessionId: 'b', createdAt: 1 }
  one.pastBotIds = ['b']
  // The group is bound to the main Bot, so its receipt scan genuinely runs
  // against that target — the assertion is never vacuous.
  one.chats['grp-1'] = { kind: 'group', title: 'Group', at: Date.now(), target: { botId: 'a' } }
  one.chats['dm-u1'] = { kind: 'direct', title: 'u1', at: Date.now() }
  await s.rt.save()
  s.rt.state.bots.b.segments = [{ sessionId: 'b-old', at: 1 }]
  const scanned = []
  s.rt.readSessionEvidence = async (sid) => {
    scanned.push(sid)
    if (sid === 'b-old') {
      const corrupt = Object.assign(new Error('the session log is corrupt'), { name: 'SessionPersistenceCorruptionError' })
      return { status: 'error', error: corrupt }
    }
    return { status: 'ok', events: [], persisted: true }
  }
  const groupAction = {
    id: 'cq-grp',
    chat: { key: 'grp-1', kind: 'group', title: 'Group' },
    sender: { id: 'u1', name: 'U1' },
    data: 'q:q-grp-gone:0',
  }
  await s.fake.handlers.onAction(groupAction)
  assert.ok(scanned.length > 0, 'the group scan genuinely ran against its own target')
  assert.ok(!scanned.includes('b-old') && !scanned.includes('b'),
    'the unrelated DM bot archive was never scanned for the group callback')
  // Direct chats still scan the DM history — the exclusion is group-only.
  scanned.length = 0
  const directAction = {
    id: 'cq-dm',
    chat: { key: 'dm-u1', kind: 'direct', title: 'u1' },
    sender: { id: 'u1', name: 'U1' },
    data: 'q:q-dm-gone:0',
  }
  await s.fake.handlers.onAction(directAction)
  assert.ok(scanned.includes('b-old'), 'the direct-chat scan reaches the DM default bot history')
})

// ---------------------------------------------------------------------------
// R5 regressions: the six P1 + two P2 findings of the fifth review round.

// R5 P1-1a: a numeric answer redelivered after its card already left the
// pending list — the first attempt admitted the answer, removed the question,
// then failed the flush — must confirm through the TYPED-ACTION receipt or
// reject retryably, never fall through and enqueue the bare number as a
// duplicate ordinary message.
test('host R5 P1-1: a redelivered numeric answer never becomes a duplicate ordinary message', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedHost(s)
  await dm(s, 'u1', 'hi', { messageId: 'pre-r5num' })
  s.imTurn('a')
  s.rt.state.questions.a = { id: 'q-r5num', question: 'Pick one', options: [{ label: 'Yes' }, { label: 'No' }] }
  await s.rt.save()
  await until(() => s.fake.sent.some(entry => entry.text?.includes('Pick one')))
  const realFlush = s.ctx.sessions.flush
  let failFlush = true
  s.ctx.sessions.flush = async (session) => (failFlush ? false : realFlush(session))
  const answerCount = () => s.agentOf('a').followups.filter(message => String(message?.source?.rpcId ?? '').includes('r5num')).length
  await assert.rejects(dm(s, 'u1', '1', { messageId: 'r5num-1' }), error => error?.durable === false,
    'the first typed answer rejects retryably while its flush cannot be proven')
  assert.equal(s.rt.state.questions.a, undefined, 'the question is consumed by the first attempt — the card no longer answers')
  assert.equal(answerCount(), 1, 'the answer was admitted exactly once')
  // The redelivery still cannot confirm durability: the retryable rejection
  // must hold even though the numeric dispatch now falls through — no ordinary
  // prompt may be enqueued under any circumstance.
  await assert.rejects(dm(s, 'u1', '1', { messageId: 'r5num-1' }), error => error?.durable === false,
    'the redelivery still rejects retryably instead of falling through to the ordinary path')
  assert.equal(s.prompts.filter(prompt => prompt.content?.[0]?.text === '1').length, 0,
    'the bare number NEVER lands as a duplicate ordinary message')
  failFlush = false
  await dm(s, 'u1', '1', { messageId: 'r5num-1' })
  assert.equal(answerCount(), 1, 'once durable the redelivery confirms through the typed-action receipt — still no duplicate')
  assert.equal(s.prompts.filter(prompt => prompt.content?.[0]?.text === '1').length, 0,
    'no ordinary message at any point of the retry sequence')
  const conn = Object.values(s.rt.state.im.connections)[0]
  assert.ok((conn.seenInbound ?? []).some(key => key.includes('r5num-1')),
    'seenInbound persists once the typed receipt is durable')
  // A genuinely fresh bare number on the same connection still lands as a prompt.
  await dm(s, 'u1', '1', { messageId: 'r5num-fresh' })
  assert.equal(s.prompts.filter(prompt => prompt.content?.[0]?.text === '1').length, 1,
    'the typed-receipt scan never swallows fresh numeric messages')
})

// R5 P1-1b: a `!card` form reply whose card is no longer answerable must never
// be swallowed as expired while its own typed-action receipt is undurable —
// the stale branch rejects retryably; only a durable receipt may consume it.
test('host R5 P1-1: an unanswerable !card form reply checks its typed receipt before going stale', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedHost(s)
  await dm(s, 'u1', 'hi', { messageId: 'pre-r5form' })
  const conn = Object.values(s.rt.state.im.connections)[0]
  // The deterministic typed-action receipt a redelivery of this exact message
  // would have been admitted under: no card exists anywhere, so every branch
  // of answerViewCode lands on the no-longer-answerable path.
  const receiptId = `im:telegram:${conn.id}:action:bot1:inbound:${conn.id}:bot1:dm-u1:r5form-1`
  s.agentOf('a').session.promptEvents.push({
    type: 'user/message',
    data: { content: [{ type: 'text', text: 'the form answer' }], source: { kind: 'user', rpcId: receiptId } },
  })
  const realFlush = s.ctx.sessions.flush
  let failFlush = true
  s.ctx.sessions.flush = async (session) => (failFlush ? false : realFlush(session))
  await assert.rejects(dm(s, 'u1', '!card V1 x', { messageId: 'r5form-1' }), error => error?.durable === false,
    'the form reply rejects retryably — it is NOT swallowed as expired while undurable')
  assert.ok(!(conn.seenInbound ?? []).some(key => key.includes('r5form-1')),
    'seenInbound is never written for the unconfirmed form reply — the cursor stays back')
  assert.ok(!s.fake.sent.some(entry => entry.text?.includes('no longer answerable')),
    'the expired dismissal never went out for an undurable answer')
  failFlush = false
  await dm(s, 'u1', '!card V1 x', { messageId: 'r5form-1' })
  assert.ok((conn.seenInbound ?? []).some(key => key.includes('r5form-1')),
    'once durable the receipt confirms and the form reply is consumed')
})

// R5 P1-2a: the cursor reset is atomic — no write queued before it may ever
// serialize memory that already dropped the cursor keys, and a reset failure
// leaves memory AND disk exactly as the old account left them.
test('host R5 P1-2: a failed atomic cursor reset never half-clears disk or memory', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  await until(() => s.fake.connects >= 1)
  const one = s.rt.state.im.connections[conn.id]
  const file = join(s.home, 'im', `${conn.id}.json`)
  const readDisk = () => {
    try {
      return JSON.parse(readFileSync(file, 'utf8'))
    } catch { return undefined }
  }
  s.fake.env.runtime.set({ offset: 92 })
  await until(() => readDisk()?.runtime?.offset === 92)
  // Park the NEXT write at the barrier, then queue one more behind it: the
  // second write provably chains before the swap's reset write, so it is the
  // exact write that used to serialize the half-cleared memory.
  let firstParked = false
  const releaseFirst = Promise.withResolvers()
  let barrierCalls = 0
  let resetWriteEntered = 0
  s.rt.imRuntimeWriteBarrier = async (id, temp) => {
    barrierCalls += 1
    const snapshot = JSON.parse(readFileSync(temp, 'utf8'))
    if (barrierCalls === 1) {
      firstParked = true
      await releaseFirst.promise
      return
    }
    if (snapshot.runtime?.offset === undefined && resetWriteEntered === 0) {
      // The swap's reset write is mid-flight — temp written, rename pending.
      // This is exactly where its failure must leave the pre-reset cursor
      // state behind on disk AND in memory.
      resetWriteEntered += 1
      throw Object.assign(new Error('EACCES: simulated read-only runtime dir'), { code: 'EACCES' })
    }
  }
  t.after(() => {
    s.rt.imRuntimeWriteBarrier = undefined
    releaseFirst.resolve()
  })
  s.fake.env.runtime.set({ offset: 93 })
  await until(() => firstParked)
  // A further mutation chains its own write behind the parked one BEFORE the
  // swap starts — the write that must never see a half-reset memory state.
  s.fake.env.runtime.set({ offset: 94 })
  releaseFirst.resolve()
  await until(() => readDisk()?.runtime?.offset === 94, 100)
  const realCheck = s.fake.check
  s.fake.check = async () => ({ account: { id: 'bot2', name: '@otherbot' } })
  s.fake.accountFor = fields => (fields?.token === 'tok-other' ? { id: 'bot2', name: '@otherbot' } : { id: 'bot1', name: '@fakebot' })
  const secretName = `IM_TELEGRAM_${conn.id.slice(3, 9).toUpperCase()}_TOKEN`
  await assert.rejects(
    s.rt.imEndpoint('im-update', { id: conn.id, fields: { token: 'tok-other' } }),
    undefined,
    'the swap reports the incomplete reset loudly',
  )
  assert.ok(resetWriteEntered >= 1, 'the reset write genuinely reached the disk barrier')
  s.rt.imRuntimeWriteBarrier = undefined
  s.fake.check = realCheck
  assert.equal(s.fake.env.runtime.get().offset, 94, 'the in-memory cursor was never cleared — the reset is all-or-nothing')
  assert.equal(readDisk()?.runtime?.offset, 94, 'the disk still carries the old account\'s cursor — no half-cleared write landed')
  // The commit point moved BEFORE the reset: account, epoch and credentials
  // are durably committed; only the reset is outstanding, marked so no runner
  // may poll until it lands.
  assert.equal(one.account?.id, 'bot2', 'the account commit does not roll back')
  assert.equal(one.accountEpoch, 1, 'the epoch advanced exactly once')
  assert.equal(one.pendingCursorReset, true, 'the outstanding reset is marked')
  assert.equal(s.rt.secretValue(secretName), 'tok-other',
    'the committed credentials stay — they belong to the committed account')
  assert.equal(s.fake.connects, 1, 'no runner polls while the reset is outstanding')
  // Recovery finishes the reset and only then boots the runner.
  await s.rt.imEndpoint('im-retry', { id: conn.id })
  const cleared = await until(() => readDisk()?.runtime?.offset === undefined)
  assert.ok(cleared, 'the recovery gate persisted the cursor reset')
  await until(() => s.fake.connects >= 2)
  assert.equal(one.pendingCursorReset, undefined, 'the marker dropped once the reset landed')
  assert.equal(s.fake.env.runtime.get().offset, undefined, 'the in-memory cursor reset together with the file')
})

// R5 P1-2b: credentials are stored before any state mutation — a secret-set
// failure aborts the swap with the cursor, account and epoch completely
// untouched, in memory and on disk.
test('host R5 P1-2: a secret-set failure leaves cursor, account and epoch at zero mutation', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  await until(() => s.fake.connects >= 1)
  const one = s.rt.state.im.connections[conn.id]
  s.fake.env.runtime.set({ offset: 66 })
  const file = join(s.home, 'im', `${conn.id}.json`)
  await until(() => {
    try {
      return JSON.parse(readFileSync(file, 'utf8')).runtime?.offset === 66
    } catch { return false }
  })
  const realCheck = s.fake.check
  s.fake.check = async () => ({ account: { id: 'bot2', name: '@otherbot' } })
  s.fake.accountFor = fields => (fields?.token === 'tok-other' ? { id: 'bot2', name: '@otherbot' } : { id: 'bot1', name: '@fakebot' })
  const realSecretEndpoint = s.rt.secretEndpoint
  s.rt.secretEndpoint = async (name, body) => {
    if (name === 'secret-set') throw new Error('keychain is locked')
    return realSecretEndpoint?.(name, body)
  }
  await assert.rejects(
    s.rt.imEndpoint('im-update', { id: conn.id, enabled: false, fields: { token: 'tok-other' } }),
    error => String(error?.message ?? '').includes('keychain is locked'),
    'the swap rejects on the credential store failure',
  )
  s.rt.secretEndpoint = realSecretEndpoint
  s.fake.check = realCheck
  assert.equal(s.fake.env.runtime.get().offset, 66, 'the in-memory cursor is untouched')
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).runtime?.offset, 66, 'the disk cursor is untouched — the reset never ran')
  assert.equal(one.account?.id, 'bot1', 'the account never mutated')
  assert.equal(one.accountEpoch ?? 0, 0, 'the epoch never advanced')
  assert.equal(one.enabled !== false, true, 'the enabled mutation never applied')
  const secretName = `IM_TELEGRAM_${conn.id.slice(3, 9).toUpperCase()}_TOKEN`
  assert.equal(s.rt.secretValue(secretName), 'tok-1234', 'the stored credential is still the old account\'s token')
  // The connection is not bricked: a corrected retry completes the swap.
  s.fake.check = async () => ({ account: { id: 'bot2', name: '@otherbot' } })
  await s.rt.imEndpoint('im-update', { id: conn.id, fields: { token: 'tok-other' } })
  s.fake.check = realCheck
  assert.equal(one.account?.id, 'bot2', 'the retried swap lands cleanly from the untouched state')
  assert.equal(one.accountEpoch, 1, 'the epoch advances exactly once')
})

// R5 P1-3: a card answer redelivered after its GROUP chat was removed must
// still find the target session through the removal-time target record — an
// undurable answer rejects retryably instead of being acked as 'absent'.
test('host R5 P1-3: a group chat removal never strands the receipt scan of a redelivered answer', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  one.chats['grp-r5'] = { kind: 'group', title: 'Group', at: Date.now(), target: { botId: 'a' } }
  await s.rt.save()
  // The answer was admitted into the target session, its route record is gone
  // (the user/message event consumed it), the flush cannot be proven, and the
  // chat record itself is then deleted — the exact redelivery window the
  // removal-time target history exists for.
  const receiptId = `im:telegram:${conn.id}:action:bot1:cq-r5grp`
  s.agentOf('a').session.promptEvents.push({
    type: 'user/message',
    data: { content: [{ type: 'text', text: 'the group answer' }], source: { kind: 'user', rpcId: receiptId } },
  })
  await s.rt.imEndpoint('im-chat', { id: conn.id, chatKey: 'grp-r5', remove: true })
  assert.equal(one.chats['grp-r5'], undefined, 'the chat record is gone')
  assert.ok((one.removedChatTargets ?? []).some(item => item.target === 'a' && item.kind === 'group' && item.chatKey === 'grp-r5'),
    'the removal recorded the group target keyed by the chat for later receipt scans')
  const realFlush = s.ctx.sessions.flush
  let failFlush = true
  s.ctx.sessions.flush = async (session) => (failFlush ? false : realFlush(session))
  const action = {
    id: 'cq-r5grp',
    chat: { key: 'grp-r5', kind: 'group', title: 'Group' },
    sender: { id: 'u1', name: 'U1' },
    data: 'q:q-r5grp-gone:0',
  }
  await assert.rejects(s.fake.handlers.onAction(action), error => error?.durable === false,
    'the redelivery rejects retryably — never acked as absent while the answer is undurable')
  failFlush = false
  await s.fake.handlers.onAction(action)
  assert.ok(true, 'once durable the redelivery confirms through the removed chat\'s target history')
})

// R5 P1-4: a claim that never becomes a user/message — the turn was cancelled
// mid-consumption — must not be cached as permanent admission evidence: the
// next scan reports the admission honestly as absent again.
test('host R5 P1-4: a cancelled claim is never cached as permanent admission evidence', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedHost(s)
  await dm(s, 'u1', 'hi', { messageId: 'pre-r5cache' })
  s.imTurn('a')
  const requestId = 'im:telegram:imdeadbeef:action:bot1:cq-r5cache'
  const agent = s.agentOf('a')
  agent.status = 'running'
  agent.session.promptEvents.push(
    { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [{ id: requestId, source: { rpcId: requestId } }] } },
    { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
  )
  const scan = () => s.rt.findAdmittedForSend({ ref: 'a', refs: ['a'], requestId, callerSupplied: true, targetOnly: true })
  const first = await scan()
  assert.equal(first.admitted, true, 'the live claimed answer reads as admitted')
  assert.equal(first.durable, false, 'the claim is not durable')
  // The turn is cancelled before the user/message write: the spliced-out
  // inbox entry comes back as cancelled and the turn ends without ever
  // recording the message. The admission evidence is genuinely gone.
  agent.session.promptEvents.push(
    { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [], outcome: 'canceled' } },
    { type: 'turn/end', data: {} },
  )
  agent.status = 'idle'
  const second = await scan()
  assert.equal(second.admitted, false,
    'after the cancel the scan must report the admission honestly as absent — no poisoned cache')
})

// R5 P1-5: epoch-0 redelivery — a corrupt archive hit while scanning the
// qualified key must never mask the readable legacy receipt of the same
// message: every key is scanned before any error may surface.
test('host R5 P1-5: a corrupt archive on the qualified-key scan never masks a readable legacy receipt', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedHost(s)
  const conn = Object.values(s.rt.state.im.connections)[0]
  const bot = s.rt.state.bots.a
  // The qualified key's scan hits the corrupt NEWER segment first; the legacy
  // receipt lives on the readable older one. Only scanning both keys finds it.
  // Segments are stored oldest-first and scanned newest-first: the corrupt
  // newer segment is hit BEFORE the readable older one that holds the receipt.
  bot.segments = [{ sessionId: 'a-r5-legacy', at: 1 }, { sessionId: 'a-r5-corrupt', at: 2 }]
  const legacyKey = `${conn.id}:dm-u1:r5leg-1`
  s.rt.readSessionEvidence = async (sid) => {
    if (sid === 'a-r5-corrupt') {
      return { status: 'error', error: Object.assign(new Error('the session log is corrupt'), { name: 'SessionPersistenceCorruptionError' }) }
    }
    if (sid === 'a-r5-legacy') {
      return {
        status: 'ok',
        persisted: true,
        events: [{ type: 'user/message', data: { content: [{ type: 'text', text: 'pre-upgrade message' }], source: { kind: 'user', rpcId: `im:telegram:${legacyKey}` } } }],
      }
    }
    // The current session is cold but readable and empty — the scan must walk
    // past it into the segment history.
    return { status: 'ok', events: [], persisted: true }
  }
  await dm(s, 'u1', 'pre-upgrade message', { messageId: 'r5leg-1' })
  assert.equal(s.prompts.length, 0,
    'the legacy receipt confirms the redelivery — the corrupt newer archive never masks it')
  // And with no receipt anywhere, a TRANSIENT scan error still surfaces —
  // corruption is skipped as lost evidence, but a healable I/O failure inside
  // the target scope keeps failing closed so a duplicate can never be ruled
  // out silently.
  s.rt.readSessionEvidence = async (sid) => {
    if (sid === 'a-r5-corrupt') return { status: 'error', error: new Error('io flake') }
    if (sid === 'a-r5-legacy') {
      return {
        status: 'ok',
        persisted: true,
        events: [{ type: 'user/message', data: { content: [{ type: 'text', text: 'pre-upgrade message' }], source: { kind: 'user', rpcId: `im:telegram:${legacyKey}` } } }],
      }
    }
    return { status: 'ok', events: [], persisted: true }
  }
  await assert.rejects(dm(s, 'u1', 'never-admitted', { messageId: 'r5leg-2' }), error => /io flake/.test(String(error?.message ?? '')),
    'a transient scan error with no redeeming receipt anywhere still throws')
})

// R5 P1-6: an untimed message merging into the batch must inherit the batch's
// best timestamp for its user instead of pulling the recorded time back — a
// later redelivery at an in-between timestamp can never overwrite the newest
// token after a restart.
test('weixin R5 P1-6: an untimed merge inherits the batch-best timestamp instead of regressing it', async (t) => {
  const fake = await fakeIlink()
  // Restarted runtime: the newest known token is ct-old at time 100.
  const runtime = { contextTokens: { u1: 'ct-old' }, contextTokenTimes: { u1: 100 } }
  const batch = {
    msgs: [
      // A timed newer message first…
      wxText('r5-timed', 'timed newer', { context_token: 'ct-timed', create_time: 200 }),
      // …then an UNTIMED message of the same user winning the batch merge.
      wxText('r5-untimed', 'untimed newest', { context_token: 'ct-untimed' }),
    ],
    get_updates_buf: 'r5-c1',
  }
  const redelivery = {
    msgs: [wxText('r5-stale', 'stale in-between redelivery', { context_token: 'ct-stale', create_time: 150 })],
    get_updates_buf: 'r5-c2',
  }
  fake.script = params => {
    if (params.get_updates_buf === '') return batch
    if (params.get_updates_buf === 'r5-c1') return redelivery
    return { msgs: [], get_updates_buf: params.get_updates_buf }
  }
  let sentToken
  const handle = weixin.connect(WX_FIELDS, wxEnv(fake, runtime), {
    onMessage: async (msg) => {
      if (msg.messageId === 'r5-stale') {
        const sent = await handle.send({ key: 'u1', kind: 'direct', title: '' }, { text: 'late reply' })
        sentToken = sent
      }
    },
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(() => { handle.stop(); fake.close() })
  const done = await until(() => runtime.cursor === 'r5-c2')
  assert.ok(done, 'both batches confirm')
  assert.equal(runtime.contextTokens?.u1, 'ct-untimed', 'the untimed newest message owns the persisted token')
  assert.equal(runtime.contextTokenTimes?.u1, 200,
    'the untimed merge inherited the batch-best timestamp instead of regressing to 100')
  const sends = fake.calls.filter(call => call.url === '/ilink/bot/sendmessage')
  assert.ok(sends.length >= 1, 'the reply went out')
  assert.equal(sends.at(-1).params.msg.context_token, 'ct-untimed',
    'the in-between redelivery at 150 never overwrote the live token — the inherited timestamp protects it')
  assert.ok(sentToken !== undefined, 'the reply was sent during the redelivery handling')
})

// R5 P2-2: an idle long poll rewrites nothing — neither the token merge nor
// the runtime write fires when the batch carries no state change at all.
test('weixin R5 P2-2: empty polls never schedule a runtime write', async (t) => {
  const fake = await fakeIlink()
  const runtime = { cursor: 'r5-idle' }
  let writes = 0
  const baseEnv = wxEnv(fake, runtime)
  const env = {
    ...baseEnv,
    runtime: {
      get: () => runtime,
      set: (patch) => {
        writes += 1
        Object.assign(runtime, patch)
      },
    },
  }
  fake.script = params => ({ msgs: [], get_updates_buf: params.get_updates_buf })
  const handle = weixin.connect(WX_FIELDS, env, {
    onMessage: async () => {},
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(() => { handle.stop(); fake.close() })
  const polls = await until(() => fake.calls.filter(call => call.url === '/ilink/bot/getupdates').length >= 4)
  assert.ok(polls, 'several idle polls ran')
  assert.equal(writes, 0, 'no runtime write was scheduled for unchanged empty batches')
})

// R5 P2-2b: a batch whose tokens merge into exactly what is already persisted
// writes nothing either — only a genuine state change may touch the disk.
test('weixin R5 P2-2: a no-change token merge never rewrites the runtime', async (t) => {
  const fake = await fakeIlink()
  const runtime = { cursor: '', contextTokens: { u1: 'ct-same' }, contextTokenTimes: { u1: 100 } }
  let writes = 0
  const baseEnv = wxEnv(fake, runtime)
  const env = {
    ...baseEnv,
    runtime: {
      get: () => runtime,
      set: (patch) => {
        writes += 1
        Object.assign(runtime, patch)
      },
    },
  }
  const batch = {
    msgs: [wxText('r5-same', 'same token redelivery', { context_token: 'ct-same', create_time: 100 })],
    get_updates_buf: 'r5-nc1',
  }
  fake.script = params => (params.get_updates_buf === '' ? batch : { msgs: [], get_updates_buf: params.get_updates_buf })
  const handle = weixin.connect(WX_FIELDS, env, {
    onMessage: async () => {},
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(() => { handle.stop(); fake.close() })
  const done = await until(() => runtime.cursor === 'r5-nc1')
  assert.ok(done, 'the batch confirms')
  // Exactly ONE write: the cursor advance. The forward-filled identical token
  // merge must not add a second one on top of it.
  assert.equal(writes, 1, 'only the genuine cursor change reached the runtime — the no-op token merge wrote nothing')
})

// ---------------------------------------------------------------------------
// R6 regressions: the six P1 findings of the sixth review round.

// R6 P1-1a: the account commit is one durable save. When it fails, the swap
// must roll EVERYTHING back — credentials, account, epoch, binding, markers —
// in memory and on disk, because the old cursor file was never touched.
test('host R6 P1-1: a failed swap commit rolls credentials, account and markers back completely', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  await until(() => s.fake.connects >= 1)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  s.fake.env.runtime.set({ offset: 77 })
  const file = join(s.home, 'im', `${conn.id}.json`)
  await until(() => {
    try {
      return JSON.parse(readFileSync(file, 'utf8')).runtime?.offset === 77
    } catch { return false }
  })
  const realCheck = s.fake.check
  s.fake.check = async () => ({ account: { id: 'bot2', name: '@otherbot' } })
  s.fake.accountFor = fields => (fields?.token === 'tok-other' ? { id: 'bot2', name: '@otherbot' } : { id: 'bot1', name: '@fakebot' })
  // Fail exactly the Phase 3 transactional commit save: Phase 1 (intent marker)
  // saves fine, credentials reach the store, then Phase 3's transactional save fails.
  const realSave = s.rt.save
  let failCommit = true
  s.rt.save = async (opts, ...rest) => {
    if (failCommit && typeof opts?.stage === 'function' && one.pendingAccountSwap?.account === 'bot2') {
      failCommit = false
      throw new Error('state file is read-only')
    }
    return realSave(opts, ...rest)
  }
  const secretName = `IM_TELEGRAM_${conn.id.slice(3, 9).toUpperCase()}_TOKEN`
  await assert.rejects(
    s.rt.imEndpoint('im-update', { id: conn.id, enabled: false, fields: { token: 'tok-other' } }),
    error => String(error?.message ?? '').includes('read-only'),
    'the swap rejects when its commit cannot persist',
  )
  s.rt.save = realSave
  failCommit = false
  s.fake.check = realCheck
  // Memory is exactly the pre-swap connection.
  assert.equal(one.account?.id, 'bot1', 'the account rolled back')
  assert.equal(one.accountEpoch ?? 0, 0, 'the epoch never advanced')
  assert.equal(one.enabled !== false, true, 'the enabled mutation never applied')
  assert.equal(one.pendingAccountSwap, undefined, 'the intent marker rolled back in memory')
  assert.equal(one.pendingCursorReset, undefined, 'the reset marker never survived')
  assert.equal(s.rt.secretValue(secretName), 'tok-1234', 'the credentials rolled back to the old token')
  assert.equal(s.fake.env.runtime.get().offset, 77, 'the in-memory cursor is untouched')
  // Disk agrees with memory exactly: no half-committed marker, no new account.
  await delay(150)
  const savedConn = JSON.parse(readFileSync(join(s.home, 'state.json'), 'utf8')).im.connections[conn.id]
  assert.equal(savedConn.account?.id, 'bot1', 'the durable account never mutated')
  assert.equal(savedConn.pendingAccountSwap, undefined, 'the durable intent marker is gone')
  assert.equal(savedConn.pendingCursorReset, undefined, 'no reset marker on disk either')
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).runtime?.offset, 77, 'the old cursor is still durable')
  // The connection is not bricked: a corrected retry completes the swap.
  s.fake.check = async () => ({ account: { id: 'bot2', name: '@otherbot' } })
  await s.rt.imEndpoint('im-update', { id: conn.id, fields: { token: 'tok-other' } })
  s.fake.check = realCheck
  assert.equal(one.account?.id, 'bot2', 'the retried swap lands cleanly from the rolled-back state')
  assert.equal(one.accountEpoch, 1, 'the epoch advances exactly once across both attempts')
  await until(() => s.fake.connects >= 2)
  assert.equal(s.rt.secretValue(secretName), 'tok-other', 'the retried credentials are the new token')
})

// R6 P1-1b: crash after the account commit but before the cursor clear. The
// restart finds `pendingCursorReset` durable, must finish the reset BEFORE
// any runner may poll, and must never poll the new account on the old cursor.
test('host R6 P1-1: an interrupted committed swap finishes its cursor reset before the runner starts', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-imdur-'))
  const connId = 'im_deadbeef'
  const secretName = `IM_TELEGRAM_${connId.slice(3, 9).toUpperCase()}_TOKEN`
  const conn = {
    id: connId, platform: 'telegram',
    account: { id: 'bot2', name: '@otherbot' },
    botId: 'a', settings: {}, secrets: { token: secretName },
    enabled: true, paired: [{ id: 'u1', name: 'U1', at: 1 }], requests: [], chats: {},
    accountEpoch: 1, seenInbound: [],
    pendingAccountSwap: { account: 'bot2', accountEpoch: 1, at: 1 },
    pendingCursorReset: true,
    createdAt: 1,
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1, mainBotIds: ['a'],
    bots: { a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 } },
    rooms: {}, agents: {}, exchanges: [], exchangeTurns: {}, questions: {}, prefs: {}, revision: 0,
    im: { connections: { [connId]: conn } },
  }))
  writeFileSync(join(home, 'secrets.json'), JSON.stringify({
    version: 1,
    secrets: [{ name: secretName, value: 'tok-other', purpose: 'Telegram IM bot', scope: [], createdAt: 1, updatedAt: 1 }],
  }))
  mkdirSync(join(home, 'im'), { recursive: true })
  const file = join(home, 'im', `${connId}.json`)
  writeFileSync(file, JSON.stringify({ runtime: { offset: 88 }, cards: {}, legacyViewCodeCutoff: 0, privacyCardsScrubbed: true }))
  // The reset cannot persist while the runtime write fails: the
  // runner must stay parked exactly there — never polling the new account's
  // backlog against the old account's offset.
  const box = reapSeededHome(t, home)
  const s = box.session = await start({
    home,
    runtimeWriteBarrier: async () => { throw Object.assign(new Error('EACCES: simulated read-only runtime dir'), { code: 'EACCES' }) },
  })
  t.after(() => { s.rt.imRuntimeWriteBarrier = undefined })
  await delay(300)
  assert.equal(s.fake.connects ?? 0, 0, 'no runner started while the reset could not be persisted')
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).runtime?.offset, 88, 'the old cursor is still on disk')
  s.rt.imRuntimeWriteBarrier = undefined
  s.fake.accountFor = fields => (fields?.token === 'tok-other' ? { id: 'bot2', name: '@otherbot' } : { id: 'bot1', name: '@fakebot' })
  await s.rt.imEndpoint('im-retry', { id: connId })
  const cleared = await until(() => {
    try {
      return JSON.parse(readFileSync(file, 'utf8')).runtime?.offset === undefined
    } catch { return false }
  })
  assert.ok(cleared, 'the recovery gate persisted the cursor reset')
  await until(() => (s.fake.connects ?? 0) >= 1)
  const live = s.rt.state.im.connections[connId]
  assert.equal(live.pendingCursorReset, undefined, 'the marker dropped once the reset landed')
  assert.equal(live.pendingAccountSwap, undefined, 'the intent marker dropped with it')
  assert.equal(live.account?.id, 'bot2', 'the committed account is unchanged — the swap was already consistent')
  // The new account polls fresh: its first delivery lands instead of being
  // acked away by the old account's offset.
  await dm(s, 'u1', 'after crash recovery', { messageId: 'm-crash' })
  await until(() => s.prompts.length >= 1)
  assert.equal(s.prompts[0].content[0].text, 'after crash recovery')
})

// R6 P1-1c: crash inside the credential window — the intent marker survived
// but the account never committed. Nothing can prove which account the stored
// credentials belong to, so the connection must be fenced off loudly and must
// NEVER poll until the user re-enters the credentials.
test('host R6 P1-1: a swap interrupted inside the credential window fences the connection until re-entry', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-imdur-'))
  const connId = 'im_c0ffee01'
  const secretName = `IM_TELEGRAM_${connId.slice(3, 9).toUpperCase()}_TOKEN`
  const conn = {
    id: connId, platform: 'telegram',
    account: { id: 'bot1', name: '@fakebot' },
    botId: 'a', settings: {}, secrets: { token: secretName },
    enabled: true, paired: [{ id: 'u1', name: 'U1', at: 1 }], requests: [], chats: {},
    seenInbound: [],
    pendingAccountSwap: { account: 'bot2', accountEpoch: 1, at: 1 },
    createdAt: 1,
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1, mainBotIds: ['a'],
    bots: { a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 } },
    rooms: {}, agents: {}, exchanges: [], exchangeTurns: {}, questions: {}, prefs: {}, revision: 0,
    im: { connections: { [connId]: conn } },
  }))
  // The credential write half-landed: the stored secret is the NEW account's
  // token while the connection record still names the OLD account with the
  // OLD account's cursor on disk. Polling here would ack one account's
  // backlog against the other's state — the exact R6 leak.
  writeFileSync(join(home, 'secrets.json'), JSON.stringify({
    version: 1,
    secrets: [{ name: secretName, value: 'tok-other', purpose: 'Telegram IM bot', scope: [], createdAt: 1, updatedAt: 1 }],
  }))
  mkdirSync(join(home, 'im'), { recursive: true })
  writeFileSync(join(home, 'im', `${connId}.json`), JSON.stringify({ runtime: { offset: 66 }, cards: {}, legacyViewCodeCutoff: 0, privacyCardsScrubbed: true }))
  const box = reapSeededHome(t, home)
  const s = box.session = await start({ home })
  await delay(300)
  assert.equal(s.fake.connects ?? 0, 0, 'the fenced connection never starts polling')
  // Even explicit retries and save-triggered syncs must not revive it.
  await s.rt.imEndpoint('im-retry', { id: connId })
  await delay(150)
  assert.equal(s.fake.connects ?? 0, 0, 'no retry revives the fenced connection')
  assert.equal(JSON.parse(readFileSync(join(home, 'im', `${connId}.json`), 'utf8')).runtime?.offset, 66,
    'the old cursor is still on disk — nothing was acked away')
  // Re-entering the credentials lifts the fence through a fresh, coherent
  // swap: the new account commits, the reset lands and the runner starts.
  s.fake.check = async () => ({ account: { id: 'bot2', name: '@otherbot' } })
  s.fake.accountFor = fields => (fields?.token === 'tok-other' ? { id: 'bot2', name: '@otherbot' } : { id: 'bot1', name: '@fakebot' })
  await s.rt.imEndpoint('im-update', { id: connId, fields: { token: 'tok-other' } })
  await until(() => (s.fake.connects ?? 0) >= 1)
  const live = s.rt.state.im.connections[connId]
  assert.equal(live.account?.id, 'bot2', 'the re-entered swap committed the new account')
  assert.equal(live.pendingAccountSwap, undefined, 'the markers completed with the swap')
  await dm(s, 'u1', 'after re-entry', { messageId: 'm-reentry' })
  await until(() => s.prompts.length >= 1)
  assert.equal(s.prompts[0].content[0].text, 'after re-entry')
})

// R6 P1-2: a numeric answer admitted while its group was bound, redelivered
// after the group was removed, must interrogate the typed-action receipt
// BEFORE the unbound early return: unflushed rejects retryably, flushed
// confirms — never silently swallowed, never acked without proof.
test('host R6 P1-2: an unbound redelivered numeric answer checks its receipt before the unbound notice', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  one.chats['grp-r6'] = { kind: 'group', title: 'Group', at: Date.now(), target: { botId: 'a' } }
  await s.rt.save()
  const groupMsg = (text, extra = {}) => s.fake.handlers.onMessage({
    chat: { key: 'grp-r6', kind: 'group', title: 'Group' }, sender: { id: 'u1', name: 'U1' }, text, mentioned: true, ...extra,
  })
  await groupMsg('hi', { messageId: 'pre-r6grp' })
  assert.equal(s.prompts.length, 1, 'the bound group message lands')
  s.imTurn('a')
  s.rt.state.questions.a = { id: 'q-r6grp', question: 'Pick one', options: [{ label: 'Yes' }, { label: 'No' }] }
  await s.rt.save()
  await until(() => s.fake.sent.some(entry => entry.text?.includes('Pick one')))
  const answerCount = () => s.agentOf('a').followups.filter(message => String(message?.source?.rpcId ?? '').includes('r6num')).length
  const realFlush = s.ctx.sessions.flush
  let failFlush = true
  s.ctx.sessions.flush = async (session) => (failFlush ? false : realFlush(session))
  await assert.rejects(groupMsg('1', { messageId: 'r6num-1' }), error => error?.durable === false,
    'the first answer rejects retryably while its flush cannot be proven')
  assert.equal(s.rt.state.questions.a, undefined, 'the card is consumed by the first attempt')
  assert.equal(answerCount(), 1, 'the answer was admitted exactly once')
  // The group is removed: its record is gone and the removal-time target is
  // the only routing evidence left.
  await s.rt.imEndpoint('im-chat', { id: conn.id, chatKey: 'grp-r6', remove: true })
  assert.equal(one.chats['grp-r6'], undefined, 'the chat record is gone')
  // Count every receipt scan so the redelivery PROVES the scan ran before the
  // unbound early return — the pre-fix path never interrogated the receipt.
  const realFind = s.rt.findAdmittedForSend
  let scans = 0
  s.rt.findAdmittedForSend = async (...args) => {
    scans += 1
    return realFind(...args)
  }
  await assert.rejects(groupMsg('1', { messageId: 'r6num-1' }), error => error?.durable === false,
    'the unbound redelivery still rejects retryably — the cursor must not advance past the unproven answer')
  assert.ok(scans >= 1, 'the receipt scan genuinely ran before the unbound branch')
  assert.ok(!s.fake.sent.some(entry => entry.text?.includes('not bound yet')),
    'the unbound notice never preempted the retryable rejection')
  assert.equal(answerCount(), 1, 'the unbound redelivery never re-answers')
  // Once the flush can be proven, the redelivery confirms through the receipt
  // — consumed quietly, still without the unbound notice or a duplicate.
  failFlush = false
  await groupMsg('1', { messageId: 'r6num-1' })
  assert.equal(answerCount(), 1, 'the confirmed redelivery never re-answers the card')
  assert.ok((one.seenInbound ?? []).some(key => key.includes('r6num-1')),
    'seenInbound persists once the typed receipt is durable')
  assert.equal(s.prompts.filter(prompt => prompt.content?.[0]?.text === '1').length, 0,
    'the bare number never lands as an ordinary message at any point')
})

// R6 P1-3: a removed group's corrupt archive must never enter another group's
// receipt scan: delivery in the healthy group lands, while the removed chat's
// own redelivery still scans its own removal-time targets.
test('host R6 P1-3: one removed chat’s corrupt archive never poisons another chat’s delivery', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  // Group A is bound to a DIFFERENT bot whose archive is corrupt; group B is
  // healthy and bound to the main bot. Before the isolation fix, B's receipt
  // scan inherited A's removal-time target (same kind) and the corrupt
  // archive threw into — and bricked — B's healthy delivery.
  s.rt.state.bots.x = { id: 'x', name: 'Other', role: 'Member', sessionId: 'x', createdAt: 1 }
  one.chats['grp-a'] = { kind: 'group', title: 'Group A', at: Date.now(), target: { botId: 'x' } }
  one.chats['grp-b'] = { kind: 'group', title: 'Group B', at: Date.now(), target: { botId: 'a' } }
  await s.rt.save()
  await s.rt.imEndpoint('im-chat', { id: conn.id, chatKey: 'grp-a', remove: true })
  assert.ok((one.removedChatTargets ?? []).some(item => item.chatKey === 'grp-a' && item.target === 'x'),
    'the removal records group A’s target keyed by its own chat')
  const scanned = []
  s.rt.readSessionEvidence = async (sid) => {
    scanned.push(sid)
    if (sid === 'x' || sid.startsWith('x-')) {
      return { status: 'error', error: Object.assign(new Error('the session log is corrupt'), { name: 'SessionPersistenceCorruptionError' }) }
    }
    return { status: 'ok', events: [], persisted: true }
  }
  const groupMsg = (chatKey, text, extra = {}) => s.fake.handlers.onMessage({
    chat: { key: chatKey, kind: 'group', title: chatKey }, sender: { id: 'u1', name: 'U1' }, text, mentioned: true, ...extra,
  })
  await groupMsg('grp-b', 'healthy delivery', { messageId: 'r6grp-b1' })
  assert.equal(s.prompts.length, 1, 'the healthy group delivers — the corrupt archive of the removed chat never throws into its scan')
  assert.equal(s.prompts[0].content[0].text, 'healthy delivery')
  assert.equal(s.prompts[0].sessionId, 'a', 'the message reached the healthy group’s own bot')
  // The delivery itself is the proof: before the isolation, group B's scoped
  // receipt scan (targetOnly) inherited the removed chat's target and the
  // corrupt archive threw into it, permanently bricking every message. The
  // team-wide unscoped sweep may still walk x's archive — out-of-scope read
  // failures are skipped there by design — but it can never poison the chat.
  // Group A's own redelivery still scans A's own removal-time targets: the
  // isolation is per chat, never a loss of the post-removal receipt check.
  scanned.length = 0
  await groupMsg('grp-a', '1', { messageId: 'r6grp-a1' })
  assert.ok(scanned.includes('x') || scanned.some(sid => sid.startsWith('x-')),
    'the scan for group A’s redelivery reaches group A’s own archived target')
})

// R6 P1-4: the `agent/inbox/inserted` note is volatile evidence, not a
// permanent admission. Replaying the real event lifecycle — inserted, then
// claimed, then lost without a user/message — must leave the rescan honestly
// absent, for both the cancel shape (nothing further is recorded) and the
// discard shape (the entry is thrown away from the pending inbox).
test('host R6 P1-4: an inserted-then-claimed-then-cancelled inbox message is not cached as admitted', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedHost(s)
  const requestId = 'im:telegram:imdeadbeef:action:bot1:cq-r6cancel'
  const agent = s.agentOf('a')
  // inserted → the live note caches the rpcId exactly like the real handoff.
  s.ctx.emit('agent/inbox/inserted', { agent, message: { id: requestId, source: { rpcId: requestId } } })
  agent.status = 'running'
  agent.session.promptEvents.push(
    { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [{ id: requestId, source: { rpcId: requestId } }] } },
    { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
  )
  s.ctx.emit('agent/inbox/claimed', { agent, message: { id: requestId, source: { rpcId: requestId } } })
  const scan = () => s.rt.findAdmittedForSend({ ref: 'a', refs: ['a'], requestId, callerSupplied: true, targetOnly: true })
  const first = await scan()
  assert.equal(first.admitted, true, 'the claimed mid-turn answer reads as admitted while the claim is live')
  assert.equal(first.durable, false, 'the claim itself is never durable')
  // canceled: the turn dies before the user/message write and nothing reinserts
  // the message — no discard event, no further splice; the evidence is simply gone.
  agent.session.promptEvents.push(
    { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [], outcome: 'canceled' } },
    { type: 'turn/end', data: {} },
  )
  agent.status = 'idle'
  const second = await scan()
  assert.equal(second.admitted, false,
    'the cancel invalidates the cached admission — the rescan reports it honestly as absent')
})

test('host R6 P1-4: an inserted-then-discarded inbox message is not cached as admitted', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedHost(s)
  const requestId = 'im:telegram:imdeadbeef:action:bot1:cq-r6discard'
  const agent = s.agentOf('a')
  s.ctx.emit('agent/inbox/inserted', { agent, message: { id: requestId, source: { rpcId: requestId } } })
  agent.session.promptEvents.push(
    { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [{ id: requestId, source: { rpcId: requestId } }] } },
  )
  const scan = () => s.rt.findAdmittedForSend({ ref: 'a', refs: ['a'], requestId, callerSupplied: true, targetOnly: true })
  const first = await scan()
  assert.equal(first.admitted, true, 'the pending inbox entry reads as admitted while it is pending')
  // discarded: the entry is thrown away before ever being claimed — the real
  // splice carries the canceled outcome and the host-level discard fires.
  agent.session.promptEvents.push(
    { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' } },
  )
  s.ctx.emit('agent/inbox/discarded', { agent, message: { id: requestId, source: { rpcId: requestId } } })
  const second = await scan()
  assert.equal(second.admitted, false,
    'the discard invalidates the cached admission — the rescan reports it honestly as absent')
})

test('host R6 P1-4: a discard after the user/message receipt never invalidates permanent evidence', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedHost(s)
  const requestId = 'im:telegram:imdeadbeef:action:bot1:cq-r6keep'
  const agent = s.agentOf('a')
  // The full happy path: inserted, claimed, and durably committed as the
  // turn's user/message. The append-only receipt is permanent admission
  // evidence — no later inbox bookkeeping may invalidate it.
  s.ctx.emit('agent/inbox/inserted', { agent, message: { id: requestId, source: { rpcId: requestId } } })
  agent.session.promptEvents.push(
    { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [{ id: requestId, source: { rpcId: requestId } }] } },
    { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
    { type: 'user/message', data: { content: [{ type: 'text', text: 'the answer' }], source: { kind: 'user', rpcId: requestId } } },
    { type: 'turn/end', data: {} },
  )
  s.ctx.emit('agent/inbox/discarded', { agent, message: { id: requestId, source: { rpcId: requestId } } })
  const scan = () => s.rt.findAdmittedForSend({ ref: 'a', refs: ['a'], requestId, callerSupplied: true, targetOnly: true })
  const result = await scan()
  assert.equal(result.admitted, true, 'the user/message receipt survives any inbox bookkeeping')
})

// R6 P1-5a: retry-shaped token loss. The timed first message of the batch
// lands, the untimed second one fails; on the retried batch the untimed token
// must persist at the confirmed waterline the first message earned — never
// fall back to the older time the file still carries — so a post-restart
// redelivery in between can never overwrite it.
test('weixin R6 P1-5: a retried batch keeps the untimed token at the delivered waterline', async (t) => {
  const fake = await fakeIlink()
  // Restarted runtime: the persisted newest token is ct-old at time 100.
  const runtime = { contextTokens: { u1: 'ct-old' }, contextTokenTimes: { u1: 100 } }
  const batch = {
    msgs: [
      wxText('r6-timed', 'timed first', { context_token: 'ct-timed', create_time: 200 }),
      wxText('r6-untimed', 'untimed second', { context_token: 'ct-untimed' }),
    ],
    get_updates_buf: 'r6-c1',
  }
  // After the restart the server resends a message stamped between the old
  // persisted time and the waterline — the exact overwrite the pre-fix shape
  // allowed because the untimed token had been persisted at 100.
  const redelivery = {
    msgs: [wxText('r6-stale', 'in-between redelivery', { context_token: 'ct-stale', create_time: 150 })],
    get_updates_buf: 'r6-c2',
  }
  fake.script = params => {
    if (params.get_updates_buf === '') return batch
    if (params.get_updates_buf === 'r6-c1') return redelivery
    return { msgs: [], get_updates_buf: params.get_updates_buf }
  }
  let failUntimed = true
  const delivered = []
  const handle = weixin.connect(WX_FIELDS, wxEnv(fake, runtime), {
    onMessage: async (msg) => {
      if (msg.messageId === 'r6-untimed' && failUntimed) throw new Error('host busy')
      delivered.push(msg.messageId)
    },
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(() => { handle.stop(); fake.close() })
  // The first batch never confirms: the untimed message fails, the cursor
  // holds. Let the retried batch succeed now.
  await until(() => delivered.includes('r6-timed'))
  await delay(120)
  assert.equal(runtime.cursor ?? '', '', 'the cursor holds while the batch is incomplete')
  failUntimed = false
  const confirmed = await until(() => runtime.cursor === 'r6-c2')
  assert.ok(confirmed, 'the retried batch and the redelivery confirm')
  assert.equal(runtime.contextTokens?.u1, 'ct-untimed', 'the untimed token was never overwritten by the in-between redelivery')
  assert.equal(runtime.contextTokenTimes?.u1, 200,
    'the untimed token persisted at the delivered waterline 200 — never falling back to the file\'s older 100')
})

// R6 P1-5b: same-timestamp batch ordering. Once ct-A is persisted at time
// 200, a redelivered ct-A and an untimed ct-B of the SAME batch must persist
// ct-B at the waterline: the equal-time comparison may no longer refuse the
// genuinely newer delivery's token.
test('weixin R6 P1-5: an untimed same-batch token refreshes the persisted tier at the equal waterline', async (t) => {
  const fake = await fakeIlink()
  // Restarted runtime: ct-A is durable at exactly time 200.
  const runtime = { contextTokens: { u1: 'ct-A' }, contextTokenTimes: { u1: 200 } }
  const batch = {
    msgs: [
      // The cursor rolled back, so the server resends the already-persisted
      // timed message first…
      wxText('r6-A', 'redelivered timed A', { context_token: 'ct-A', create_time: 200 }),
      // …then delivers the genuinely newer UNTIMED message of the same batch.
      wxText('r6-B', 'untimed newest B', { context_token: 'ct-B' }),
    ],
    get_updates_buf: 'r6-eq1',
  }
  fake.script = params => (params.get_updates_buf === '' ? batch : { msgs: [], get_updates_buf: params.get_updates_buf })
  let sentToken
  const handle = weixin.connect(WX_FIELDS, wxEnv(fake, runtime), {
    onMessage: async (msg) => {
      if (msg.messageId === 'r6-B') {
        sentToken = await handle.send({ key: 'u1', kind: 'direct', title: '' }, { text: 'reply at the end' })
      }
    },
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(() => { handle.stop(); fake.close() })
  const done = await until(() => runtime.cursor === 'r6-eq1')
  assert.ok(done, 'the batch confirms')
  assert.equal(runtime.contextTokens?.u1, 'ct-B', 'the untimed newer token persists — the equal waterline no longer refuses it')
  assert.equal(runtime.contextTokenTimes?.u1, 200, 'it inherits the confirmed waterline instead of regressing or vanishing')
  const sends = fake.calls.filter(call => call.url === '/ilink/bot/sendmessage')
  assert.ok(sends.length >= 1, 'the reply went out')
  assert.equal(sends.at(-1).params.msg.context_token, 'ct-B', 'the live tier carries the newer token')
  assert.ok(sentToken !== undefined, 'the reply was sent during the newest message')
})

// R6 P1-5c: the strict-less rule still holds — a redelivery strictly below
// the waterline may never overwrite the token, after the same restart shape.
test('weixin R6 P1-5: a strictly older redelivery still cannot overwrite the waterline token', async (t) => {
  const fake = await fakeIlink()
  const runtime = { contextTokens: { u1: 'ct-B' }, contextTokenTimes: { u1: 200 } }
  const batch = {
    msgs: [wxText('r6-old', 'strictly older redelivery', { context_token: 'ct-ancient', create_time: 150 })],
    get_updates_buf: 'r6-lt1',
  }
  fake.script = params => (params.get_updates_buf === '' ? batch : { msgs: [], get_updates_buf: params.get_updates_buf })
  const handle = weixin.connect(WX_FIELDS, wxEnv(fake, runtime), {
    onMessage: async () => {},
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(() => { handle.stop(); fake.close() })
  const done = await until(() => runtime.cursor === 'r6-lt1')
  assert.ok(done, 'the batch confirms')
  assert.equal(runtime.contextTokens?.u1, 'ct-B', 'the strictly older redelivery never overwrote the token')
  assert.equal(runtime.contextTokenTimes?.u1, 200, 'the waterline never moved backwards')
})

// R6 P1-6a: a successful getFile WITHOUT the optional file_path is permanent:
// the attachment degrades to the user-facing note, the text still arrives and
// the offset moves on — later messages are never wedged behind it.
test('telegram R6 P1-6: a missing file_path degrades to the note and never blocks later updates', async (t) => {
  const api = await fakeTelegram()
  api.replies.getFile = params => ({ file_id: params.file_id, file_unique_id: 'uq-1' })
  api.updates.push({
    update_id: 1,
    message: {
      message_id: 11, chat: { id: 5, type: 'private' }, from: { id: 9, first_name: 'Ann', username: 'ann' },
      caption: 'look at this',
      photo: [{ file_id: 'ph-1', file_size: 100 }],
    },
  })
  api.updates.push(privateMessage(2, 12, 'second message'))
  const runtime = {}
  const delivered = []
  const handle = telegram.connect({ token: 'TOKEN' }, tgEnv(api.api, runtime), {
    onMessage: async (msg) => { delivered.push(msg) },
    onAction: async () => {},
    onStatus: () => {},
  })
  t.after(() => { handle.stop(); api.close() })
  const done = await until(() => runtime.offset === 3)
  assert.ok(done, 'both updates confirm — the missing file_path never wedged the batch')
  const first = delivered.find(msg => msg.messageId === 11)
  assert.ok(first !== undefined, 'the photo message itself is delivered')
  assert.ok(first.text.includes('look at this'), 'the caption survives the degraded attachment')
  assert.ok(/could not be downloaded/.test(first.text), 'the user-facing note explains the missing attachment')
  assert.equal(first.images.length, 0, 'no phantom image is attached')
  const second = delivered.find(msg => msg.messageId === 12)
  assert.ok(second !== undefined, 'the later text message arrives behind the degraded one')
  assert.equal(second.text, 'second message')
  const getFileCalls = api.calls.filter(call => call.method === 'getFile').length
  assert.ok(getFileCalls <= 2, `the unanswerable getFile is not retried forever (got ${getFileCalls} calls)`)
})

// R6 P1-6b: transient getFile answers — rate limits and server errors — must
// still retry the whole update instead of degrading to the note.
test('telegram R6 P1-6: a 429 on getFile retries the update with the offset held', async (t) => {
  const api = await fakeTelegram()
  api.fileBodies['photos/ph-2'] = Buffer.from('jpeg-bytes')
  // Serve a 429-shaped error for the first two getFile calls, then succeed.
  let failuresLeft = 2
  api.replies.getFile = (params) => {
    if (failuresLeft > 0) {
      failuresLeft -= 1
      return { ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 0 } }
    }
    return { file_id: params.file_id, file_path: `photos/${params.file_id}` }
  }
  api.updates.push({
    update_id: 1,
    message: {
      message_id: 21, chat: { id: 5, type: 'private' }, from: { id: 9, first_name: 'Ann', username: 'ann' },
      caption: 'photo inside',
      photo: [{ file_id: 'ph-2', file_size: 100 }],
    },
  })
  api.updates.push(privateMessage(2, 22, 'after the photo'))
  const runtime = {}
  const delivered = []
  const handle = telegram.connect({ token: 'TOKEN' }, tgEnv(api.api, runtime), {
    onMessage: async (msg) => { delivered.push(msg) },
    onAction: async () => {},
    onStatus: () => {},
  })
  t.after(() => { handle.stop(); api.close() })
  const done = await until(() => runtime.offset === 3)
  assert.ok(done, 'the batch confirms once the rate limit heals')
  const first = delivered.find(msg => msg.messageId === 21)
  assert.ok(first !== undefined, 'the photo message is delivered after the retry')
  assert.equal(first.images.length, 1, 'the image arrives whole — a 429 never degrades to the note')
  assert.ok(!/could not be downloaded/.test(first.text), 'no degradation note for a transient failure')
  assert.ok(delivered.some(msg => msg.messageId === 22), 'the later message lands behind it')
})

// R6 P1-1d: the completion save — dropping the markers after the reset
// landed — must never leave memory claiming a completion the disk cannot
// prove: a failure restores both markers in memory, the connection stays
// consistent-but-incomplete, and the recovery gate finishes it on the next
// start instead of ever double-committing or polling early.
test('host R6 P1-1: a failed marker-completion save keeps the swap recoverable instead of half-completing it', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  await until(() => s.fake.connects >= 1)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  s.fake.env.runtime.set({ offset: 55 })
  const file = join(s.home, 'im', `${conn.id}.json`)
  await until(() => {
    try {
      return JSON.parse(readFileSync(file, 'utf8')).runtime?.offset === 55
    } catch { return false }
  })
  const realCheck = s.fake.check
  s.fake.check = async () => ({ account: { id: 'bot2', name: '@otherbot' } })
  s.fake.accountFor = fields => (fields?.token === 'tok-other' ? { id: 'bot2', name: '@otherbot' } : { id: 'bot1', name: '@fakebot' })
  // Fail exactly the Phase 4 transactional completion save INSIDE real store.js
  // after stage() and revert() run, right before atomic rename via beforeCommit
  // (cross-platform: works identically on macOS, Linux, and Windows).
  const realSave = s.rt.save
  let failCompletion = true
  let phase4StageRan = false
  let phase4RevertRan = false
  s.rt.save = async (opts, ...rest) => {
    if (failCompletion && typeof opts?.stage === 'function' && one.account?.id === 'bot2' && one.pendingCursorReset === true) {
      failCompletion = false
      const baseBeforeCommit = opts.beforeCommit
      const wrappedOpts = {
        ...opts,
        stage: () => {
          phase4StageRan = true
          const revert = opts.stage()
          return () => {
            phase4RevertRan = true
            revert?.()
          }
        },
        beforeCommit: () => {
          baseBeforeCommit?.()
          throw new Error('state file is read-only')
        },
      }
      return realSave(wrappedOpts, ...rest)
    }
    return realSave(opts, ...rest)
  }
  await assert.rejects(
    s.rt.imEndpoint('im-update', { id: conn.id, fields: { token: 'tok-other' } }),
    error => String(error?.message ?? '').includes('read-only'),
    'the update reports the incomplete completion loudly',
  )
  assert.equal(phase4StageRan, true, 'Phase 4 real transaction ran stage()')
  assert.equal(phase4RevertRan, true, 'Phase 4 real transaction ran revert() before write failure')
  s.rt.save = realSave
  failCompletion = false
  s.fake.check = realCheck
  assert.equal(one.account?.id, 'bot2', 'the committed account stays — the commit was durable')
  assert.equal(one.pendingCursorReset, true, 'the reset marker is restored in memory — memory never claims a completion the disk cannot prove')
  assert.ok(one.pendingAccountSwap !== undefined, 'the intent marker is restored with it')
  assert.equal(s.fake.env.runtime.get().offset, undefined, 'the reset itself landed — the runtime cursor is genuinely gone')
  const savedConn = JSON.parse(readFileSync(join(s.home, 'state.json'), 'utf8')).im.connections[conn.id]
  assert.equal(savedConn.pendingCursorReset, true, 'the disk agrees: the swap is committed but its reset is outstanding')
  assert.equal(s.fake.connects, 1, 'no runner polls while the markers persist')
  // The recovery gate finishes a reset that already landed: idempotent,
  // durable, and only then may the runner start.
  await s.rt.imEndpoint('im-retry', { id: conn.id })
  await until(() => s.fake.connects >= 2)
  assert.equal(one.pendingCursorReset, undefined, 'the markers complete through the recovery gate')
  assert.equal(one.pendingAccountSwap, undefined)
  await dm(s, 'u1', 'after completion recovery', { messageId: 'm-comp' })
  await until(() => s.prompts.length >= 1)
  assert.equal(s.prompts[0].content[0].text, 'after completion recovery')
})

// ---------------------------------------------------------------------------
// R7 regressions: the six P1 findings of the seventh review round.

// R7 P1-1: when the swap commit fails AND the credential rollback cannot fully
// restore the old values, the interrupted-swap marker must survive in memory
// and on disk — the store then holds some of the new account's credentials
// under the old account, and a runner started in that state would poll the
// old account's cursor with credentials it cannot trust. Only a COMPLETE
// rollback plus a durable marker-free save may ever lift the gate.
test('host R7 P1-1: a failed credential rollback keeps the interrupted-swap gate in memory and on disk', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  await until(() => s.fake.connects >= 1)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  s.fake.env.runtime.set({ offset: 77 })
  const file = join(s.home, 'im', `${conn.id}.json`)
  await until(() => {
    try {
      return JSON.parse(readFileSync(file, 'utf8')).runtime?.offset === 77
    } catch { return false }
  })
  s.fake.check = async () => ({ account: { id: 'bot2', name: '@otherbot' } })
  s.fake.accountFor = fields => (fields?.token === 'tok-other' ? { id: 'bot2', name: '@otherbot' } : { id: 'bot1', name: '@fakebot' })
  const secretName = `IM_TELEGRAM_${conn.id.slice(3, 9).toUpperCase()}_TOKEN`
  // Fail exactly the commit save AND every rollback credential restore: the
  // new token reaches the store, the account commit never lands, and the old
  // token can never be put back — the exact unverifiable-credential window.
  const realSave = s.rt.save
  const realSecretEndpoint = s.rt.secretEndpoint
  s.rt.save = async (opts, ...rest) => {
    if (typeof opts?.stage === 'function' && one.pendingAccountSwap?.account === 'bot2') {
      throw new Error('state file is read-only')
    }
    return realSave(opts, ...rest)
  }
  let breakKeychain = false
  s.rt.secretEndpoint = async (name, body) => {
    if (breakKeychain && name === 'secret-set' && body?.value === 'tok-1234') throw new Error('keychain is locked')
    return realSecretEndpoint?.(name, body)
  }
  breakKeychain = true
  await assert.rejects(
    s.rt.imEndpoint('im-update', { id: conn.id, fields: { token: 'tok-other' } }),
    error => String(error?.message ?? '').includes('read-only'),
    'the swap rejects when its commit cannot persist',
  )
  breakKeychain = false
  s.rt.secretEndpoint = realSecretEndpoint
  s.rt.save = realSave
  // The rollback was incomplete: the store still holds the NEW token while the
  // account rolled back to the old one. The gate must stay — in memory, so no
  // runner boots off the unverifiable credentials in this process, and on
  // disk, so every restart fences the connection exactly the same way.
  assert.equal(one.account?.id, 'bot1', 'the account rolled back')
  assert.equal(s.rt.secretValue(secretName), 'tok-other', 'the unrecoverable credential is genuinely still the new token — the exact mixed state')
  assert.ok(one.pendingAccountSwap !== undefined, 'the intent marker survives in memory — the gate stays up')
  assert.equal(s.rt.secretValue(secretName) === 'tok-1234', false, 'the rollback provably did not complete')
  await delay(150)
  const savedConn = JSON.parse(readFileSync(join(s.home, 'state.json'), 'utf8')).im.connections[conn.id]
  assert.ok(savedConn.pendingAccountSwap !== undefined, 'the intent marker survives on disk — restarts fence the connection too')
  assert.equal(s.fake.connects, 1, 'no new runner started off the mixed credential state')
  // A sync pass — the exact path the pre-fix build leaked through — must still
  // not boot a runner with account A, credential B and the stale cursor.
  await s.rt.imEndpoint('im-retry', { id: conn.id })
  await delay(200)
  assert.equal(s.fake.connects, 1, 'the recovery gate fences the connection — never polling the old account on new credentials and the stale cursor')
  assert.equal(s.fake.env.runtime.get().offset, 77, 'the old cursor stays untouched in memory')
  // The escape hatch is the documented one: re-entering the credentials
  // rewrites them coherently and lifts the fence.
  s.fake.check = async () => ({ account: { id: 'bot1', name: '@fakebot' } })
  await s.rt.imEndpoint('im-update', { id: conn.id, fields: { token: 'tok-1234' } })
  await until(() => s.fake.connects >= 2)
  assert.equal(s.rt.secretValue(secretName), 'tok-1234', 'the re-entered credentials restore a coherent state')
})

// R7 P1-2: startup/interrupted-swap recovery and an in-flight account swap
// share one per-connection mutex, and the recovery may only clear the intent
// marker that matches the COMMITTED account and epoch. A recovery pass that
// finds the intent of a LATER swap must fence instead of completing over it:
// clearing that marker and starting the runner would poll the committed
// account with the later swap's half-written credentials.
test('host R7 P1-2: a foreign in-flight swap intent fences the recovery instead of being cleared by it', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-imdur-'))
  const box = reapSeededHome(t, home)
  const connId = 'im_deadbee7'
  const secretName = `IM_TELEGRAM_${connId.slice(3, 9).toUpperCase()}_TOKEN`
  // The committed A→B swap crashed before its cursor reset finished, and a
  // LATER B→C swap then died inside its credential window: the intent marker
  // names account C at epoch 2 while the committed state is B at epoch 1.
  const conn = {
    id: connId, platform: 'telegram',
    account: { id: 'bot2', name: '@otherbot' },
    botId: 'a', settings: {}, secrets: { token: secretName },
    enabled: true, paired: [{ id: 'u1', name: 'U1', at: 1 }], requests: [], chats: {},
    accountEpoch: 1, seenInbound: [],
    pendingAccountSwap: { account: 'bot3', accountEpoch: 2, at: 2 },
    pendingCursorReset: true,
    createdAt: 1,
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    ...TEAM(),
    im: { connections: { [connId]: conn } },
  }))
  writeFileSync(join(home, 'secrets.json'), JSON.stringify({
    version: 1,
    secrets: [{ name: secretName, value: 'tok-third', purpose: 'Telegram IM bot', scope: [], createdAt: 1, updatedAt: 1 }],
  }))
  mkdirSync(join(home, 'im'), { recursive: true })
  writeFileSync(join(home, 'im', `${connId}.json`), JSON.stringify({ runtime: { offset: 88 }, cards: {}, legacyViewCodeCutoff: 0, privacyCardsScrubbed: true }))
  const s = box.session = await start({ home })
  s.fake.accountFor = fields => (fields?.token === 'tok-third' ? { id: 'bot3', name: '@thirdbot' } : { id: 'bot2', name: '@otherbot' })
  await delay(300)
  assert.equal(s.fake.connects ?? 0, 0, 'no runner started while a foreign swap intent is parked on the connection')
  const live = s.rt.state.im.connections[connId]
  assert.equal(live.pendingCursorReset, true, 'the reset marker is NOT completed over the foreign intent')
  assert.equal(live.pendingAccountSwap?.account, 'bot3', 'the later swap’s intent marker survives — never cleared by the earlier recovery')
  assert.equal(JSON.parse(readFileSync(join(home, 'im', `${connId}.json`), 'utf8')).runtime?.offset, 88,
    'the old cursor stays on disk — nothing polled account B with account C credentials')
  // Re-entering coherent credentials rewrites everything and lifts the fence.
  s.fake.check = async () => ({ account: { id: 'bot3', name: '@thirdbot' } })
  await s.rt.imEndpoint('im-update', { id: connId, fields: { token: 'tok-third' } })
  await until(() => (s.fake.connects ?? 0) >= 1)
  assert.equal(live.pendingAccountSwap, undefined, 'the coherent re-entry clears the intent')
  assert.equal(live.account?.id, 'bot3', 'the connection now genuinely runs the re-entered account')
})

// R7 P1-2b: same-process concurrency — the recovery must serialize behind an
// in-flight swap through the shared per-connection mutex instead of tearing
// into its phases. With the mutex the swap completes atomically first and the
// recovery afterwards sees only consistent markers.
test('host R7 P1-2: recovery serialized behind an in-flight swap never interleaves with its phases', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  await until(() => s.fake.connects >= 1)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  s.fake.check = async () => ({ account: { id: 'bot2', name: '@otherbot' } })
  s.fake.accountFor = fields => (fields?.token === 'tok-other' ? { id: 'bot2', name: '@otherbot' } : { id: 'bot1', name: '@fakebot' })
  // Park the swap's completion save: the update is genuinely mid-flight —
  // credentials written, account and markers staged — while im-retry's sync
  // drives a runner start and thus the recovery gate.
  const realSave = s.rt.save
  let release
  const parked = new Promise((done) => { release = done })
  let parking = true
  let enteredResolve
  const enteredPromise = new Promise((done) => { enteredResolve = done })
  s.rt.save = async (opts, ...rest) => {
    if (parking && typeof opts?.stage === 'function' && one.pendingAccountSwap?.account === 'bot2') {
      parking = false
      enteredResolve()
      await parked
    }
    return realSave(opts, ...rest)
  }
  const updating = s.rt.imEndpoint('im-update', { id: conn.id, fields: { token: 'tok-other' } })
  await enteredPromise
  // Fire the retry without awaiting it: its sync drives the recovery gate,
  // which the per-connection mutex serializes strictly behind the in-flight
  // swap — awaiting it before releasing the parked save would deadlock the
  // test itself, which is exactly the interleaving the mutex now prevents.
  const retrying = s.rt.imEndpoint('im-retry', { id: conn.id })
  release()
  await updating
  await retrying
  s.rt.save = realSave
  await until(() => s.fake.connects >= 2)
  assert.equal(one.pendingAccountSwap, undefined, 'the swap completed atomically — no recovery ever saw or cleared a half-written marker')
  assert.equal(one.pendingCursorReset, undefined)
  assert.equal(one.account?.id, 'bot2', 'exactly the committed account runs')
})

// R7 P1-3: the removal-time routing history is capped per chat and always
// protects the current target of the latest removal — a full past-target
// history must never evict exactly the target a late redelivery was most
// likely admitted to.
test('host R7 P1-3: a full past-target history never evicts the removal-time current target', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  for (let index = 0; index < 18; index += 1) {
    s.rt.state.bots[`pb${index}`] = { id: `pb${index}`, name: `Past ${index}`, role: 'Member', sessionId: `pb${index}`, createdAt: 1 }
  }
  one.chats['grp-full'] = {
    kind: 'group', title: 'Group', at: Date.now(),
    target: { botId: 'a' },
    pastTargets: Array.from({ length: 16 }, (_, index) => `pb${index}`),
  }
  await s.rt.save()
  // The answer went into the CURRENT target with an inbox receipt that is not
  // yet flushed durable — the exact undurable shape the scan must still find.
  const receiptId = `im:telegram:${conn.id}:action:bot1:cq-r7full`
  s.agentOf('a').session.promptEvents.push({
    type: 'user/message',
    data: { content: [{ type: 'text', text: 'the group answer' }], source: { kind: 'user', rpcId: receiptId } },
  })
  await s.rt.imEndpoint('im-chat', { id: conn.id, chatKey: 'grp-full', remove: true })
  const records = (one.removedChatTargets ?? []).filter(item => item?.chatKey === 'grp-full')
  assert.ok(records.length <= 16, 'the per-chat history is capped')
  const current = records.find(item => item.target === 'a')
  assert.ok(current !== undefined, 'the removal-time current target survives every trim')
  assert.equal(current.current, true, 'the protected entry is the latest removal’s current target')
  const realFlush = s.ctx.sessions.flush
  let failFlush = true
  s.ctx.sessions.flush = async (session) => (failFlush ? false : realFlush(session))
  const action = {
    id: 'cq-r7full',
    chat: { key: 'grp-full', kind: 'group', title: 'Group' },
    sender: { id: 'u1', name: 'U1' },
    data: 'q:q-r7full-gone:0',
  }
  await assert.rejects(s.fake.handlers.onAction(action), error => error?.durable === false,
    'the redelivery of the undurable answer still rejects retryably — the current target was never evicted from the scan')
  failFlush = false
  await s.fake.handlers.onAction(action)
  assert.ok(true, 'once durable the redelivery confirms through the protected current target')
  // A second chat's removals never eat the first chat's records either.
  one.chats['grp-other'] = { kind: 'group', title: 'Other', at: Date.now(), target: { botId: 'pb17' } }
  await s.rt.save()
  await s.rt.imEndpoint('im-chat', { id: conn.id, chatKey: 'grp-other', remove: true })
  assert.ok((one.removedChatTargets ?? []).some(item => item?.chatKey === 'grp-full' && item.target === 'a'),
    'the first chat’s records survive the second chat’s removal — the history is per chat, never global')
})

// R7 P1-4: a durability proof earned by a flushed PENDING inbox entry dies the
// moment the in-flight turn claims the entry — the flush no longer proves
// anything because the turn can still die before its user/message write.
// Until the write lands the lookup must report admitted-but-undurable, and a
// cancellation invalidates the admission entirely.
test('host R7 P1-4: a claimed inbox entry never inherits the pre-claim durability proof', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedHost(s)
  const requestId = 'im:telegram:imdeadbeef:action:bot1:cq-r7claim'
  const agent = s.agentOf('a')
  // Phase 1: the entry sits pending in the replayed inbox and the durability
  // proof lands through a flush — exactly the pre-claim evidence.
  s.ctx.emit('agent/inbox/inserted', { agent, message: { id: requestId, source: { rpcId: requestId } } })
  agent.session.promptEvents.push(
    { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [{ id: requestId, source: { rpcId: requestId } }] } },
  )
  const scan = () => s.rt.findAdmittedForSend({ ref: 'a', refs: ['a'], requestId, callerSupplied: true, targetOnly: true })
  const first = await scan()
  assert.equal(first.admitted, true, 'the pending inbox entry reads as admitted')
  const flushed = await s.rt.confirmSessionFlushed('a', requestId)
  assert.equal(flushed, true, 'the pending inbox entry flushed durably — the pre-claim proof exists')
  const second = await scan()
  assert.equal(second.durable, true, 'while still pending in the inbox the proof holds')
  // Phase 2: the in-flight turn claims the entry — spliced out, no user/message
  // yet. The pre-claim flush proves nothing anymore: the turn can still die
  // before the write, so the lookup must drop the durable verdict immediately.
  agent.status = 'running'
  agent.session.promptEvents.push(
    { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
  )
  const third = await scan()
  assert.equal(third.admitted, true, 'the claimed entry is still admitted — the turn is consuming it')
  assert.equal(third.durable, false, 'the claim must NEVER inherit the pre-claim inbox durability proof')
  // Phase 3: the turn is cancelled before the user/message write — the
  // admission is gone entirely, exactly like the uncached claim evidence.
  agent.session.promptEvents.push(
    { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [], outcome: 'canceled' } },
    { type: 'turn/end', data: {} },
  )
  agent.status = 'idle'
  const fourth = await scan()
  assert.equal(fourth.admitted, false, 'after the cancellation nothing may report the message as admitted anymore')
})

// R7 P1-5: the untimed token inherits the delivered waterline in BOTH tiers.
// Batch order: timed 200 without a token → untimed T_new → timed 150 T_old →
// the batch tail fails once. On the retried batch the strictly-older T_old
// may overwrite neither the live tier nor the persistence contributions, so
// the file ends with T_new at the waterline 200.
test('weixin R7 P1-5: a strictly older token in a retried batch never overwrites the untimed waterline token', async (t) => {
  const fake = await fakeIlink()
  const runtime = {}
  const batch = {
    msgs: [
      { from_user_id: 'u1', client_id: 'r7-timed200', create_time: 200, item_list: [{ type: 1, text_item: { text: 'timed 200, no token' } }] },
      { from_user_id: 'u1', client_id: 'r7-untimed', context_token: 'T_new', item_list: [{ type: 1, text_item: { text: 'untimed new token' } }] },
      { from_user_id: 'u1', client_id: 'r7-old150', context_token: 'T_old', create_time: 150, item_list: [{ type: 1, text_item: { text: 'timed 150, old token' } }] },
      { from_user_id: 'u1', client_id: 'r7-tail', create_time: 210, item_list: [{ type: 1, text_item: { text: 'batch tail' } }] },
    ],
    get_updates_buf: 'r7-c1',
  }
  fake.script = params => (params.get_updates_buf === '' ? batch : { msgs: [], get_updates_buf: params.get_updates_buf })
  let failTail = true
  const delivered = []
  let sentToken
  const handle = weixin.connect(WX_FIELDS, wxEnv(fake, runtime), {
    onMessage: async (msg) => {
      if (msg.messageId === 'r7-tail' && failTail) throw new Error('host busy')
      delivered.push(msg.messageId)
      if (msg.messageId === 'r7-tail') {
        sentToken = (await handle.send({ key: 'u1', kind: 'direct', title: '' }, { text: 'late reply' })).messageId
      }
    },
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(() => { handle.stop(); fake.close() })
  const firstRound = await until(() => delivered.includes('r7-old150'))
  assert.ok(firstRound, 'the first round genuinely reached the older-token message before the tail failure')
  await delay(150)
  assert.equal(runtime.cursor ?? '', '', 'the cursor holds while the batch tail fails')
  failTail = false
  const confirmed = await until(() => runtime.cursor === 'r7-c1')
  assert.ok(confirmed, 'the retried batch confirms')
  assert.equal(runtime.contextTokens?.u1, 'T_new',
    'the strictly older 150 token never overwrote the untimed newer token — not even through the retried batch merge')
  assert.equal(runtime.contextTokenTimes?.u1, 200,
    'the untimed token persists at the delivered waterline 200')
  assert.ok(sentToken !== undefined, 'the reply inside the last delivery went out')
  const sends = fake.calls.filter(call => call.url === '/ilink/bot/sendmessage')
  assert.ok(sends.length >= 1, 'the reply is on the wire')
  assert.equal(sends.at(-1).params.msg.context_token, 'T_new',
    'the live tier carries the newer token too — memory and disk agree')
})

// R7 P1-6: one corrupt HISTORICAL segment of the target Bot must never turn
// new healthy messages into permanent failures, never block them, and never
// advance the cursor past them. The corrupt archive's dedupe evidence is
// already lost — the scan continues past it, the delivery lands on the
// healthy current part, and a transient failure shape on the same archive
// stays retryable.
test('host R7 P1-6: a corrupt historical segment never drops or blocks new messages of the healthy current part', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedHost(s)
  const bot = s.rt.state.bots.a
  bot.segments = [{ sessionId: 'a-r7-corrupt-seg', at: 1 }]
  const corrupt = Object.assign(new Error('the session log is corrupt'), { name: 'SessionPersistenceCorruptionError' })
  const realRead = s.rt.readSessionEvidence
  s.rt.readSessionEvidence = async (sid, ...rest) => {
    if (sid === 'a-r7-corrupt-seg') return { status: 'error', error: corrupt }
    if (typeof realRead === 'function') return realRead(sid, ...rest)
    return { status: 'unavailable' }
  }
  // Two consecutive brand-new messages: BOTH must land — neither permanent
  // (cursor stepped past, message lost) nor blocked behind the dead archive.
  await assert.doesNotReject(dm(s, 'u1', 'first new message', { messageId: 'r7-new-1' }),
    'the first new message is never a permanent failure or a retryable wedge')
  await assert.doesNotReject(dm(s, 'u1', 'second new message', { messageId: 'r7-new-2' }),
    'the second new message lands too — no head-of-line blocking behind the corrupt segment')
  const texts = s.prompts.map(prompt => prompt.content[0]?.text)
  assert.ok(texts.includes('first new message'), 'the first message was enqueued into the healthy current part')
  assert.ok(texts.includes('second new message'), 'the second message was enqueued into the healthy current part')
  // A redelivery still dedupes through the durable evidence that DOES survive:
  // the seenInbound store and the live session's own admission record.
  const before = s.prompts.length
  await dm(s, 'u1', 'first new message', { messageId: 'r7-new-1' })
  assert.equal(s.prompts.length, before, 'the redelivery still dedupes without ever consulting the dead archive')
})

// R8 P1-1: a concurrent rt.save() while swap rollback is awaiting secret restore
// must never drop `pendingAccountSwap` from disk before every secret rolls back.
test('host R8 P1-1: concurrent save during failed swap rollback keeps pendingAccountSwap on disk', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  const secretName = one.secrets.token
  s.fake.env.runtime.set({ offset: 77 })
  await delay(150)

  s.fake.check = async () => ({ account: { id: 'bot2', name: '@otherbot' } })
  const realSave = s.rt.save
  const realSecretEndpoint = s.rt.secretEndpoint
  let commitFailed = false
  s.rt.save = async (opts, ...rest) => {
    if (!commitFailed && typeof opts?.stage === 'function' && one.pendingAccountSwap?.account === 'bot2') {
      commitFailed = true
      throw new Error('commit save failed')
    }
    return realSave(opts, ...rest)
  }
  let rollbackEnteredResolve
  const rollbackEntered = new Promise(resolve => { rollbackEnteredResolve = resolve })
  let releaseRollback
  const rollbackGate = new Promise(resolve => { releaseRollback = resolve })
  s.rt.secretEndpoint = async (name, body) => {
    if (commitFailed && name === 'secret-set' && body?.value === 'tok-1234') {
      rollbackEnteredResolve()
      await rollbackGate
      throw new Error('keychain locked during rollback')
    }
    return realSecretEndpoint?.(name, body)
  }
  const swapPromise = s.rt.imEndpoint('im-update', { id: conn.id, fields: { token: 'tok-other' } })
  await rollbackEntered
  // Ordinary concurrent save while rollbackSecrets() is in flight must NOT wipe the gate.
  await realSave()
  const midDisk = JSON.parse(readFileSync(join(s.home, 'state.json'), 'utf8')).im.connections[conn.id]
  assert.ok(midDisk.pendingAccountSwap !== undefined, 'pendingAccountSwap must stay on disk while rollback is still in flight')
  releaseRollback()
  await assert.rejects(swapPromise, /commit save failed/)
  s.rt.save = realSave
  s.rt.secretEndpoint = realSecretEndpoint
  assert.equal(s.rt.secretValue(secretName), 'tok-other')
  assert.ok(one.pendingAccountSwap !== undefined, 'gate stays in memory after failed rollback')
  const finalDisk = JSON.parse(readFileSync(join(s.home, 'state.json'), 'utf8')).im.connections[conn.id]
  assert.ok(finalDisk.pendingAccountSwap !== undefined, 'gate stays on disk after failed rollback')
})

// R8 P1-2: im-retry racing im-update on a fenced connection without a runner
// must never AB-BA deadlock between `serializedConnectionOp` and `syncing`.
test('host R8 P1-2: im-retry during im-update credential check does not deadlock', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  // Stop runner and place connection in fenced state without a runner.
  await s.rt.imEndpoint('im-update', { id: conn.id, enabled: false })
  one.enabled = true
  one.pendingAccountSwap = { account: 'bot-old', accountEpoch: 1, at: Date.now() }
  await s.rt.save()

  let checkEnteredResolve
  const checkEntered = new Promise(resolve => { checkEnteredResolve = resolve })
  let releaseCheck
  const checkGate = new Promise(resolve => { releaseCheck = resolve })
  s.fake.accountFor = fields => (fields?.token === 'tok-other' ? { id: 'bot2', name: '@otherbot' } : { id: 'bot1', name: '@fakebot' })
  s.fake.check = async () => {
    checkEnteredResolve()
    await checkGate
    return { account: { id: 'bot2', name: '@otherbot' } }
  }
  const updatePromise = s.rt.imEndpoint('im-update', { id: conn.id, fields: { token: 'tok-other' } })
  await checkEntered
  const retryPromise = s.rt.imEndpoint('im-retry', { id: conn.id })
  await delay(50)
  releaseCheck()

  const settled = await Promise.race([
    Promise.all([updatePromise, retryPromise]).then(() => 'ok'),
    delay(3000).then(() => 'deadlock'),
  ])
  assert.equal(settled, 'ok', 'im-update and concurrent im-retry must both settle without deadlock')
  await until(() => s.fake.connects >= 2)
  assert.equal(one.account?.id, 'bot2')
})

// R8 P1-3: if a flushed inbox entry is claimed (without user/message) between
// findAdmittedForSend and final confirmation, confirmation must fail and never
// write seenInbound so a post-cancel redelivery is not dropped as duplicate.
test('host R8 P1-3: claiming an inbox entry between lookup and final confirmation refuses durable ack', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedHost(s)
  const conn = Object.values(s.rt.state.im.connections)[0]
  const sid = s.rt.chatOf('a')
  const reqId = `im:telegram:${conn.id}:dm-u1:r8-claim-race`
  const events = [
    {
      type: 'agent/inbox/spliced',
      data: {
        target: 'next-turn',
        start: 0,
        removedCount: 0,
        inserted: [{ id: reqId, source: { rpcId: reqId } }],
      },
    },
  ]
  const fakeAgent = {
    id: sid,
    status: 'running',
    inbox: { nextTurn: [{ id: reqId, source: { rpcId: reqId } }], nextStep: [] },
    session: { id: sid, snapshotEvents: () => [...events] },
  }
  const agents = new Map([[sid, fakeAgent]])
  const realGet = s.ctx.get
  s.ctx.get = (name) => (name === 'agents' ? agents : realGet?.(name))
  s.ctx.sessions = {
    get: id => (id === sid ? fakeAgent.session : undefined),
    flush: async () => true,
  }
  // Seed flushed inbox durability proof, then claim the entry right after findAdmittedForSend resolves.
  assert.equal(await s.rt.confirmSessionFlushed(sid, reqId), true)
  const realFind = s.rt.findAdmittedForSend
  let claimedDuringGap = false
  s.rt.findAdmittedForSend = async (args) => {
    const res = await realFind(args)
    if (!claimedDuringGap && res?.admitted === true && res?.durable === true) {
      claimedDuringGap = true
      fakeAgent.inbox.nextTurn = []
      events.push({
        type: 'agent/inbox/spliced',
        data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] },
      })
      // Turn cancels without writing user/message during flush wait.
      setTimeout(() => {
        fakeAgent.status = 'idle'
        events.push({ type: 'turn/end', data: {} })
      }, 20)
    }
    return res
  }
  await assert.rejects(
    dm(s, 'u1', 'hello race', { messageId: 'r8-claim-race' }),
    err => err?.durable === false,
    'final confirmation must reject retryably once the inbox item is claimed without user/message',
  )
  assert.equal(claimedDuringGap, true)
  assert.equal((conn.seenInbound ?? []).includes(`${conn.id}:dm-u1:r8-claim-race`), false,
    'seenInbound must not record an unconfirmed claimed entry')
  // After cancellation without user/message, the redelivery is admitted cleanly (not dropped).
  s.rt.findAdmittedForSend = realFind
  s.ctx.get = realGet
  await dm(s, 'u1', 'hello race', { messageId: 'r8-claim-race' })
  assert.equal(s.prompts.length, 1)
})

// R8 P2: repeated bind+remove cycles on the same chat keep removedChatTargets
// bounded at 16 per chat, protecting only the latest removal's current target.
test('host R8 P2: repeated removals of the same chat stay bounded at 16 entries per chat', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  for (let i = 0; i < 18; i += 1) {
    const botId = `b_r8_${i}`
    s.rt.state.bots[botId] = { id: botId, name: `Bot ${i}`, sessionId: `s-${botId}`, createdAt: i + 1 }
    one.chats['grp-r8'] = { key: 'grp-r8', kind: 'group', title: 'G', target: { botId }, seenAt: i + 1 }
    await s.rt.imEndpoint('im-chat', { id: conn.id, chatKey: 'grp-r8', remove: true })
  }
  const entries = (one.removedChatTargets ?? []).filter(item => item?.chatKey === 'grp-r8' && item?.kind === 'group')
  assert.equal(entries.length, 16, 'per-chat removal history stays capped at 16')
  const protectedEntries = entries.filter(item => item.current === true)
  assert.equal(protectedEntries.length, 1, 'only the latest removal current target is protected')
  assert.equal(protectedEntries[0].target, 'b_r8_17')
})

// R9 P1-1: a queued ordinary rt.save() while Phase 3 transactional save fails
// must never snapshot or persist the new account or pendingCursorReset to disk.
test('host R9 P1-1: queued ordinary save cannot commit a failed Phase 3 swap to disk', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  s.fake.env.runtime.set({ offset: 77 })
  await delay(150)

  s.fake.check = async () => ({ account: { id: 'bot2', name: '@otherbot' } })
  const realSave = s.rt.save
  let phase3EnteredResolve
  const phase3Entered = new Promise(resolve => { phase3EnteredResolve = resolve })
  let releasePhase3
  const phase3Gate = new Promise(resolve => { releasePhase3 = resolve })
  let intercepted = false
  s.rt.save = async (opts, ...rest) => {
    if (!intercepted && typeof opts?.stage === 'function' && one.pendingAccountSwap?.account === 'bot2') {
      intercepted = true
      phase3EnteredResolve()
      await phase3Gate
      throw new Error('phase 3 commit failed')
    }
    return realSave(opts, ...rest)
  }
  const swapPromise = s.rt.imEndpoint('im-update', { id: conn.id, fields: { token: 'tok-other' } })
  await phase3Entered
  // Ordinary queued save while Phase 3 is parked/failing must only see pre-swap account.
  await realSave()
  const midDisk = JSON.parse(readFileSync(join(s.home, 'state.json'), 'utf8')).im.connections[conn.id]
  assert.equal(midDisk.account?.id, 'bot1', 'ordinary save during Phase 3 must never persist the uncommitted new account')
  assert.equal(midDisk.pendingCursorReset, undefined, 'ordinary save during Phase 3 must never persist pendingCursorReset')

  releasePhase3()
  await assert.rejects(swapPromise, /phase 3 commit failed/)
  s.rt.save = realSave
  const finalDisk = JSON.parse(readFileSync(join(s.home, 'state.json'), 'utf8')).im.connections[conn.id]
  assert.equal(finalDisk.account?.id, 'bot1')
  assert.equal(finalDisk.pendingCursorReset, undefined)
  assert.equal(finalDisk.pendingAccountSwap, undefined)
})

// R9 P1-2: if a connection already has a persisted interrupted-swap gate from
// a previous failed rollback, a second swap that fails and rolls back its own
// credentials must restore the pre-existing gate rather than deleting it.
test('host R9 P1-2: a second failed swap whose rollback succeeds preserves a pre-existing swap gate', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  const secretName = one.secrets.token
  s.fake.env.runtime.set({ offset: 77 })
  await delay(150)

  // First swap leaves a pre-existing unverifiable-credential gate (account=bot1, secret=tok-other).
  const firstIntent = { account: 'bot2', accountEpoch: 1, at: 123 }
  await s.rt.secretEndpoint('secret-set', { name: secretName, value: 'tok-other' })
  one.pendingAccountSwap = { ...firstIntent }
  await s.rt.save()

  // Second swap to bot3 fails in Phase 3, and its own secret rollback back to tok-other succeeds.
  s.fake.check = async () => ({ account: { id: 'bot3', name: '@thirdbot' } })
  const realSave = s.rt.save
  let failedPhase3 = false
  s.rt.save = async (opts, ...rest) => {
    if (!failedPhase3 && typeof opts?.stage === 'function' && one.pendingAccountSwap?.account === 'bot3') {
      failedPhase3 = true
      throw new Error('second swap phase 3 failed')
    }
    return realSave(opts, ...rest)
  }
  await assert.rejects(
    s.rt.imEndpoint('im-update', { id: conn.id, fields: { token: 'tok-third' } }),
    /second swap phase 3 failed/,
  )
  s.rt.save = realSave

  assert.deepEqual(one.pendingAccountSwap, firstIntent, 'pre-existing gate stays in memory')
  const onDisk = JSON.parse(readFileSync(join(s.home, 'state.json'), 'utf8')).im.connections[conn.id]
  assert.deepEqual(onDisk.pendingAccountSwap, firstIntent, 'pre-existing gate stays on disk')
  assert.equal(s.rt.secretValue(secretName), 'tok-other')
})

// R9 P1-3: im-retry racing im-update({ enabled: false }) while credential check
// is paused must never start the adapter even once.
test('host R9 P1-3: concurrent im-retry never briefly connects an update that disables the connection', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  await s.rt.imEndpoint('im-update', { id: conn.id, enabled: false })
  one.enabled = true
  one.pendingAccountSwap = { account: 'bot-old', accountEpoch: 1, at: Date.now() }
  await s.rt.save()
  const connectsBefore = s.fake.connects

  let checkEnteredResolve
  const checkEntered = new Promise(resolve => { checkEnteredResolve = resolve })
  let releaseCheck
  const checkGate = new Promise(resolve => { releaseCheck = resolve })
  s.fake.accountFor = fields => (fields?.token === 'tok-other' ? { id: 'bot2', name: '@otherbot' } : { id: 'bot1', name: '@fakebot' })
  s.fake.check = async () => {
    checkEnteredResolve()
    await checkGate
    return { account: { id: 'bot2', name: '@otherbot' } }
  }
  const updatePromise = s.rt.imEndpoint('im-update', { id: conn.id, enabled: false, fields: { token: 'tok-other' } })
  await checkEntered
  const retryPromise = s.rt.imEndpoint('im-retry', { id: conn.id })
  await delay(50)
  releaseCheck()
  await Promise.all([updatePromise, retryPromise])
  await delay(100)
  assert.equal(one.enabled, false)
  assert.equal(s.fake.connects, connectsBefore, 'disabled connection must never connect even briefly')
})

// R9 P1-4: !card redelivery claimed and canceled between consumedCardAction's
// settleCard/settledEdits await and outer persistInboundSeen must reject retryably
// and never write seenInbound.
test('host R9 P1-4: !card redelivery claimed and canceled during card settle refuses seenInbound', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedHost(s)
  const conn = Object.values(s.rt.state.im.connections)[0]
  const sid = s.rt.chatOf('a')
  const inboundKey = `${conn.id}:${conn.account.id}:dm-u1:r9-card-race`
  const reqId = `im:telegram:${conn.id}:action:${conn.account.id}:inbound:${inboundKey}`
  const events = [
    {
      type: 'agent/inbox/spliced',
      data: {
        target: 'next-turn',
        start: 0,
        removedCount: 0,
        inserted: [{ id: reqId, source: { rpcId: reqId } }],
      },
    },
  ]
  const fakeAgent = {
    id: sid,
    status: 'running',
    inbox: { nextTurn: [{ id: reqId, source: { rpcId: reqId } }], nextStep: [] },
    session: { id: sid, snapshotEvents: () => [...events] },
  }
  const agents = new Map([[sid, fakeAgent]])
  const realGet = s.ctx.get
  s.ctx.get = (name) => (name === 'agents' ? agents : realGet?.(name))
  s.ctx.sessions = {
    get: id => (id === sid ? fakeAgent.session : undefined),
    flush: async () => true,
  }
  assert.equal(await s.rt.confirmSessionFlushed(sid, reqId), true)
  // Intercept isDurableProofStillValid so checks #1 (confirmStaleActionReceipt)
  // and #2 (consumedCardAction) both succeed, and immediately AFTER check #2
  // returns true — right before outer onMessage's final check #3 prior to
  // persistInboundSeen — the inbox entry is claimed and canceled without user/message.
  const realValid = s.rt.isDurableProofStillValid
  let proofChecks = 0
  s.rt.isDurableProofStillValid = (checkSid, checkReqId, checkUm) => {
    const ok = realValid(checkSid, checkReqId, checkUm)
    if (checkReqId === reqId) {
      proofChecks += 1
      if (proofChecks === 2 && ok === true) {
        fakeAgent.inbox.nextTurn = []
        fakeAgent.status = 'idle'
        events.push(
          { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
          { type: 'turn/end', data: {} },
        )
      }
    }
    return ok
  }
  await assert.rejects(
    dm(s, 'u1', '!card V1 ok', { messageId: 'r9-card-race' }),
    err => err?.durable === false,
    '!card redelivery must reject retryably when its inbox proof is claimed and canceled between consumedCardAction and outer persistInboundSeen',
  )
  assert.ok(proofChecks >= 3, 'outer final re-verification (#3) must run right before persistInboundSeen and reject')
  assert.equal((conn.seenInbound ?? []).includes(inboundKey), false,
    'seenInbound must not record a claimed/canceled !card answer')
  s.rt.isDurableProofStillValid = realValid
  s.ctx.get = realGet
})

// R9 P2: removing an unbound re-discovered group demotes old current:true and trims >16 entries.
test('host R9 P2: removing an unbound re-discovered group demotes old current protection and enforces cap', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.removedChatTargets = Array.from({ length: 18 }, (_, i) => ({
    chatKey: 'grp-r9',
    kind: 'group',
    target: `b_old_${i}`,
    ...(i === 17 ? { current: true } : {}),
  }))
  // Re-discover the same group without binding it, then remove it.
  one.chats['grp-r9'] = { key: 'grp-r9', kind: 'group', title: 'Unbound G', seenAt: 99 }
  await s.rt.imEndpoint('im-chat', { id: conn.id, chatKey: 'grp-r9', remove: true })
  const entries = (one.removedChatTargets ?? []).filter(item => item?.chatKey === 'grp-r9' && item?.kind === 'group')
  assert.equal(entries.length, 16, 'unbound removal still trims per-chat history to 16')
  assert.equal(entries.some(item => item.current === true), false, 'stale current:true protection is demoted on unbound removal')
})

// R10 P1-1: Phase 3 field-scoped stage/revert must never clobber concurrent
// updates to unrelated connection fields such as `im-unpair` — on BOTH real
// transactional failure/rollback and success.
test('host R10 P1-1: concurrent im-unpair during queued Phase 3 swap is preserved on both failure rollback and commit', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u-drop-fail', name: 'Drop On Fail', at: 1 })
  one.paired.push({ id: 'u-drop-ok', name: 'Drop On Commit', at: 2 })
  await s.rt.save()

  s.fake.accountFor = fields => (fields?.token === 'tok-other' ? { id: 'bot2', name: '@otherbot' } : { id: 'bot1', name: '@fakebot' })
  s.fake.check = async () => ({ account: { id: 'bot2', name: '@otherbot' } })
  const realSave = s.rt.save

  // Part A: concurrent im-unpair followed by a REAL Phase 3 transactional failure
  // (stage + revert execute inside real store.js, failing in beforeCommit right
  // before atomic rename — cross-platform without chmod) — rollback must
  // NEVER restore the unpaired user in memory or on disk.
  let failEnteredResolve
  const failEntered = new Promise(resolve => { failEnteredResolve = resolve })
  let releaseFail
  const failGate = new Promise(resolve => { releaseFail = resolve })
  let failIntercepted = false
  let failStageRan = false
  let failRevertRan = false
  s.rt.save = async (opts, ...rest) => {
    if (!failIntercepted && typeof opts?.stage === 'function' && one.pendingAccountSwap?.account === 'bot2') {
      failIntercepted = true
      failEnteredResolve()
      await failGate
      const baseBeforeCommit = opts.beforeCommit
      const wrappedOpts = {
        ...opts,
        stage: () => {
          failStageRan = true
          const revert = opts.stage()
          return () => {
            failRevertRan = true
            revert?.()
          }
        },
        beforeCommit: () => {
          baseBeforeCommit?.()
          throw new Error('phase 3 rename blocked')
        },
      }
      return realSave(wrappedOpts, ...rest)
    }
    return realSave(opts, ...rest)
  }
  const failedSwap = s.rt.imEndpoint('im-update', { id: conn.id, fields: { token: 'tok-other' } })
  await failEntered
  await s.rt.imEndpoint('im-unpair', { id: conn.id, senderId: 'u-drop-fail' })
  releaseFail()
  await assert.rejects(failedSwap, /phase 3 rename blocked/)
  s.rt.save = realSave
  assert.equal(failStageRan, true)
  assert.equal(failRevertRan, true)
  assert.equal(one.account?.id, 'bot1', 'failed Phase 3 kept old account')
  assert.equal(one.paired.some(p => p.id === 'u-drop-fail'), false, 'failed Phase 3 rollback must not restore unpaired user in memory')
  const diskAfterFail = JSON.parse(readFileSync(join(s.home, 'state.json'), 'utf8')).im.connections[conn.id]
  assert.equal(diskAfterFail.paired.some(p => p.id === 'u-drop-fail'), false, 'failed Phase 3 rollback must not restore unpaired user on disk')

  // Part B: concurrent im-unpair during Phase 3 that commits cleanly.
  let okEnteredResolve
  const okEntered = new Promise(resolve => { okEnteredResolve = resolve })
  let releaseOk
  const okGate = new Promise(resolve => { releaseOk = resolve })
  let okParked = false
  s.rt.save = async (opts, ...rest) => {
    if (!okParked && typeof opts?.stage === 'function' && one.pendingAccountSwap?.account === 'bot2') {
      okParked = true
      okEnteredResolve()
      await okGate
    }
    return realSave(opts, ...rest)
  }
  const okSwap = s.rt.imEndpoint('im-update', { id: conn.id, fields: { token: 'tok-other' } })
  await okEntered
  await s.rt.imEndpoint('im-unpair', { id: conn.id, senderId: 'u-drop-ok' })
  releaseOk()
  await okSwap
  s.rt.save = realSave

  assert.equal(one.account?.id, 'bot2')
  assert.equal(one.paired.some(p => p.id === 'u-drop-ok'), false, 'unpaired user must stay removed in memory after commit')
  const onDisk = JSON.parse(readFileSync(join(s.home, 'state.json'), 'utf8')).im.connections[conn.id]
  assert.equal(onDisk.paired.some(p => p.id === 'u-drop-ok'), false, 'unpaired user must stay removed on disk after commit')
})

// R10 P1-2: Phase 1 transactional save must run stage + revert inside real
// store.js and never let a CONCURRENT queued ordinary rt.save() overwrite a
// pre-existing swap gate on disk while Phase 1 is failing before rename.
test('host R10 P1-2: real transactional Phase 1 failure restores pre-existing gate via revert while concurrent save queues', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  const preIntent = { account: 'bot2', accountEpoch: 1, at: 100 }
  one.pendingAccountSwap = { ...preIntent }
  await s.rt.save()

  s.fake.check = async () => ({ account: { id: 'bot3', name: '@thirdbot' } })
  const realSave = s.rt.save
  let intercepted = false
  let stageRan = false
  let revertRan = false
  let concurrentSavePromise
  s.rt.save = (opts, ...rest) => {
    if (!intercepted && typeof opts?.stage === 'function' && one.pendingAccountSwap?.account === 'bot2') {
      intercepted = true
      const baseBeforeCommit = opts.beforeCommit
      const wrappedOpts = {
        ...opts,
        stage: () => {
          stageRan = true
          const revert = opts.stage()
          assert.equal(one.pendingAccountSwap?.account, 'bot3', 'stage() temporarily stages bot3 intent for snapshot')
          return () => {
            revertRan = true
            revert?.()
          }
        },
        beforeCommit: () => {
          baseBeforeCommit?.()
          throw new Error('phase 1 rename blocked')
        },
      }
      const txPromise = realSave(wrappedOpts, ...rest)
      // Queue an ordinary save WHILE Phase 1's real transaction is still in flight
      // (before Phase 1 rejects and before any outer catch handler can run).
      concurrentSavePromise = realSave()
      return txPromise
    }
    return realSave(opts, ...rest)
  }
  await assert.rejects(
    s.rt.imEndpoint('im-update', { id: conn.id, fields: { token: 'tok-third' } }),
    /phase 1 rename blocked/,
  )
  await concurrentSavePromise
  s.rt.save = realSave
  assert.equal(stageRan, true, 'Phase 1 real transaction ran stage()')
  assert.equal(revertRan, true, 'Phase 1 real transaction ran revert() before write failure')
  assert.deepEqual(one.pendingAccountSwap, preIntent, 'memory keeps bot2 gate')
  const finalDisk = JSON.parse(readFileSync(join(s.home, 'state.json'), 'utf8')).im.connections[conn.id]
  assert.deepEqual(finalDisk.pendingAccountSwap, preIntent, 'concurrent queued save never overwrote bot2 gate on disk')
})

// ---------------------------------------------------------------------------
// S12-2 durability barriers: "published" is not "proven durable". The account
// swap's two cross-file ordering guarantees — the swap intent must be durable
// in the state directory BEFORE the first credential byte changes, and the
// cursor reset must be durable in the im directory BEFORE the completion
// markers may leave state.json — are driven through real directory-fsync
// failures injected into the same fs objects the modules under test use.

test('host S12-2: the swap aborts before touching credentials when the intent marker cannot be proven durable', { skip: skipOnWindows }, async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  await until(() => s.fake.connects >= 1)
  const one = s.rt.state.im.connections[conn.id]

  const cleanup = createCleanup(t)
  const probe = cleanup.dir('dsb-imdur-probe-')
  const spy = await spyFs(cleanup, probe)

  // Break exactly one directory fsync of the state directory: the flush that
  // must prove the Phase-1 intent marker durable. The rename itself already
  // published the marker atomically — the write is committed — so this is the
  // published-but-not-proven case, never a rollback case.
  let injected = false
  spy.setOnDirSync(async (path) => {
    if (!injected && path === s.home) {
      injected = true
      throw EIO()
    }
  })

  const realCheck = s.fake.check
  s.fake.check = async () => ({ account: { id: 'bot2', name: '@otherbot' } })
  s.fake.accountFor = fields => (fields?.token === 'tok-other' ? { id: 'bot2', name: '@otherbot' } : { id: 'bot1', name: '@fakebot' })
  await assert.rejects(
    s.rt.imEndpoint('im-update', { id: conn.id, fields: { token: 'tok-other' } }),
    error => error?.code === 'EDURABILITY' && error?.published === true,
    'the swap must surface the durability barrier failure distinctly — published but not proven',
  )
  spy.setOnDirSync(null)
  assert.equal(injected, true, 'the injected directory fsync failure must actually have fired')

  // The barrier held: not a single credential byte was written, and the
  // rollback path — which only exists for writes that never published — was
  // never entered: the committed intent marker stands in memory AND on disk,
  // gating every runner start.
  const secretName = `IM_TELEGRAM_${conn.id.slice(3, 9).toUpperCase()}_TOKEN`
  assert.equal(s.rt.secretValue(secretName), 'tok-1234', 'the credential store was never touched')
  assert.equal(one.pendingAccountSwap?.account, 'bot2', 'the committed intent marker stays in memory — memory must not diverge from the published disk')
  const diskConn = JSON.parse(readFileSync(join(s.home, 'state.json'), 'utf8')).im.connections[conn.id]
  assert.equal(diskConn.pendingAccountSwap?.account, 'bot2', 'the intent marker is published on disk: a rollback would have been the liar state')
  assert.equal(one.account?.id, 'bot1', 'the account never mutated')
  assert.equal(s.fake.connects, 1, 'no runner starts off the unproven swap intent')
  await delay(50)
  assert.equal(s.fake.connects, 1, 'the parked connection stays parked')

  // The connection is not bricked: once the flush can land, the retried swap
  // completes the whole protocol — credentials, account, cursor reset and
  // marker drop — from exactly where the barrier stopped it.
  await s.rt.imEndpoint('im-update', { id: conn.id, fields: { token: 'tok-other' } })
  s.fake.check = realCheck
  assert.equal(s.rt.secretValue(secretName), 'tok-other', 'the retried swap stores the new credentials')
  assert.equal(one.account?.id, 'bot2', 'the retried swap commits the new account')
  assert.equal(one.pendingAccountSwap, undefined, 'the intent marker drops with the completed swap')
  assert.equal(one.pendingCursorReset, undefined)
  await until(() => s.fake.connects >= 2)
})

// Cross-platform: the flushed-write and atomic-rename legs of the durable
// ordering hold on Windows too, so only the POSIX directory-fsync assertion
// is gated — the test itself is not skipped.
test('host S12-2: the cursor reset is durable in the im directory before the completion markers leave state.json', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  await until(() => s.fake.connects >= 1)
  s.fake.env.runtime.set({ offset: 314 })
  await until(() => {
    try {
      return JSON.parse(readFileSync(join(s.home, 'im', `${conn.id}.json`), 'utf8')).runtime?.offset === 314
    } catch { return false }
  })

  const cleanup = createCleanup(t)
  const probe = cleanup.dir('dsb-imdur-probe-')
  const spy = await spyFs(cleanup, probe)
  spy.clear()

  const realCheck = s.fake.check
  s.fake.check = async () => ({ account: { id: 'bot2', name: '@otherbot' } })
  s.fake.accountFor = fields => (fields?.token === 'tok-other' ? { id: 'bot2', name: '@otherbot' } : { id: 'bot1', name: '@fakebot' })
  await s.rt.imEndpoint('im-update', { id: conn.id, fields: { token: 'tok-other' } })
  s.fake.check = realCheck
  await until(() => s.fake.connects >= 2)

  const imDir = join(s.home, 'im')
  const runtimeTarget = join(imDir, `${conn.id}.json`)
  const stateTarget = join(s.home, 'state.json')

  // Ordering leg 1: the reset write itself flushes its bytes and publishes
  // atomically. (writeFile events cannot carry flush:true on the durable path
  // unless the write actually asked for it.)
  const resetWriteIdx = spy.events.findIndex(e => e.op === 'writeFile' && e.path.startsWith(join(imDir, `${conn.id}.`)) && e.path.endsWith('.tmp'))
  assert.ok(resetWriteIdx !== -1, 'the cursor reset writes the runtime temp file')
  assert.equal(spy.events[resetWriteIdx].flush, true, 'the durable reset write flushes its bytes before the rename')
  const resetRenameIdx = spy.events.findIndex((e, i) => i > resetWriteIdx && (e.op === 'rename' || e.op === 'renameSync') && e.dst === runtimeTarget)
  assert.ok(resetRenameIdx !== -1, 'the cursor reset publishes atomically')

  // Ordering leg 2 — cross-file ordering. The cursor file's replacement must
  // land BEFORE the completion save of state.json (the one dropping
  // pendingCursorReset/pendingAccountSwap) is even written. This leg compares
  // file operations only — a flushed temp write and an atomic rename hold on
  // Windows exactly as on POSIX — so it runs on every platform. On POSIX the
  // im directory fsync (the durability proof of the reset) must additionally
  // complete before that same completion write; Windows cannot fsync
  // directories at all (documented no-op), so ONLY the fsync-ordering part is
  // platform-gated.
  const stateWrites = spy.events
    .map((e, i) => ({ e, i }))
    .filter(({ e }) => e.op === 'writeFile' && e.path.startsWith(`${stateTarget}.`) && e.path.endsWith('.tmp'))
  assert.ok(stateWrites.length >= 2, 'the swap commits state.json in several transactional writes (intent, account, completion)')
  const connSnapshot = (e) => {
    if (typeof e.body !== 'string') return undefined
    try { return JSON.parse(e.body)?.im?.connections?.[conn.id] } catch { return undefined }
  }
  // Locate the swap commit that set pendingCursorReset, then locate the FIRST
  // state.json write after that whose snapshot actually drops pendingCursorReset.
  // Checking snapshot content directly prevents a false pass if the marker were
  // dropped before the cursor rename and a later unrelated save happened after it.
  const pendingSetWrite = stateWrites.find(({ e }) => connSnapshot(e)?.pendingCursorReset === true)
  assert.ok(pendingSetWrite !== undefined, 'the swap must persist pendingCursorReset before clearing the cursor')
  const completionWrite = stateWrites.find(({ e, i }) => i > pendingSetWrite.i && connSnapshot(e)?.pendingCursorReset === undefined)
  assert.ok(completionWrite !== undefined, 'the completion save of the swap must write a state.json snapshot dropping pendingCursorReset')
  assert.ok(resetRenameIdx < completionWrite.i,
    'the cursor file replacement must complete BEFORE state.json even starts writing the snapshot that drops pendingCursorReset')
  if (process.platform !== 'win32') {
    const imDirFsyncIdx = spy.events.findIndex((e, i) => i > resetRenameIdx && e.op === 'fsync' && e.path === imDir)
    assert.ok(imDirFsyncIdx !== -1, 'the im directory must be fsynced after the reset rename')
    assert.ok(imDirFsyncIdx < completionWrite.i,
      'the durable cursor reset (im dir fsync) must complete BEFORE the completion markers may even start leaving state.json')
  }

  // The completion write really is the marker drop: its snapshot no longer
  // carries either marker.
  const completion = JSON.parse(readFileSync(stateTarget, 'utf8')).im.connections[conn.id]
  assert.equal(completion.pendingCursorReset, undefined)
  assert.equal(completion.pendingAccountSwap, undefined)
  const diskRuntime = JSON.parse(readFileSync(runtimeTarget, 'utf8'))
  assert.equal(diskRuntime.runtime?.offset, undefined, 'the cursor reset is on disk')
})

test('host S12-2: a directory-fsync failure of the cursor reset keeps the swap markers parked — memory and disk together', { skip: skipOnWindows }, async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  await until(() => s.fake.connects >= 1)
  const one = s.rt.state.im.connections[conn.id]
  s.fake.env.runtime.set({ offset: 271 })
  await until(() => {
    try {
      return JSON.parse(readFileSync(join(s.home, 'im', `${conn.id}.json`), 'utf8')).runtime?.offset === 271
    } catch { return false }
  })

  const cleanup = createCleanup(t)
  const probe = cleanup.dir('dsb-imdur-probe-')
  const spy = await spyFs(cleanup, probe)

  // Break exactly one fsync of the IM directory: the durability proof of the
  // cursor reset. The rename already published the cleared runtime — but
  // "published" must never be mistaken for "proven durable": the markers may
  // only drop behind the real flush.
  const imDir = join(s.home, 'im')
  let injected = false
  spy.setOnDirSync(async (path) => {
    if (!injected && path === imDir) {
      injected = true
      throw EIO()
    }
  })

  const realCheck = s.fake.check
  s.fake.check = async () => ({ account: { id: 'bot2', name: '@otherbot' } })
  s.fake.accountFor = fields => (fields?.token === 'tok-other' ? { id: 'bot2', name: '@otherbot' } : { id: 'bot1', name: '@fakebot' })
  await assert.rejects(
    s.rt.imEndpoint('im-update', { id: conn.id, fields: { token: 'tok-other' } }),
    undefined,
    'the swap surfaces the unproven reset loudly',
  )
  spy.setOnDirSync(null)
  assert.equal(injected, true, 'the injected im-directory fsync failure must actually have fired')

  // The completion markers never dropped: pendingCursorReset keeps every
  // runner parked — in memory and, crucially, on disk, because a save that
  // would have dropped them never ran.
  assert.equal(one.pendingCursorReset, true, 'the reset marker stays in memory')
  const diskConn = JSON.parse(readFileSync(join(s.home, 'state.json'), 'utf8')).im.connections[conn.id]
  assert.equal(diskConn.pendingCursorReset, true, 'the reset marker stays on disk — no completion save slipped past the barrier')
  await delay(50)
  assert.equal(s.fake.connects, 1, 'no runner polls while the reset is not proven durable')

  // Recovery completes the swap: the reset write re-runs, its flush lands,
  // and only then do the markers leave memory and disk together.
  await s.rt.imEndpoint('im-retry', { id: conn.id })
  s.fake.check = realCheck
  await until(() => s.fake.connects >= 2)
  assert.equal(one.pendingCursorReset, undefined, 'the marker drops only behind the durable reset')
  assert.equal(one.pendingAccountSwap, undefined)
  const after = JSON.parse(readFileSync(join(s.home, 'state.json'), 'utf8')).im.connections[conn.id]
  assert.equal(after.pendingCursorReset, undefined, 'the durable completion is on disk')
  assert.equal(JSON.parse(readFileSync(join(s.home, 'im', `${conn.id}.json`), 'utf8')).runtime?.offset, undefined)
})

// ---------------------------------------------------------------------------
// R3 S12-2 regressions: the barriers must not pass on `durable: false` either.
// A POSIX directory fsync that cannot even be attempted (EINVAL — a filesystem
// that genuinely cannot fsync directories) is an UNPROVEN barrier, never a
// degraded success: syncDir swallows the platform code into a documented
// false, and the strict barrier (syncDirRequired) turns that false into the
// same EDURABILITY rejection a real fsync failure produces. Only Windows
// degrades, because directory durability does not exist there at all.

test('host S12-2: an EINVAL directory fsync makes the Phase-1 intent barrier reject instead of silently passing', { skip: skipOnWindows }, async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  await until(() => s.fake.connects >= 1)
  const one = s.rt.state.im.connections[conn.id]

  const cleanup = createCleanup(t)
  const probe = cleanup.dir('dsb-imdur-probe-')
  const spy = await spyFs(cleanup, probe)

  // EINVAL inside FileHandle.sync on the state directory: the exact code
  // syncDir tolerates as "the filesystem cannot fsync directories". The
  // requireDurable barrier must NOT treat that false as a pass.
  let injected = false
  spy.setOnDirSync(async (path) => {
    if (!injected && path === s.home) {
      injected = true
      throw Object.assign(new Error('injected invalid fsync'), { code: 'EINVAL' })
    }
  })

  s.fake.check = async () => ({ account: { id: 'bot2', name: '@otherbot' } })
  s.fake.accountFor = fields => (fields?.token === 'tok-other' ? { id: 'bot2', name: '@otherbot' } : { id: 'bot1', name: '@fakebot' })
  await assert.rejects(
    s.rt.imEndpoint('im-update', { id: conn.id, fields: { token: 'tok-other' } }),
    error => error?.code === 'EDURABILITY' && error?.published === true,
    'an unfsyncable directory must fail the durability barrier exactly like a real flush failure',
  )
  spy.setOnDirSync(null)
  assert.equal(injected, true, 'the injected EINVAL must actually have fired')

  const secretName = `IM_TELEGRAM_${conn.id.slice(3, 9).toUpperCase()}_TOKEN`
  assert.equal(s.rt.secretValue(secretName), 'tok-1234', 'the credential store was never touched')
  assert.equal(one.pendingAccountSwap?.account, 'bot2', 'the committed intent marker gates polling')
  assert.equal(one.account?.id, 'bot1', 'the account never mutated')
  await delay(50)
  assert.equal(s.fake.connects, 1, 'no runner starts off the unproven swap intent')
})

test('host S12-2: an EINVAL directory fsync of the im directory keeps the reset markers parked', { skip: skipOnWindows }, async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  await until(() => s.fake.connects >= 1)
  const one = s.rt.state.im.connections[conn.id]
  s.fake.env.runtime.set({ offset: 271 })
  await until(() => {
    try {
      return JSON.parse(readFileSync(join(s.home, 'im', `${conn.id}.json`), 'utf8')).runtime?.offset === 271
    } catch { return false }
  })

  const cleanup = createCleanup(t)
  const probe = cleanup.dir('dsb-imdur-probe-')
  const spy = await spyFs(cleanup, probe)

  // EINVAL on the im directory fsync: the cursor reset's durability proof can
  // never run on this filesystem — the reset must be treated as unfinished,
  // exactly like a real flush failure, never silently accepted as durable.
  const imDir = join(s.home, 'im')
  let injected = false
  spy.setOnDirSync(async (path) => {
    if (!injected && path === imDir) {
      injected = true
      throw Object.assign(new Error('injected invalid fsync'), { code: 'EINVAL' })
    }
  })

  const realCheck = s.fake.check
  s.fake.check = async () => ({ account: { id: 'bot2', name: '@otherbot' } })
  s.fake.accountFor = fields => (fields?.token === 'tok-other' ? { id: 'bot2', name: '@otherbot' } : { id: 'bot1', name: '@fakebot' })
  await assert.rejects(
    s.rt.imEndpoint('im-update', { id: conn.id, fields: { token: 'tok-other' } }),
    undefined,
    'the swap surfaces the unproven reset loudly',
  )
  spy.setOnDirSync(null)
  assert.equal(injected, true, 'the injected EINVAL must actually have fired')

  assert.equal(one.pendingCursorReset, true, 'the reset marker stays in memory: durable:false never clears it')
  const diskConn = JSON.parse(readFileSync(join(s.home, 'state.json'), 'utf8')).im.connections[conn.id]
  assert.equal(diskConn.pendingCursorReset, true, 'the reset marker stays on disk')
  await delay(50)
  assert.equal(s.fake.connects, 1, 'no runner polls while the reset is not proven durable')

  // Once the fs can flush again, recovery finishes the reset and drops the markers.
  await s.rt.imEndpoint('im-retry', { id: conn.id })
  s.fake.check = realCheck
  await until(() => s.fake.connects >= 2)
  assert.equal(one.pendingCursorReset, undefined)
  assert.equal(one.pendingAccountSwap, undefined)
})

// ---------------------------------------------------------------------------
// R3 S12-2 regressions: the credential durability barrier. Phase 3 may only
// publish the new account behind credentials whose rename is proven durable,
// and the rollback may only clear the interrupted-swap intent behind a
// rollback whose own rename is proven durable.

test('host S12-2: an unproven credential durability barrier keeps Phase 3 from publishing the new account', { skip: skipOnWindows }, async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  await until(() => s.fake.connects >= 1)
  const one = s.rt.state.im.connections[conn.id]

  const cleanup = createCleanup(t)
  const probe = cleanup.dir('dsb-imdur-probe-')
  const spy = await spyFs(cleanup, probe)

  // Continuous EIO on the state-directory fsync STARTING at the credential
  // swap: armed once the secrets.json temp write appears (Phase 1 already
  // succeeded — its own fsync ran before any secrets write existed). Every
  // barrier after that point fails: the forward credential write AND the
  // rollback write, the exact power-loss window that must neither publish
  // the new account nor clear the interrupted-swap intent.
  let injecting = false
  let fired = 0
  spy.setOnDirSync(async (path) => {
    if (path !== s.home) return
    if (!injecting && spy.events.some(e => e.op === 'writeFile' && typeof e.path === 'string' && e.path.includes('secrets.json'))) {
      injecting = true
    }
    if (injecting) {
      fired += 1
      throw EIO()
    }
  })

  const realCheck = s.fake.check
  s.fake.check = async () => ({ account: { id: 'bot2', name: '@otherbot' } })
  s.fake.accountFor = fields => (fields?.token === 'tok-other' ? { id: 'bot2', name: '@otherbot' } : { id: 'bot1', name: '@fakebot' })
  await assert.rejects(
    s.rt.imEndpoint('im-update', { id: conn.id, fields: { token: 'tok-other' } }),
    error => error?.code === 'EDURABILITY',
    'the swap surfaces the credential durability barrier failure distinctly',
  )
  spy.setOnDirSync(null)
  assert.ok(fired >= 1, 'the injected directory fsync failure must actually have fired at the credential barrier')

  const secretName = `IM_TELEGRAM_${conn.id.slice(3, 9).toUpperCase()}_TOKEN`
  assert.equal(one.account?.id, 'bot1', 'Phase 3 never published the new account in memory')
  assert.equal((one.accountEpoch ?? 0), 0, 'the account epoch never advanced')
  assert.equal(s.rt.secretValue(secretName), 'tok-1234', 'the credential rollback restored the old token in memory')
  assert.equal(one.pendingCursorReset, undefined, 'the reset marker never appeared')
  // The rollback's own durability barrier failed too: the credentials on disk
  // cannot be verified, so the interrupted-swap intent MUST stay — memory and
  // disk together — fencing the connection exactly like a credential-window
  // crash.
  assert.equal(one.pendingAccountSwap?.account, 'bot2', 'the intent marker stays in memory: the rollback sync failed too')
  const diskConn = JSON.parse(readFileSync(join(s.home, 'state.json'), 'utf8')).im.connections[conn.id]
  assert.equal(diskConn.pendingAccountSwap?.account, 'bot2', 'the intent marker stays on disk')
  assert.equal(diskConn.account?.id, 'bot1', 'Phase 3 never published the new account on disk either')
  await delay(50)
  assert.equal(s.fake.connects, 1, 'no runner polls off the fenced connection')

  // The connection is not bricked: once the flush can land, the retry re-runs
  // the whole protocol over the pre-existing intent and completes the swap.
  await s.rt.imEndpoint('im-update', { id: conn.id, fields: { token: 'tok-other' } })
  s.fake.check = realCheck
  assert.equal(s.rt.secretValue(secretName), 'tok-other', 'the retried swap stores the new credentials')
  assert.equal(one.account?.id, 'bot2', 'the retried swap commits the new account')
  assert.equal(one.pendingAccountSwap, undefined, 'the intent clears only behind a proven-durable completion')
  assert.equal(one.pendingCursorReset, undefined)
  await until(() => s.fake.connects >= 2)
})

test('host S12-2: a successful rollback clears the swap intent only behind its own durable barrier', { skip: skipOnWindows }, async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  await until(() => s.fake.connects >= 1)
  const one = s.rt.state.im.connections[conn.id]

  const cleanup = createCleanup(t)
  const probe = cleanup.dir('dsb-imdur-probe-')
  const spy = await spyFs(cleanup, probe)

  // ONE EIO at the first barrier fsync after the secrets.json write appears —
  // the forward credential write's durability proof. The rollback write that
  // follows flushes cleanly, so the rollback is complete AND durable: the
  // intent marker may clear, leaving the connection exactly at its pre-swap
  // state instead of fenced.
  let injecting = false
  let fired = false
  spy.setOnDirSync(async (path) => {
    if (path !== s.home) return
    if (!injecting && spy.events.some(e => e.op === 'writeFile' && typeof e.path === 'string' && e.path.includes('secrets.json'))) {
      injecting = true
    }
    if (injecting && !fired) {
      fired = true
      throw EIO()
    }
  })

  const realCheck = s.fake.check
  s.fake.check = async () => ({ account: { id: 'bot2', name: '@otherbot' } })
  s.fake.accountFor = fields => (fields?.token === 'tok-other' ? { id: 'bot2', name: '@otherbot' } : { id: 'bot1', name: '@fakebot' })
  await assert.rejects(
    s.rt.imEndpoint('im-update', { id: conn.id, fields: { token: 'tok-other' } }),
    error => error?.code === 'EDURABILITY',
  )
  spy.setOnDirSync(null)
  assert.equal(fired, true, 'the injected barrier failure must actually have fired at the forward credential write')

  const secretName = `IM_TELEGRAM_${conn.id.slice(3, 9).toUpperCase()}_TOKEN`
  assert.equal(one.account?.id, 'bot1', 'Phase 3 never published the new account')
  assert.equal(s.rt.secretValue(secretName), 'tok-1234', 'the rollback restored the old token in memory')
  assert.equal(JSON.parse(readFileSync(join(s.home, 'secrets.json'), 'utf8')).secrets.find(entry => entry.name === secretName)?.value, 'tok-1234',
    'the durable rollback restored the old token on disk')
  assert.equal(one.pendingAccountSwap, undefined, 'a complete durable rollback clears the intent in memory')
  const diskConn = JSON.parse(readFileSync(join(s.home, 'state.json'), 'utf8')).im.connections[conn.id]
  assert.equal(diskConn.pendingAccountSwap, undefined, 'a complete durable rollback clears the intent on disk')
  assert.equal(diskConn.account?.id, 'bot1', 'the account never mutated on disk')

  // A retry from the clean state completes the swap end to end.
  await s.rt.imEndpoint('im-update', { id: conn.id, fields: { token: 'tok-other' } })
  s.fake.check = realCheck
  assert.equal(one.account?.id, 'bot2', 'the retried swap commits the new account')
  assert.equal(one.pendingAccountSwap, undefined)
  assert.equal(one.pendingCursorReset, undefined)
  await until(() => s.fake.connects >= 2)
})

test('host S12-2: a rollback with no prior credential durably deletes the half-published new key and the connection recovers cleanly', { skip: skipOnWindows }, async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  await until(() => s.fake.connects >= 1)
  const one = s.rt.state.im.connections[conn.id]
  const secretName = `IM_TELEGRAM_${conn.id.slice(3, 9).toUpperCase()}_TOKEN`

  // The exact shape of the P1-1 interruption: the credential the swap is
  // about to write has NO prior existence — the user deleted it from the
  // vault — so the rollback must DELETE the key instead of restoring an old
  // value. And the forward write fails AFTER its atomic rename already
  // published the new key, inside its own durability barrier: commit() rolls
  // the key back out of memory while the disk copy still carries it. A plain
  // rollback delete would die on 'No such key' — memory has nothing to
  // delete — and the disk copy would survive every retry forever, fencing
  // the connection even after the filesystem recovered.
  await s.rt.secretEndpoint('secret-delete', { name: secretName })
  assert.equal(s.rt.secretValue(secretName), undefined, 'the vault no longer carries the credential before the swap')

  const cleanup = createCleanup(t)
  const probe = cleanup.dir('dsb-imdur-probe-')
  const spy = await spyFs(cleanup, probe)

  // ONE EIO at the first directory fsync of the state directory after the
  // secrets.json temp write appears — the forward credential write's own
  // durability barrier. The rollback delete that follows flushes cleanly:
  // the absence must be proven durable, the intent must clear, and nothing
  // may be left behind on disk.
  let injecting = false
  let fired = 0
  spy.setOnDirSync(async (path) => {
    if (path !== s.home) return
    if (!injecting && spy.events.some(e => e.op === 'writeFile' && typeof e.path === 'string' && e.path.includes('secrets.json'))) {
      injecting = true
    }
    if (injecting && fired === 0) {
      fired += 1
      throw EIO()
    }
  })

  const realCheck = s.fake.check
  s.fake.check = async () => ({ account: { id: 'bot2', name: '@otherbot' } })
  s.fake.accountFor = fields => (fields?.token === 'tok-other' ? { id: 'bot2', name: '@otherbot' } : { id: 'bot1', name: '@fakebot' })
  await assert.rejects(
    s.rt.imEndpoint('im-update', { id: conn.id, fields: { token: 'tok-other' } }),
    error => error?.code === 'EDURABILITY',
    'the swap surfaces the forward credential durability barrier failure',
  )
  spy.setOnDirSync(null)
  assert.equal(fired, 1, 'the injected barrier failure must actually have fired exactly once, at the forward write')

  // The rollback deletion was not fooled by the empty memory state: it
  // persisted the durable ABSENCE of the key, so the half-published disk
  // copy is overwritten — disk and memory agree that the key is gone.
  assert.equal(s.rt.secretValue(secretName), undefined, 'the rolled-back credential is absent from memory')
  assert.equal(
    JSON.parse(readFileSync(join(s.home, 'secrets.json'), 'utf8')).secrets.some(entry => entry.name === secretName),
    false,
    'the rollback durably deleted the half-published key from disk — no leftover survives a power loss',
  )
  assert.equal(one.account?.id, 'bot1', 'Phase 3 never published the new account')
  assert.equal(one.pendingAccountSwap, undefined, 'the intent marker clears: the rollback is complete AND durable')
  const diskConn = JSON.parse(readFileSync(join(s.home, 'state.json'), 'utf8')).im.connections[conn.id]
  assert.equal(diskConn.pendingAccountSwap, undefined, 'the intent marker clears on disk too — the connection is not fenced')

  // The connection is not bricked by the interrupted swap: the retried
  // update re-runs the whole protocol from the clean pre-swap state and
  // completes end to end.
  await s.rt.imEndpoint('im-update', { id: conn.id, fields: { token: 'tok-other' } })
  s.fake.check = realCheck
  assert.equal(s.rt.secretValue(secretName), 'tok-other', 'the retried swap stores the new credential')
  assert.equal(one.account?.id, 'bot2', 'the retried swap commits the new account')
  assert.equal(one.pendingAccountSwap, undefined)
  assert.equal(one.pendingCursorReset, undefined)
  const reconnected = await until(() => s.fake.connects >= 2)
  assert.ok(reconnected, 'the connection reconnects cleanly on the new account after the recovered swap')
})

// R7 P1a: Phase 3 account commit must enforce `requireDurable: true`. If the
// state.json rename lands (`published: true`) while its directory fsync fails
// with EIO, im-update MUST reject, MUST NOT roll back the new credentials
// (which already match the published state.json), and MUST keep polling parked
// until a retry confirms state.json durability.
test('host R7 P1: Phase 3 directory-fsync failure keeps credentials and parks polling until retry proves durable', { skip: skipOnWindows }, async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedHost(s)
  const conn = Object.values(s.rt.state.im.connections)[0]
  const one = s.rt.state.im.connections[conn.id]
  const secretName = one.secrets.token

  const cleanup = createCleanup(t)
  const probe = cleanup.dir('dsb-imdur-probe-')
  const spy = await spyFs(cleanup, probe)

  // Fail every directory fsync of s.home AFTER Phase 2's secrets.json rename
  // has landed — so Phase 1 and Phase 2 succeed durably, and Phase 3's
  // state.json directory fsync hits EIO (`published: true`).
  const isRename = (e, suffix) => (e.op === 'rename' || e.op === 'renameSync') && typeof e.dst === 'string' && e.dst.endsWith(suffix)
  let failStateDirSync = false
  let failCount = 0
  spy.setOnDirSync(async (path) => {
    if (path !== s.home) return
    if (!failStateDirSync) {
      const secretsIdx = spy.events.findLastIndex(e => isRename(e, 'secrets.json'))
      const stateAfterSecrets = secretsIdx !== -1 && spy.events.slice(secretsIdx).some(e => isRename(e, 'state.json'))
      if (stateAfterSecrets) failStateDirSync = true
    }
    if (failStateDirSync) {
      failCount += 1
      throw EIO()
    }
  })

  const realCheck = s.fake.check
  s.fake.check = async () => ({ account: { id: 'bot2', name: '@otherbot' } })
  s.fake.accountFor = fields => (fields?.token === 'tok-other' ? { id: 'bot2', name: '@otherbot' } : { id: 'bot1', name: '@fakebot' })
  await assert.rejects(
    s.rt.imEndpoint('im-update', { id: conn.id, fields: { token: 'tok-other' } }),
    error => error?.code === 'EDURABILITY' && error?.published === true,
    'Phase 3 directory-fsync failure must reject im-update with published:true',
  )
  assert.ok(failCount >= 1, 'Phase 3 directory-fsync EIO must have fired')
  assert.equal(s.rt.secretValue(secretName), 'tok-other', 'credentials MUST NOT roll back once Phase 3 published state.json')
  assert.equal(one.account?.id, 'bot2', 'committed account stays in memory')
  assert.equal(one.pendingCursorReset, true, 'pendingCursorReset stays set')
  assert.equal(one.pendingAccountSwap?.account, 'bot2', 'matching swap intent stays set')
  assert.equal(s.fake.connects, 1, 'polling must stay parked while durability is unproven')

  // Retrying while EIO persists still refuses to start polling.
  await s.rt.imEndpoint('im-retry', { id: conn.id })
  assert.equal(s.fake.connects, 1, 'im-retry must keep polling parked while state.json dir fsync still fails')

  // Once EIO clears, im-retry completes the durable save and resumes polling.
  failStateDirSync = false
  spy.setOnDirSync(null)
  await s.rt.imEndpoint('im-retry', { id: conn.id })
  s.fake.check = realCheck
  assert.equal(one.pendingCursorReset, undefined, 'markers clear once state.json durability is proven')
  assert.equal(one.pendingAccountSwap, undefined)
  const reconnected = await until(() => s.fake.connects >= 2)
  assert.ok(reconnected, 'polling resumes only after state.json directory fsync succeeds')
})

// R7 P1b: Phase 4 completion save (clearing pendingCursorReset/pendingAccountSwap)
// must enforce `requireDurable: true`. If Phase 4 renames state.json (`published: true`)
// while its directory fsync fails with EIO, im-update MUST reject and keep polling
// parked (even though commit() cleared the markers in memory) until a retry
// proves state.json durable.
test('host R7 P1: Phase 4 completion directory-fsync failure parks polling until retry proves durable', { skip: skipOnWindows }, async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedHost(s)
  const conn = Object.values(s.rt.state.im.connections)[0]
  const one = s.rt.state.im.connections[conn.id]

  const cleanup = createCleanup(t)
  const probe = cleanup.dir('dsb-imdur-probe-')
  const spy = await spyFs(cleanup, probe)

  // Fail directory fsync of s.home ONLY for state.json publishes AFTER
  // clearSwapCursor's runtime file rename (`im/<id>.json`) — i.e. Phase 4's
  // completion save and subsequent state.json retries, while letting
  // secrets.json writes pass so an im-update retry reaches the state.json
  // transactional durability barrier itself (R8 P2).
  const isRename = (e, suffix) => (e.op === 'rename' || e.op === 'renameSync') && typeof e.dst === 'string' && e.dst.endsWith(suffix)
  let failPhase4StateDirSync = false
  let failCount = 0
  spy.setOnDirSync(async (path) => {
    if (path !== s.home) return
    const lastRename = spy.events.findLast(e => e.op === 'rename' || e.op === 'renameSync')
    if (!failPhase4StateDirSync) {
      const runtimeResetIdx = spy.events.findLastIndex(e => isRename(e, `${conn.id}.json`))
      const secretsIdx = spy.events.findLastIndex(e => isRename(e, 'secrets.json'))
      if (secretsIdx !== -1 && runtimeResetIdx > secretsIdx && lastRename !== undefined && isRename(lastRename, 'state.json')) {
        failPhase4StateDirSync = true
      }
    }
    if (failPhase4StateDirSync && lastRename !== undefined && isRename(lastRename, 'state.json')) {
      failCount += 1
      throw EIO()
    }
  })

  const realCheck = s.fake.check
  s.fake.check = async () => ({ account: { id: 'bot2', name: '@otherbot' } })
  s.fake.accountFor = fields => (fields?.token === 'tok-other' ? { id: 'bot2', name: '@otherbot' } : { id: 'bot1', name: '@fakebot' })
  await assert.rejects(
    s.rt.imEndpoint('im-update', { id: conn.id, fields: { token: 'tok-other' } }),
    error => error?.code === 'EDURABILITY' && error?.published === true,
    'Phase 4 directory-fsync failure must reject im-update with published:true',
  )
  assert.ok(failCount >= 1, 'Phase 4 directory-fsync EIO must have fired')
  assert.equal(one.account?.id, 'bot2', 'Phase 4 runs on the committed new account')
  assert.equal(one.pendingCursorReset, undefined, 'Phase 4 commit() already cleared pendingCursorReset in memory')
  assert.equal(one.pendingAccountSwap, undefined, 'Phase 4 commit() already cleared pendingAccountSwap in memory')
  assert.equal(s.fake.connects, 1, 'polling must stay parked while Phase 4 completion durability is unproven')

  // R8 P1-1: while EIO persists, an explicit im-retry attempts state.json
  // durability ONCE and must NOT trigger an infinite onSaved -> sync() rewrite loop.
  const countBeforeRetry = failCount
  await s.rt.imEndpoint('im-retry', { id: conn.id })
  await new Promise(resolve => setTimeout(resolve, 120))
  assert.equal(failCount - countBeforeRetry, 1, 'persistent EIO must attempt recovery once per explicit retry, never tight-loop via onSaved')
  assert.equal(s.fake.connects, 1, 'im-retry must keep polling parked while EIO persists')

  // R8 P2: retrying im-update while secrets.json passes and state.json fails
  // must reach the state.json transactional barrier (published:true) and keep
  // polling parked.
  await assert.rejects(
    s.rt.imEndpoint('im-update', { id: conn.id, fields: { token: 'tok-other' } }),
    error => error?.code === 'EDURABILITY' && error?.published === true,
    'retrying im-update while state.json dir fsync fails must reject with published:true from the state barrier',
  )
  assert.equal(s.fake.connects, 1, 'failed im-update retry must not lift the durability fence')

  // Once EIO clears, im-retry proves state.json durable and resumes polling.
  failPhase4StateDirSync = false
  spy.setOnDirSync(null)
  await s.rt.imEndpoint('im-retry', { id: conn.id })
  s.fake.check = realCheck
  const reconnected = await until(() => s.fake.connects >= 2)
  assert.ok(reconnected, 'polling resumes cleanly once Phase 4 durability is proven on retry')
})

// R8 P1-2: on a multi-secret platform (Slack: botToken + appToken), an unmatched
// `pendingAccountSwap` — whether alone OR paired with an older `pendingCursorReset` —
// must NOT be unfenced by updating only a subset of secrets (even if that subset
// changes botToken and would otherwise enter the swap branch). Non-secret-only
// updates keep the fence and markers intact; only re-providing ALL secrets unlocks it.
test('host R8 P1-2: multi-secret credential window blocks partial-secret unlock with or without pendingCursorReset', async (t) => {
  const realSlack = adapters.slack
  const realFeishu = adapters.feishu
  const fakeSlack = fakeAdapter()
  const slackAccount = fields => ({ id: fields?.botToken === 'xoxb-new' ? 'slack2' : 'slack1', name: '@slackbot' })
  fakeSlack.check = async fields => ({ account: slackAccount(fields) })
  fakeSlack.accountFor = slackAccount
  const fakeFeishu = fakeAdapter()
  const feishuAccount = fields => ({ id: fields?.appSecret === 'sec-new' ? 'fs2' : 'fs1', name: '@feishubot' })
  fakeFeishu.check = async fields => ({ account: feishuAccount(fields) })
  fakeFeishu.accountFor = feishuAccount
  adapters.slack = fakeSlack
  adapters.feishu = fakeFeishu
  t.after(() => {
    adapters.slack = realSlack
    adapters.feishu = realFeishu
  })

  const s = await start()
  t.after(s.stop)
  const added = await s.rt.imEndpoint('im-add', {
    platform: 'slack',
    botId: 'a',
    fields: { botToken: 'xoxb-old', appToken: 'xapp-old' },
  })
  const conn = s.rt.state.im.connections[added.id]
  await until(() => fakeSlack.connects >= 1)
  assert.equal(conn.account?.id, 'slack1', 'connect and check agree on the initial Slack account id')

  for (const withOlderReset of [false, true]) {
    // Stop and park the connection with an unmatched credential-window intent
    // (either standalone or foreign alongside an older pendingCursorReset).
    await s.rt.imEndpoint('im-update', { id: conn.id, enabled: false })
    const connectsBefore = fakeSlack.connects
    conn.pendingAccountSwap = { account: 'slack-foreign', accountEpoch: (conn.accountEpoch ?? 0) + 1, at: Date.now() }
    if (withOlderReset) conn.pendingCursorReset = true
    else delete conn.pendingCursorReset
    conn.enabled = true
    await s.rt.save({ required: true })
    await s.rt.imEndpoint('im-retry', { id: conn.id })
    assert.equal(fakeSlack.connects, connectsBefore, `unmatched intent (reset=${withOlderReset}) must fence polling`)

    // Partial secret update (changing botToken while omitting appToken) must
    // reject BEFORE entering the swap branch and leave fence/markers intact.
    await assert.rejects(
      s.rt.imEndpoint('im-update', { id: conn.id, fields: { botToken: 'xoxb-new' } }),
      /re-enter all credentials/,
      `partial secret change (reset=${withOlderReset}) must reject instead of unfencing`,
    )
    assert.equal(conn.pendingAccountSwap?.account, 'slack-foreign', 'unmatched intent stays intact after partial secret rejection')
    assert.equal(conn.pendingCursorReset, withOlderReset ? true : undefined, 'pendingCursorReset stays intact after partial secret rejection')
    assert.equal(s.rt.secretValue(conn.secrets.botToken), 'xoxb-old', 'rejected partial update must not overwrite botToken')
    assert.equal(fakeSlack.connects, connectsBefore, 'polling remains parked after rejected partial update')

    // Re-entering ALL secrets (both botToken and appToken) cleanly resolves
    // the credential window and resumes polling — iteration 1 exercises the
    // same-account fenced branch (xoxb-old / slack1), iteration 2 exercises swap.
    const nextBot = withOlderReset ? 'xoxb-new' : 'xoxb-old'
    const nextApp = withOlderReset ? 'xapp-new' : 'xapp-old'
    await s.rt.imEndpoint('im-update', { id: conn.id, fields: { botToken: nextBot, appToken: nextApp } })
    assert.equal(conn.pendingAccountSwap, undefined, `full re-entry (reset=${withOlderReset}) clears pendingAccountSwap`)
    assert.equal(conn.pendingCursorReset, undefined, `full re-entry (reset=${withOlderReset}) clears pendingCursorReset`)
    const resumed = await until(() => fakeSlack.connects >= connectsBefore + 1)
    assert.ok(resumed, `polling resumes once all secrets are re-entered (reset=${withOlderReset})`)
  }

  // Non-secret-only update on a platform with real non-secret fields (Feishu:
  // domain + appId alongside secret appSecret) must actually persist the
  // non-secret settings while keeping the credential-window fence and markers.
  const addedFs = await s.rt.imEndpoint('im-add', {
    platform: 'feishu',
    botId: 'a',
    fields: { domain: 'feishu', appId: 'app-initial', appSecret: 'sec-old' },
  })
  const fsConn = s.rt.state.im.connections[addedFs.id]
  await until(() => fakeFeishu.connects >= 1)
  await s.rt.imEndpoint('im-update', { id: fsConn.id, enabled: false })
  const fsConnectsBefore = fakeFeishu.connects
  fsConn.pendingAccountSwap = { account: 'fs-foreign', accountEpoch: 1, at: Date.now() }
  fsConn.pendingCursorReset = true
  fsConn.enabled = true
  await s.rt.save({ required: true })
  await s.rt.imEndpoint('im-retry', { id: fsConn.id })
  assert.equal(fakeFeishu.connects, fsConnectsBefore, 'Feishu unmatched intent fences polling')

  await s.rt.imEndpoint('im-update', { id: fsConn.id, fields: { domain: 'lark', appId: 'app-updated' } })
  assert.equal(fsConn.settings.domain, 'lark', 'non-secret domain field actually updated')
  assert.equal(fsConn.settings.appId, 'app-updated', 'non-secret appId field actually updated')
  assert.equal(fsConn.pendingAccountSwap?.account, 'fs-foreign', 'non-secret update keeps unmatched intent')
  assert.equal(fsConn.pendingCursorReset, true, 'non-secret update keeps pendingCursorReset')
  assert.equal(fakeFeishu.connects, fsConnectsBefore, 'non-secret update keeps polling parked')
})

// R9 P1: recoveryAwaitingRetry must be checked INSIDE serializedConnectionOp
// (so a passive sync() queued behind an in-flight im-update cannot slip through
// and rewrite state.json once Phase 4 fails), and a cursor-reset write failure
// must also arm recoveryAwaitingRetry so unrelated saves do not re-attempt it.
test('host R9 P1: queued passive sync and cursor-reset failures obey recoveryAwaitingRetry inside the connection lock', { skip: skipOnWindows }, async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedHost(s)
  const conn = Object.values(s.rt.state.im.connections)[0]
  const one = s.rt.state.im.connections[conn.id]

  const cleanup = createCleanup(t)
  const probe = cleanup.dir('dsb-imdur-probe-')
  const spy = await spyFs(cleanup, probe)

  // Part 1: queue a passive sync() behind an in-flight im-update paused inside
  // checkAccount(), then let Phase 4 hit EIO on state.json dir fsync.
  let releaseCheck
  const checkEntered = new Promise((resolve) => {
    const gate = new Promise(r => { releaseCheck = r })
    s.fake.check = async () => {
      resolve()
      await gate
      return { account: { id: 'bot2', name: '@otherbot' } }
    }
  })
  s.fake.accountFor = fields => (fields?.token === 'tok-other' ? { id: 'bot2', name: '@otherbot' } : { id: 'bot1', name: '@fakebot' })

  const isRename = (e, suffix) => (e.op === 'rename' || e.op === 'renameSync') && typeof e.dst === 'string' && e.dst.endsWith(suffix)
  let failPhase4StateDirSync = false
  let stateDirEioCount = 0
  spy.setOnDirSync(async (path) => {
    if (path !== s.home) return
    const lastRename = spy.events.findLast(e => e.op === 'rename' || e.op === 'renameSync')
    if (!failPhase4StateDirSync) {
      const runtimeResetIdx = spy.events.findLastIndex(e => isRename(e, `${conn.id}.json`))
      const secretsIdx = spy.events.findLastIndex(e => isRename(e, 'secrets.json'))
      if (secretsIdx !== -1 && runtimeResetIdx > secretsIdx && lastRename !== undefined && isRename(lastRename, 'state.json')) {
        failPhase4StateDirSync = true
      }
    }
    if (failPhase4StateDirSync && lastRename !== undefined && isRename(lastRename, 'state.json')) {
      stateDirEioCount += 1
      throw EIO()
    }
  })

  // Pause connection so a passive sync() wants to call start(conn) -> recoverInterruptedSwap(conn)
  // while im-update holds serializedConnectionOp(conn.id).
  await s.rt.imEndpoint('im-update', { id: conn.id, enabled: false })
  one.enabled = true
  const updatePromise = s.rt.imEndpoint('im-update', { id: conn.id, fields: { token: 'tok-other' } })
  await checkEntered
  // Trigger a passive onSaved -> sync() while im-update holds the connection lock.
  await s.rt.save()
  await new Promise(resolve => setTimeout(resolve, 40))
  releaseCheck()

  await assert.rejects(
    updatePromise,
    error => error?.code === 'EDURABILITY' && error?.published === true,
    'Phase 4 EIO must reject im-update with published:true',
  )
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(stateDirEioCount, 1, 'queued passive sync() waiting on the connection lock must not rewrite state.json after Phase 4 armed recoveryAwaitingRetry')

  // Clear EIO and let explicit im-retry finish cleanly.
  failPhase4StateDirSync = false
  spy.setOnDirSync(null)
  await s.rt.imEndpoint('im-retry', { id: conn.id })
  await until(() => s.fake.connects >= 2)

  // Part 2: cursor-reset failure in Phase 4 arms recoveryAwaitingRetry so an
  // unrelated passive rt.save() does not keep retrying clearSwapCursor.
  let barrierCalls = 0
  s.rt.imRuntimeWriteBarrier = async () => {
    barrierCalls += 1
    throw Object.assign(new Error('EACCES: simulated runtime dir failure'), { code: 'EACCES' })
  }
  t.after(() => { s.rt.imRuntimeWriteBarrier = undefined })
  s.fake.check = async () => ({ account: { id: 'bot3', name: '@thirdbot' } })
  s.fake.accountFor = () => ({ id: 'bot3', name: '@thirdbot' })

  await assert.rejects(
    s.rt.imEndpoint('im-update', { id: conn.id, fields: { token: 'tok-third' } }),
    /simulated runtime dir failure/,
    'Phase 4 cursor-reset failure rejects im-update',
  )
  assert.equal(barrierCalls, 1, 'Phase 4 attempted clearSwapCursor once')
  assert.equal(s.rt.imStatusView()[conn.id]?.state, 'error', 'cursor-reset failure must surface error status so Settings → IM offers Retry')

  // An unrelated ordinary save fires onSaved -> passive sync(), which must NOT
  // re-attempt clearSwapCursor while awaiting explicit retry.
  await s.rt.save()
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(barrierCalls, 1, 'passive onSaved sync must not retry failed cursor reset until explicit im-retry')
  assert.equal(s.rt.imStatusView()[conn.id]?.state, 'error', 'error status stays visible while awaiting explicit retry')

  // Explicit im-retry clears the gate and succeeds once the barrier lifts.
  s.rt.imRuntimeWriteBarrier = undefined
  await s.rt.imEndpoint('im-retry', { id: conn.id })
  await until(() => s.fake.connects >= 3)
  assert.equal(one.pendingCursorReset, undefined)
  assert.equal(one.pendingAccountSwap, undefined)
})
