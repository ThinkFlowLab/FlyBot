import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import slack from '../src/host/im/platforms/slack.js'
import { fakeContext } from './fake-ctx.js'
import { fakeWsServer } from './fake-ws.js'

// Slack's Socket Mode events carry the channel id, never the channel's name, so
// the adapter reads it once per channel through conversations.info. These tests
// pin the whole title contract of #3182: the read speaks Slack's real wire
// format (GET with query parameters — conversations.info answers a JSON POST
// body with invalid_content_type), one lookup per channel per connection, the
// id as the fallback when the name cannot be read, and no caching of failures.

// A fake Slack like im-slack.test.js, except the HTTP side understands every
// encoding Slack speaks: JSON POST bodies, empty bodies, and GET query strings
// (what conversations.info uses). `replies` may hold a promise or a function
// returning one for answers that arrive late.
async function fakeSlack() {
  const calls = []
  const replies = {}
  const packets = []
  const acks = []
  const http = createServer((req, res) => {
    let raw = ''
    req.on('data', chunk => { raw += chunk })
    req.on('end', () => {
      void (async () => {
        const url = new URL(req.url, 'http://fixture')
        const method = url.pathname.slice(1)
        let params = {}
        if (raw !== '') {
          try { params = JSON.parse(raw) } catch {
            // x-www-form-urlencoded bodies (files.getUploadURLExternal) parse as pairs.
            params = Object.fromEntries(new URLSearchParams(raw))
          }
        } else if ([...url.searchParams.keys()].length > 0) {
          params = Object.fromEntries(url.searchParams)
        }
        const call = {
          method, params,
          auth: req.headers.authorization,
          httpMethod: req.method,
          contentType: req.headers['content-type'] ?? '',
          query: url.search,
          body: raw,
        }
        calls.push(call)
        let answer = replies[method]
        if (answer === undefined && method === 'auth.test') answer = { result: { ok: true, user_id: 'U81', user: 'fakebot' } }
        if (answer === undefined && method === 'apps.connections.open') answer = { result: { ok: true, url: wss.url } }
        if (typeof answer === 'function') answer = answer(params, call)
        if (answer instanceof Promise) answer = await answer.catch(() => ({ error: 'internal_error' }))
        if (answer === undefined) answer = { result: { ok: true, ts: '1700.1' } }
        if (answer.raw !== undefined) {
          res.writeHead(answer.status ?? 200, { 'content-type': 'text/html', ...answer.headers })
          res.end(answer.raw)
          return
        }
        if (answer.error) {
          res.writeHead(200, { 'content-type': 'application/json', ...answer.headers })
          res.end(JSON.stringify({ ok: false, error: answer.error }))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(answer.result))
      })().catch(() => { try { res.destroy() } catch { /* down */ } })
    })
  })
  const wss = await fakeWsServer({
    onSocket(ws) {
      ws.on('message', (data) => {
        const packet = JSON.parse(data)
        packets.push(packet)
        if (packet.envelope_id !== undefined) acks.push(packet.envelope_id)
      })
      ws.send(JSON.stringify({ type: 'hello' }))
    },
  })
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve))
  return {
    api: `http://127.0.0.1:${http.address().port}`,
    wsUrl: wss.url,
    calls, replies, packets, acks,
    sockets: wss.sockets,
    push: (ws, packet) => ws.send(JSON.stringify(packet)),
    close: () => { wss.close(); http.closeAllConnections?.(); http.close() },
  }
}

const env = (fake) => ({
  fetch: globalThis.fetch,
  WebSocket: globalThis.WebSocket,
  config: { api: fake.api },
  runtime: { get: () => ({}), set: () => {} },
  log: { warn() {} },
})
const FIELDS = { appToken: 'xapp-a', botToken: 'xoxb-b' }

const until = async (fn, tries = 80) => {
  for (let at = 0; at < tries; at += 1) {
    const value = await fn()
    if (value !== undefined && value !== false) return value
    await new Promise(done => setTimeout(done, 50))
  }
  return undefined
}

const envelope = (payload) => ({ envelope_id: `e${Math.random()}`, type: 'events_api', payload: { type: 'event_callback', event: payload } })
const mention = (channel, text = `<@U81> hi`, ts = `${Math.random()}`) => envelope({ type: 'app_mention', channel, user: 'U2', text, ts })
const lookups = (fake, channel) => fake.calls.filter(call => call.method === 'conversations.info' && (channel === undefined || call.params.channel === channel))

test('a group app_mention is titled by conversations.info over a GET with query parameters', async (t) => {
  const fake = await fakeSlack()
  fake.replies['conversations.info'] = params => ({ result: { ok: true, channel: { id: params.channel, name: 'engineering' } } })
  const messages = []
  const handle = slack.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, mention('C1'))
  await until(() => messages.length === 1)
  assert.equal(messages[0].chat.kind, 'group')
  assert.equal(messages[0].chat.title, 'engineering', 'the group chat is titled by the real channel name')
  const info = lookups(fake, 'C1')
  assert.equal(info.length, 1, 'conversations.info was called once')
  assert.equal(info[0].httpMethod, 'GET', 'conversations.info is a GET — Slack rejects JSON bodies on it')
  assert.equal(info[0].query, '?channel=C1', 'the channel id rides the query string')
  assert.equal(info[0].body, '', 'no JSON body is posted')
  assert.ok(!info[0].contentType.includes('application/json'), 'no application/json content type')
  assert.equal(info[0].auth, 'Bearer xoxb-b')
})

test('back-to-back mentions share one lookup and later messages reuse the cached name', async (t) => {
  const fake = await fakeSlack()
  let release
  const gate = new Promise(done => { release = done })
  let answerCount = 0
  fake.replies['conversations.info'] = params => gate.then(() => {
    answerCount += 1
    return { result: { ok: true, channel: { id: params.channel, name: 'engineering' } } }
  })
  const messages = []
  const handle = slack.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  // Three mentions of the same channel before the first lookup has answered:
  // single-flight means exactly one HTTP call serves all three.
  fake.push(ws, mention('C1', '<@U81> one', '1.0'))
  fake.push(ws, mention('C1', '<@U81> two', '2.0'))
  fake.push(ws, mention('C1', '<@U81> three', '3.0'))
  await until(() => lookups(fake, 'C1').length === 1)
  release()
  await until(() => messages.length === 3)
  assert.deepEqual(messages.map(msg => msg.text), ['one', 'two', 'three'], 'socket order survives the shared lookup')
  assert.equal(lookups(fake, 'C1').length, 1, 'back-to-back mentions share one conversations.info call')
  assert.equal(answerCount, 1)
  assert.ok(messages.every(msg => msg.chat.title === 'engineering'))
  // Once the name is cached it is never read again for the life of the connection.
  fake.push(ws, mention('C1', '<@U81> four', '4.0'))
  await until(() => messages.length === 4)
  assert.equal(messages[3].chat.title, 'engineering')
  assert.equal(lookups(fake, 'C1').length, 1, 'the cached name is reused without another call')
})

test('a failed lookup falls back to the channel id and is not cached', async () => {
  for (const [label, failure] of [
    ['missing_scope', { error: 'missing_scope' }],
    ['an HTTP 500 outage page', { status: 500, raw: '<html><body>Internal Server Error</body></html>' }],
  ]) {
    const fake = await fakeSlack()
    let available = false
    fake.replies['conversations.info'] = params => (available
      ? { result: { ok: true, channel: { id: params.channel, name: 'engineering' } } }
      : failure)
    const messages = []
    const handle = slack.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
    const ws = await until(() => fake.sockets[0])
    fake.push(ws, mention('C1', '<@U81> first', '1.0'))
    await until(() => messages.length === 1)
    assert.equal(messages[0].chat.title, 'C1', `${label}: the title falls back to the channel id, never ''`)
    assert.equal(messages[0].chat.kind, 'group')
    // The failure is not cached: once the scope or the network recovers, the
    // very next message resolves the real name.
    available = true
    fake.push(ws, mention('C1', '<@U81> second', '2.0'))
    await until(() => messages.length === 2)
    assert.equal(messages[1].chat.title, 'engineering', `${label}: the retry upgrades to the real name`)
    assert.equal(lookups(fake, 'C1').length, 2, 'the failed lookup was retried instead of cached')
    handle.stop()
    await fake.close()
  }
})

test('a nameless channel answer falls back to the id and is retried', async (t) => {
  const fake = await fakeSlack()
  let named = false
  fake.replies['conversations.info'] = params => ({ result: { ok: true, channel: { id: params.channel, name: named ? 'engineering' : '' } } })
  const messages = []
  const handle = slack.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, mention('G1', '<@U81> first', '1.0'))
  await until(() => messages.length === 1)
  assert.equal(messages[0].chat.title, 'G1', 'an empty name falls back to the channel id')
  named = true
  fake.push(ws, mention('G1', '<@U81> second', '2.0'))
  await until(() => messages.length === 2)
  assert.equal(messages[1].chat.title, 'engineering', 'the empty answer is not cached either')
  assert.equal(lookups(fake, 'G1').length, 2)
})

test('a direct message never calls conversations.info and keeps its empty title', async (t) => {
  const fake = await fakeSlack()
  fake.replies['conversations.info'] = params => ({ result: { ok: true, channel: { id: params.channel, name: 'should-not-be-read' } } })
  const messages = []
  const handle = slack.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, envelope({ type: 'message', channel_type: 'im', channel: 'D1', user: 'U2', text: 'hello', ts: '1.0' }))
  await until(() => messages.length === 1)
  await new Promise(done => setTimeout(done, 150))
  assert.equal(messages[0].chat.kind, 'direct')
  assert.equal(messages[0].chat.title, '', 'a DM keeps the empty title the settings reads as a direct message')
  assert.equal(lookups(fake).length, 0, 'no conversations.info call for a direct message')
})

test('a block_actions press in a channel is a group action titled by the channel', async (t) => {
  const fake = await fakeSlack()
  fake.replies['conversations.info'] = params => ({ result: { ok: true, channel: { id: params.channel, name: 'from-api' } } })
  const actions = []
  const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: async action => { actions.push(action) }, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  const press = (payload) => fake.push(ws, { envelope_id: `ev${Math.random()}`, type: 'interactive', payload })
  const base = { type: 'block_actions', user: { id: 'U2', name: 'Fei' }, actions: [{ action_id: 'b0', value: 'q:q1:0' }], message: { ts: '9.9' } }
  // A press in a public channel carries its id and its name.
  press({ ...base, channel: { id: 'C1', name: 'engineering' } })
  // A press from a modal or an older payload has the id only; the name is read
  // once through conversations.info.
  press({ ...base, channel: { id: 'C9' } })
  press({ ...base, channel: { id: 'D1' } })
  // A container-only payload (message_action-style) still resolves its channel.
  press({ ...base, container: { type: 'message', channel_id: 'G2' }, channel: undefined })
  await until(() => actions.length === 4)
  assert.deepEqual(actions.map(action => action.chat.kind), ['group', 'group', 'direct', 'group'], 'the id prefix decides the kind')
  assert.deepEqual(actions.map(action => action.chat.key), ['C1', 'C9', 'D1', 'G2'])
  assert.equal(actions[0].chat.title, 'engineering', 'the payload name is used as-is')
  assert.equal(actions[1].chat.title, 'from-api', 'a missing name is resolved through conversations.info')
  assert.equal(actions[2].chat.title, '', 'a DM press keeps the empty title')
  assert.equal(actions[3].chat.title, 'from-api', 'the container channel id is a fallback key')
  assert.equal(lookups(fake, 'C1').length, 0, 'the payload name saves the lookup')
  assert.equal(lookups(fake, 'C9').length, 1)
  assert.equal(lookups(fake, 'D1').length, 0, 'no lookup for a direct channel')
  assert.equal(lookups(fake, 'G2').length, 1)
  assert.ok(actions.every(action => action.data === 'q:q1:0' && action.messageId === '9.9'))
})

test('a block_actions press in a channel the API cannot read falls back to the id', async (t) => {
  const fake = await fakeSlack()
  fake.replies['conversations.info'] = { error: 'missing_scope' }
  const actions = []
  const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: async action => { actions.push(action) }, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, {
    envelope_id: 'ev1', type: 'interactive',
    payload: { type: 'block_actions', channel: { id: 'C1' }, user: { id: 'U2', name: 'Fei' }, actions: [{ action_id: 'b0', value: 'q:q1:0' }], message: { ts: '9.9' } },
  })
  await until(() => actions.length === 1)
  assert.equal(actions[0].chat.kind, 'group')
  assert.equal(actions[0].chat.title, 'C1', 'the fallback is the channel id, never an empty string')
})

test('stop() drops a message whose channel lookup is still in flight', async (t) => {
  const fake = await fakeSlack()
  let release
  const gate = new Promise(done => { release = done })
  fake.replies['conversations.info'] = params => gate.then(() => ({ result: { ok: true, channel: { id: params.channel, name: 'late' } } }))
  const messages = []
  const handle = slack.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, mention('C1', '<@U81> hi', '1.0'))
  await until(() => lookups(fake, 'C1').length === 1)
  handle.stop()
  release()
  await new Promise(done => setTimeout(done, 200))
  assert.equal(messages.length, 0, 'a message whose lookup outlives stop() is never delivered')
})

test('the title cache is bounded: the least recently used channel is read again', async (t) => {
  const fake = await fakeSlack()
  fake.replies['conversations.info'] = params => ({ result: { ok: true, channel: { id: params.channel, name: `room-${params.channel}` } } })
  const messages = []
  const handle = slack.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  // 501 distinct channels overflow the 500-entry cache, evicting C0 — the oldest.
  for (let index = 0; index <= 500; index += 1) {
    fake.push(ws, mention(`C${index}`, `<@U81> m${index}`, `${index}.0`))
  }
  await until(() => messages.length === 501, 200)
  assert.equal(lookups(fake).length, 501, 'every new channel is read once')
  // A repeat of the newest channel hits the cache; a repeat of the evicted
  // oldest one is read again.
  fake.push(ws, mention('C500', '<@U81> again', '600.0'))
  await until(() => messages.length === 502)
  assert.equal(lookups(fake, 'C500').length, 1, 'the cached channel is not read again')
  fake.push(ws, mention('C0', '<@U81> again', '601.0'))
  await until(() => messages.length === 503, 200)
  assert.equal(lookups(fake, 'C0').length, 2, 'the evicted channel is read again')
  assert.equal(messages[502].chat.title, 'room-C0')
})

test('im/index.js upgrades a stored chat title from the id fallback to the resolved name', async (t) => {
  // The whole loop end to end: the first mention arrives while the bot lacks
  // channels:read, so the chat is stored under its channel id; the scope is
  // fixed, the next mention resolves the real name, and the connection's
  // recorded title follows it — never "Direct message" again.
  const fake = await fakeSlack()
  let scoped = false
  fake.replies['conversations.info'] = params => (scoped
    ? { result: { ok: true, channel: { id: params.channel, name: `room-${params.channel}` } } }
    : { error: 'missing_scope' })
  const home = mkdtempSync(join(tmpdir(), 'dsb-im-slack-title-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['a'],
    bots: { a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 } },
    rooms: {}, agents: {}, exchanges: [], exchangeTurns: {}, questions: {}, prefs: {}, revision: 0,
  }))
  const ctx = fakeContext()
  Object.assign(ctx, {
    llm: { listProviders: () => [] },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async () => ({ id: 'w1' }), archiveSession: async () => {} },
    sessionController: {
      prompt: async () => ({ ok: true }),
      resolveAgent: async sessionId => ({
        id: sessionId,
        session: { id: sessionId, requestHeader: () => undefined },
        followup() {}, steer() {}, cancel() {},
        inbox: { nextStep: [], nextTurn: [], remove: () => false },
        async whenIdle() {},
      }),
      selectModel: async () => {},
    },
    sessions: { flush: async () => {} },
  })
  const rt = createRuntime(ctx, { home, im: { slack: { api: fake.api } } })
  t.after(async () => {
    await ctx.dispose()
    fake.close()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  const conn = await rt.imEndpoint('im-add', { platform: 'slack', botId: 'a', fields: FIELDS })
  rt.state.im.connections[conn.id].paired.push({ id: 'U2', name: 'U2', at: 1 })
  await rt.save()
  const ws = await until(() => fake.sockets[0])
  await until(() => rt.imStatusView()[conn.id]?.state === 'ready')
  const one = () => rt.state.im.connections[conn.id]

  fake.push(ws, mention('C1', '<@U81> first', '1700.1'))
  await until(() => one().chats?.C1 !== undefined && lookups(fake, 'C1').length === 1)
  assert.equal(one().chats.C1.kind, 'group')
  assert.equal(one().chats.C1.title, 'C1', 'missing_scope stores the channel id, never an empty title')

  scoped = true
  fake.push(ws, mention('C1', '<@U81> second', '1700.2'))
  await until(() => one().chats.C1.title === 'room-C1')
  assert.equal(one().chats.C1.title, 'room-C1', 'the stored title upgrades once the scope is fixed')
  assert.equal(lookups(fake, 'C1').length, 2, 'the failed lookup was retried')

  // A different channel is titled on first sight, so two bound channels never
  // collapse into one indistinguishable "Direct message" row.
  fake.push(ws, mention('C2', '<@U81> third', '1700.3'))
  await until(() => one().chats?.C2 !== undefined)
  assert.equal(one().chats.C2.title, 'room-C2')
  assert.notEqual(one().chats.C1.title, one().chats.C2.title, 'two channels stay distinguishable')
})
