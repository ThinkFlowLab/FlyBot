import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mock, test } from 'node:test'
import { createRuntime } from '../index.js'
import qq from '../src/host/im/platforms/qq.js'
import { fakeContext } from './fake-ctx.js'
import { fakeWsServer, rawWsServer } from './fake-ws.js'
import { clearProxyEnv } from './proxy-fixture.js'

clearProxyEnv()

// A fake QQ open platform: /app/getAppAccessToken issues a token, /gateway the
// fake socket URL, C2C and group @ events come from the test, and sends record
// their msg_id/msg_seq.
async function fakeQq() {
  const calls = []
  const replies = {}
  const media = {}
  const packets = []
  const http = createServer((req, res) => {
    if (req.method === 'GET' && media[req.url] !== undefined) {
      const entry = media[req.url]
      res.writeHead(entry.status ?? 200, entry.headers ?? { 'content-type': 'application/octet-stream' })
      res.end(entry.body ?? Buffer.alloc(0))
      return
    }
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      const params = JSON.parse(body || '{}')
      const call = { method: req.method, path: req.url, params, auth: req.headers.authorization }
      calls.push(call)
      let answer = replies[req.url]
      if (answer === undefined && req.url === '/app/getAppAccessToken') answer = { result: { access_token: 'qqtok', expires_in: 7200 } }
      if (answer === undefined && req.url === '/gateway') answer = { result: { url: wss.url } }
      if (typeof answer === 'function') answer = answer(params, call)
      if (answer === undefined) answer = { result: { id: '900' } }
      if (answer.error) {
        res.writeHead(answer.status ?? 400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ code: answer.error, message: answer.message ?? 'refused' }))
        return
      }
      res.writeHead(answer.status ?? 200, { 'content-type': 'application/json', ...answer.headers })
      res.end(JSON.stringify(answer.result))
    })
  })
  const wss = await fakeWsServer({
    onSocket(ws) {
      ws.on('message', (raw) => {
        const packet = JSON.parse(raw)
        packets.push(packet)
        if (packet.op === 2) ws.send(JSON.stringify({ op: 0, t: 'READY', s: 1, d: { session_id: 's1', user: { id: '81', username: 'fakebot' } } }))
        if (packet.op === 6) ws.send(JSON.stringify({ op: 0, t: 'RESUMED', s: 9, d: {} }))
        if (packet.op === 1) ws.send(JSON.stringify({ op: 11, d: null }))
      })
      ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } }))
    },
  })
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve))
  return {
    api: `http://127.0.0.1:${http.address().port}`,
    calls, replies, media, packets,
    sockets: wss.sockets,
    push: (ws, packet) => ws.send(JSON.stringify(packet)),
    close: () => { wss.close(); http.closeAllConnections?.(); http.close() },
  }
}

const env = (fake, runtime = {}) => ({
  fetch: globalThis.fetch,
  WebSocket: globalThis.WebSocket,
  config: { api: fake.api, token: fake.api },
  runtime: { get: () => runtime, set: patch => Object.assign(runtime, patch) },
  log: { warn: (...args) => console.error('[im-qq]', ...args) },
})
const FIELDS = { appId: '1020', appSecret: 'sekret' }

const until = async (fn, tries = 80) => {
  for (let at = 0; at < tries; at += 1) {
    const value = await fn()
    if (value !== undefined && value !== false) return value
    await new Promise(done => setTimeout(done, 50))
  }
  return undefined
}

test('QQ uploads local images and sends them as passive replies in direct and group chats (#2119)', async (t) => {
  const fake = await fakeQq()
  const messages = []
  const handle = qq.connect(FIELDS, env(fake), { onMessage: msg => { messages.push(msg) }, onStatus() {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.packets.some(packet => packet.op === 2))
  fake.push(ws, { op: 0, t: 'C2C_MESSAGE_CREATE', s: 2, d: { id: 'dm', content: 'hi', author: { user_openid: 'u1' } } })
  fake.push(ws, { op: 0, t: 'GROUP_AT_MESSAGE_CREATE', s: 3, d: { id: 'group', content: 'hi', group_openid: 'g1', author: { member_openid: 'u2' } } })
  await until(() => messages.length === 2)

  const image = { name: 'plot.png', mediaType: 'image/png', data: Buffer.from('89504e470d0a1a0a', 'hex') }
  for (const [messageId, target] of [['dm', '/v2/users/u1'], ['group', '/v2/groups/g1']]) {
    const { chat } = messages.find(msg => msg.messageId === messageId)
    fake.replies[`${target}/files`] = { result: { file_info: `file-${messageId}` } }
    fake.replies[`${target}/messages`] = { result: { id: `reply-${messageId}` } }
    await handle.send(chat, { text: 'Here is the plot' })
    assert.deepEqual(await handle.sendImage(chat, image), { messageId: `reply-${messageId}` })
    await handle.send(chat, { text: 'Done' })
    const calls = fake.calls.filter(call => call.path.startsWith(`${target}/`))
    assert.deepEqual(calls.map(call => call.path), ['messages', 'files', 'messages', 'messages'].map(path => `${target}/${path}`))
    assert.deepEqual(calls[1], {
      method: 'POST', path: `${target}/files`, auth: 'QQBot qqtok',
      params: { file_type: 1, file_name: 'plot.png', file_data: image.data.toString('base64'), srv_send_msg: false },
    })
    assert.deepEqual(calls[2].params, { msg_type: 7, media: { file_info: `file-${messageId}` }, msg_id: messageId, msg_seq: 2 })
    assert.equal(calls[3].params.msg_seq, 3)
  }
})

test('QQ uploads non-image files with file_type 4 and sends them as passive rich-media replies (#2488)', async (t) => {
  const fake = await fakeQq()
  const messages = []
  const handle = qq.connect(FIELDS, env(fake), { onMessage: msg => { messages.push(msg) }, onStatus() {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.packets.some(packet => packet.op === 2))
  fake.push(ws, { op: 0, t: 'C2C_MESSAGE_CREATE', s: 2, d: { id: 'dm', content: 'pdf please', author: { user_openid: 'u1' } } })
  await until(() => messages.length === 1)
  fake.replies['/v2/users/u1/files'] = { result: { file_info: 'pdf-file-info' } }
  fake.replies['/v2/users/u1/messages'] = { result: { id: 'pdf-message' } }
  const pdf = Buffer.from('%PDF-1.4 hello')
  assert.deepEqual(await handle.sendFile({ key: 'u1', kind: 'direct' }, { name: 'report.pdf', data: pdf }), { messageId: 'pdf-message' })
  const calls = fake.calls.filter(call => call.path.startsWith('/v2/users/u1/'))
  assert.deepEqual(calls.map(call => call.path), ['/v2/users/u1/files', '/v2/users/u1/messages'])
  assert.deepEqual(calls[0].params, { file_type: 4, file_name: 'report.pdf', file_data: pdf.toString('base64'), srv_send_msg: false })
  assert.deepEqual(calls[1].params, { msg_type: 7, media: { file_info: 'pdf-file-info' }, msg_id: 'dm', msg_seq: 1 })
  await assert.rejects(() => handle.sendFile({ key: 'u1', kind: 'direct' }, { name: 'empty.pdf', data: Buffer.alloc(0) }), error => error.permanent === true)
})


test('QQ uploads group files to /v2/groups/{key}/files and rejects oversized files before upload (#2488)', async (t) => {
  const fake = await fakeQq()
  const messages = []
  const handle = qq.connect(FIELDS, env(fake), { onMessage: msg => { messages.push(msg) }, onStatus() {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.packets.some(packet => packet.op === 2))
  fake.push(ws, { op: 0, t: 'GROUP_AT_MESSAGE_CREATE', s: 2, d: { id: 'group-file', content: 'pdf please', group_openid: 'g1', author: { member_openid: 'u2' } } })
  await until(() => messages.length === 1)
  fake.replies['/v2/groups/g1/files'] = { result: { file_info: 'group-pdf-file-info' } }
  fake.replies['/v2/groups/g1/messages'] = { result: { id: 'group-pdf-message' } }
  const pdf = Buffer.from('%PDF-1.4 group')
  assert.deepEqual(await handle.sendFile({ key: 'g1', kind: 'group' }, { name: 'report.pdf', data: pdf }), { messageId: 'group-pdf-message' })
  const calls = fake.calls.filter(call => call.path.startsWith('/v2/groups/g1/'))
  assert.deepEqual(calls.map(call => call.path), ['/v2/groups/g1/files', '/v2/groups/g1/messages'])
  assert.deepEqual(calls[0].params, { file_type: 4, file_name: 'report.pdf', file_data: pdf.toString('base64'), srv_send_msg: false })
  assert.deepEqual(calls[1].params, { msg_type: 7, media: { file_info: 'group-pdf-file-info' }, msg_id: 'group-file', msg_seq: 1 })

  const before = fake.calls.length
  await assert.rejects(
    () => handle.sendFile({ key: 'g1', kind: 'group' }, { name: 'big.pdf', data: Buffer.alloc(5 * 1024 * 1024 + 1) }),
    error => error.permanent === true && /at most 5 MiB/.test(error.message),
  )
  assert.equal(fake.calls.length, before, 'oversized file is rejected before any upload or message call')
})

test('QQ rejects invalid image sizes and does not send without an upload token', async (t) => {
  const fake = await fakeQq()
  const handle = qq.connect(FIELDS, env(fake), { onStatus() {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  const chat = { key: 'g1', kind: 'group' }
  for (const data of [Buffer.alloc(0), Buffer.alloc(5 * 1024 * 1024 + 1)]) {
    await assert.rejects(() => handle.sendImage(chat, { data }), { permanent: true })
  }
  assert.deepEqual(fake.calls.filter(call => call.path.startsWith('/v2/')), [])
  await assert.rejects(() => handle.sendImage(chat, { data: Buffer.from([1]) }), /file_info/)
  assert.deepEqual(fake.calls.filter(call => call.path.startsWith('/v2/')).map(call => call.path), ['/v2/groups/g1/files'])
})

test('check gets an app access token and names the account', async () => {
  const fake = await fakeQq()
  const { account } = await qq.check(FIELDS, env(fake))
  assert.equal(account.id, '1020')
  const token = fake.calls.find(call => call.path === '/app/getAppAccessToken')
  assert.equal(token.params.appId, '1020')
  assert.equal(token.params.clientSecret, 'sekret')
  await fake.close()
})

test('C2C is direct, a group @ is a mention, heartbeats are answered', async (t) => {
  const fake = await fakeQq()
  const messages = []
  const handle = qq.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.packets.some(packet => packet.op === 2))
  fake.push(ws, { op: 0, t: 'C2C_MESSAGE_CREATE', s: 2, d: { id: 'm1', content: 'hello', author: { user_openid: 'u1' } } })
  fake.push(ws, { op: 0, t: 'GROUP_AT_MESSAGE_CREATE', s: 3, d: { id: 'm2', content: 'ping', group_openid: 'g1', author: { member_openid: 'u2' } } })
  await until(() => messages.length === 2)
  assert.equal(messages[0].chat.kind, 'direct')
  assert.equal(messages[0].chat.key, 'u1')
  assert.equal(messages[1].chat.kind, 'group')
  assert.equal(messages[1].chat.key, 'g1')
  assert.equal(messages[1].mentioned, true)
  // A heartbeat request from the server gets an op-1 reply.
  fake.push(ws, { op: 1, d: null })
  assert.ok(await until(() => fake.packets.filter(packet => packet.op === 1).length === 1), 'server heartbeat request gets an op-1 reply')
})

test('send replies passively with msg_id and a climbing msg_seq; a refusal is permanent', async (t) => {
  const fake = await fakeQq()
  const messages = []
  const handle = qq.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.packets.some(packet => packet.op === 2))
  fake.push(ws, { op: 0, t: 'C2C_MESSAGE_CREATE', s: 2, d: { id: 'm1', content: 'hi', author: { user_openid: 'u1' } } })
  await until(() => messages.length === 1)
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'one' })
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'two' })
  const posts = fake.calls.filter(call => call.path === '/v2/users/u1/messages')
  assert.equal(posts.length, 2)
  // The reply is a markdown message; QQ renders it instead of showing the markers.
  assert.equal(posts[0].params.msg_type, 2)
  assert.deepEqual(posts[0].params.markdown, { content: 'one' })
  assert.equal(posts[0].params.msg_id, 'm1')
  assert.equal(posts[0].params.msg_seq, 1)
  assert.equal(posts[1].params.msg_seq, 2)
  // A refusal outside the reply window is a permanent error with the reason.
  fake.replies['/v2/users/u1/messages'] = { error: 304027, message: 'reply time out' }
  await assert.rejects(() => handle.send({ key: 'u1', kind: 'direct' }, { text: 'late' }), error => error.permanent === true && /reply/.test(error.message))
})

test('2xx business refusals reject permanently with the QQ trace id', async (t) => {
  const fake = await fakeQq()
  const messages = []
  const handle = qq.connect(FIELDS, env(fake), { onMessage: msg => messages.push(msg), onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, { op: 0, t: 'C2C_MESSAGE_CREATE', s: 2, d: { id: 'm1', content: 'hi', author: { user_openid: 'u1' } } })
  await until(() => messages.length === 1)
  for (const status of [200, 202]) {
    for (const field of ['err_code', 'code']) {
      await t.test(`${status} with ${field}`, async () => {
        fake.replies['/v2/users/u1/messages'] = {
          status,
          headers: { 'X-Tps-trace-ID': 'header-trace' },
          result: { [field]: 40034005, message: '回复消息msg_id已过期', ...(field === 'err_code' ? { trace_id: 'body-trace' } : {}) },
        }
        await assert.rejects(handle.send({ key: 'u1', kind: 'direct' }, { text: 'late' }), error => {
          assert.equal(error.permanent, true)
          assert.equal(error.bizCode, 40034005)
          assert.match(error.message, /回复消息msg_id已过期/)
          assert.ok(error.message.includes(field === 'err_code' ? 'body-trace' : 'header-trace'))
          return true
        })
      })
    }
  }
})

test('zero business codes and pending audits count as sent', async (t) => {
  const fake = await fakeQq()
  const handle = qq.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  for (const field of ['err_code', 'code']) {
    for (const code of [0, 304023, 304024]) {
      fake.replies['/v2/groups/g1/messages'] = { status: code === 0 ? 200 : 202, result: { [field]: code, id: 'accepted' } }
      assert.deepEqual(await handle.send({ key: 'g1', kind: 'group' }, { text: 'hello' }), { messageId: 'accepted' })
    }
  }
  assert.equal(fake.calls.filter(call => call.path === '/v2/groups/g1/messages').length, 6)
})

test('send converts tables and local images before the markdown message', async (t) => {
  const fake = await fakeQq()
  const messages = []
  const handle = qq.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.packets.some(packet => packet.op === 2))
  fake.push(ws, { op: 0, t: 'C2C_MESSAGE_CREATE', s: 2, d: { id: 'm1', content: 'hi', author: { user_openid: 'u1' } } })
  await until(() => messages.length === 1)
  await handle.send({ key: 'u1', kind: 'direct' }, {
    text: '## 标题\n\n| 项 | 值 |\n| --- | --- |\n| A | 1 |\n\n![图](/tmp/a.png)',
  })
  const post = fake.calls.filter(call => call.path === '/v2/users/u1/messages').at(-1)
  assert.equal(post.params.msg_type, 2)
  assert.equal(post.params.markdown.content, '## 标题\n\n- 项：A；值：1\n\n［图片：图］')
})

test('a platform that refuses markdown gets the same reply as plain text', async (t) => {
  const fake = await fakeQq()
  const messages = []
  const handle = qq.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.packets.some(packet => packet.op === 2))
  fake.push(ws, { op: 0, t: 'C2C_MESSAGE_CREATE', s: 2, d: { id: 'm1', content: 'hi', author: { user_openid: 'u1' } } })
  await until(() => messages.length === 1)
  fake.replies['/v2/users/u1/messages'] = (params) => (params.msg_type === 2
    ? { result: { err_code: 40034090, message: 'markdown not allowed' } }
    : { result: { id: '930' } })
  const text = '**加粗**与 `a**b**c`，还有 ``a ` b``'
  await handle.send({ key: 'u1', kind: 'direct' }, { text })
  const posts = fake.calls.filter(call => call.path === '/v2/users/u1/messages')
  assert.equal(posts.length, 2)
  assert.equal(posts[0].params.msg_type, 2)
  assert.equal(posts[0].params.markdown.content, text)
  assert.equal(posts[1].params.msg_type, 0)
  assert.equal(posts[1].params.content, '加粗与 a**b**c，还有 a ` b')
})

test('a retried reply resends only the chunks QQ did not take', async (t) => {
  const fake = await fakeQq()
  const messages = []
  const handle = qq.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.packets.some(packet => packet.op === 2))
  fake.push(ws, { op: 0, t: 'C2C_MESSAGE_CREATE', s: 2, d: { id: 'm1', content: 'hi', author: { user_openid: 'u1' } } })
  await until(() => messages.length === 1)
  let refuse = true
  fake.replies['/v2/users/u1/messages'] = (params) => {
    if (params.markdown.content.startsWith('b') && refuse) {
      refuse = false
      return { error: 22009, message: 'msg limit exceed' }
    }
    return { result: { id: `id-${params.msg_seq}` } }
  }
  // The IM queue keeps the failed job and Try again hands the same one back.
  const job = { text: `${'a'.repeat(1500)}\n\n${'b'.repeat(1500)}\n\n${'c'.repeat(1500)}` }
  await assert.rejects(() => handle.send({ key: 'u1', kind: 'direct' }, job))
  const sent = await handle.send({ key: 'u1', kind: 'direct' }, job)
  const posts = fake.calls.filter(call => call.path === '/v2/users/u1/messages').map(call => call.params.markdown.content[0])
  assert.deepEqual(posts, ['a', 'b', 'b', 'c'], 'the delivered first chunk is not posted again')
  assert.equal(sent.messageId, 'id-4')
  // A finished job starts over if it is ever sent again.
  await handle.send({ key: 'u1', kind: 'direct' }, job)
  assert.equal(fake.calls.filter(call => call.path === '/v2/users/u1/messages').length, 7)
})

test('a dropped socket reconnects and resumes', async (t) => {
  const fake = await fakeQq()
  const statuses = []
  const handle = qq.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  ws.close()
  await until(() => fake.sockets.length === 2)
  await until(() => fake.packets.some(packet => packet.op === 6))
})

test('a network failure at start is retried until the platform answers (#1119)', async (t) => {
  const fake = await fakeQq()
  const statuses = []
  const base = env(fake)
  let down = true
  const fetch = async (...args) => {
    if (down) throw new TypeError('fetch failed')
    return base.fetch(...args)
  }
  const handle = qq.connect(FIELDS, { ...base, fetch }, { onMessage: () => {}, onAction: () => {}, onStatus: next => statuses.push(next) })
  t.after(() => { handle.stop(); fake.close() })
  const failed = await until(() => statuses.find(status => status.state === 'retrying'))
  assert.match(failed.error, /fetch failed/)
  down = false
  await until(() => statuses.some(status => status.state === 'ready'), 120)
  assert.ok(fake.calls.some(call => call.path === '/app/getAppAccessToken'))
  assert.equal(fake.sockets.length, 1)
})

test('a gateway failure after the token is accepted is retried (#1119)', async (t) => {
  const fake = await fakeQq()
  const statuses = []
  const base = env(fake)
  let down = true
  let gateways = 0
  const fetch = async (url, ...rest) => {
    if (String(url).endsWith('/gateway')) {
      gateways += 1
      if (down) throw new TypeError('fetch failed')
    }
    return base.fetch(url, ...rest)
  }
  const handle = qq.connect(FIELDS, { ...base, fetch }, { onMessage: () => {}, onAction: () => {}, onStatus: next => statuses.push(next) })
  t.after(() => { handle.stop(); fake.close() })
  const failed = await until(() => statuses.find(status => status.state === 'retrying'))
  assert.match(failed.error, /fetch failed/)
  // The token was accepted before the handshake, so this is the gateway path and
  // not a second token failure.
  assert.equal(fake.calls.filter(call => call.path === '/app/getAppAccessToken').length, 1)
  assert.equal(fake.sockets.length, 0)
  down = false
  const ready = await until(() => statuses.slice(statuses.indexOf(failed) + 1).find(status => status.state === 'ready'), 120)
  assert.ok(ready !== undefined, 'the connection became ready after the retry')
  assert.equal(gateways, 2)
  assert.equal(fake.sockets.length, 1, 'the retry opened one socket, not one per attempt')
})

test('a 200 gateway with no url is a permanent refusal, not a retry loop (#1119)', async (t) => {
  const fake = await fakeQq()
  fake.replies['/gateway'] = { result: { message: 'no gateway for this app' } }
  const statuses = []
  const handle = qq.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: next => statuses.push(next) })
  t.after(() => { handle.stop(); fake.close() })
  const stopped = await until(() => statuses.find(status => status.state === 'error'))
  assert.match(stopped.error, /no gateway for this app/)
  await new Promise(done => setTimeout(done, 400))
  assert.equal(fake.calls.filter(call => call.path === '/gateway').length, 1, 'the refusal is not retried')
  assert.equal(statuses.filter(status => status.state === 'retrying').length, 0)
  assert.equal(fake.sockets.length, 0)
})

test('a socket that cannot be built at the handshake is retried (#1119)', async (t) => {
  const fake = await fakeQq()
  const statuses = []
  const base = env(fake)
  let failures = 1
  const WebSocket = function (...args) {
    if (failures > 0) { failures -= 1; throw new TypeError('socket unavailable') }
    return new base.WebSocket(...args)
  }
  const handle = qq.connect(FIELDS, { ...base, WebSocket }, { onMessage: () => {}, onAction: () => {}, onStatus: next => statuses.push(next) })
  t.after(() => { handle.stop(); fake.close() })
  const failed = await until(() => statuses.find(status => status.state === 'retrying'))
  assert.match(failed.error, /could not open a socket/)
  const ready = await until(() => statuses.slice(statuses.indexOf(failed) + 1).find(status => status.state === 'ready'), 120)
  assert.ok(ready !== undefined, 'the connection became ready after a new socket')
  assert.equal(fake.sockets.length, 1)
})

test('a voice message arrives as the platform ASR text (#1824)', async (t) => {
  const fake = await fakeQq()
  const messages = []
  const handle = qq.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.packets.some(packet => packet.op === 2))
  // A QQ voice message carries no content: only an attachment with the
  // platform's own transcription.
  fake.push(ws, {
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    s: 2,
    d: {
      id: 'm1',
      content: '',
      author: { user_openid: 'u1' },
      attachments: [
        { content_type: 'voice', url: 'https://multimedia.nt.qq.com.cn/x.amr', asr_refer_text: '明天下午三点开会', voice_wav_url: 'https://multimedia.nt.qq.com.cn/x.wav' },
      ],
    },
  })
  await until(() => messages.length === 1)
  assert.equal(messages.length, 1, 'the voice message reached the bot')
  assert.equal(messages[0].text, '明天下午三点开会')
})

test('a voice attachment without ASR text leaves the text empty', async (t) => {
  const fake = await fakeQq()
  const messages = []
  const handle = qq.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.packets.some(packet => packet.op === 2))
  fake.push(ws, {
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    s: 2,
    d: { id: 'm1', content: '', author: { user_openid: 'u1' }, attachments: [{ content_type: 'voice', url: 'https://x.amr' }] },
  })
  // The event still reaches the handler so the core can answer "no text":
  // dropping it silently is what the bug report is about.
  await until(() => messages.length === 1)
  assert.equal(messages[0].text, '')
})

test('a caption on a voice message wins over the ASR text', async (t) => {
  const fake = await fakeQq()
  const messages = []
  const handle = qq.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.packets.some(packet => packet.op === 2))
  fake.push(ws, {
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    s: 2,
    d: {
      id: 'm1',
      content: '听一下这个',
      author: { user_openid: 'u1' },
      attachments: [{ content_type: 'voice', url: 'https://x.amr', asr_refer_text: '明天下午三点开会' }],
    },
  })
  await until(() => messages.length === 1)
  assert.equal(messages[0].text, '听一下这个')
})

test('C2C and group messages download image and file attachments with magic-byte MIME detection (#1090)', async (t) => {
  const fake = await fakeQq()
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01])
  const pdfBytes = Buffer.from('%PDF-1.4\nhello')
  fake.media['/img.bin'] = { headers: { 'content-type': 'image/jpeg' }, body: pngBytes }
  fake.media['/doc.pdf'] = { headers: { 'content-type': 'application/pdf' }, body: pdfBytes }
  fake.media['/huge.png'] = { headers: { 'content-type': 'image/png', 'content-length': String(30 * 1024 * 1024) }, body: pngBytes }
  const messages = []
  const base = env(fake)
  // Map protocol-relative //cdn.qq.test/img.bin onto the local fake HTTP server so we test real // normalization.
  const fetch = (url, ...rest) => base.fetch(String(url).replace('https://cdn.qq.test', fake.api), ...rest)
  const handle = qq.connect(FIELDS, { ...base, fetch }, { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.packets.some(packet => packet.op === 2))
  fake.push(ws, {
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    s: 2,
    d: {
      id: 'm-img',
      content: '看看这张图',
      author: { user_openid: 'u1' },
      attachments: [
        { content_type: 'image/jpeg', filename: 'photo.jpg', url: '//cdn.qq.test/img.bin' },
        { content_type: 'image/png', filename: 'huge.png', url: `${fake.api}/huge.png` },
        { content_type: 'application/pdf', filename: 'report.pdf', url: `${fake.api}/doc.pdf` },
      ],
    },
  })
  fake.push(ws, {
    op: 0,
    t: 'GROUP_AT_MESSAGE_CREATE',
    s: 3,
    d: {
      id: 'm-grp',
      content: '',
      group_openid: 'g1',
      author: { member_openid: 'u2' },
      attachments: [
        { content_type: 'image/png', filename: 'shot.png', url: `${fake.api}/img.bin` },
      ],
    },
  })
  await until(() => messages.length === 2)
  const dm = messages.find(item => item.messageId === 'm-img')
  const grp = messages.find(item => item.messageId === 'm-grp')
  assert.ok(dm && grp)
  assert.equal(dm.text, '看看这张图')
  assert.equal(dm.images.length, 1, 'oversized image skipped, valid PNG kept')
  assert.equal(dm.images[0].mediaType, 'image/png', 'magic bytes override mislabelled image/jpeg')
  assert.equal(dm.images[0].data, pngBytes.toString('base64'))
  assert.equal(dm.files.length, 1)
  assert.equal(dm.files[0].name, 'report.pdf')
  assert.deepEqual(dm.files[0].data, pdfBytes)
  assert.equal(grp.chat.kind, 'group')
  assert.equal(grp.images.length, 1)
  assert.equal(grp.images[0].mediaType, 'image/png')
})

test('QQ degrades unsupported BMP to files, keeps text on 500 download, and preserves same-chat order (#1090)', async (t) => {
  const fake = await fakeQq()
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01])
  const bmpBytes = Buffer.from([0x42, 0x4d, 0x10, 0x00, 0x00, 0x00])
  fake.media['/slow.png'] = { headers: { 'content-type': 'image/png' }, body: pngBytes }
  fake.media['/old.bmp'] = { headers: { 'content-type': 'image/bmp' }, body: bmpBytes }
  fake.media['/broken.png'] = { status: 500, headers: { 'content-type': 'text/plain' }, body: Buffer.from('err') }
  const base = env(fake)
  const fetch = async (url, init) => {
    if (String(url).endsWith('/slow.png')) await new Promise(resolve => setTimeout(resolve, 60))
    return base.fetch(url, init)
  }
  const messages = []
  const handle = qq.connect(FIELDS, { ...base, fetch }, { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.packets.some(packet => packet.op === 2))
  fake.push(ws, {
    op: 0, t: 'C2C_MESSAGE_CREATE', s: 2,
    d: {
      id: 'm1', content: '第一条带图', author: { user_openid: 'u1' },
      attachments: [
        { content_type: 'image/png', filename: 'slow.png', url: `${fake.api}/slow.png` },
        { content_type: 'image/bmp', filename: 'old.bmp', url: `${fake.api}/old.bmp` },
        { content_type: 'image/png', filename: 'broken.png', url: `${fake.api}/broken.png` },
      ],
    },
  })
  fake.push(ws, {
    op: 0, t: 'C2C_MESSAGE_CREATE', s: 3,
    d: { id: 'm2', content: '第二条追问', author: { user_openid: 'u1' } },
  })
  await until(() => messages.length === 2)
  assert.deepEqual(messages.map(m => m.messageId), ['m1', 'm2'], 'slow image still lands before follow-up text in the same chat')
  assert.equal(messages[0].text, '第一条带图')
  assert.equal(messages[0].images.length, 1)
  assert.equal(messages[0].images[0].mediaType, 'image/png')
  assert.equal(messages[0].files.length, 1, 'unsupported BMP degrades to files instead of breaking DSH admission')
  assert.equal(messages[0].files[0].name, 'old.bmp')
})

// A token endpoint that rotates the token on every call: the first answer is
// the startup token, and counting /app/getAppAccessToken calls in fake.calls
// tells exactly how often the platform was asked for a new one.
const rotatingTokens = (fake, { expiresIn = 7200, firstExpiresIn } = {}) => {
  fake.replies['/app/getAppAccessToken'] = () => {
    const count = fake.calls.filter(call => call.path === '/app/getAppAccessToken').length
    return { result: { access_token: `qqtok-${count}`, expires_in: count === 1 ? (firstExpiresIn ?? expiresIn) : expiresIn } }
  }
}

const tokenCalls = fake => fake.calls.filter(call => call.path === '/app/getAppAccessToken')

test('a send after OS sleep past the token expiry refreshes proactively before posting', async (t) => {
  const fake = await fakeQq()
  rotatingTokens(fake)
  const messages = []
  const handle = qq.connect(FIELDS, env(fake), { onMessage: msg => { messages.push(msg) }, onStatus() {} })
  t.after(() => { mock.timers.reset(); handle.stop(); fake.close() })
  mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.packets.some(packet => packet.op === 2))
  fake.push(ws, { op: 0, t: 'C2C_MESSAGE_CREATE', s: 2, d: { id: 'm1', content: 'hi', author: { user_openid: 'u1' } } })
  await until(() => messages.length === 1)
  assert.equal(tokenCalls(fake).length, 1, 'only the startup token so far')
  // The wall clock jumps two hours past the expiry while the refresh timer
  // froze with the OS: the timer cannot help this send.
  mock.timers.tick(7_200_000)
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'after sleep' })
  const posts = fake.calls.filter(call => call.path === '/v2/users/u1/messages')
  assert.equal(posts.length, 1, 'the message was posted exactly once, with no 401 detour')
  assert.equal(posts[0].auth, 'QQBot qqtok-2', 'the send used a refreshed token')
  assert.equal(tokenCalls(fake).length, 2, 'exactly one proactive refresh')
  assert.equal(posts[0].params.msg_seq, 1)
})

test('a cached token outside the 30s margin is reused, then refreshed once when the margin arrives', async (t) => {
  const fake = await fakeQq()
  // QQ returns the remaining lifetime. 320s is outside the 30s margin, so
  // both media steps must reuse it; once time enters the margin one refresh
  // serves both steps.
  rotatingTokens(fake, { firstExpiresIn: 320 })
  const messages = []
  const handle = qq.connect(FIELDS, env(fake), { onMessage: msg => { messages.push(msg) }, onStatus() {} })
  t.after(() => { mock.timers.reset(); handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.packets.some(packet => packet.op === 2))
  fake.push(ws, { op: 0, t: 'C2C_MESSAGE_CREATE', s: 2, d: { id: 'm1', content: 'hi', author: { user_openid: 'u1' } } })
  await until(() => messages.length === 1)
  fake.replies['/v2/users/u1/files'] = { result: { file_info: 'img-file' } }
  const image = { name: 'a.png', mediaType: 'image/png', data: Buffer.from('89504e470d0a1a0a', 'hex') }

  await handle.sendImage({ key: 'u1', kind: 'direct' }, image)
  let outbound = fake.calls.filter(call => call.path.startsWith('/v2/'))
  assert.deepEqual(outbound.map(call => call.auth), ['QQBot qqtok-1', 'QQBot qqtok-1'], 'a token outside the margin is reused for both media steps')
  assert.equal(tokenCalls(fake).length, 1, 'no redundant token refresh outside the margin')

  mock.timers.enable({ apis: ['Date'], now: Date.now() })
  mock.timers.tick(290_000)
  await handle.sendImage({ key: 'u1', kind: 'direct' }, image)
  outbound = fake.calls.filter(call => call.path.startsWith('/v2/'))
  assert.deepEqual(outbound.map(call => call.auth), ['QQBot qqtok-1', 'QQBot qqtok-1', 'QQBot qqtok-2', 'QQBot qqtok-2'], 'the refresh inside the margin serves both media steps')
  assert.equal(tokenCalls(fake).length, 2, 'exactly one proactive refresh inside the margin')
})

test('a 401 on send force-refreshes the token and retries the same body and msg_seq once', async (t) => {
  const fake = await fakeQq()
  rotatingTokens(fake)
  const messages = []
  const handle = qq.connect(FIELDS, env(fake), { onMessage: msg => { messages.push(msg) }, onStatus() {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.packets.some(packet => packet.op === 2))
  fake.push(ws, { op: 0, t: 'C2C_MESSAGE_CREATE', s: 2, d: { id: 'm1', content: 'hi', author: { user_openid: 'u1' } } })
  await until(() => messages.length === 1)
  fake.replies['/v2/users/u1/messages'] = (params, call) => (
    call.auth === 'QQBot qqtok-1'
      ? { status: 401, error: 11244, message: 'token expired' }
      : { result: { id: 'fresh-1' } })
  assert.deepEqual(await handle.send({ key: 'u1', kind: 'direct' }, { text: 'retry me' }), { messageId: 'fresh-1' })
  const posts = fake.calls.filter(call => call.path === '/v2/users/u1/messages')
  assert.equal(posts.length, 2, 'one refused attempt and one retry')
  assert.deepEqual(posts.map(call => call.auth), ['QQBot qqtok-1', 'QQBot qqtok-2'])
  assert.deepEqual(posts.map(call => call.params.msg_seq), [1, 1], 'the 401 retry reuses the same msg_seq instead of burning one')
  assert.equal(posts[0].params.markdown.content, 'retry me')
  assert.equal(posts[1].params.markdown.content, 'retry me', 'the retry posts the exact same body')
  assert.equal(tokenCalls(fake).length, 2, 'exactly one refresh')
  // The retry consumed exactly one sequence number: the next send continues at 2.
  fake.replies['/v2/users/u1/messages'] = { result: { id: 'next' } }
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'next' })
  assert.equal(fake.calls.filter(call => call.path === '/v2/users/u1/messages').at(-1).params.msg_seq, 2)
  assert.equal(tokenCalls(fake).length, 2, 'no further refresh with a healthy token')
})

test('a 401 on the markdown-refusal plain-text fallback also refreshes and retries', async (t) => {
  const fake = await fakeQq()
  rotatingTokens(fake)
  const messages = []
  const handle = qq.connect(FIELDS, env(fake), { onMessage: msg => { messages.push(msg) }, onStatus() {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.packets.some(packet => packet.op === 2))
  fake.push(ws, { op: 0, t: 'C2C_MESSAGE_CREATE', s: 2, d: { id: 'm1', content: 'hi', author: { user_openid: 'u1' } } })
  await until(() => messages.length === 1)
  fake.replies['/v2/users/u1/messages'] = (params, call) => {
    if (params.msg_type === 2) return { result: { err_code: 40034090, message: 'markdown not allowed' } }
    return call.auth === 'QQBot qqtok-1'
      ? { status: 401, error: 11244, message: 'token expired' }
      : { result: { id: 'plain-fresh' } }
  }
  assert.deepEqual(await handle.send({ key: 'u1', kind: 'direct' }, { text: '**bold**' }), { messageId: 'plain-fresh' })
  const posts = fake.calls.filter(call => call.path === '/v2/users/u1/messages')
  assert.equal(posts.length, 3, 'markdown attempt, refused plain-text attempt, plain-text retry')
  assert.equal(posts[0].params.msg_type, 2)
  assert.equal(posts[1].params.msg_type, 0)
  assert.equal(posts[2].params.msg_type, 0)
  assert.deepEqual(posts.map(call => call.params.msg_seq), [1, 1, 1], 'markdown fallback and 401 retry share the one reply slot')
  assert.deepEqual(posts.map(call => call.auth), ['QQBot qqtok-1', 'QQBot qqtok-1', 'QQBot qqtok-2'])
  assert.equal(tokenCalls(fake).length, 2)
})

test('a 401 on the media upload refreshes and re-uploads; a 401 after it reuses file_info', async (t) => {
  const fake = await fakeQq()
  rotatingTokens(fake)
  const messages = []
  const handle = qq.connect(FIELDS, env(fake), { onMessage: msg => { messages.push(msg) }, onStatus() {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.packets.some(packet => packet.op === 2))
  fake.push(ws, { op: 0, t: 'C2C_MESSAGE_CREATE', s: 2, d: { id: 'm1', content: 'hi', author: { user_openid: 'u1' } } })
  await until(() => messages.length === 1)
  const image = { name: 'a.png', mediaType: 'image/png', data: Buffer.from('89504e470d0a1a0a', 'hex') }
  // First round: the upload itself is refused with the stale token.
  fake.replies['/v2/users/u1/files'] = (params, call) => (
    call.auth === 'QQBot qqtok-1'
      ? { status: 401, error: 11244, message: 'token expired' }
      : { result: { file_info: 'info-1' } })
  fake.replies['/v2/users/u1/messages'] = { result: { id: 'media-1' } }
  assert.deepEqual(await handle.sendImage({ key: 'u1', kind: 'direct' }, image), { messageId: 'media-1' })
  assert.equal(fake.calls.filter(call => call.path === '/v2/users/u1/files').length, 2, 'the upload itself is retried once')
  assert.equal(tokenCalls(fake).length, 2)

  // Second round: the upload passes but the message send hits a 401 — the
  // retry must reuse file_info without re-uploading.
  const uploadsBefore = fake.calls.filter(call => call.path === '/v2/users/u1/files').length
  fake.replies['/v2/users/u1/files'] = { result: { file_info: 'info-2' } }
  fake.replies['/v2/users/u1/messages'] = (params, call) => (
    call.auth === 'QQBot qqtok-2'
      ? { status: 401, error: 11244, message: 'token expired' }
      : { result: { id: 'media-2' } })
  assert.deepEqual(await handle.sendImage({ key: 'u1', kind: 'direct' }, image), { messageId: 'media-2' })
  assert.equal(fake.calls.filter(call => call.path === '/v2/users/u1/files').length, uploadsBefore + 1, 'the message retry does not re-upload the file')
  const secondMedia = fake.calls.filter(call => call.path === '/v2/users/u1/messages' && call.params.msg_type === 7 && call.params.media.file_info === 'info-2')
  assert.equal(secondMedia.length, 2, 'refused message plus its retry')
  assert.deepEqual(secondMedia.map(call => call.params.msg_seq), [2, 2], 'the retry reuses the same msg_seq')
  assert.equal(secondMedia[1].auth, 'QQBot qqtok-3')
  assert.equal(tokenCalls(fake).length, 3, 'startup plus one refresh per round')
})

test('concurrent 401 sends coalesce into a single token refresh and both succeed', async (t) => {
  const fake = await fakeQq()
  rotatingTokens(fake)
  const messages = []
  const handle = qq.connect(FIELDS, env(fake), { onMessage: msg => { messages.push(msg) }, onStatus() {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.packets.some(packet => packet.op === 2))
  fake.push(ws, { op: 0, t: 'C2C_MESSAGE_CREATE', s: 2, d: { id: 'm1', content: 'hi', author: { user_openid: 'u1' } } })
  await until(() => messages.length === 1)
  fake.replies['/v2/users/u1/messages'] = (params, call) => (
    call.auth === 'QQBot qqtok-1'
      ? { status: 401, error: 11244, message: 'token expired' }
      : { result: { id: `ok-${params.markdown.content}` } })
  const [first, second] = await Promise.all([
    handle.send({ key: 'u1', kind: 'direct' }, { text: 'one' }),
    handle.send({ key: 'u1', kind: 'direct' }, { text: 'two' }),
  ])
  assert.deepEqual(first, { messageId: 'ok-one' })
  assert.deepEqual(second, { messageId: 'ok-two' })
  assert.equal(tokenCalls(fake).length, 2, 'both 401s shared one in-flight refresh')
  const posts = fake.calls.filter(call => call.path === '/v2/users/u1/messages')
  assert.equal(posts.filter(call => call.auth === 'QQBot qqtok-1').length, 2, 'both first attempts went out with the stale token')
  assert.equal(posts.filter(call => call.auth === 'QQBot qqtok-2').length, 2, 'both retries went out with the fresh token')
})

test('401 and 429 errors are not permanent even with localized expiry or frequency text', async (t) => {
  const fake = await fakeQq()
  rotatingTokens(fake)
  const messages = []
  const handle = qq.connect(FIELDS, env(fake), { onMessage: msg => { messages.push(msg) }, onStatus() {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.packets.some(packet => packet.op === 2))
  fake.push(ws, { op: 0, t: 'C2C_MESSAGE_CREATE', s: 2, d: { id: 'm1', content: 'hi', author: { user_openid: 'u1' } } })
  await until(() => messages.length === 1)
  // Even the refreshed token is refused: the retry is not looped, the 401
  // surfaces once, and localized expiry text cannot make it permanent.
  fake.replies['/v2/users/u1/messages'] = { status: 401, error: 11244, message: 'access_token已过期' }
  await assert.rejects(() => handle.send({ key: 'u1', kind: 'direct' }, { text: 'x' }), error => {
    assert.equal(error.status, 401)
    assert.equal(error.permanent, false, 'a 401 is transient, not a permanent refusal')
    return true
  })
  assert.equal(fake.calls.filter(call => call.path === '/v2/users/u1/messages').length, 2, 'exactly one retry, no loop')
  assert.equal(tokenCalls(fake).length, 2)

  const before429 = fake.calls.filter(call => call.path === '/v2/users/u1/messages').length
  fake.replies['/v2/users/u1/messages'] = { status: 429, error: 11245, message: '频率超过限制' }
  await assert.rejects(() => handle.send({ key: 'u1', kind: 'direct' }, { text: 'x' }), error => {
    assert.equal(error.status, 429)
    assert.equal(error.permanent, false, 'a 429 is transient even when its text says the frequency was exceeded')
    return true
  })
  assert.equal(fake.calls.filter(call => call.path === '/v2/users/u1/messages').length, before429 + 1, 'a 429 is not token-refreshed or looped')
  assert.equal(tokenCalls(fake).length, 2)

  for (const status of [400, 403]) {
    fake.replies['/v2/users/u1/messages'] = { status, error: 11245, message: 'refused' }
    await assert.rejects(() => handle.send({ key: 'u1', kind: 'direct' }, { text: 'x' }), error => {
      assert.equal(error.status, status)
      assert.equal(error.permanent, true, `a ${status} refusal stays permanent`)
      return true
    })
  }
  assert.equal(tokenCalls(fake).length, 2, 'non-401 refusals trigger no refresh')
})

test('a permanent credential refusal during a 401 refresh fails the send without looping', async (t) => {
  const fake = await fakeQq()
  rotatingTokens(fake)
  const messages = []
  const handle = qq.connect(FIELDS, env(fake), { onMessage: msg => { messages.push(msg) }, onStatus() {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.packets.some(packet => packet.op === 2))
  fake.push(ws, { op: 0, t: 'C2C_MESSAGE_CREATE', s: 2, d: { id: 'm1', content: 'hi', author: { user_openid: 'u1' } } })
  await until(() => messages.length === 1)
  // The startup token was fine, but the platform now refuses these credentials.
  fake.replies['/app/getAppAccessToken'] = { status: 400, error: 1, message: 'invalid credentials' }
  fake.replies['/v2/users/u1/messages'] = { status: 401, error: 11244, message: 'token expired' }
  await assert.rejects(() => handle.send({ key: 'u1', kind: 'direct' }, { text: 'x' }), error => {
    assert.equal(error.permanent, true, 'the credential refusal surfaces as the permanent failure')
    assert.match(error.message, /refused/)
    return true
  })
  assert.equal(tokenCalls(fake).length, 2, 'the refusal is not retried in a loop')
  assert.equal(fake.calls.filter(call => call.path === '/v2/users/u1/messages').length, 1, 'the message is not re-posted without a token')
})

test('stop during a token refresh before delivery rejects as a retryable cancellation', async (t) => {
  const fake = await fakeQq()
  rotatingTokens(fake)
  const base = env(fake)
  let releaseRefresh
  const refreshGate = new Promise(resolve => { releaseRefresh = resolve })
  let markRefreshStarted
  const refreshStarted = new Promise(resolve => { markRefreshStarted = resolve })
  let tokenReqCount = 0
  const fetch = async (url, ...rest) => {
    if (String(url).endsWith('/app/getAppAccessToken')) {
      tokenReqCount += 1
      if (tokenReqCount === 2) {
        markRefreshStarted()
        await refreshGate
      }
    }
    return base.fetch(url, ...rest)
  }
  const messages = []
  const handle = qq.connect(FIELDS, { ...base, fetch }, { onMessage: msg => { messages.push(msg) }, onStatus() {} })
  t.after(() => { releaseRefresh?.(); handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.packets.some(packet => packet.op === 2))
  fake.push(ws, { op: 0, t: 'C2C_MESSAGE_CREATE', s: 2, d: { id: 'm1', content: 'hi', author: { user_openid: 'u1' } } })
  await until(() => messages.length === 1)
  fake.replies['/v2/users/u1/messages'] = (params, call) => (
    call.auth === 'QQBot qqtok-1'
      ? { status: 401, error: 11244, message: 'access_token已过期' }
      : { result: { id: 'must-not-post' } })

  const sending = handle.send({ key: 'u1', kind: 'direct' }, { text: 'hold me' })
  await refreshStarted
  handle.stop()
  releaseRefresh()
  await assert.rejects(sending, error => {
    assert.match(error.message, /stopped before delivery/)
    assert.equal(error.stopped, undefined, 'cancellation before the write is not an unknown in-flight stop')
    assert.equal(error.permanent, undefined, 'cancellation before the write is retryable, not permanent')
    return true
  })
  assert.equal(fake.calls.filter(call => call.path === '/v2/users/u1/messages').length, 1, 'the stopped adapter never posts with the refreshed token')
})

test('startup token fetch coalesces with an early outbound send and recovers from a 401 gateway', async (t) => {
  const fake = await fakeQq()
  rotatingTokens(fake)
  const base = env(fake)
  let releaseToken
  const tokenInFlight = new Promise(resolve => { releaseToken = resolve })
  let tokenStarted
  const started = new Promise(resolve => { tokenStarted = resolve })
  let releaseGateway
  const gatewayGate = new Promise(resolve => { releaseGateway = resolve })
  let tokenReqCount = 0
  let gatewayAttempts = 0
  const fetch = async (url, ...rest) => {
    if (String(url).endsWith('/app/getAppAccessToken')) {
      tokenReqCount += 1
      if (tokenReqCount === 1) {
        tokenStarted()
        await tokenInFlight
      }
    }
    if (String(url).endsWith('/gateway')) {
      gatewayAttempts += 1
      if (gatewayAttempts === 1) {
        await gatewayGate
        return new Response(JSON.stringify({ message: 'access_token已过期' }), { status: 401, headers: { 'content-type': 'application/json' } })
      }
    }
    return base.fetch(url, ...rest)
  }
  const statuses = []
  const handle = qq.connect(FIELDS, { ...base, fetch }, { onMessage() {}, onStatus: next => statuses.push(next) })
  t.after(() => { releaseToken?.(); releaseGateway?.(); handle.stop(); fake.close() })
  await started
  // An outbound send arriving while the startup token request is still in flight
  // must join the same single-flight request instead of racing a second getToken.
  const earlySend = handle.send({ key: 'u1', kind: 'direct' }, { text: 'early' })
  releaseToken()
  await earlySend
  assert.equal(tokenCalls(fake).length, 1, 'startup and early send shared one initial token request')
  // Now let the first /gateway attempt return 401 with qqtok-1: startup must
  // force-refresh to qqtok-2 via ensureToken and reach ready cleanly.
  releaseGateway()
  await until(() => statuses.some(status => status.state === 'ready'), 120)
  assert.equal(gatewayAttempts, 2)
  assert.equal(tokenCalls(fake).length, 2, '401 on /gateway triggered exactly one force-refresh')
})

test('stop() during a 401 token refresh with a hung HTTP body immediately aborts and unblocks im/index.js send queue handoff', async (t) => {
  // Real local HTTP+WS QQ server:
  // - Initial token fetch returns qqtok-1.
  // - First /v2/users/u1/messages with qqtok-1 returns 401, triggering a
  //   force token refresh on /app/getAppAccessToken.
  // - That refresh flushes HTTP 200 headers immediately and NEVER ends the body.
  // - Saving config via im-update stops the old runner (arming pendingSends in
  //   im/index.js) and starts a new runner whose token fetch succeeds.
  // - stop() must abort the stuck refresh body read at once so pendingSends
  //   resolves and the new runner's send queue delivers promptly!
  let tokenReqs = 0
  let hangSecondToken = true
  let hungRefreshAborted = false
  let markHungRefreshStarted
  const hungRefreshStarted = new Promise(resolve => { markHungRefreshStarted = resolve })
  const stalledSockets = new Set()
  const delivered = []
  let readySockets = 0
  const wss = await fakeWsServer({
    onSocket(ws) {
      ws.on('message', (raw) => {
        const packet = JSON.parse(raw)
        if (packet.op === 2) {
          readySockets += 1
          ws.send(JSON.stringify({ op: 0, t: 'READY', s: 1, d: { session_id: `s${readySockets}`, user: { id: '81', username: 'fakebot' } } }))
        }
        if (packet.op === 1) ws.send(JSON.stringify({ op: 11, d: null }))
      })
      ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } }))
    },
  })
  const http = createServer((req, res) => {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      if (req.url === '/app/getAppAccessToken') {
        tokenReqs += 1
        const parsed = JSON.parse(body || '{}')
        // Token #1: initial startup check; Token #2: connect startup;
        // Token #3: 401 force-refresh on old runner -> flush headers & hang body!
        // Any call with updated secret 'sekret-2' (im-update check + new runner) succeeds immediately.
        if (parsed.clientSecret === 'sekret' && hangSecondToken && tokenReqs === 3) {
          stalledSockets.add(res.socket)
          res.on('close', () => {
            if (!res.writableEnded) hungRefreshAborted = true
          })
          res.writeHead(200, { 'content-type': 'application/json' })
          res.write('{"access_token":')
          res.flushHeaders()
          markHungRefreshStarted()
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ access_token: `qqtok-${tokenReqs}`, expires_in: 7200 }))
        return
      }
      if (req.url === '/gateway') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ url: wss.url }))
        return
      }
      if (req.url === '/users/@me') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ username: 'fakebot' }))
        return
      }
      if (req.url === '/v2/users/u1/messages') {
        if (req.headers.authorization === 'QQBot qqtok-2') {
          res.writeHead(401, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ code: 11244, message: 'token expired' }))
          return
        }
        const params = JSON.parse(body || '{}')
        delivered.push({ auth: req.headers.authorization, content: params.markdown?.content ?? params.content })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ id: `ok-${delivered.length}` }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id: '900' }))
    })
  })
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve))
  const api = `http://127.0.0.1:${http.address().port}`
  const home = mkdtempSync(join(tmpdir(), 'dsb-im-qq-handoff-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['a'],
    bots: { a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 } },
    rooms: {}, agents: {}, exchanges: [], exchangeTurns: {}, questions: {}, prefs: {}, revision: 0,
  }))
  const ctx = fakeContext()
  const prompts = []
  const agents = new Map()
  const agentOf = (id) => {
    if (!agents.has(id)) {
      agents.set(id, {
        id,
        session: { id, requestHeader: () => undefined },
        followup() {}, steer() {}, cancel() {},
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
        // Record the admission on the receiving session the way a live DSH Session
        // exposes it, so the real confirmSessionFlushed can verify durability.
        const session = agentOf(request.sessionId).session
        if (session !== undefined && !Array.isArray(session.promptEvents)) {
          session.promptEvents = []
          session.snapshotEvents = () => [...session.promptEvents]
        }
        session?.promptEvents.push({ type: 'user/message', data: { content: request.content, source: { kind: 'user', rpcId: request.requestId } } })
        return { ok: true }
      },
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
    },
    sessions: { flush: async () => true },
  })
  const imDurabilityGet = ctx.get
  ctx.get = name => (name === 'agents' ? agents : imDurabilityGet(name))
  const rt = createRuntime(ctx, { home, im: { qq: { api, token: api } } })
  t.after(async () => {
    hangSecondToken = false
    for (const sock of stalledSockets) { try { sock.destroy() } catch { /* down */ } }
    await ctx.dispose()
    wss.close()
    http.closeAllConnections?.()
    http.close()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  const conn = await rt.imEndpoint('im-add', { platform: 'qq', botId: 'a', fields: { appId: '1020', appSecret: 'sekret' } })
  rt.state.im.connections[conn.id].paired.push({ id: 'u1', name: 'u1', at: 1 })
  await rt.save()
  const ws1 = await until(() => wss.sockets[0])
  await until(() => rt.imStatusView()[conn.id]?.state === 'ready')

  // Inbound message claims chat u1 on bot a.
  ws1.send(JSON.stringify({ op: 0, t: 'C2C_MESSAGE_CREATE', s: 2, d: { id: 'm1', content: 'hi', author: { user_openid: 'u1' } } }))
  await until(() => prompts.length === 1)
  const reqId1 = prompts[0].requestId
  const emitEvent = (sessionId, type, data) => {
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id: sessionId }, { type, data, time: Date.now() })
    }
  }
  emitEvent('a', 'turn/start', { turn: 1 })
  emitEvent('a', 'user/message', { source: { kind: 'user', rpcId: reqId1 }, content: [{ type: 'text', text: 'hi' }] })
  emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'first reply' }] } })
  emitEvent('a', 'turn/end', { turn: 1 })

  // Wait until the first reply hits 401 and gets stuck reading the hung token refresh body.
  await hungRefreshStarted

  // Simulate saving config while the old send is stuck in the 401 refresh body:
  // im-update stops the old runner (putting chat u1 into pendingSends) and starts a new runner.
  const handoffStarted = Date.now()
  await rt.imEndpoint('im-update', { id: conn.id, fields: { appSecret: 'sekret-2' } })
  const ws2 = await until(() => wss.sockets[1])
  await until(() => readySockets >= 2)

  // Send a new message through the new connection: if pendingSends were still
  // blocked on the old hung refresh, this would hang forever.
  ws2.send(JSON.stringify({ op: 0, t: 'C2C_MESSAGE_CREATE', s: 2, d: { id: 'm2', content: 'after save', author: { user_openid: 'u1' } } }))
  await until(() => prompts.length === 2)
  const reqId2 = prompts[1].requestId
  emitEvent('a', 'turn/start', { turn: 2 })
  emitEvent('a', 'user/message', { source: { kind: 'user', rpcId: reqId2 }, content: [{ type: 'text', text: 'after save' }] })
  emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'second reply' }] } })
  emitEvent('a', 'turn/end', { turn: 2 })

  const deliverTries = process.platform === 'win32' ? 200 : 80
  const maxHandoffMs = process.platform === 'win32' ? 15_000 : 5_000
  assert.equal(await until(() => delivered.some(item => item.content === 'second reply'), deliverTries), true, 'new connection delivered without waiting on old hung 401 refresh')
  assert.equal(await until(() => hungRefreshAborted, deliverTries), true, 'stop() must abort the stalled 401 token refresh socket instead of leaving it hung')
  assert.ok(Date.now() - handoffStarted < maxHandoffMs, `send queue handoff unblocked promptly after stop() (limit ${maxHandoffMs}ms, well below 60s FETCH_TIMEOUT_MS)`)
})

// ---- real TCP blackhole tests ----------------------------------------------
// A gateway that blackholes close frames strands close() in CLOSING forever:
// with Node's built-in WebSocket the close event never fires, QQ never
// reconnects and every dead socket leaks its TCP transport. These tests run a
// real loopback peer (rawWsServer) and the real production socket (`ws`); the
// server-side `closed` flag is the proof that the client actually reclaimed
// the socket, not just scheduled a reconnect.

const blackholeEnv = (fake, extra = {}) => ({
  ...env(fake),
  config: { ...env(fake).config, ...extra },
})

test('a blackholed heartbeat is reclaimed server-side and the bot reconnects', async (t) => {
  const raw = await rawWsServer({
    script(conn) {
      conn.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 150 } }))
      if (conn.index === 0) {
        // Blackhole after the hello: no identify reply, no heartbeat ACKs, and
        // close frames are read but never answered.
      } else {
        conn.onFrame = ({ payload }) => {
          const packet = JSON.parse(payload)
          if (packet.op === 2) conn.send(JSON.stringify({ op: 0, t: 'READY', s: 1, d: { session_id: 's2', user: { id: '81', username: 'fakebot' } } }))
          if (packet.op === 6) conn.send(JSON.stringify({ op: 0, t: 'RESUMED', s: 9, d: {} }))
          if (packet.op === 1) conn.send(JSON.stringify({ op: 11, d: null }))
        }
      }
    },
  })
  t.after(() => raw.close())
  const fake = await fakeQq()
  t.after(() => fake.close())
  fake.replies['/gateway'] = { result: { url: raw.url } }
  const statuses = []
  const handle = qq.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => handle.stop())

  const first = await until(() => raw.connections[0])
  assert.equal(await until(() => first.sawUpgrade, 40), true, 'the first connection completed the upgrade')
  assert.equal(await until(() => first.closeReceived, 120), true, 'the watchdog close() reached the blackholed peer')
  assert.equal(await until(() => first.closed, 120), true, 'the blackholed TCP socket is reclaimed instead of leaked')
  assert.equal(await until(() => raw.connections.length >= 2 && statuses.some(status => status.state === 'ready'), 120), true, 'the bot reconnects and becomes ready again')
  const beats = raw.connections[0].frames.filter(frame => frame.opcode === 1 && JSON.parse(frame.payload).op === 1)
  assert.ok(beats.length >= 1, 'the dead socket was heartbeating before it blackholed')
})

test('a blackholed connect upgrade times out, reclaims the socket and recovers', async (t) => {
  const raw = await rawWsServer({
    hangUpgrade: index => index === 0,
    script(conn) {
      conn.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } }))
      conn.onFrame = ({ payload }) => {
        const packet = JSON.parse(payload)
        if (packet.op === 2) conn.send(JSON.stringify({ op: 0, t: 'READY', s: 1, d: { session_id: 's2', user: { id: '81', username: 'fakebot' } } }))
      }
    },
  })
  t.after(() => raw.close())
  const fake = await fakeQq()
  t.after(() => fake.close())
  fake.replies['/gateway'] = { result: { url: raw.url } }
  const statuses = []
  const handle = qq.connect(FIELDS, blackholeEnv(fake, { socketTimeoutMs: 150 }), {
    onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status),
  })
  t.after(() => handle.stop())

  const first = await until(() => raw.connections[0])
  assert.ok(first, 'the first connection reached TCP')
  assert.equal(await until(() => first.closed, 120), true, 'the stalled handshake is reclaimed before the retry')
  assert.equal(await until(() => raw.connections.length >= 2 && statuses.some(status => status.state === 'ready'), 120), true, 'the retry completes the upgrade and identifies')
})

test('a server-requested reconnect (op 7) over a blackholed close is not stranded', async (t) => {
  const raw = await rawWsServer({
    script(conn) {
      conn.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } }))
      if (conn.index === 0) {
        conn.onFrame = ({ payload }) => {
          const packet = JSON.parse(payload)
          if (packet.op === 2) {
            conn.send(JSON.stringify({ op: 0, t: 'READY', s: 1, d: { session_id: 's1', user: { id: '81', username: 'fakebot' } } }))
            // The gateway asks for a reconnect right after READY, then blackholes:
            // the client's close frame is read but never answered.
            setTimeout(() => { if (!conn.tcp.destroyed) conn.send(JSON.stringify({ op: 7, d: null })) }, 30)
            conn.onFrame = () => {}
          }
        }
      } else {
        conn.onFrame = ({ payload }) => {
          const packet = JSON.parse(payload)
          if (packet.op === 2) conn.send(JSON.stringify({ op: 0, t: 'READY', s: 2, d: { session_id: 's2', user: { id: '81', username: 'fakebot' } } }))
          if (packet.op === 6) conn.send(JSON.stringify({ op: 0, t: 'RESUMED', s: 9, d: {} }))
        }
      }
    },
  })
  t.after(() => raw.close())
  const fake = await fakeQq()
  t.after(() => fake.close())
  fake.replies['/gateway'] = { result: { url: raw.url } }
  const statuses = []
  const handle = qq.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => handle.stop())

  const first = await until(() => raw.connections[0])
  assert.equal(await until(() => statuses.some(status => status.state === 'ready'), 120), true, 'the first socket reaches ready')
  assert.equal(await until(() => first.closeReceived, 120), true, 'the reconnect request is answered with a close frame')
  assert.equal(await until(() => first.closed, 120), true, 'the blackholed close handshake does not pin the socket')
  assert.equal(await until(() => statuses.filter(status => status.state === 'ready').length >= 2, 160), true, 'the bot reconnects after the blackholed close')
})

// A 4004 close frame arriving on a socket the connection already detached —
// here: op 7 drops the socket and the fatal-for-this-token frame races the
// client's own close on the same TCP flight, with the FIN withheld. The close
// verdict only exists once the bounded terminate() delivers it, and when it
// lands the token must be rotated and the session forgotten instead of a
// reconnect resuming straight into the same expiry: the fresh connection
// identifies (op 2, never op 6) with a token the platform was asked to mint
// again.
test('a 4004 racing the client\'s own reconnect close refreshes the token and identifies instead of resuming (production ws path)', async (t) => {
  const raw = await rawWsServer({
    script(conn) {
      conn.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } }))
      conn.holdOpen = true
      conn.onFrame = ({ payload }) => {
        const packet = JSON.parse(payload)
        if (packet.op === 2) {
          conn.send(JSON.stringify({ op: 0, t: 'READY', s: 1, d: { session_id: `s${conn.index}`, user: { id: '81', username: 'fakebot' } } }))
          if (conn.index === 0) {
            setTimeout(() => {
              if (conn.tcp.destroyed) return
              // Same TCP flight: the client reads the reconnect request first
              // and close()s, with the token-expiry frame arriving as the
              // answer to that close — a 4004 delivered on a detached socket.
              conn.send(JSON.stringify({ op: 7, d: null }))
              conn.sendClose(4004)
              conn.onFrame = () => {}
            }, 30)
          }
        }
        if (packet.op === 6) conn.send(JSON.stringify({ op: 0, t: 'RESUMED', s: 9, d: {} }))
        if (packet.op === 1) conn.send(JSON.stringify({ op: 11, d: null }))
      }
    },
  })
  t.after(() => raw.close())
  const fake = await fakeQq()
  t.after(() => fake.close())
  fake.replies['/gateway'] = { result: { url: raw.url } }
  let tokenCalls = 0
  fake.replies['/app/getAppAccessToken'] = () => {
    tokenCalls += 1
    return { result: { access_token: `qqtok-${tokenCalls}`, expires_in: 7200 } }
  }
  const statuses = []
  const handle = qq.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => handle.stop())

  const first = await until(() => raw.connections[0])
  assert.equal(await until(() => statuses.some(status => status.state === 'ready'), 120), true, 'the first socket reaches ready')
  assert.equal(await until(() => first.closeReceived, 120), true, 'the reconnect request is answered with a close frame')
  const second = await until(() => raw.connections[1], 160)
  assert.ok(second, 'the expired token does not end the connection — it recovers with a fresh one')
  assert.equal(await until(() => tokenCalls >= 2, 40), true, 'the detached 4004 forces a token refresh instead of reusing the expired token')
  assert.equal(
    await until(() => second.frames.some(frame => frame.opcode === 1 && JSON.parse(frame.payload).op === 2), 40),
    true, 'the recovery identifies (op 2) because the session died with the token',
  )
  assert.equal(
    second.frames.some(frame => frame.opcode === 1 && JSON.parse(frame.payload).op === 6),
    false, 'a resume with the expired session must never leave the client',
  )
  assert.equal(await until(() => statuses.filter(status => status.state === 'ready').length >= 2, 120), true, 'the fresh token reaches ready again')
})

// The same racing 4004, but the token it refuses is already the freshly
// rotated one — the recovery connection never authenticated, so a second
// refusal cannot be cured by rotating again: the connection stops permanently
// instead of looping refresh after refresh.
test('a racing 4004 that also refuses the freshly rotated token stops permanently (production ws path)', async (t) => {
  const raw = await rawWsServer({
    script(conn) {
      conn.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } }))
      conn.holdOpen = true
      conn.onFrame = ({ payload }) => {
        const packet = JSON.parse(payload)
        if (packet.op === 2) {
          setTimeout(() => {
            if (conn.tcp.destroyed) return
            if (conn.index === 0) conn.send(JSON.stringify({ op: 0, t: 'READY', s: 1, d: { session_id: 's1', user: { id: '81', username: 'fakebot' } } }))
            // Every connection is asked to reconnect and then refused for its
            // token; the second one dies before it ever authenticated, with a
            // token the refresh itself minted.
            conn.send(JSON.stringify({ op: 7, d: null }))
            conn.sendClose(4004)
            conn.onFrame = () => {}
          }, 30)
        }
      }
    },
  })
  t.after(() => raw.close())
  const fake = await fakeQq()
  t.after(() => fake.close())
  fake.replies['/gateway'] = { result: { url: raw.url } }
  let tokenCalls = 0
  fake.replies['/app/getAppAccessToken'] = () => {
    tokenCalls += 1
    return { result: { access_token: `qqtok-${tokenCalls}`, expires_in: 7200 } }
  }
  const statuses = []
  const handle = qq.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => handle.stop())

  const error = await until(() => statuses.find(status => status.state === 'error'), 160)
  assert.ok(error, 'a fresh token still refused with 4004 is a terminal verdict')
  assert.match(error.error, /4004/)
  await new Promise(done => setTimeout(done, 800))
  assert.ok(raw.connections.length <= 2, 'the terminal verdict never reconnects into a third socket')
  assert.equal(tokenCalls <= 2, true, 'refreshing does not loop once the fresh token itself is refused')
  assert.equal(statuses.at(-1)?.state, 'error')
})

// A server-initiated close frame with the TCP FIN withheld: the client never
// close()d first, so nothing finishes the ws close handshake — the socket sits
// in CLOSING until the 30s ws close timeout. The first heartbeat write into it
// must drop the socket on the spot: the verdict (fatal 4014) still arrives
// with its real code because terminate() preserves the received close frame,
// and it arrives in seconds, not half a minute.
test('a server-initiated 4014 with blackholed FIN reaches error in seconds, not after the 30s close timeout (production ws path)', async (t) => {
  const raw = await rawWsServer({
    script(conn) {
      conn.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 100 } }))
      conn.holdOpen = true
      conn.onFrame = ({ payload }) => {
        const packet = JSON.parse(payload)
        if (packet.op === 2) {
          conn.send(JSON.stringify({ op: 0, t: 'READY', s: 1, d: { session_id: 's1', user: { id: '81', username: 'fakebot' } } }))
          setTimeout(() => {
            if (conn.tcp.destroyed) return
            // The fatal close frame, then silence: no close handshake answer,
            // no FIN. The client side of the connection blackholes from here.
            conn.sendClose(4014)
            conn.onFrame = () => {}
          }, 30)
        }
        if (packet.op === 1) conn.send(JSON.stringify({ op: 11, d: null }))
      }
    },
  })
  t.after(() => raw.close())
  const fake = await fakeQq()
  t.after(() => fake.close())
  fake.replies['/gateway'] = { result: { url: raw.url } }
  const statuses = []
  const handle = qq.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => handle.stop())

  assert.equal(await until(() => statuses.some(status => status.state === 'ready'), 120), true, 'the session is ready before the fatal close')
  const error = await until(() => statuses.find(status => status.state === 'error'), 120)
  assert.ok(error, 'the watchdog drops the stuck CLOSING socket instead of waiting out the ws close timeout')
  assert.match(error.error, /4014/, 'the real fatal code survives the forced teardown')
  // No server-side close proof is possible here — the client FINs with its
  // close echo long before the teardown — so the fast verdict itself is the
  // proof: without terminate() the close event could not fire for 30 seconds.
  await new Promise(done => setTimeout(done, 500))
  assert.equal(raw.connections.length, 1, 'a fatal close never reconnects')
  assert.equal(statuses.at(-1)?.state, 'error')
})

// The periodic token refresh being refused permanently (the credentials
// themselves are dead): the connection must end for good — generation
// invalidated and the live socket torn down — not keep heartbeating on a
// connection whose token can never be rotated again.
test('a permanent refusal of the periodic token refresh stops the connection and tears down the socket', async (t) => {
  const fake = await fakeQq()
  t.after(() => fake.close())
  let tokenCalls = 0
  fake.replies['/app/getAppAccessToken'] = () => {
    tokenCalls += 1
    // 32 seconds puts the first periodic refresh on the 5s floor of its wait.
    if (tokenCalls === 1) return { result: { access_token: 'qqtok-1', expires_in: 32 } }
    return { error: 40001, message: 'credentials revoked', status: 401 }
  }
  const statuses = []
  const handle = qq.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => handle.stop())

  assert.equal(await until(() => statuses.some(status => status.state === 'ready'), 120), true, 'the connection is live before the refresh comes due')
  const ws = await until(() => fake.sockets[0])
  let socketClosed = false
  ws.on('close', () => { socketClosed = true })
  const error = await until(() => statuses.find(status => status.state === 'error'), 200)
  assert.ok(error, 'the permanent refresh refusal ends the connection (the first refresh comes due after the 5s floor)')
  assert.match(error.error, /refused|revoked/i)
  const framesBefore = fake.packets.length
  await new Promise(done => setTimeout(done, 600))
  assert.equal(fake.packets.length, framesBefore, 'no heartbeat survives the terminal verdict — the generation is dead')
  assert.ok(!statuses.slice(statuses.indexOf(error) + 1).some(status => status.state === 'ready'), 'the connection never comes back')
  assert.equal(tokenCalls >= 2, true, 'the refusal came from the periodic refresh itself')
  assert.equal(socketClosed, true, 'the live socket is torn down with the connection instead of heartbeating on')
})

// The classification race under a real event-loop stall, on QQ's token-expiry
// path: op 7 drops the socket and the gateway's 4004 close frame rides the
// same TCP flight, so the verdict is bounded but not yet delivered when the
// loop freezes past BOTH deadlines — the terminate grace (1s) and the removed
// fallback reconnect timer (1.25s). In the racy design they expired in the
// same timers phase and the fallback dialed a replacement that resumed into
// the expiry before the close event classified it; the server saw a third
// connection the verdict then tore down. The fixed code arms no fallback on a
// terminable socket: the classification of 4004 — rotate the token, forget
// the session — is the only thing that may reconnect, so exactly one recovery
// connection appears, and it identifies (op 2) instead of resuming (op 6).
test('an op 7 drop racing a 4004 close under an event-loop stall reconnects only through the classification (production ws path)', async (t) => {
  const raw = await rawWsServer({
    script(conn) {
      conn.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } }))
      conn.holdOpen = true
      conn.onFrame = ({ payload }) => {
        const packet = JSON.parse(payload)
        if (packet.op === 2) {
          conn.send(JSON.stringify({ op: 0, t: 'READY', s: 1, d: { session_id: `s${conn.index}`, user: { id: '81', username: 'fakebot' } } }))
          if (conn.index === 0) {
            setTimeout(() => {
              if (conn.tcp.destroyed) return
              // One TCP flight: the client close()s for the reconnect request
              // and the token-expiry frame is already the answer when the
              // loop freezes — every timer of the race is pending.
              conn.send(JSON.stringify({ op: 7, d: null }))
              conn.sendClose(4004)
              conn.onFrame = () => {}
            }, 30)
          }
        }
        if (packet.op === 6) conn.send(JSON.stringify({ op: 0, t: 'RESUMED', s: 9, d: {} }))
        if (packet.op === 1) conn.send(JSON.stringify({ op: 11, d: null }))
      }
    },
  })
  t.after(() => raw.close())
  const fake = await fakeQq()
  t.after(() => fake.close())
  fake.replies['/gateway'] = { result: { url: raw.url } }
  let tokenCalls = 0
  fake.replies['/app/getAppAccessToken'] = () => {
    tokenCalls += 1
    return { result: { access_token: `qqtok-${tokenCalls}`, expires_in: 7200 } }
  }
  const statuses = []
  const handle = qq.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => handle.stop())

  const first = await until(() => raw.connections[0])
  assert.equal(await until(() => statuses.some(status => status.state === 'ready'), 120), true, 'the first socket reaches ready')
  // The close frame arriving at the server proves dropSocket already armed
  // every timer: freeze the loop now, past the 1.25s fallback deadline the
  // fixed code no longer arms — the exact window the regression lived in.
  assert.equal(await until(() => first.closeReceived, 120), true, 'the reconnect request is answered with a close frame')
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_800)
  const second = await until(() => raw.connections[1], 160)
  assert.ok(second, 'the expired token does not end the connection — the classification recovers it with a fresh one')
  assert.equal(await until(() => tokenCalls >= 2, 40), true, 'the verdict rotated the token instead of resuming into the same expiry')
  assert.equal(await until(() => statuses.filter(status => status.state === 'ready').length >= 2, 120), true, 'the recovery reaches ready again')
  assert.equal(
    second.frames.some(frame => frame.opcode === 1 && JSON.parse(frame.payload).op === 2),
    true, 'the recovery identifies because the session died with the token',
  )
  assert.equal(
    second.frames.some(frame => frame.opcode === 1 && JSON.parse(frame.payload).op === 6),
    false, 'no resume into the expired session ever leaves the client',
  )
  await new Promise(done => setTimeout(done, 600))
  assert.equal(raw.connections.length, 2, 'exactly one recovery connection — nothing was dialed ahead of the verdict even though the fallback deadline passed inside the stall')
})

// The token-rotation verdict is connection state, not a property of one
// open() call: the first open with the freshly rotated token fails to even
// construct its socket (twice — the transient construction failure retried
// like any dropped socket), and the retry rotates nothing, so a per-open
// `refreshed` flag reads false again. When the socket that finally connects
// is refused with 4004 before it ever authenticates, the fresh-token verdict
// must still apply: rotating yet again cannot help, so the connection stops
// permanently instead of looping refresh after refresh. The socket class is
// the real `ws` with only the transient constructor failures injected, so the
// close verdicts arrive exactly as they do in production.
test('a 4004 before authentication after transient socket-construction failures still reads as the fresh token refused (production ws path)', async (t) => {
  const RealWs = (await import('ws')).default
  let constructions = 0
  class FlakySocket extends RealWs {
    constructor(...args) {
      constructions += 1
      // The first socket (qqtok-1) builds fine; the two constructions of the
      // fresh-token recovery fail transiently before connecting.
      if (constructions === 2 || constructions === 3) throw new Error('simulated transient socket construction failure')
      super(...args)
    }
  }
  const raw = await rawWsServer({
    script(conn) {
      conn.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } }))
      conn.onFrame = ({ payload }) => {
        const packet = JSON.parse(payload)
        if (packet.op === 2) {
          const token = /qqtok-(\d+)/.exec(String(packet.d?.token ?? ''))?.[1]
          if (conn.index > 0 && Number(token) >= 2) {
            // The recovery connection is refused for its token before it ever
            // authenticates — a polite close here, because what is tested is
            // the verdict, not the teardown.
            conn.sendClose(4004)
            conn.tcp.end()
            conn.onFrame = () => {}
            return
          }
          conn.send(JSON.stringify({ op: 0, t: 'READY', s: 1, d: { session_id: 's1', user: { id: '81', username: 'fakebot' } } }))
          if (conn.index === 0) {
            setTimeout(() => {
              if (conn.tcp.destroyed) return
              // The gateway expires the first token on the live socket; the
              // recovery must rotate it.
              conn.sendClose(4004)
              conn.tcp.end()
              conn.onFrame = () => {}
            }, 30)
          }
        }
        if (packet.op === 1) conn.send(JSON.stringify({ op: 11, d: null }))
      }
    },
  })
  t.after(() => raw.close())
  const fake = await fakeQq()
  t.after(() => fake.close())
  fake.replies['/gateway'] = { result: { url: raw.url } }
  let tokenCalls = 0
  fake.replies['/app/getAppAccessToken'] = () => {
    tokenCalls += 1
    return { result: { access_token: `qqtok-${tokenCalls}`, expires_in: 7200 } }
  }
  const statuses = []
  const customEnv = {
    fetch: globalThis.fetch,
    WebSocket: FlakySocket,
    config: { api: fake.api, token: fake.api },
    runtime: { get: () => ({}), set: () => {} },
    log: { warn: () => {} },
  }
  const handle = qq.connect(FIELDS, customEnv, { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => handle.stop())

  assert.equal(await until(() => statuses.some(status => status.state === 'ready'), 120), true, 'the first socket reaches ready on the original token')
  assert.equal(await until(() => constructions >= 4, 120), true, 'the recovery survives two transient construction failures and connects on the third try')
  const error = await until(() => statuses.find(status => status.state === 'error'), 160)
  assert.ok(error, 'the 4004 on the never-authenticated fresh token is the terminal verdict, not another rotation')
  assert.match(error.error, /4004/)
  await new Promise(done => setTimeout(done, 800))
  assert.equal(tokenCalls, 2, 'the token rotated exactly once — the construction retries neither reset the verdict nor re-rotated, and the terminal verdict ended the loop')
  assert.equal(raw.connections.length, 2, 'no further socket is dialed after the fresh token itself is refused')
  assert.equal(statuses.at(-1)?.state, 'error')
})
