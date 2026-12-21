import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'
import dingtalk from '../src/host/im/platforms/dingtalk.js'
import { fakeWsServer, rawWsServer } from './fake-ws.js'
import { clearProxyEnv } from './proxy-fixture.js'

clearProxyEnv()

// A fake DingTalk: gettoken and the gateway REST on HTTP, the stream socket
// carries SYSTEM pings and CALLBACK frames which must be ACKed.
async function fakeDingtalk() {
  const calls = []
  const packets = []
  const acks = []
  const replies = {}
  const media = {}
  const http = createServer((req, res) => {
    if (req.method === 'GET' && media[req.url] !== undefined) {
      const entry = media[req.url]
      res.writeHead(entry.status ?? 200, entry.headers ?? { 'content-type': 'application/octet-stream' })
      res.end(entry.body ?? Buffer.alloc(0))
      return
    }
    let body = ''
    req.on('data', chunk => { body += chunk })
    // Async so a test can hold a webhook answer back with `hook.gate` while it
    // pushes fresher frames: the shape a slow-but-real session endpoint has.
    req.on('end', async () => {
      const params = JSON.parse(body || '{}')
      calls.push({ method: req.method, path: req.url, params })
      if (req.url.startsWith('/gettoken')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ errcode: 0, access_token: 'dt-tok', expires_in: 7200 }))
        return
      }
      if (req.url === '/v1.0/gateway/connections/open') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ endpoint: wss.url.replace('ws://', 'http://').replace(/:\d+$/, ''), ticket: 'tk1', endpoint: `${wss.url}` }))
        return
      }
      if (req.url.startsWith('/webhook/')) {
        if (webhook.gate !== undefined) await webhook.gate
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(webhook.answer ?? { errcode: 0, processQueryKey: 'q1' }))
        return
      }
      const answer = replies[req.url] ?? { result: { processQueryKey: 'q2' } }
      const resolved = typeof answer === 'function' ? answer(params) : answer
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(resolved.result))
    })
  })
  const wss = await fakeWsServer({
    onSocket(ws) {
      ws.on('message', (raw) => {
        const packet = JSON.parse(raw)
        packets.push(packet)
        if (packet.code === 200) acks.push(packet.headers?.messageId)
      })
      ws.send(JSON.stringify({ specVersion: '1.0', type: 'SYSTEM', headers: { appType: 'STREAM', clientId: 'cli-1', messageId: 'sys1', time: '1' }, data: 'ping' }))
    },
  })
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve))
  const webhook = { url: `http://127.0.0.1:${http.address().port}/webhook/s1`, answer: undefined, gate: undefined }
  return {
    api: `http://127.0.0.1:${http.address().port}`,
    webhook: webhook.url,
    hook: webhook,
    calls, packets, acks, replies, media,
    sockets: wss.sockets,
    push: (ws, packet) => ws.send(JSON.stringify(packet)),
    close: () => { wss.close(); http.closeAllConnections?.(); http.close() },
  }
}

const env = (fake) => ({
  fetch: globalThis.fetch,
  WebSocket: globalThis.WebSocket,
  config: { api: fake.api, gateway: fake.api, oapi: fake.api },
  runtime: { get: () => ({}), set: () => {} },
  log: { warn: (...args) => console.error('[im-dingtalk]', ...args) },
})
const FIELDS = { clientId: 'cli-1', clientSecret: 'sec-1' }

const until = async (fn, tries = 80) => {
  for (let at = 0; at < tries; at += 1) {
    const value = await fn()
    if (value !== undefined && value !== false) return value
    await new Promise(done => setTimeout(done, 50))
  }
  return undefined
}

const callback = (d, id = 'cb1') => ({ specVersion: '1.0', type: 'CALLBACK', headers: { appType: 'STREAM', clientId: 'cli-1', messageId: id, time: '1' }, data: JSON.stringify(d) })

test('check gets an app token', async () => {
  const fake = await fakeDingtalk()
  const { account } = await dingtalk.check(FIELDS, env(fake))
  assert.equal(account.id, 'cli-1')
  assert.ok(fake.calls.some(call => call.path.startsWith('/gettoken')))
  await fake.close()
})

test('system pings get a pong, a single chat and an @ group message land, every frame is ACKed', async (t) => {
  const fake = await fakeDingtalk()
  const messages = []
  const handle = dingtalk.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.calls.some(call => call.path === '/v1.0/gateway/connections/open'))
  // The ping sent on connect gets a pong ACK.
  await until(() => fake.acks.includes('sys1'))
  fake.push(ws, callback({ conversationType: '1', senderStaffId: 'u1', senderNick: 'Fei', text: { content: 'hello' }, msgtype: 'text', msgId: 'm1', sessionWebhook: fake.webhook }, 'cb1'))
  fake.push(ws, callback({ conversationType: '2', conversationId: 'g1', conversationTitle: 'Team Chat', senderStaffId: 'u2', text: { content: 'ping' }, msgtype: 'text', msgId: 'm2', isInAtList: true }, 'cb2'))
  fake.push(ws, callback({ conversationType: '2', conversationId: 'g1', senderStaffId: 'u2', text: { content: 'noise' }, msgtype: 'text', msgId: 'm3', isInAtList: false }, 'cb3'))
  await until(() => messages.length === 3 && fake.acks.length === 4)
  assert.equal(messages[0].chat.kind, 'direct')
  assert.equal(messages[1].chat.kind, 'group')
  assert.equal(messages[1].mentioned, true)
  assert.equal(messages[2].mentioned, false)
})

test('group frames carry the conversationTitle so chats can be named (#XXXX)', async (t) => {
  const fake = await fakeDingtalk()
  const messages = []
  const handle = dingtalk.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.calls.some(call => call.path === '/v1.0/gateway/connections/open'))
  // A group frame with a title: the chat carries the group name.
  fake.push(ws, callback({ conversationType: '2', conversationId: 'g9', conversationTitle: '发布群', senderStaffId: 'u2', senderNick: 'Ming', text: { content: 'hi' }, msgtype: 'text', msgId: 'm9', isInAtList: true }, 'cb9'))
  await until(() => messages.length === 1)
  assert.equal(messages[0].chat.kind, 'group')
  assert.equal(messages[0].chat.title, '发布群')
  // A group frame without a title (older callback shape or a stripped field):
  // the title stays empty, nothing crashes.
  fake.push(ws, callback({ conversationType: '2', conversationId: 'g10', senderStaffId: 'u2', senderNick: 'Ming', text: { content: 'hey' }, msgtype: 'text', msgId: 'm10', isInAtList: true }, 'cb10'))
  await until(() => messages.length === 2)
  assert.equal(messages[1].chat.kind, 'group')
  assert.equal(messages[1].chat.title, '')
  // A direct chat never picks up a group title.
  fake.push(ws, callback({ conversationType: '1', senderStaffId: 'u1', senderNick: 'Fei', text: { content: 'dm' }, msgtype: 'text', msgId: 'm11', sessionWebhook: fake.webhook }, 'cb11'))
  await until(() => messages.length === 3)
  assert.equal(messages[2].chat.kind, 'direct')
  assert.equal(messages[2].chat.title, '')
})

test('send replies through the sessionWebhook when live, else the robot API with msgParam as a JSON string', async (t) => {
  const fake = await fakeDingtalk()
  const messages = []
  const handle = dingtalk.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, callback({ conversationType: '1', senderStaffId: 'u1', text: { content: 'hi' }, msgtype: 'text', msgId: 'm1', sessionWebhook: fake.webhook }, 'cb1'))
  await until(() => messages.length === 1)
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'answer' })
  assert.ok(fake.calls.some(call => call.path.startsWith('/webhook/')), 'replied through the sessionWebhook')
  // A chat without a webhook goes through batchSend.
  await handle.send({ key: 'u9', kind: 'direct' }, { text: 'push' })
  assert.ok(fake.calls.some(call => call.path === '/v1.0/robot/oToMessages/batchSend'), 'robot batchSend used')
  const post = fake.calls.find(call => call.path === '/v1.0/robot/oToMessages/batchSend')
  assert.equal(post.params.msgKey, 'sampleMarkdown')
  assert.deepEqual(post.params.userIds, ['u9'])
  assert.equal(typeof post.params.msgParam, 'string')
  assert.deepEqual(JSON.parse(post.params.msgParam), { title: 'push', text: 'push' })
  // A group without a sessionWebhook goes through groupMessages/send.
  await handle.send({ key: 'g1', kind: 'group' }, { text: 'group push' })
  const group = fake.calls.find(call => call.path === '/v1.0/robot/groupMessages/send')
  assert.equal(group.params.openConversationId, 'g1')
  assert.equal(group.params.msgKey, 'sampleMarkdown')
  assert.equal(typeof group.params.msgParam, 'string')
  assert.deepEqual(JSON.parse(group.params.msgParam), { title: 'group push', text: 'group push' })
})

test('a dropped socket reconnects', async (t) => {
  const fake = await fakeDingtalk()
  const handle = dingtalk.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  ws.close()
  await until(() => fake.sockets.length === 2)
  assert.ok(fake.calls.filter(call => call.path === '/v1.0/gateway/connections/open').length >= 2)
})

test('a network failure at start is retried until the platform answers (#1119)', async (t) => {
  const fake = await fakeDingtalk()
  const statuses = []
  const base = env(fake)
  let down = true
  const fetch = async (...args) => {
    if (down) throw new TypeError('fetch failed')
    return base.fetch(...args)
  }
  const handle = dingtalk.connect(FIELDS, { ...base, fetch }, { onMessage: () => {}, onAction: () => {}, onStatus: next => statuses.push(next) })
  t.after(() => { handle.stop(); fake.close() })
  const failed = await until(() => statuses.find(status => status.state === 'retrying'))
  assert.match(failed.error, /fetch failed/)
  down = false
  await until(() => statuses.some(status => status.state === 'ready'), 160)
  assert.ok(fake.calls.some(call => call.path.startsWith('/gettoken')))
  assert.ok(fake.calls.some(call => call.path === '/v1.0/gateway/connections/open'))
  assert.equal(fake.sockets.length, 1)
})

test('a connections/open failure after the token is accepted is retried (#1119)', async (t) => {
  const fake = await fakeDingtalk()
  const statuses = []
  const base = env(fake)
  let down = true
  let opens = 0
  const fetch = async (url, ...rest) => {
    if (String(url).endsWith('/v1.0/gateway/connections/open')) {
      opens += 1
      if (down) throw new TypeError('fetch failed')
    }
    return base.fetch(url, ...rest)
  }
  const handle = dingtalk.connect(FIELDS, { ...base, fetch }, { onMessage: () => {}, onAction: () => {}, onStatus: next => statuses.push(next) })
  t.after(() => { handle.stop(); fake.close() })
  const failed = await until(() => statuses.find(status => status.state === 'retrying'))
  assert.match(failed.error, /fetch failed/)
  // The token was accepted first, so this covers the handshake and not a second
  // token failure.
  assert.equal(fake.calls.filter(call => call.path.startsWith('/gettoken')).length, 1)
  assert.equal(fake.sockets.length, 0)
  down = false
  const ready = await until(() => statuses.slice(statuses.indexOf(failed) + 1).find(status => status.state === 'ready'), 160)
  assert.ok(ready !== undefined, 'the connection became ready after the retry')
  assert.equal(opens, 2)
  assert.equal(fake.sockets.length, 1, 'the retry opened one socket, not one per attempt')
})

test('a socket that cannot be built at the handshake is retried (#1119)', async (t) => {
  const fake = await fakeDingtalk()
  const statuses = []
  const base = env(fake)
  let failures = 1
  const WebSocket = function (...args) {
    if (failures > 0) { failures -= 1; throw new TypeError('socket unavailable') }
    return new base.WebSocket(...args)
  }
  const handle = dingtalk.connect(FIELDS, { ...base, WebSocket }, { onMessage: () => {}, onAction: () => {}, onStatus: next => statuses.push(next) })
  t.after(() => { handle.stop(); fake.close() })
  const failed = await until(() => statuses.find(status => status.state === 'retrying'))
  assert.match(failed.error, /could not open a socket/)
  const ready = await until(() => statuses.slice(statuses.indexOf(failed) + 1).find(status => status.state === 'ready'), 160)
  assert.ok(ready !== undefined, 'the connection became ready after a new socket')
  assert.equal(fake.sockets.length, 1)
})

test('picture, file and richText callbacks download media via robot/messageFiles/download', async (t) => {
  const fake = await fakeDingtalk()
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x02, 0x03])
  const docBytes = Buffer.from('quarterly notes')
  fake.media['/dl/pic1'] = { headers: { 'content-type': 'application/octet-stream' }, body: pngBytes }
  fake.media['/dl/file1'] = { headers: { 'content-type': 'text/plain' }, body: docBytes }
  fake.replies['/v1.0/robot/messageFiles/download'] = (params) => ({
    result: { downloadUrl: `${fake.api}/dl/${params.downloadCode}` },
  })
  const messages = []
  const handle = dingtalk.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.acks.includes('sys1'))
  fake.push(ws, callback({
    conversationType: '1', senderStaffId: 'u1', senderNick: 'Fei', msgtype: 'picture', msgId: 'm-pic',
    content: { downloadCode: 'pic1' }, robotCode: 'bot-code-1',
  }, 'cb-pic'))
  fake.push(ws, callback({
    conversationType: '1', senderStaffId: 'u1', senderNick: 'Fei', msgtype: 'file', msgId: 'm-file',
    content: { downloadCode: 'file1', fileName: 'notes.txt' },
  }, 'cb-file'))
  fake.push(ws, callback({
    conversationType: '2', conversationId: 'g1', senderStaffId: 'u2', senderNick: 'Kai', msgtype: 'richText', msgId: 'm-rich', isInAtList: true,
    content: { richText: [{ text: '看下这张截图' }, { type: 'picture', downloadCode: 'pic1' }] },
  }, 'cb-rich'))
  await until(() => messages.length === 3)
  assert.ok(fake.acks.includes('cb-pic') && fake.acks.includes('cb-file') && fake.acks.includes('cb-rich'))
  const u1Msgs = messages.filter(item => item.chat.key === 'u1')
  assert.deepEqual(u1Msgs.map(item => item.messageId), ['m-pic', 'm-file'], 'same-chat media callbacks preserve order')
  const pic = u1Msgs[0]
  const file = u1Msgs[1]
  const rich = messages.find(item => item.messageId === 'm-rich')
  assert.ok(rich)
  const dlCalls = fake.calls.filter(call => call.path === '/v1.0/robot/messageFiles/download')
  assert.ok(dlCalls.some(call => call.params.downloadCode === 'pic1' && call.params.robotCode === 'bot-code-1'))
  assert.equal(pic.images.length, 1)
  assert.equal(pic.images[0].mediaType, 'image/png')
  assert.equal(pic.images[0].data, pngBytes.toString('base64'))
  assert.equal(file.files.length, 1)
  assert.equal(file.files[0].name, 'notes.txt')
  assert.deepEqual(file.files[0].data, docBytes)
  assert.equal(rich.text, '看下这张截图')
  assert.equal(rich.images.length, 1)
  assert.equal(rich.images[0].mediaType, 'image/png')
})

test('DingTalk degrades unsupported BMP, preserves same-chat order, and stop aborts in-flight download', async (t) => {
  const fake = await fakeDingtalk()
  const bmpBytes = Buffer.from([0x42, 0x4d, 0x10, 0x00, 0x00, 0x00])
  fake.media['/dl/bmp1'] = { headers: { 'content-type': 'image/bmp' }, body: bmpBytes }
  fake.replies['/v1.0/robot/messageFiles/download'] = (params) => ({
    result: { downloadUrl: `${fake.api}/dl/${params.downloadCode}` },
  })
  let holdAbort = false
  const base = env(fake)
  const fetch = async (url, init) => {
    if (String(url).endsWith('/dl/bmp1')) await new Promise(resolve => setTimeout(resolve, 60))
    if (String(url).endsWith('/v1.0/robot/messageFiles/download') && String(init?.body ?? '').includes('hang1')) {
      return new Promise((_, reject) => {
        init?.signal?.addEventListener('abort', () => {
          holdAbort = true
          reject(new Error('aborted'))
        }, { once: true })
      })
    }
    return base.fetch(url, init)
  }
  const messages = []
  const handle = dingtalk.connect(FIELDS, { ...base, fetch }, { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.acks.includes('sys1'))
  fake.push(ws, callback({
    conversationType: '1', senderStaffId: 'u1', senderNick: 'Fei', msgtype: 'picture', msgId: 'm-bmp',
    content: { downloadCode: 'bmp1' },
  }, 'cb-bmp'))
  fake.push(ws, callback({
    conversationType: '1', senderStaffId: 'u1', senderNick: 'Fei', msgtype: 'text', msgId: 'm-txt',
    text: { content: '帮看这张图' },
  }, 'cb-txt'))
  await until(() => messages.length === 2)
  assert.deepEqual(messages.map(m => m.messageId), ['m-bmp', 'm-txt'])
  assert.equal(messages[0].images.length, 0)
  assert.equal(messages[0].files.length, 1)
  assert.deepEqual(messages[0].files[0].data, bmpBytes)

  // A hung downloadCode lookup is aborted promptly by stop().
  fake.push(ws, callback({
    conversationType: '1', senderStaffId: 'u2', senderNick: 'Kai', msgtype: 'picture', msgId: 'm-hang',
    content: { downloadCode: 'hang1' },
  }, 'cb-hang'))
  await until(() => fake.acks.includes('cb-hang'))
  await new Promise(resolve => setTimeout(resolve, 30))
  handle.stop()
  await until(() => holdAbort)
  assert.equal(holdAbort, true)
})

test('DingTalk stop aborts in-flight send with stopped=true', async (t) => {
  const fake = await fakeDingtalk()
  const base = env(fake)
  let sendEntered = false
  let sendAborted = false
  const fetch = async (url, init) => {
    if (String(url).endsWith('/v1.0/robot/oToMessages/batchSend')) {
      sendEntered = true
      return new Promise((_, reject) => {
        init?.signal?.addEventListener('abort', () => {
          sendAborted = true
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        }, { once: true })
      })
    }
    return base.fetch(url, init)
  }
  const handle = dingtalk.connect(FIELDS, { ...base, fetch }, { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.acks.includes('sys1'))

  const sending = handle.send({ key: 'u9', kind: 'direct' }, { text: 'shutdown check' })
  await until(() => sendEntered)
  handle.stop()
  await assert.rejects(() => sending, (err) => err?.stopped === true)
  assert.equal(sendAborted, true)
})

test('a dead session webhook (errcode 300001) is evicted and the reply falls back to the robot API once', async (t) => {
  // Locally the webhook still looks fresh, but DingTalk answers HTTP 200 with
  // errcode 300001 "session 不存在" — the verdict it gives an expired or invalid
  // session. That refusal is definitive: nothing was delivered, so the OpenAPI
  // fallback cannot double-send, and the dead webhook must not be tried again.
  const fake = await fakeDingtalk()
  fake.hook.answer = { errcode: 300001, errmsg: 'session 不存在' }
  const messages = []
  const handle = dingtalk.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, callback({ conversationType: '1', senderStaffId: 'u1', text: { content: 'hi' }, msgtype: 'text', msgId: 'm1', sessionWebhook: fake.webhook }, 'cb1'))
  await until(() => messages.length === 1)
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'answer' })
  const webhooks = fake.calls.filter(call => call.path.startsWith('/webhook/'))
  const robots = fake.calls.filter(call => call.path === '/v1.0/robot/oToMessages/batchSend')
  assert.equal(webhooks.length, 1, 'the cached webhook is tried once')
  assert.equal(robots.length, 1, 'the reply falls back to the robot API exactly once')
  assert.deepEqual(robots[0].params.userIds, ['u1'])
  // The dead webhook was evicted: the next send goes straight to the robot API.
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'answer two' })
  assert.equal(fake.calls.filter(call => call.path.startsWith('/webhook/')).length, 1, 'the dead webhook is not retried')
  assert.equal(fake.calls.filter(call => call.path === '/v1.0/robot/oToMessages/batchSend').length, 2)
  // A fresh sessionWebhook for the same chat is trusted again.
  fake.hook.answer = undefined
  fake.push(ws, callback({ conversationType: '1', senderStaffId: 'u1', text: { content: 'back' }, msgtype: 'text', msgId: 'm2', sessionWebhook: fake.webhook }, 'cb2'))
  await until(() => messages.length === 2)
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'answer three' })
  assert.equal(fake.calls.filter(call => call.path.startsWith('/webhook/')).length, 2, 'a fresh webhook is used again')
})

test('other webhook refusals stay permanent and do not evict the webhook or fall back', async (t) => {
  // A content or rate-limit verdict is about this one reply, not the webhook:
  // no eviction, no OpenAPI detour, and the error stays permanent.
  const fake = await fakeDingtalk()
  fake.hook.answer = { errcode: 310000, errmsg: 'keywords not in content' }
  const messages = []
  const handle = dingtalk.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, callback({ conversationType: '1', senderStaffId: 'u1', text: { content: 'hi' }, msgtype: 'text', msgId: 'm1', sessionWebhook: fake.webhook }, 'cb1'))
  await until(() => messages.length === 1)
  await assert.rejects(
    () => handle.send({ key: 'u1', kind: 'direct' }, { text: 'answer' }),
    error => error?.permanent === true && error?.stopped !== true,
  )
  assert.equal(fake.calls.some(call => call.path === '/v1.0/robot/oToMessages/batchSend'), false, 'no fallback on a content refusal')
  // The webhook was not evicted: the next send still prefers it.
  fake.hook.answer = undefined
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'answer two' })
  assert.equal(fake.calls.filter(call => call.path.startsWith('/webhook/')).length, 2, 'the webhook is still the first choice')
})

test('a network failure on the session webhook never double-sends through the fallback', async (t) => {
  // The request may already have reached DingTalk when the connection dies, so
  // a network error must fail the send retryable instead of trying the robot
  // API behind its back — otherwise one answer lands twice.
  const fake = await fakeDingtalk()
  const base = env(fake)
  const fetch = async (url, init) => {
    if (String(url).includes('/webhook/')) throw new TypeError('fetch failed')
    return base.fetch(url, init)
  }
  const messages = []
  const handle = dingtalk.connect(FIELDS, { ...base, fetch }, { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, callback({ conversationType: '1', senderStaffId: 'u1', text: { content: 'hi' }, msgtype: 'text', msgId: 'm1', sessionWebhook: fake.webhook }, 'cb1'))
  await until(() => messages.length === 1)
  await assert.rejects(
    () => handle.send({ key: 'u1', kind: 'direct' }, { text: 'answer' }),
    error => error?.permanent !== true && error?.stopped !== true,
  )
  assert.equal(fake.calls.some(call => call.path === '/v1.0/robot/oToMessages/batchSend'), false, 'no fallback on a network error')
})

test('the callback sessionWebhookExpiredTime is honored as the webhook deadline', async (t) => {
  const fake = await fakeDingtalk()
  const messages = []
  const handle = dingtalk.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  // A deadline an hour out, in milliseconds: the webhook is used even though
  // the conservative local fallback window would only trust it for 20 minutes.
  const futureMs = Date.now() + 60 * 60_000
  fake.push(ws, callback({ conversationType: '1', senderStaffId: 'u1', text: { content: 'hi' }, msgtype: 'text', msgId: 'm1', sessionWebhook: fake.webhook, sessionWebhookExpiredTime: futureMs }, 'cb1'))
  await until(() => messages.length === 1)
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'answer' })
  assert.ok(fake.calls.some(call => call.path.startsWith('/webhook/')), 'a live webhook is used')
  // A deadline in the past: the webhook is dead on arrival and the send goes
  // straight to the robot API without wasting a request on it.
  fake.push(ws, callback({ conversationType: '1', senderStaffId: 'u2', text: { content: 'hi' }, msgtype: 'text', msgId: 'm2', sessionWebhook: fake.webhook, sessionWebhookExpiredTime: Date.now() - 1000 }, 'cb2'))
  await until(() => messages.length === 2)
  const before = fake.calls.filter(call => call.path.startsWith('/webhook/')).length
  await handle.send({ key: 'u2', kind: 'direct' }, { text: 'answer' })
  assert.equal(fake.calls.filter(call => call.path.startsWith('/webhook/')).length, before, 'an expired webhook is never posted to')
  assert.ok(fake.calls.some(call => call.path === '/v1.0/robot/oToMessages/batchSend' && JSON.stringify(call.params.userIds) === '["u2"]'), 'the reply uses the robot API')
  // SDKs disagree on the unit: a value small enough to be seconds is scaled.
  const futureSeconds = Math.floor((Date.now() + 60 * 60_000) / 1000)
  fake.push(ws, callback({ conversationType: '1', senderStaffId: 'u3', text: { content: 'hi' }, msgtype: 'text', msgId: 'm3', sessionWebhook: fake.webhook, sessionWebhookExpiredTime: futureSeconds }, 'cb3'))
  await until(() => messages.length === 3)
  // Count the webhook posts before and after this send: `some` would pass on
  // u1's earlier post alone even if the seconds deadline scaled to the past.
  const beforeU3 = fake.calls.filter(call => call.path.startsWith('/webhook/')).length
  await handle.send({ key: 'u3', kind: 'direct' }, { text: 'answer' })
  assert.equal(fake.calls.filter(call => call.path.startsWith('/webhook/')).length, beforeU3 + 1, 'a seconds-unit deadline still counts as live')
  assert.equal(fake.calls.some(call => call.path === '/v1.0/robot/oToMessages/batchSend' && JSON.stringify(call.params.userIds) === '["u3"]'), false, 'a live seconds-unit webhook is never bypassed for the robot API')
})

test('a fresher webhook committed during an in-flight dead-session verdict survives, even reusing the same URL', async (t) => {
  // The eviction after errcode 300001 must target the exact cache entry this
  // send used. DingTalk can reissue the very same webhook URL on a newer
  // frame: comparing by URL alone evicted the fresh entry too, and every later
  // send fell back to the robot API until the next frame arrived.
  const fake = await fakeDingtalk()
  fake.hook.answer = { errcode: 300001, errmsg: 'session 不存在' }
  let releaseAnswer
  fake.hook.gate = new Promise(resolve => { releaseAnswer = resolve })
  const messages = []
  const handle = dingtalk.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, callback({ conversationType: '1', senderStaffId: 'u1', text: { content: 'hi' }, msgtype: 'text', msgId: 'm1', sessionWebhook: fake.webhook }, 'cb1'))
  await until(() => messages.length === 1)
  const first = handle.send({ key: 'u1', kind: 'direct' }, { text: 'answer' })
  await until(() => fake.calls.some(call => call.path.startsWith('/webhook/')))
  // While the dead-session answer is still in flight, a newer frame commits a
  // fresh webhook for the same chat — with the very same URL.
  fake.push(ws, callback({ conversationType: '1', senderStaffId: 'u1', text: { content: 'again' }, msgtype: 'text', msgId: 'm2', sessionWebhook: fake.webhook }, 'cb2'))
  await until(() => messages.length === 2)
  fake.hook.gate = undefined
  releaseAnswer()
  await first
  // The in-flight send fell back to the robot API once, as designed…
  assert.equal(fake.calls.filter(call => call.path === '/v1.0/robot/oToMessages/batchSend' && JSON.stringify(call.params.userIds) === '["u1"]').length, 1)
  // …but the fresher webhook entry survived the eviction, so the next send
  // uses the webhook again instead of bypassing it.
  fake.hook.answer = undefined
  const webhooksBefore = fake.calls.filter(call => call.path.startsWith('/webhook/')).length
  const robotsBefore = fake.calls.filter(call => call.path === '/v1.0/robot/oToMessages/batchSend').length
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'answer two' })
  assert.equal(fake.calls.filter(call => call.path.startsWith('/webhook/')).length, webhooksBefore + 1, 'the renewed webhook survives the dead verdict on the entry it replaced')
  assert.equal(fake.calls.filter(call => call.path === '/v1.0/robot/oToMessages/batchSend').length, robotsBefore, 'no robot fallback for the renewed webhook')
})

test('DingTalk OpenAPI HTTP 200 truncated or empty JSON rejects instead of returning empty messageId success', async (t) => {
  let mode = 'truncated'
  const wss = await fakeWsServer({ onSocket() {} })
  const server = createServer((req, res) => {
    if (req.url?.startsWith('/gettoken')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ errcode: 0, access_token: 'dt-tok', expires_in: 7200 }))
      return
    }
    if (req.url === '/v1.0/gateway/connections/open') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ endpoint: wss.url, ticket: 'tk1' }))
      return
    }
    if (mode === 'truncated') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"processQueryKey":"q-trunc')
      return
    }
    if (mode === 'empty200') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('')
      return
    }
    res.writeHead(204)
    res.end()
  })
  t.after(() => { wss.close(); server.closeAllConnections?.(); server.close() })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const api = `http://127.0.0.1:${server.address().port}`
  const handle = dingtalk.connect(FIELDS, {
    fetch: globalThis.fetch,
    WebSocket: globalThis.WebSocket,
    config: { api, gateway: api, oapi: api },
    runtime: { get: () => ({}), set: () => {} },
    log: { warn() {} },
  }, { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => handle.stop())
  await until(() => wss.sockets[0])

  // Direct batchSend HTTP 200 with truncated JSON must reject (not resolve with empty messageId).
  await assert.rejects(
    () => handle.send({ key: 'u9', kind: 'direct' }, { text: 'hello' }),
    error => /invalid JSON/i.test(error.message) && error.permanent !== true && error.stopped !== true,
  )
  // Group send HTTP 200 with truncated JSON must also reject.
  await assert.rejects(
    () => handle.send({ key: 'g9', kind: 'group' }, { text: 'hello group' }),
    error => /invalid JSON/i.test(error.message) && error.permanent !== true && error.stopped !== true,
  )
  // HTTP 200 with empty body must reject too.
  mode = 'empty200'
  await assert.rejects(
    () => handle.send({ key: 'u9', kind: 'direct' }, { text: 'empty' }),
    error => /invalid JSON/i.test(error.message) && error.permanent !== true,
  )
  // Valid HTTP 204 No Content still succeeds cleanly.
  mode = 'noContent204'
  assert.deepEqual(await handle.send({ key: 'u9', kind: 'direct' }, { text: 'ok 204' }), { messageId: '' })
})

// ---- real TCP blackhole tests ----------------------------------------------
// Every reconnect and stop() tears the stream socket down with close(); a peer
// that blackholes close frames strands it in CLOSING forever with Node's
// built-in WebSocket, leaking one TCP transport per reconnect. These run the
// production socket (`ws`) against a real loopback peer: the server-side
// `closed` flag is the proof the client actually reclaimed the transport.

// The fakeDingtalk harness always points the stream at its own polite WebSocket
// server, so the blackhole tests drive their own minimal REST: gettoken and
// connections/open both answer, the endpoint URL is the raw peer's.
async function rawDingtalkEnv(t, wsUrl) {
  const http = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    if (req.url.startsWith('/gettoken')) {
      res.end(JSON.stringify({ errcode: 0, access_token: 'dt-tok', expires_in: 7200 }))
      return
    }
    if (req.url === '/v1.0/gateway/connections/open') {
      res.end(JSON.stringify({ endpoint: wsUrl, ticket: 'tk1' }))
      return
    }
    res.end(JSON.stringify({ processQueryKey: 'q2' }))
  })
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve))
  t.after(() => { http.closeAllConnections?.(); http.close() })
  const api = `http://127.0.0.1:${http.address().port}`
  return {
    fetch: globalThis.fetch,
    config: { api, gateway: api, oapi: api },
    runtime: { get: () => ({}), set: () => {} },
    log: { warn() {} },
  }
}

test('a server-requested disconnect over a blackholed close reclaims the socket and recovers', async (t) => {
  const raw = await rawWsServer({
    script(conn) {
      if (conn.index === 0) {
        // The platform asks for a reconnect right after the upgrade, then
        // blackholes: the client's close frame is read but never answered.
        conn.send(JSON.stringify({
          specVersion: '1.0', type: 'SYSTEM',
          headers: { appType: 'STREAM', clientId: 'cli-1', messageId: 'disc1', time: '1', topic: 'disconnect' },
          data: '',
        }))
      }
      // Later connections stay silent at frame level but alive at TCP level.
    },
  })
  t.after(() => raw.close())
  const environment = await rawDingtalkEnv(t, raw.url)
  const statuses = []
  const handle = dingtalk.connect(FIELDS, environment, { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => handle.stop())

  const first = await until(() => raw.connections[0])
  assert.equal(await until(() => first.closeReceived, 120), true, 'the reconnect close() reached the blackholed peer')
  assert.equal(await until(() => first.closed, 120), true, 'the blackholed TCP socket is reclaimed instead of leaked')
  assert.equal(
    await until(() => raw.connections.length >= 2 && statuses.filter(status => status.state === 'ready').length >= 2, 160),
    true, 'the bot reconnects and reaches ready on a fresh socket',
  )
})

test('stop() reclaims a blackholed stream socket instead of leaking it', async (t) => {
  const raw = await rawWsServer({
    script() { /* a gateway that never speaks and never answers close frames */ },
  })
  t.after(() => raw.close())
  const environment = await rawDingtalkEnv(t, raw.url)
  const statuses = []
  const handle = dingtalk.connect(FIELDS, environment, { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  const first = await until(() => raw.connections[0])
  assert.equal(await until(() => statuses.some(status => status.state === 'ready'), 120), true, 'the connection reaches ready on open')
  handle.stop()
  assert.equal(await until(() => first.closeReceived, 60), true, 'stop() sent its close frame')
  assert.equal(await until(() => first.closed, 120), true, 'stop() reclaims the transport even though the peer never answers')
})
