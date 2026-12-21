import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'
import feishu, { decodeFrame, encodeFrame } from '../src/host/im/platforms/feishu.js'
import { fakeWsServer, rawWsServer } from './fake-ws.js'
import { clearProxyEnv } from './proxy-fixture.js'

clearProxyEnv()

// Discovery uses the app credentials in the SDK's request shape. OpenAPI
// calls still require the tenant token, not the tenantToken() result object.
async function fakeFeishu() {
  const calls = []
  const frames = []
  const replies = {}
  const resources = {}
  const tokens = []
  let tokenValidUntil = 0
  let tokenReplyDelay = 0
  let failResources = false
  // The resource endpoint sends the file itself, not a JSON envelope.
  const imageBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
  const json = (res, body, { status = 200, headers } = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers })
    res.end(JSON.stringify(body))
  }
  // A tenant token also dies when its two hours are up, like the real one.
  const authorized = (req) => req.headers.authorization === `Bearer ${tokens.at(-1)}` && Date.now() < tokenValidUntil
  const refused = (res) => json(res, { code: 99991668, msg: 'user access token not support' })
  const http = createServer((req, res) => {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      const params = JSON.parse(body || '{}')
      calls.push({ method: req.method, path: req.url, params, auth: req.headers.authorization, locale: req.headers.locale, userAgent: req.headers['user-agent'] })
      const override = replies[req.url]
      if (override !== undefined) { json(res, override.result, override); return }
      if (req.url === '/open-apis/auth/v3/tenant_access_token/internal') {
        if (params.app_id !== 'cli_a1' || params.app_secret !== 'sec') { json(res, { code: 10003, msg: 'invalid param' }); return }
        const token = `fs-tok-${tokens.length + 1}`
        tokens.push(token)
        tokenValidUntil = Date.now() + 7_200_000
        setTimeout(() => json(res, { code: 0, tenant_access_token: token, expire: 7200 }), tokenReplyDelay)
        return
      }
      if (req.url === '/open-apis/bot/v3/info') {
        if (!authorized(req)) { refused(res); return }
        json(res, { code: 0, bot: { open_id: 'ou_bot', app_name: 'fakebot' } })
        return
      }
      if (req.method === 'POST' && req.url === '/callback/ws/endpoint') {
        const uppercase = params.AppID === 'cli_a1' && params.AppSecret === 'sec'
          && params.appId === undefined && params.appSecret === undefined
        if (!uppercase || req.headers.authorization !== undefined
          || req.headers.locale !== 'zh' || req.headers['user-agent'] !== 'DS-Bot') {
          json(res, { code: 10003, msg: 'invalid discovery request' })
          return
        }
        json(res, { code: 0, msg: 'success', data: { URL: wss.url, ClientConfig: { PingInterval: 90, ReconnectInterval: 90 } } })
        return
      }
      if (req.url.startsWith('/open-apis/im/v1/messages/') && req.url.includes('/resources/')) {
        if (failResources || !authorized(req)) { res.writeHead(401); res.end(); return }
        const parsed = new URL(req.url, 'http://127.0.0.1')
        const kind = parsed.searchParams.get('type')
        if (kind !== 'image' && kind !== 'file') {
          json(res, { code: 230001, msg: 'invalid resource type' })
          return
        }
        res.writeHead(200, { 'content-type': 'application/octet-stream' })
        res.end(resources[req.url] ?? imageBytes)
        return
      }
      if (req.url.startsWith('/open-apis/im/v1/messages')) {
        if (!authorized(req)) { refused(res); return }
        if (params.msg_type === 'interactive') {
          const card = JSON.parse(params.content || '{}')
          if (card.schema === '2.0') {
            const elements = card.body?.elements ?? []
            const badAction = elements.find(el => el?.tag === 'action')
            const badButton = elements.some(el => el?.tag === 'column_set' && (el.columns ?? []).some(col => (col.elements ?? []).some(btn => btn?.tag === 'button' && (btn.value !== undefined || !Array.isArray(btn.behaviors)))))
            if (badAction !== undefined || badButton) {
              json(res, { code: 200861, msg: 'cards of schema V2 no longer support this capability' })
              return
            }
          }
        }
        json(res, { code: 0, data: { message_id: 'om_x' } })
        return
      }
      res.writeHead(404, { 'content-type': 'text/plain' })
      res.end('404 page not found')
    })
  })
  const wss = await fakeWsServer({
    onSocket(ws) {
      ws.on('message', (raw) => {
        const frame = decodeFrame(Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), 'utf8'))
        frames.push({ ws, frame })
      })
      ws.send(encodeFrame({ SeqID: 1, LogID: 2, service: 100, method: 0, headers: [{ key: 'type', value: 'ping' }], payload: Buffer.from('ping') }))
    },
  })
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve))
  return {
    api: `http://127.0.0.1:${http.address().port}`,
    calls, replies, resources, frames, tokens, imageBytes,
    sockets: wss.sockets,
    failDownloads: () => { failResources = true },
    slowTokens: (ms) => { tokenReplyDelay = ms },
    push: (ws, frame) => ws.send(encodeFrame(frame)),
    dataFrame: (type, payload, extra = {}) => ({
      SeqID: 9, LogID: 9, service: 100, method: 1,
      headers: [{ key: 'type', value: type }, { key: 'message_id', value: extra.messageId ?? 'fm1' }, ...(extra.headers ?? [])],
      payload: Buffer.from(JSON.stringify(payload)),
    }),
    close: () => { wss.close(); http.closeAllConnections?.(); http.close() },
  }
}

const env = (fake) => ({
  fetch: globalThis.fetch,
  WebSocket: globalThis.WebSocket,
  config: { api: fake.api },
  runtime: { get: () => ({}), set: () => {} },
  log: { warn: (...args) => console.error('[im-feishu]', ...args) },
})
const FIELDS = { appId: 'cli_a1', appSecret: 'sec' }

const until = async (fn, tries = 80) => {
  for (let at = 0; at < tries; at += 1) {
    const value = await fn()
    if (value !== undefined && value !== false) return value
    await new Promise(done => setTimeout(done, 50))
  }
  return undefined
}

const message = (body) => ({
  header: { event_type: 'im.message.receive_v1' },
  event: {
    sender: { sender_id: { open_id: 'ou_u1' } },
    message: body,
  },
})

test('check asks for a tenant token and names the bot with it', async () => {
  const fake = await fakeFeishu()
  const { account } = await feishu.check(FIELDS, env(fake))
  assert.equal(account.id, 'ou_bot')
  assert.equal(account.name, 'fakebot')
  const token = fake.calls.find(call => call.path === '/open-apis/auth/v3/tenant_access_token/internal')
  assert.equal(token.params.app_id, 'cli_a1')
  // The Bearer token is the token string, not the tenantToken() result object.
  const info = fake.calls.find(call => call.path === '/open-apis/bot/v3/info')
  assert.equal(info.auth, `Bearer ${fake.tokens[0]}`)
  await fake.close()
})

for (const [path, status, secretField] of [
  ['/open-apis/auth/v3/tenant_access_token/internal', 307, 'app_secret'],
  ['/callback/ws/endpoint', 308, 'AppSecret'],
]) {
  test(`Feishu does not forward app credentials on HTTP ${status} from ${path}`, async (t) => {
    const fake = await fakeFeishu()
    t.after(() => fake.close())
    let forwarded = 0
    const otherOrigin = createServer((req, res) => {
      forwarded += 1
      req.resume()
      res.end('{}')
    })
    await new Promise(resolve => otherOrigin.listen(0, '127.0.0.1', resolve))
    t.after(() => { otherOrigin.closeAllConnections(); otherOrigin.close() })
    fake.replies[path] = {
      status,
      headers: { location: `http://127.0.0.1:${otherOrigin.address().port}/redirected` },
      result: { msg: 'Untrusted redirect response' },
    }
    const redirectError = 'Feishu/Lark returned an unexpected redirect; app credentials were not forwarded.'
    if (path === '/callback/ws/endpoint') {
      const statuses = []
      const handle = feishu.connect(FIELDS, env(fake), { onStatus: next => statuses.push(next), onMessage() {}, onAction() {} })
      t.after(() => handle.stop())
      const failure = await until(() => statuses.find(next => next.state === 'error'))
      assert.equal(forwarded, 0)
      assert.deepEqual(failure, { state: 'error', error: redirectError })
      assert.deepEqual(statuses.map(next => next.state), ['connecting', 'error'])
    } else {
      await assert.rejects(feishu.check(FIELDS, env(fake)), { message: redirectError, status, permanent: true })
      assert.equal(forwarded, 0)
    }
    const request = fake.calls.find(call => call.path === path)
    assert.equal(request.params[secretField], FIELDS.appSecret)
  })
}

test('the fake refuses the old path, lowercase discovery fields and an object OpenAPI token', async (t) => {
  const fake = await fakeFeishu()
  t.after(() => fake.close())
  const post = async (path, body) => {
    const response = await fetch(`${fake.api}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', locale: 'zh', 'user-agent': 'DS-Bot' },
      body: JSON.stringify(body),
    })
    return { response, body: await response.json().catch(() => undefined) }
  }
  const oldPath = await post('/open-apis/bot/v2/endpoint', { AppID: 'cli_a1', AppSecret: 'sec' })
  assert.equal(oldPath.response.status, 404)
  const objectToken = await fetch(`${fake.api}/open-apis/bot/v3/info`, { headers: { authorization: 'Bearer [object Object]' } })
  assert.equal((await objectToken.json()).code, 99991668)
  const lowercase = await post('/callback/ws/endpoint', { appId: 'cli_a1', appSecret: 'sec' })
  assert.equal(lowercase.body.code, 10003)
})

test('a ping gets a pong, a p2p is direct, a group counts only with a mention, data frames are ACKed', async (t) => {
  const fake = await fakeFeishu()
  const messages = []
  const handle = feishu.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  const endpoint = await until(() => fake.calls.find(call => call.path === '/callback/ws/endpoint'))
  assert.equal(endpoint.auth, undefined)
  assert.equal(endpoint.locale, 'zh')
  assert.equal(endpoint.userAgent, 'DS-Bot')
  assert.deepEqual(endpoint.params, { AppID: 'cli_a1', AppSecret: 'sec' })
  // The ping sent on connect gets a pong back.
  await until(() => fake.frames.some(({ frame }) => frame.method === 0 && frame.headers.some(h => h.key === 'type' && h.value === 'pong')))
  fake.push(ws, fake.dataFrame('event', message({ chat_type: 'p2p', chat_id: 'oc_1', message_id: 'om_1', message_type: 'text', content: JSON.stringify({ text: 'hello' }) }), { messageId: 'fm1' }))
  fake.push(ws, fake.dataFrame('event', message({ chat_type: 'group', chat_id: 'oc_2', message_id: 'om_2', message_type: 'text', content: JSON.stringify({ text: '@_user_1 ping' }), mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' } }] }), { messageId: 'fm2' }))
  fake.push(ws, fake.dataFrame('event', message({ chat_type: 'group', chat_id: 'oc_2', message_id: 'om_3', message_type: 'text', content: JSON.stringify({ text: 'noise' }), mentions: [] }), { messageId: 'fm3' }))
  await until(() => messages.length === 3)
  assert.equal(messages[0].chat.kind, 'direct')
  assert.equal(messages[1].chat.kind, 'group')
  assert.equal(messages[1].mentioned, true)
  assert.equal(messages[1].text, 'ping')
  assert.equal(messages[2].mentioned, false)
  // Each data frame was ACKed back with the {"code":200} payload.
  await until(() => fake.frames.filter(({ frame }) => frame.method === 1 && frame.headers.some(h => h.key === 'biz_rt')).length === 3)
})

for (const [mediaType, bytes] of [
  ['image/png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
  ['image/jpeg', Buffer.from([0xff, 0xd8, 0xff, 0xe0])],
  ['image/gif', Buffer.from('GIF89a')],
  ['image/webp', Buffer.from('RIFF\x04\x00\x00\x00WEBP')],
]) {
  test(`an inbound ${mediaType} keeps its bytes and declares their format`, async (t) => {
    const fake = await fakeFeishu()
    const messages = []
    fake.resources['/open-apis/im/v1/messages/om_image/resources/img_1?type=image'] = bytes
    const handle = feishu.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction() {}, onStatus() {} })
    t.after(() => { handle.stop(); fake.close() })
    const ws = await until(() => fake.sockets[0])
    fake.push(ws, fake.dataFrame('event', message({
      chat_type: 'p2p', chat_id: 'oc_1', message_id: 'om_image',
      message_type: 'image', content: JSON.stringify({ image_key: 'img_1' }),
    })))
    await until(() => messages.length === 1)
    assert.deepEqual(messages[0].images, [{ mediaType, data: bytes.toString('base64') }])
  })
}

test('an unrecognized image is diagnosed instead of being declared as PNG', async (t) => {
  const fake = await fakeFeishu()
  const messages = []
  const warnings = []
  fake.resources['/open-apis/im/v1/messages/om_image/resources/img_1?type=image'] = Buffer.from('not an image')
  const environment = { ...env(fake), log: { warn: (...args) => warnings.push(args.join(' ')) } }
  const handle = feishu.connect(FIELDS, environment, { onMessage: async msg => { messages.push(msg) }, onAction() {}, onStatus() {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, fake.dataFrame('event', message({
    chat_type: 'p2p', chat_id: 'oc_1', message_id: 'om_image',
    message_type: 'image', content: JSON.stringify({ image_key: 'img_1' }),
  })))
  await until(() => warnings.length > 0 || messages.length > 0)
  assert.equal(messages.length, 0)
  assert.match(warnings.join('\n'), /unsupported image format/i)
})

test('a card action reports the button data', async (t) => {
  const fake = await fakeFeishu()
  const actions = []
  const handle = feishu.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: async action => { actions.push(action) }, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.sockets.length === 1)
  fake.push(ws, fake.dataFrame('card', {
    header: { event_type: 'card.action.trigger' },
    event: { action: { value: { v: 'q:q1:0' } }, operator: { open_id: 'ou_u1' }, context: { open_chat_id: 'oc_1' }, message_id: 'om_9' },
  }, { messageId: 'fm9' }))
  await until(() => actions.length === 1)
  assert.equal(actions[0].data, 'q:q1:0')
  assert.equal(actions[0].messageId, 'om_9')
})

test('send posts text and an interactive card, edit patches the message', async (t) => {
  const fake = await fakeFeishu()
  const handle = feishu.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  await until(() => fake.calls.some(call => call.path === '/open-apis/bot/v3/info'))
  const { messageId } = await handle.send({ key: 'oc_1', kind: 'direct' }, { text: 'hello', buttons: [{ data: 'q:q1:0', label: 'yes' }] })
  const post = fake.calls.find(call => call.path.startsWith('/open-apis/im/v1/messages?'))
  assert.ok(post, 'messages POST called')
  assert.equal(post.params.receive_id, 'oc_1')
  assert.equal(post.params.msg_type, 'interactive')
  const card = JSON.parse(post.params.content)
  assert.equal(card.schema, '2.0')
  assert.ok(!card.body.elements.some(el => el.tag === 'action'), 'schema 2.0 must not use action container')
  const row = card.body.elements.at(-1)
  assert.equal(row.tag, 'column_set')
  assert.equal(row.flex_mode, 'flow')
  assert.equal(row.horizontal_spacing, '8px')
  assert.equal(row.columns[0].tag, 'column')
  assert.equal(row.columns[0].width, 'auto')
  const btn = row.columns[0].elements[0]
  assert.equal(btn.tag, 'button')
  assert.equal(btn.value, undefined)
  assert.deepEqual(btn.behaviors, [{ type: 'callback', value: { v: 'q:q1:0' } }])
  assert.equal(messageId, 'om_x')
  await handle.edit({ key: 'oc_1', kind: 'direct' }, 'om_9', { text: 'done', buttons: [] })
  const patch = fake.calls.find(call => call.method === 'PATCH' && call.path === '/open-apis/im/v1/messages/om_9')
  assert.ok(patch, 'message PATCH called')
  const patchedCard = JSON.parse(patch.params.content)
  assert.equal(patchedCard.schema, '2.0')
  assert.equal(patchedCard.body.elements.length, 1)
})

test('send drops blank lines at the start and end of the text', async (t) => {
  const fake = await fakeFeishu()
  const handle = feishu.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  await until(() => fake.calls.some(call => call.path === '/open-apis/bot/v3/info'))
  await handle.send({ key: 'oc_1', kind: 'direct' }, { text: '\n\nfirst\n\nsecond\n\n' })
  const posts = fake.calls.filter(call => call.path.startsWith('/open-apis/im/v1/messages?'))
  assert.equal(posts.length, 1)
  assert.equal(posts[0].params.msg_type, 'text')
  assert.equal(JSON.parse(posts[0].params.content).text, 'first\n\nsecond')
})

test('sendFile uploads a file as a stream and posts its file_key', async (t) => {
  const bytes = Buffer.from('quarterly report\n')
  const fake = await scriptableFeishu(({ req, res, json, canned }) => {
    if (canned()) return
    if (req.url === '/open-apis/im/v1/files') {
      json({ code: 0, data: { file_key: 'file_v3_1' } })
      return
    }
    if (req.url.startsWith('/open-apis/im/v1/messages?')) {
      json({ code: 0, data: { message_id: 'om_file' } })
      return
    }
    res.writeHead(404)
    res.end()
  })
  t.after(() => fake.close())
  const { handle } = await boot(t, fake)
  assert.equal(feishu.fileMaxBytes, 20 * 1024 * 1024, 'the shared outbound pipeline sees the Feishu file size cap')
  const result = await handle.sendFile({ key: 'oc_1', kind: 'direct' }, {
    data: bytes,
    mediaType: 'text/plain',
    name: 'report.txt',
  })
  assert.deepEqual(result, { messageId: 'om_file' })
  const upload = fake.calls.find(call => call.path === '/open-apis/im/v1/files')
  assert.ok(upload, 'file upload called')
  assert.equal(upload.method, 'POST')
  assert.match(upload.headers['content-type'], /^multipart\/form-data; boundary=/)
  const multipart = upload.body.toString('utf8')
  assert.match(multipart, /name="file_type"\r\n\r\nstream\r\n/)
  assert.match(multipart, /name="file_name"\r\n\r\nreport\.txt\r\n/)
  assert.match(multipart, /filename="report\.txt"/)
  assert.match(multipart, /content-type: text\/plain/i)
  assert.ok(multipart.includes('quarterly report\n'))
  const post = fake.calls.find(call => call.path.startsWith('/open-apis/im/v1/messages?'))
  assert.equal(post.params.receive_id, 'oc_1')
  assert.equal(post.params.msg_type, 'file')
  assert.deepEqual(JSON.parse(post.params.content), { file_key: 'file_v3_1' })
})

test('sendFile refuses empty and over-limit files before touching the wire', async (t) => {
  const fake = await scriptableFeishu(({ res, canned }) => {
    if (canned()) return
    res.writeHead(404)
    res.end()
  })
  t.after(() => fake.close())
  const { handle } = await boot(t, fake)
  const before = fake.calls.length
  await assert.rejects(
    () => handle.sendFile({ key: 'oc_1', kind: 'direct' }, { data: Buffer.alloc(0), name: 'empty.pdf' }),
    error => error.permanent === true && /Empty file/.test(error.message),
  )
  await assert.rejects(
    () => handle.sendFile({ key: 'oc_1', kind: 'direct' }, { data: Buffer.alloc(feishu.fileMaxBytes + 1), name: 'big.bin' }),
    error => error.permanent === true && /too large/i.test(error.message),
  )
  assert.equal(fake.calls.length, before, 'size validation made no request')
})

test('a refused file upload is permanent and never posts a file message', async (t) => {
  const fake = await scriptableFeishu(({ req, res, json, canned }) => {
    if (canned()) return
    if (req.url === '/open-apis/im/v1/files') {
      json({ code: 99991672, msg: 'no im:resource permission' }, { status: 400 })
      return
    }
    res.writeHead(404)
    res.end()
  })
  t.after(() => fake.close())
  const { handle } = await boot(t, fake)
  const error = await outcomeOf(handle.sendFile({ key: 'oc_1', kind: 'direct' }, { data: Buffer.from('x'), name: 'a.txt' }))
  assert.equal(error.status, 400)
  assert.equal(error.permanent, true)
  assert.match(error.message, /no im:resource permission/)
  assert.equal(fake.calls.some(call => call.path.startsWith('/open-apis/im/v1/messages?')), false, 'no message is posted')
})

test('a dropped socket rediscovers the endpoint while OpenAPI calls still renew expired tokens', async (t) => {
  const fake = await fakeFeishu()
  const handle = feishu.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.calls.filter(call => call.path === '/callback/ws/endpoint').length === 1)
  // Only the next OpenAPI request needs to renew the expired token.
  const realNow = Date.now
  Date.now = () => realNow() + 7_300_000
  t.after(() => { Date.now = realNow })
  ws.close()
  const endpoint = await until(() => fake.calls.filter(call => call.path === '/callback/ws/endpoint')[1], 160)
  assert.ok(endpoint, 'handshake after the reconnect')
  assert.equal(endpoint.auth, undefined)
  assert.equal(fake.tokens.length, 1)
  await until(() => fake.sockets[1])
  await handle.send({ key: 'oc_1', kind: 'direct' }, { text: 'hello' })
  const post = fake.calls.find(call => call.method === 'POST' && call.path.startsWith('/open-apis/im/v1/messages?'))
  assert.equal(fake.tokens.length, 2)
  assert.equal(post.auth, `Bearer ${fake.tokens[1]}`)
})

test('a refused handshake reports the code and the message', async (t) => {
  const fake = await fakeFeishu()
  fake.replies['/callback/ws/endpoint'] = { result: { code: 10003, msg: 'invalid param' } }
  const statuses = []
  const handle = feishu.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: status => { statuses.push(status) } })
  t.after(() => { handle.stop(); fake.close() })
  const error = await until(() => statuses.find(status => status.state === 'error'))
  assert.ok(error, 'an error status')
  assert.match(error.error, /invalid param/)
  assert.match(error.error, /10003/)
})

test('a network failure at start is retried until the platform answers (#1119)', async (t) => {
  const fake = await fakeFeishu()
  const statuses = []
  const base = env(fake)
  let down = true
  const fetch = async (...args) => {
    if (down) throw new TypeError('fetch failed')
    return base.fetch(...args)
  }
  const handle = feishu.connect(FIELDS, { ...base, fetch }, { onMessage: () => {}, onAction: () => {}, onStatus: next => statuses.push(next) })
  t.after(() => { handle.stop(); fake.close() })
  const failed = await until(() => statuses.find(status => status.state === 'retrying'))
  assert.match(failed.error, /fetch failed/)
  down = false
  await until(() => statuses.some(status => status.state === 'ready'), 160)
  assert.ok(fake.calls.some(call => call.path === '/open-apis/auth/v3/tenant_access_token/internal'))
  assert.equal(fake.sockets.length, 1)
})

test('a ws endpoint failure after the token is accepted is retried (#1119)', async (t) => {
  const fake = await fakeFeishu()
  const statuses = []
  const base = env(fake)
  let down = true
  let handshakes = 0
  const fetch = async (url, ...rest) => {
    if (String(url).endsWith('/callback/ws/endpoint')) {
      handshakes += 1
      if (down) throw new TypeError('fetch failed')
    }
    return base.fetch(url, ...rest)
  }
  const handle = feishu.connect(FIELDS, { ...base, fetch }, { onMessage: () => {}, onAction: () => {}, onStatus: next => statuses.push(next) })
  t.after(() => { handle.stop(); fake.close() })
  const failed = await until(() => statuses.find(status => status.state === 'retrying'))
  assert.match(failed.error, /fetch failed/)
  // The token and bot identity were accepted first, so this covers the websocket
  // handshake and not a second token failure.
  assert.equal(fake.calls.filter(call => call.path === '/open-apis/auth/v3/tenant_access_token/internal').length, 1)
  assert.ok(fake.calls.some(call => call.path === '/open-apis/bot/v3/info'))
  assert.equal(fake.sockets.length, 0)
  down = false
  const ready = await until(() => statuses.slice(statuses.indexOf(failed) + 1).find(status => status.state === 'ready'), 160)
  assert.ok(ready !== undefined, 'the connection became ready after the retry')
  assert.equal(handshakes, 2)
  assert.equal(fake.sockets.length, 1, 'the retry opened one socket, not one per attempt')
})

test('a socket that cannot be built at the handshake is retried (#1119)', async (t) => {
  const fake = await fakeFeishu()
  const statuses = []
  const base = env(fake)
  let failures = 1
  const WebSocket = function (...args) {
    if (failures > 0) { failures -= 1; throw new TypeError('socket unavailable') }
    return new base.WebSocket(...args)
  }
  const handle = feishu.connect(FIELDS, { ...base, WebSocket }, { onMessage: () => {}, onAction: () => {}, onStatus: next => statuses.push(next) })
  t.after(() => { handle.stop(); fake.close() })
  const failed = await until(() => statuses.find(status => status.state === 'retrying'))
  assert.match(failed.error, /could not open a socket/)
  const ready = await until(() => statuses.slice(statuses.indexOf(failed) + 1).find(status => status.state === 'ready'), 160)
  assert.ok(ready !== undefined, 'the connection became ready after a new socket')
  assert.equal(fake.sockets.length, 1)
})

test('an inbound image refreshes an expired tenant token before download', async (t) => {
  const fake = await fakeFeishu()
  const messages = []
  const handle = feishu.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  const image = (id) => fake.dataFrame('event', message({
    chat_type: 'p2p', chat_id: 'oc_1', message_id: id, message_type: 'image',
    content: JSON.stringify({ image_key: `key_${id}` }),
  }), { messageId: id })
  fake.push(ws, image('om_1'))
  await until(() => messages.length === 1)
  assert.equal(messages[0].images[0].data, fake.imageBytes.toString('base64'))
  // Two hours later the cached token is dead: the download has to renew it.
  const realNow = Date.now
  Date.now = () => realNow() + 7_300_000
  t.after(() => { Date.now = realNow })
  fake.push(ws, image('om_2'))
  await until(() => messages.length === 2)
  assert.equal(messages[1].images.length, 1)
  assert.equal(messages[1].images[0].data, fake.imageBytes.toString('base64'))
  assert.equal(fake.tokens.length, 2, 'the expired token was renewed once')
  const download = fake.calls.findLast(call => call.path.includes('/resources/'))
  assert.equal(download.auth, `Bearer ${fake.tokens[1]}`)
})

test('a failed image download warns instead of staying silent', async (t) => {
  const fake = await fakeFeishu()
  const messages = []
  const warns = []
  const log = { warn: (...args) => warns.push(args.join(' ')) }
  const handle = feishu.connect(FIELDS, { ...env(fake), log }, { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  fake.failDownloads()
  fake.push(ws, fake.dataFrame('event', message({
    chat_type: 'p2p', chat_id: 'oc_1', message_id: 'om_1', message_type: 'image',
    content: JSON.stringify({ image_key: 'key_1' }),
  }), { messageId: 'fm1' }))
  await until(() => warns.length === 1)
  assert.match(warns[0], /om_1/)
  await until(() => messages.length === 1)
  assert.equal(messages[0].images.length, 0, 'the message still arrives, without the image')
})

// #1417: the send path classified 5xx as retryable but carried no status, so the
// queue could not tell a broken tunnel from a network blip and retried forever.
test('a 5xx answer is retryable and carries its status; a 4xx answer is permanent', async () => {
  const responding = (status, body) => async (url) => (url.endsWith('/tenant_access_token/internal')
    ? { ok: true, status: 200, json: async () => ({ tenant_access_token: 'tok', expire: 7200 }) }
    : { ok: false, status, json: async () => body })
  await assert.rejects(feishu.check(FIELDS, { fetch: responding(502, { msg: 'bad gateway' }), config: { api: 'https://open.feishu.cn' } }), (error) => {
    assert.equal(error.status, 502)
    assert.notEqual(error.permanent, true, 'a 5xx must stay retryable')
    return true
  })
  await assert.rejects(feishu.check(FIELDS, { fetch: responding(403, { msg: 'forbidden' }), config: { api: 'https://open.feishu.cn' } }), (error) => {
    assert.equal(error.status, 403)
    assert.equal(error.permanent, true, 'a 4xx is not retried')
    return true
  })
})

test('images arriving together after expiry share one token refresh', async (t) => {
  const fake = await fakeFeishu()
  const messages = []
  const handle = feishu.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  const realNow = Date.now
  Date.now = () => realNow() + 7_300_000
  t.after(() => { Date.now = realNow })
  // Slow token replies make a second refresh overtake the first download
  // deterministically; the fake only accepts its newest token.
  fake.slowTokens(50)
  // The two images belong to different chats: only then do their downloads run
  // concurrently, and sharing one refresh is what keeps the count at two.
  const image = (id, chat) => fake.dataFrame('event', message({
    chat_type: 'p2p', chat_id: chat, message_id: id, message_type: 'image',
    content: JSON.stringify({ image_key: `key_${id}` }),
  }), { messageId: id })
  fake.push(ws, image('om_1', 'oc_1'))
  fake.push(ws, image('om_2', 'oc_2'))
  await until(() => messages.length === 2)
  assert.equal(fake.tokens.length, 2, 'two expired downloads share the one refresh')
  assert.equal(messages[0].images.length, 1)
  assert.equal(messages[1].images.length, 1)
})

test('post rich-text flattens paragraphs and sniffs embedded image formats (#1658)', async (t) => {
  const fake = await fakeFeishu()
  const messages = []
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
  const webp = Buffer.from('RIFF\x04\x00\x00\x00WEBP')
  fake.resources['/open-apis/im/v1/messages/om_post1/resources/img_j?type=image'] = jpeg
  fake.resources['/open-apis/im/v1/messages/om_post2/resources/img_w?type=image'] = webp
  const handle = feishu.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction() {}, onStatus() {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, fake.dataFrame('event', message({
    chat_type: 'p2p', chat_id: 'oc_1', message_id: 'om_post1', message_type: 'post',
    content: JSON.stringify({
      title: 'Release notes',
      content: [
        [{ tag: 'text', text: '1. See ' }, { tag: 'a', text: 'docs', href: 'https://example.com' }],
        [{ tag: 'at', user_id: 'ou_alice', user_name: 'Alice' }, { tag: 'emotion', emoji_type: 'THUMBSUP' }],
        [{ tag: 'code_block', language: 'js', text: 'console.log(1)' }],
        [{ tag: 'img', image_key: 'img_j' }],
      ],
    }),
  }), { messageId: 'fm_post1' }))
  fake.push(ws, fake.dataFrame('event', message({
    chat_type: 'p2p', chat_id: 'oc_1', message_id: 'om_post2', message_type: 'post',
    content: JSON.stringify({
      zh_cn: {
        title: '图文',
        content: [
          [{ tag: 'text', text: '第二条' }, { tag: 'img', image_key: 'img_w' }],
        ],
      },
    }),
  }), { messageId: 'fm_post2' }))
  await until(() => messages.length === 2)
  const post1 = messages.find(m => m.messageId === 'om_post1')
  const post2 = messages.find(m => m.messageId === 'om_post2')
  assert.match(post1.text, /^Release notes\n1\. See docs \(https:\/\/example\.com\)/)
  assert.match(post1.text, /@Alice\[THUMBSUP\]/)
  assert.match(post1.text, /```js\nconsole\.log\(1\)\n```/)
  assert.deepEqual(post1.images, [{ mediaType: 'image/jpeg', data: jpeg.toString('base64') }])
  assert.equal(post2.text, '图文\n第二条')
  assert.deepEqual(post2.images, [{ mediaType: 'image/webp', data: webp.toString('base64') }])
})

test('file, audio, and media messages download attachments into files (#1658)', async (t) => {
  const fake = await fakeFeishu()
  const messages = []
  const pdf = Buffer.from('%PDF-1.4\nhello')
  const opus = Buffer.from('OggS-audio-bytes')
  const mp4 = Buffer.from('ftypmp42-video-bytes')
  fake.resources['/open-apis/im/v1/messages/om_file/resources/fk_pdf?type=file'] = pdf
  fake.resources['/open-apis/im/v1/messages/om_audio/resources/fk_aud?type=file'] = opus
  fake.resources['/open-apis/im/v1/messages/om_media/resources/fk_vid?type=file'] = mp4
  const handle = feishu.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction() {}, onStatus() {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, fake.dataFrame('event', message({
    chat_type: 'p2p', chat_id: 'oc_1', message_id: 'om_file', message_type: 'file',
    content: JSON.stringify({ file_key: 'fk_pdf', file_name: 'report.pdf' }),
  }), { messageId: 'fm_file' }))
  fake.push(ws, fake.dataFrame('event', message({
    chat_type: 'p2p', chat_id: 'oc_1', message_id: 'om_audio', message_type: 'audio',
    content: JSON.stringify({ file_key: 'fk_aud', duration: 3000 }),
  }), { messageId: 'fm_audio' }))
  fake.push(ws, fake.dataFrame('event', message({
    chat_type: 'p2p', chat_id: 'oc_1', message_id: 'om_media', message_type: 'media',
    content: JSON.stringify({ file_key: 'fk_vid', file_name: 'clip.mp4' }),
  }), { messageId: 'fm_media' }))
  await until(() => messages.length === 3)
  const fileMsg = messages.find(m => m.messageId === 'om_file')
  const audioMsg = messages.find(m => m.messageId === 'om_audio')
  const mediaMsg = messages.find(m => m.messageId === 'om_media')
  assert.equal(fileMsg.files.length, 1)
  assert.equal(fileMsg.files[0].name, 'report.pdf')
  assert.deepEqual(Buffer.from(fileMsg.files[0].data), pdf)
  assert.equal(audioMsg.files.length, 1)
  assert.equal(audioMsg.files[0].name, 'voice-om_audio.opus')
  assert.deepEqual(Buffer.from(audioMsg.files[0].data), opus)
  assert.equal(mediaMsg.files.length, 1)
  assert.equal(mediaMsg.files[0].name, 'clip.mp4')
  assert.deepEqual(Buffer.from(mediaMsg.files[0].data), mp4)
})

test('non-text message types surface notes instead of silent drop, system is ignored (#1658)', async (t) => {
  const fake = await fakeFeishu()
  const messages = []
  const handle = feishu.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction() {}, onStatus() {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  const kinds = ['sticker', 'merge_forward', 'share_chat', 'share_user', 'location', 'todo', 'share_calendar_event']
  for (const [idx, kind] of kinds.entries()) {
    fake.push(ws, fake.dataFrame('event', message({
      chat_type: 'p2p', chat_id: 'oc_1', message_id: `om_k${idx}`, message_type: kind,
      content: JSON.stringify(kind === 'location' ? { name: 'HQ' } : {}),
    }), { messageId: `fm_k${idx}` }))
  }
  fake.push(ws, fake.dataFrame('event', message({
    chat_type: 'group', chat_id: 'oc_2', message_id: 'om_sys', message_type: 'system',
    content: JSON.stringify({ template: 'join' }),
  }), { messageId: 'fm_sys' }))
  await until(() => messages.length === kinds.length)
  for (const [idx, kind] of kinds.entries()) {
    const found = messages.find(m => m.messageId === `om_k${idx}`)
    assert.ok(found?.text.length > 0, `message_type ${kind} must emit non-empty note`)
  }
  assert.match(messages.find(m => m.messageId === 'om_k4').text, /HQ/)
  // Wait briefly to confirm system message did not produce an extra onMessage call.
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(messages.length, kinds.length)
})

test('group @ check requires botOpenId and preserves other @mentions (#1658)', async (t) => {
  const fake = await fakeFeishu()
  const messages = []
  const handle = feishu.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction() {}, onStatus() {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  // Mentioning another user as @_user_1 must NOT trigger the bot, and keeps @ZhangSan.
  fake.push(ws, fake.dataFrame('event', message({
    chat_type: 'group', chat_id: 'oc_2', message_id: 'om_g1', message_type: 'text',
    content: JSON.stringify({ text: '@_user_1 can you check this?' }),
    mentions: [{ key: '@_user_1', id: { open_id: 'ou_zhangsan' }, name: 'ZhangSan' }],
  }), { messageId: 'fm_g1' }))
  // Mentioning both the bot (@_user_2) and another user (@_user_1) strips only the bot mention.
  fake.push(ws, fake.dataFrame('event', message({
    chat_type: 'group', chat_id: 'oc_2', message_id: 'om_g2', message_type: 'text',
    content: JSON.stringify({ text: '@_user_2 please ask @_user_1 for details' }),
    mentions: [
      { key: '@_user_1', id: { open_id: 'ou_zhangsan' }, name: 'ZhangSan' },
      { key: '@_user_2', id: { open_id: 'ou_bot' }, name: 'fakebot' },
    ],
  }), { messageId: 'fm_g2' }))
  // Group post mentioning the bot and another user strips the bot @ and preserves @ZhangSan.
  fake.push(ws, fake.dataFrame('event', message({
    chat_type: 'group', chat_id: 'oc_2', message_id: 'om_g3', message_type: 'post',
    content: JSON.stringify({
      content: [[
        { tag: 'at', user_id: 'ou_bot', user_name: 'fakebot' },
        { tag: 'text', text: ' check with ' },
        { tag: 'at', user_id: 'ou_zhangsan', user_name: 'ZhangSan' },
      ]],
    }),
    mentions: [
      { key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'fakebot' },
      { key: '@_user_2', id: { open_id: 'ou_zhangsan' }, name: 'ZhangSan' },
    ],
  }), { messageId: 'fm_g3' }))
  await until(() => messages.length === 3)
  const g1 = messages.find(m => m.messageId === 'om_g1')
  const g2 = messages.find(m => m.messageId === 'om_g2')
  const g3 = messages.find(m => m.messageId === 'om_g3')
  assert.equal(g1.mentioned, false)
  assert.equal(g1.text, '@ZhangSan can you check this?')
  assert.equal(g2.mentioned, true)
  assert.equal(g2.text, 'please ask @ZhangSan for details')
  assert.equal(g3.mentioned, true)
  assert.equal(g3.text, 'check with @ZhangSan')
})

test('group @ check does not fall back to @_user_1 when botOpenId is unavailable (#1658)', async (t) => {
  const fake = await fakeFeishu()
  fake.replies['/open-apis/bot/v3/info'] = { result: { code: 99991663, msg: 'unavailable' } }
  const messages = []
  const handle = feishu.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction() {}, onStatus() {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, fake.dataFrame('event', message({
    chat_type: 'group', chat_id: 'oc_2', message_id: 'om_g4', message_type: 'text',
    content: JSON.stringify({ text: '@_user_1 hello' }),
    mentions: [{ key: '@_user_1', id: { open_id: 'ou_someone' }, name: 'Someone' }],
  }), { messageId: 'fm_g4' }))
  await until(() => messages.length === 1)
  assert.equal(messages[0].mentioned, false)
  assert.equal(messages[0].text, '@Someone hello')
})

test('post skips an unreadable embedded image without dropping text and supports media filename fallback (#1658)', async (t) => {
  const fake = await fakeFeishu()
  const messages = []
  const warnings = []
  const gif = Buffer.from('GIF89a\x01\x00')
  const mp4 = Buffer.from('ftypmp42')
  fake.resources['/open-apis/im/v1/messages/om_post_mix/resources/img_gif?type=image'] = gif
  fake.resources['/open-apis/im/v1/messages/om_post_mix/resources/img_bad?type=image'] = Buffer.from('not-an-image')
  fake.resources['/open-apis/im/v1/messages/om_media_noname/resources/fk_v2?type=file'] = mp4
  const log = { warn: (...args) => warnings.push(args.join(' ')) }
  const handle = feishu.connect(FIELDS, { ...env(fake), log }, { onMessage: async msg => { messages.push(msg) }, onAction() {}, onStatus() {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, fake.dataFrame('event', message({
    chat_type: 'p2p', chat_id: 'oc_1', message_id: 'om_post_mix', message_type: 'post',
    content: JSON.stringify({
      content: [[{ tag: 'text', text: 'keep this text' }, { tag: 'img', image_key: 'img_gif' }, { tag: 'img', image_key: 'img_bad' }]],
    }),
  }), { messageId: 'fm_pmix' }))
  fake.push(ws, fake.dataFrame('event', message({
    chat_type: 'p2p', chat_id: 'oc_1', message_id: 'om_media_noname', message_type: 'media',
    content: JSON.stringify({ file_key: 'fk_v2' }),
  }), { messageId: 'fm_mnn' }))
  await until(() => messages.length === 2)
  const postMix = messages.find(m => m.messageId === 'om_post_mix')
  const mediaNoName = messages.find(m => m.messageId === 'om_media_noname')
  assert.equal(postMix.text, 'keep this text')
  assert.deepEqual(postMix.images, [{ mediaType: 'image/gif', data: gif.toString('base64') }])
  assert.ok(warnings.some(w => /om_post_mix/.test(w)), 'unsupported post image logged a warning')
  assert.equal(mediaNoName.files[0].name, 'video-om_media_noname.mp4')
  assert.deepEqual(Buffer.from(mediaNoName.files[0].data), mp4)
})

test('edit rewrites the chunk the message holds, not the head of the reply', async (t) => {
  // `send` spreads a long reply over several messages and returns the last one. Slicing
  // the whole reply to the limit in `edit` wrote the head of it into that last message,
  // over the tail `send` had put there.
  const fake = await fakeFeishu()
  const handle = feishu.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  await until(() => fake.calls.some(call => call.path === '/open-apis/bot/v3/info'))
  const text = Array.from({ length: 160 }, (_, index) => `line ${index} ${'z'.repeat(40)}`).join('\n')
  assert.ok(text.length > 4000, `fixture is ${text.length} characters`)
  const { messageId } = await handle.send({ key: 'oc_1', kind: 'direct' }, { text })
  const posts = fake.calls.filter(call => call.path.startsWith('/open-apis/im/v1/messages?'))
  assert.ok(posts.length > 1, 'the reply spans several messages')
  await handle.edit({ key: 'oc_1', kind: 'direct' }, messageId, { text, sentLength: text.length })
  const patch = fake.calls.find(call => call.method === 'PATCH' && call.path === `/open-apis/im/v1/messages/${messageId}`)
  assert.ok(patch, 'message PATCH called')
  assert.ok(patch.params.content.includes('line 159 '), 'the tail of the reply is what the edit shows')
  assert.ok(!patch.params.content.includes('line 0 '), 'the head of the reply stays in the first message')
})

test('edit keeps the card when an answer pushes it past the limit', async (t) => {
  // Settling a card edits with the card plus `\n— <answer>`. Slicing that combined text
  // again moved the boundaries: a card that nearly filled the message came back as the
  // answer alone, so the card the user answered disappeared from the chat.
  const fake = await fakeFeishu()
  const handle = feishu.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  await until(() => fake.calls.some(call => call.path === '/open-apis/bot/v3/info'))
  const card = `Which branch?\n${'z'.repeat(3985)}`
  assert.equal(card.length, 3999, 'the card nearly fills the message')
  await handle.edit({ key: 'oc_1', kind: 'direct' }, 'om_9', { text: `${card}\n— Yes`, sentLength: card.length })
  const patch = fake.calls.find(call => call.method === 'PATCH' && call.path === '/open-apis/im/v1/messages/om_9')
  assert.ok(patch, 'message PATCH called')
  assert.ok(patch.params.content.includes('Which branch?'), 'the card keeps its body')
  assert.ok(patch.params.content.includes('— Yes'), 'the answer still shows')
})

test('a fenced near-limit card does not swallow the answer', async (t) => {
  // The Feishu edit path counts code points, but the same trim removed the closing
  // fence of a card ending in a code block, so the answer rendered as code.
  const fake = await fakeFeishu()
  const handle = feishu.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  await until(() => fake.calls.some(call => call.path === '/open-apis/bot/v3/info'))
  const fenced = '\n```js\nflag = "**FLAGS**"\n```'
  const prefix = 'Which branch?\n'
  const card = prefix + 'z'.repeat(3999 - prefix.length - fenced.length) + fenced
  assert.equal(Array.from(card).length, 3999, 'the card nearly fills the message')
  await handle.edit({ key: 'oc_1', kind: 'direct' }, 'om_10', { text: `${card}\n— Yes`, sentLength: card.length })
  const patch = fake.calls.find(call => call.method === 'PATCH' && call.path === '/open-apis/im/v1/messages/om_10')
  assert.ok(patch, 'message PATCH called')
  const body = JSON.parse(patch.params.content).body.elements[0].content
  assert.ok(Array.from(body).length <= 4000, `PATCH is ${Array.from(body).length} characters`)
  assert.ok(body.includes('Which branch?'), 'the question stays')
  assert.ok(body.endsWith('\n— Yes'), 'the answer stays outside the code block')
  const kept = body.slice(0, -'\n— Yes'.length)
  assert.equal((kept.match(/```/g) ?? []).length % 2, 0, 'the fence is closed again')
  assert.ok(kept.includes('flag = "**FLAGS**"'), 'the command the card asks about stays whole')
})

test('an answer that leaves no room for the closing fence stays within the cap', async (t) => {
  // Same window as Discord: the card's last chunk began with a code block and the answer
  // left 3 characters. `slice(0, -1)` keeps all but the last character instead of
  // nothing, so the edit went out far over the 4,000-character cap and was rejected.
  const fake = await fakeFeishu()
  const handle = feishu.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  await until(() => fake.calls.some(call => call.path === '/open-apis/bot/v3/info'))
  const block = '```js\n' + 'y'.repeat(990) + '\n```'
  const card = `${'x'.repeat(4000)}\n${block}`
  const answer = `— ${'a'.repeat(3994)}`
  await handle.edit({ key: 'oc_1', kind: 'direct' }, 'om_12', { text: `${card}\n${answer}`, sentLength: card.length })
  const patch = fake.calls.find(call => call.method === 'PATCH' && call.path === '/open-apis/im/v1/messages/om_12')
  assert.ok(patch, 'message PATCH called')
  const body = JSON.parse(patch.params.content).body.elements[0].content
  assert.ok(Array.from(body).length <= 4000, `PATCH is ${Array.from(body).length} characters`)
  assert.ok(body.endsWith(answer), 'the answer is what the edit carries')
})

test('a card that holds inline triple backticks keeps its body', async (t) => {
  // A backtick fence cannot carry a backtick in its info string (CommonMark §4.5), so
  // ```npm test``` is an inline code span. Read as an opening fence it made the edit cut
  // everything from it onwards, and a card that was never even trimmed lost its body.
  const fake = await fakeFeishu()
  const handle = feishu.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  await until(() => fake.calls.some(call => call.path === '/open-apis/bot/v3/info'))
  const card = 'Run this?\n```npm test```\n1. Yes\n2. No'
  await handle.edit({ key: 'oc_1', kind: 'direct' }, 'om_11', { text: `${card}\n— Yes`, sentLength: card.length })
  const patch = fake.calls.find(call => call.method === 'PATCH' && call.path === '/open-apis/im/v1/messages/om_11')
  assert.ok(patch, 'message PATCH called')
  const body = JSON.parse(patch.params.content).body.elements[0].content
  assert.equal(body, `${card}\n— Yes`, 'the whole card is written back')
})

test('a CRLF card ending in a code block closes the fence again', async (t) => {
  // The closing fence was matched with the `\r` still on the line, so a card written on
  // Windows looked open even when it was closed, and the answer landed inside the block.
  const fake = await fakeFeishu()
  const handle = feishu.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  await until(() => fake.calls.some(call => call.path === '/open-apis/bot/v3/info'))
  const fenced = '\r\n```sh\r\ngit status\r\n```'
  const prefix = 'Run it?\r\n'
  const card = prefix + 'z'.repeat(3999 - prefix.length - fenced.length) + fenced
  assert.equal(Array.from(card).length, 3999, 'the card nearly fills the message')
  await handle.edit({ key: 'oc_1', kind: 'direct' }, 'om_12', { text: `${card}\n— Yes`, sentLength: card.length })
  const patch = fake.calls.find(call => call.method === 'PATCH' && call.path === '/open-apis/im/v1/messages/om_12')
  assert.ok(patch, 'message PATCH called')
  const body = JSON.parse(patch.params.content).body.elements[0].content
  assert.ok(Array.from(body).length <= 4000, `PATCH is ${Array.from(body).length} characters`)
  assert.ok(body.endsWith('\n— Yes'), 'the answer stays outside the code block')
  const keptCrlf = body.slice(0, -'\n— Yes'.length)
  assert.equal((keptCrlf.match(/```/g) ?? []).length % 2, 0, 'the fence is closed again')
  assert.ok(keptCrlf.includes('git status'), 'the command the card asks about stays whole')
})

// A photo followed by a quick text used to overtake: each frame was dispatched
// concurrently, so the text reached onMessage while the image was still
// downloading and the chat read the two in reverse. One chat now runs its
// events in arrival order, while other chats never wait on it.
test('a slow image download cannot let a later same-chat message overtake it', async (t) => {
  const fake = await fakeFeishu()
  const messages = []
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 5, 6])
  const base = env(fake)
  let downloadStarted = false
  let releaseDownload
  const gate = new Promise(resolve => { releaseDownload = resolve })
  const fetch = async (url, init) => {
    if (String(url).includes('/resources/img_slow')) {
      downloadStarted = true
      await gate
      return { ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => png }
    }
    return base.fetch(url, init)
  }
  const handle = feishu.connect(FIELDS, { ...base, fetch }, { onMessage: async msg => { messages.push(msg) }, onAction() {}, onStatus() {} })
  t.after(() => { releaseDownload(); handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, fake.dataFrame('event', message({
    chat_type: 'p2p', chat_id: 'oc_1', message_id: 'om_slow', message_type: 'image',
    content: JSON.stringify({ image_key: 'img_slow' }),
  }), { messageId: 'fm_slow' }))
  await until(() => downloadStarted)
  fake.push(ws, fake.dataFrame('event', message({
    chat_type: 'p2p', chat_id: 'oc_1', message_id: 'om_fast', message_type: 'text',
    content: JSON.stringify({ text: '帮看这张图' }),
  }), { messageId: 'fm_fast' }))
  // The text is pure local work: if frames still raced it would arrive now.
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(messages.length, 0, 'the text waits behind the image download of its own chat')
  releaseDownload()
  await until(() => messages.length === 2)
  assert.deepEqual(messages.map(msg => msg.messageId), ['om_slow', 'om_fast'])
  assert.equal(messages[0].images.length, 1)
})

test('a blocked download in one chat never holds back another chat', async (t) => {
  const fake = await fakeFeishu()
  const messages = []
  const base = env(fake)
  let downloadStarted = false
  let releaseDownload
  const gate = new Promise(resolve => { releaseDownload = resolve })
  const fetch = async (url, init) => {
    if (String(url).includes('/resources/img_slow')) {
      downloadStarted = true
      await gate
    }
    return base.fetch(url, init)
  }
  const handle = feishu.connect(FIELDS, { ...base, fetch }, { onMessage: async msg => { messages.push(msg) }, onAction() {}, onStatus() {} })
  t.after(() => { releaseDownload(); handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, fake.dataFrame('event', message({
    chat_type: 'p2p', chat_id: 'oc_1', message_id: 'om_slow', message_type: 'image',
    content: JSON.stringify({ image_key: 'img_slow' }),
  }), { messageId: 'fm_slow' }))
  await until(() => downloadStarted)
  fake.push(ws, fake.dataFrame('event', message({
    chat_type: 'p2p', chat_id: 'oc_2', message_id: 'om_other', message_type: 'text',
    content: JSON.stringify({ text: 'hi' }),
  }), { messageId: 'fm_other' }))
  const arrived = await until(() => messages.find(msg => msg.messageId === 'om_other'))
  assert.ok(arrived, 'the other chat arrives without waiting for the blocked download')
  assert.equal(arrived.text, 'hi')
})

test('a failing message handler does not stall the next message of the chat', async (t) => {
  const fake = await fakeFeishu()
  const messages = []
  const warnings = []
  const log = { warn: (...args) => warnings.push(args.join(' ')) }
  const handle = feishu.connect(FIELDS, { ...env(fake), log }, {
    onMessage: async (msg) => {
      if (msg.messageId === 'om_bad') throw new Error('boom')
      messages.push(msg)
    },
    onAction() {}, onStatus() {},
  })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, fake.dataFrame('event', message({
    chat_type: 'p2p', chat_id: 'oc_1', message_id: 'om_bad', message_type: 'text',
    content: JSON.stringify({ text: 'first' }),
  }), { messageId: 'fm_bad' }))
  fake.push(ws, fake.dataFrame('event', message({
    chat_type: 'p2p', chat_id: 'oc_1', message_id: 'om_good', message_type: 'text',
    content: JSON.stringify({ text: 'second' }),
  }), { messageId: 'fm_good' }))
  const arrived = await until(() => messages.find(msg => msg.messageId === 'om_good'))
  assert.ok(arrived, 'the message after the failing one still arrives')
  assert.equal(arrived.text, 'second')
  assert.ok(warnings.some(warning => /boom/.test(warning)), 'the failure was logged')
})

// The ACK is protocol, not chat: it answers the frame the moment it arrives.
// A download stalled inside the per-chat queue must never hold back the ACKs
// of the frames that arrive behind it, or the server would retry and drop the
// connection over a slow CDN.
test('a frame is ACKed at once even while an earlier frame is stuck in its download', async (t) => {
  const fake = await fakeFeishu()
  const messages = []
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 5, 6])
  const base = env(fake)
  let downloadStarted = false
  let releaseDownload
  const gate = new Promise(resolve => { releaseDownload = resolve })
  const fetch = async (url, init) => {
    if (String(url).includes('/resources/img_slow')) {
      downloadStarted = true
      await gate
      return { ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => png }
    }
    return base.fetch(url, init)
  }
  const handle = feishu.connect(FIELDS, { ...base, fetch }, { onMessage: async msg => { messages.push(msg) }, onAction() {}, onStatus() {} })
  t.after(() => { releaseDownload(); handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  const acked = (frameId) => fake.frames.some(({ frame }) => frame.method === 1
    && frame.headers.some(h => h.key === 'biz_rt')
    && frame.headers.some(h => h.key === 'message_id' && h.value === frameId))
  fake.push(ws, fake.dataFrame('event', message({
    chat_type: 'p2p', chat_id: 'oc_1', message_id: 'om_slow', message_type: 'image',
    content: JSON.stringify({ image_key: 'img_slow' }),
  }), { messageId: 'fm_slow' }))
  await until(() => downloadStarted)
  fake.push(ws, fake.dataFrame('event', message({
    chat_type: 'p2p', chat_id: 'oc_1', message_id: 'om_fast', message_type: 'text',
    content: JSON.stringify({ text: 'hi' }),
  }), { messageId: 'fm_fast' }))
  // The second frame's chat delivery is stuck behind the download, but its ACK
  // is already on the wire — neither frame waits in the protocol.
  assert.equal(await until(() => acked('fm_fast'), 20), true, 'the queued frame was ACKed without waiting for the download')
  assert.equal(await until(() => acked('fm_slow'), 1), true, 'the downloading frame was ACKed too')
  assert.equal(messages.length, 0, 'the chat delivery itself still waits behind the download')
  releaseDownload()
  await until(() => messages.length === 2)
  assert.deepEqual(messages.map(msg => msg.messageId), ['om_slow', 'om_fast'])
})

// A data frame whose payload parses to null — or does not parse at all — is not
// an event: reading .event off it inside the socket listener threw uncaught and
// could tear the process down. The frame is dropped with a warning, and the
// frames behind it still dispatch.
test('a null or malformed frame payload is dropped with a warning, not an uncaught throw', async (t) => {
  const fake = await fakeFeishu()
  const messages = []
  const warnings = []
  const log = { warn: (...args) => warnings.push(args.join(' ')) }
  const handle = feishu.connect(FIELDS, { ...env(fake), log }, { onMessage: async msg => { messages.push(msg) }, onAction() {}, onStatus() {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  // JSON.stringify(null) is the string 'null': valid JSON, but no event object.
  fake.push(ws, fake.dataFrame('event', null, { messageId: 'fm_null' }))
  const malformed = fake.dataFrame('event', { header: { event_type: 'im.message.receive_v1' } }, { messageId: 'fm_bad' })
  malformed.payload = Buffer.from('{not json')
  fake.push(ws, malformed)
  fake.push(ws, fake.dataFrame('event', message({
    chat_type: 'p2p', chat_id: 'oc_1', message_id: 'om_alive', message_type: 'text',
    content: JSON.stringify({ text: 'still here' }),
  }), { messageId: 'fm_alive' }))
  const arrived = await until(() => messages.find(msg => msg.messageId === 'om_alive'))
  assert.ok(arrived, 'the listener survived the bad frames and still dispatches')
  assert.equal(arrived.text, 'still here')
  assert.ok(warnings.length >= 2, 'both bad frames were logged')
  assert.ok(warnings.some(warning => /not an object/.test(warning)), 'the null payload was diagnosed')
})

// ---- real TCP blackhole tests ----------------------------------------------
// The long connection is torn down with close() on every reconnect; a peer that
// blackholes close frames strands the socket in CLOSING forever with Node's
// built-in WebSocket and leaks its TCP transport on each reconnect. These run
// the production socket (`ws`) against a real loopback peer: the server-side
// `closed` flag is the proof the client actually reclaimed the transport.

test('a server-requested reconnect over a blackholed close reclaims the socket and recovers', async (t) => {
  const raw = await rawWsServer({
    script(conn) {
      if (conn.index === 0) {
        conn.onFrame = () => {
          // Answer the first client ping, ask for a reconnect, then blackhole:
          // the close frame the reconnect sends is read but never answered.
          conn.send(encodeFrame({
            SeqID: 1, LogID: 1, service: 100, method: 1,
            headers: [{ key: 'type', value: 'reconnect' }],
            payload: Buffer.from('{}'),
          }))
          conn.onFrame = undefined
        }
      }
      // Later connections stay silent but healthy at TCP level; ready only needs open.
    },
  })
  t.after(() => raw.close())
  const fake = await fakeFeishu()
  t.after(() => fake.close())
  fake.replies['/callback/ws/endpoint'] = { result: { code: 0, msg: 'success', data: { URL: raw.url, ClientConfig: { PingInterval: 90 } } } }
  const statuses = []
  const handle = feishu.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => handle.stop())

  const first = await until(() => raw.connections[0])
  assert.equal(await until(() => first.closeReceived, 120), true, 'the reconnect close() reached the blackholed peer')
  assert.equal(await until(() => first.closed, 120), true, 'the blackholed TCP socket is reclaimed instead of leaked')
  assert.equal(
    await until(() => raw.connections.length >= 2 && statuses.filter(status => status.state === 'ready').length >= 2, 160),
    true, 'the bot rediscovers the endpoint and reaches ready on a fresh socket',
  )
})

test('stop() reclaims a blackholed long connection instead of leaking it', async (t) => {
  const raw = await rawWsServer({
    script() { /* a gateway that never speaks and never answers close frames */ },
  })
  t.after(() => raw.close())
  const fake = await fakeFeishu()
  t.after(() => fake.close())
  fake.replies['/callback/ws/endpoint'] = { result: { code: 0, msg: 'success', data: { URL: raw.url, ClientConfig: { PingInterval: 90 } } } }
  const statuses = []
  const handle = feishu.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  const first = await until(() => raw.connections[0])
  assert.equal(await until(() => statuses.some(status => status.state === 'ready'), 120), true, 'the connection reaches ready on open')
  handle.stop()
  t.after(() => {})
  assert.equal(await until(() => first.closeReceived, 60), true, 'stop() sent its close frame')
  assert.equal(await until(() => first.closed, 120), true, 'stop() reclaims the transport even though the peer never answers')
})

// stop() while the gateway endpoint lookup is still in flight: the fetch must
// be aborted with the connection instead of hanging until the server or the OS
// gives up on it. Two stalls — one that never answers at all, one that stalls
// inside the body after the headers — because the abort has to reach the body
// read too, not just the request.
test('stop() aborts an in-flight gateway endpoint lookup, whether stalled before or after the headers', async (t) => {
  const runCase = async (stall) => {
    const state = { requests: 0, closed: 0 }
    const json = (res, body) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    const http = createServer((req, res) => {
      // The startup token and identity lookups answer normally; only the
      // gateway endpoint lookup stalls.
      if (req.url === '/open-apis/auth/v3/tenant_access_token/internal') {
        json(res, { code: 0, tenant_access_token: 'fs-tok', expire: 7200 })
        return
      }
      if (req.url === '/open-apis/bot/v3/info') {
        json(res, { code: 0, bot: { open_id: 'ou_bot', app_name: 'fakebot' } })
        return
      }
      if (req.url !== '/callback/ws/endpoint') {
        res.writeHead(404)
        res.end()
        return
      }
      state.requests += 1
      res.on('close', () => { state.closed += 1 })
      if (stall === 'body') {
        // Headers and half the JSON body, then silence forever.
        res.writeHead(200, { 'content-type': 'application/json' })
        res.write('{"code":0,"msg":"success","data":{"URL":"ws://127.0.0.1:1"')
        return
      }
      // 'head': accept the request and never answer at all.
    })
    await new Promise(resolve => http.listen(0, '127.0.0.1', resolve))
    const fake = {
      api: `http://127.0.0.1:${http.address().port}`,
      close: () => { http.closeAllConnections?.(); http.close() },
    }
    const statuses = []
    const handle = feishu.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
    assert.equal(await until(() => state.requests >= 1, 60), true, `[${stall}] the endpoint lookup is in flight`)
    handle.stop()
    t.after(() => {})
    assert.equal(await until(() => state.closed >= 1, 60), true, `[${stall}] stop() aborts the hanging lookup instead of leaving it open`)
    assert.equal(statuses.some(status => status.state === 'error'), false, `[${stall}] the abort is a clean stop, not an error verdict`)
    http.closeAllConnections?.()
    http.close()
  }
  await runCase('head')
  await runCase('body')
})

// The endpoint lookup's own timeout — no stop() involved: a gateway endpoint
// service that accepts the request and stalls must not pin the connection in
// `connecting` forever. Two stalls, because the deadline has to cover both:
// one where the response headers never arrive, and one where the headers and
// half the JSON body flush and the rest never follows — the shape that used
// to slip past the head-only timeout the old lookup had. The first lookup
// must abort inside the configured deadline and the retry must reach ready on
// the rediscovered endpoint; in the body case the abort is also visible
// server-side as the client dropping the half-answered response.
test('a stalled gateway endpoint lookup times out without stop() and the retry recovers, for stalled headers and a stalled body', async (t) => {
  const runCase = async (stall) => {
    const state = { requests: 0, closed: 0, firstAnswerAt: 0 }
    const json = (res, body) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    const http = createServer((req, res) => {
      if (req.url === '/open-apis/auth/v3/tenant_access_token/internal') {
        json(res, { code: 0, tenant_access_token: 'fs-tok', expire: 7200 })
        return
      }
      if (req.url === '/open-apis/bot/v3/info') {
        json(res, { code: 0, bot: { open_id: 'ou_bot', app_name: 'fakebot' } })
        return
      }
      if (req.url !== '/callback/ws/endpoint') {
        res.writeHead(404)
        res.end()
        return
      }
      state.requests += 1
      if (state.requests === 1) {
        state.firstAnswerAt = Date.now()
        res.on('close', () => { state.closed += 1 })
        if (stall === 'body') {
          // Headers and half the JSON body, then silence forever.
          res.writeHead(200, { 'content-type': 'application/json' })
          res.write('{"code":0,"msg":"success","data":{"URL":"ws://127.0.0.1:1"')
        }
        // 'head': accept the request and never answer at all.
        return
      }
      json(res, { code: 0, msg: 'success', data: { URL: wss.url, ClientConfig: { PingInterval: 90, ReconnectInterval: 90 } } })
    })
    const wss = await fakeWsServer({ onSocket() {} })
    await new Promise(resolve => http.listen(0, '127.0.0.1', resolve))
    const fake = {
      api: `http://127.0.0.1:${http.address().port}`,
      close: () => { wss.close(); http.closeAllConnections?.(); http.close() },
    }
    const statuses = []
    const handle = feishu.connect(FIELDS, {
      fetch: globalThis.fetch,
      WebSocket: globalThis.WebSocket,
      config: { api: fake.api, fetchTimeoutMs: 150 },
      runtime: { get: () => ({}), set: () => {} },
      log: { warn: () => {} },
    }, { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
    // Every resource of the case dies with the test whether the assertions
    // pass or fail: a regression in this test must fail fast, never hang the
    // file on servers nobody closed.
    t.after(() => {
      handle.stop()
      http.closeAllConnections?.()
      http.close()
      wss.close()
    })

    assert.equal(await until(() => state.requests >= 1, 60), true, `[${stall}] the first endpoint lookup is in flight`)
    assert.equal(
      await until(() => state.requests >= 2 && statuses.some(status => status.state === 'ready'), 120),
      true, `[${stall}] the stalled lookup timed out, retried and reached ready — the connection never sat in connecting until stop()`,
    )
    const elapsed = Date.now() - state.firstAnswerAt
    assert.ok(elapsed < 2_000, `[${stall}] the retry recovered inside the deadline window, not after a server or OS timeout (took ${elapsed}ms)`)
    if (stall === 'body') {
      assert.equal(state.closed, 1, '[body] the deadline aborted the half-read body — the server saw the response dropped')
    }
    assert.equal(statuses.some(status => status.state === 'error'), false, `[${stall}] a stalled endpoint is a retry, never a terminal error`)
    handle.stop()
    http.closeAllConnections?.()
    http.close()
    wss.close()
  }
  await runCase('head')
  await runCase('body')
})

// ---- outbound timeout, abort and Retry-After classification -----------------
// Sends go through a scriptable OpenAPI: the token, identity and discovery
// endpoints answer canned good responses unless the test overrides them, and
// everything else is the test's own responder — the shape timeout, abort and
// refusal classification is checked against. These run a real loopback server
// so the deadlines are exercised against genuine sockets, not in-memory mocks.
async function scriptableFeishu(respond) {
  const calls = []
  const wss = await fakeWsServer({ onSocket() {} })
  const json = res => (body, { status = 200, headers } = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers })
    res.end(JSON.stringify(body))
  }
  const http = createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      // The image upload is multipart, not JSON: only the JSON endpoints parse.
      let params = {}
      try { params = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') } catch { /* multipart or empty */ }
      calls.push({ method: req.method, path: req.url, params, headers: req.headers, body: Buffer.concat(chunks) })
      const canned = () => {
        if (req.url === '/open-apis/auth/v3/tenant_access_token/internal') {
          json(res)({ code: 0, tenant_access_token: `fs-tok-${calls.length}`, expire: 7200 })
          return true
        }
        if (req.url === '/open-apis/bot/v3/info') {
          json(res)({ code: 0, bot: { open_id: 'ou_bot', app_name: 'fakebot' } })
          return true
        }
        if (req.url === '/callback/ws/endpoint') {
          json(res)({ code: 0, msg: 'success', data: { URL: wss.url, ClientConfig: { PingInterval: 90 } } })
          return true
        }
        return false
      }
      respond({ req, res, params, json: json(res), canned })
    })
  })
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve))
  return {
    api: `http://127.0.0.1:${http.address().port}`,
    calls,
    close: () => { wss.close(); http.closeAllConnections?.(); http.close() },
  }
}

const scriptableEnv = (fake, extra = {}) => ({
  fetch: globalThis.fetch,
  WebSocket: globalThis.WebSocket,
  config: { api: fake.api, ...extra },
  runtime: { get: () => ({}), set: () => {} },
  log: { warn: () => {} },
})

const boot = async (t, fake, extra = {}) => {
  const statuses = []
  const handle = feishu.connect(FIELDS, scriptableEnv(fake, extra), {
    onMessage() {}, onAction() {}, onStatus: status => statuses.push(status),
  })
  t.after(() => { handle.stop(); fake.close() })
  assert.equal(await until(() => statuses.some(status => status.state === 'ready'), 120), true, 'the connection reaches ready')
  return { handle, statuses }
}

const outcomeOf = promise => promise.then(
  () => ({ resolved: true }),
  error => error,
)

// The POST that puts a message into a chat may have landed when its answer
// never arrives: retrying would post twice, so the timeout is unknown, while a
// stop() that interrupts the same hung send stays retryable for replay.
test('a message POST that never answers times out as unknown, never a retryable failure', async (t) => {
  const fake = await scriptableFeishu(({ req, res, canned }) => {
    if (canned()) return
    if (req.url.startsWith('/open-apis/im/v1/messages?')) return // accepted, never answered
    res.writeHead(404)
    res.end()
  })
  t.after(() => fake.close())
  const { handle } = await boot(t, fake, { fetchTimeoutMs: 150 })
  const error = await outcomeOf(handle.send({ key: 'oc_1', kind: 'direct' }, { text: 'hi' }))
  assert.equal(error.resolved, undefined)
  assert.equal(error.unknown, true, 'a timed-out delivery is unknown so the queue drops instead of duplicating it')
  assert.notEqual(error.permanent, true)
  assert.notEqual(error.stopped, true)
  assert.match(error.message, /did not answer/i)
})

test('stop() interrupting a hung message POST rejects retryably, without stopped or unknown', async (t) => {
  const fake = await scriptableFeishu(({ req, res, canned }) => {
    if (canned()) return
    if (req.url.startsWith('/open-apis/im/v1/messages?')) return // accepted, never answered
    res.writeHead(404)
    res.end()
  })
  t.after(() => fake.close())
  const { handle } = await boot(t, fake, { fetchTimeoutMs: 60_000 })
  const pending = outcomeOf(handle.send({ key: 'oc_1', kind: 'direct' }, { text: 'hi' }))
  assert.equal(await until(() => fake.calls.some(call => call.path.startsWith('/open-apis/im/v1/messages?')), 60), true, 'the message POST is in flight')
  handle.stop()
  const error = await pending
  assert.equal(error.resolved, undefined)
  assert.match(error.message, /stopped before delivery/)
  assert.notEqual(error.stopped, true, 'an in-flight send interrupted by stop() is preserved for replay, not dropped')
  assert.notEqual(error.unknown, true)
  assert.notEqual(error.permanent, true)
})

test('send, sendImage, sendFile and edit after stop() reject with stopped before touching the wire', async (t) => {
  const fake = await scriptableFeishu(({ res, canned }) => {
    if (canned()) return
    res.writeHead(404)
    res.end()
  })
  t.after(() => fake.close())
  const { handle } = await boot(t, fake)
  handle.stop()
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1])
  for (const call of [
    () => handle.send({ key: 'oc_1', kind: 'direct' }, { text: 'hi' }),
    () => handle.sendImage({ key: 'oc_1', kind: 'direct' }, { data: png, mediaType: 'image/png', name: 'x.png' }),
    () => handle.sendFile({ key: 'oc_1', kind: 'direct' }, { data: Buffer.from('x'), name: 'a.txt' }),
    () => handle.edit({ key: 'oc_1', kind: 'direct' }, 'om_1', { text: 'hi' }),
  ]) {
    const error = await outcomeOf(call())
    assert.equal(error.stopped, true, 'a send after stop() carries stopped so the core drops it')
  }
  assert.equal(fake.calls.some(entry => entry.path.startsWith('/open-apis/im/v1/messages')), false, 'nothing reached the wire after stop()')
})

test('an HTTP 2xx message answer whose body stalls or breaks is unknown, because delivery cannot be told', async (t) => {
  for (const [variant, answer] of [
    ['stalled', (res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.write('{"code":0,"data":{"message_id":"om_x')
      res.flushHeaders()
    }],
    ['invalid', (res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{broken json')
    }],
  ]) {
    const fake = await scriptableFeishu(({ req, res, canned }) => {
      if (canned()) return
      if (req.url.startsWith('/open-apis/im/v1/messages?')) { answer(res); return }
      res.writeHead(404)
      res.end()
    })
    t.after(() => fake.close())
    const { handle } = await boot(t, fake, { fetchTimeoutMs: 150 })
    const error = await outcomeOf(handle.send({ key: 'oc_1', kind: 'direct' }, { text: 'hi' }))
    assert.equal(error.unknown, true, `[${variant}] a 2xx without a readable verdict is unknown — the message may be posted`)
    assert.notEqual(error.permanent, true)
    assert.notEqual(error.stopped, true)
    handle.stop()
  }
})

test('a non-2xx message answer whose body stalls keeps its definite rejection and Retry-After hint', async (t) => {
  for (const [status, headers, permanent] of [
    [429, { 'retry-after': '2' }, false],
    [502, {}, false],
    [403, {}, true],
  ]) {
    const fake = await scriptableFeishu(({ req, res, canned }) => {
      if (canned()) return
      if (req.url.startsWith('/open-apis/im/v1/messages?')) {
        res.writeHead(status, { 'content-type': 'application/json', ...headers })
        res.write('{"msg":"truncated')
        res.flushHeaders()
        return
      }
      res.writeHead(404)
      res.end()
    })
    t.after(() => fake.close())
    const { handle } = await boot(t, fake, { fetchTimeoutMs: 150 })
    const error = await outcomeOf(handle.send({ key: 'oc_1', kind: 'direct' }, { text: 'hi' }))
    assert.equal(error.resolved, undefined)
    assert.notEqual(error.unknown, true, `[${status}] a definite refusal is never unknown, even when its body cannot be read`)
    assert.equal(error.status, status)
    assert.equal(error.permanent, permanent)
    if (status === 429) assert.equal(error.retryAfter, 2, 'the parsed Retry-After hint survives the stalled body')
    handle.stop()
  }
})

test('Retry-After is numeric seconds or a future HTTP-date — absent, zero, malformed or past is no hint', async (t) => {
  let retryAfterHeader
  const fake = await scriptableFeishu(({ req, res, json, canned }) => {
    if (canned()) return
    if (req.url.startsWith('/open-apis/im/v1/messages?')) {
      json({ msg: 'rate limited' }, { status: 429, headers: retryAfterHeader === undefined ? {} : { 'retry-after': retryAfterHeader } })
      return
    }
    res.writeHead(404)
    res.end()
  })
  t.after(() => fake.close())
  const { handle } = await boot(t, fake)
  const send = async () => outcomeOf(handle.send({ key: 'oc_1', kind: 'direct' }, { text: 'hi' }))
  retryAfterHeader = '3'
  assert.equal((await send()).retryAfter, 3, 'numeric seconds parse')
  retryAfterHeader = undefined
  assert.equal((await send()).retryAfter, undefined, 'a missing header is no hint, not the zero Number(null) used to produce')
  retryAfterHeader = '0'
  assert.equal((await send()).retryAfter, undefined, 'zero is no positive hint')
  retryAfterHeader = 'not-a-date'
  assert.equal((await send()).retryAfter, undefined, 'a malformed header is no hint, not NaN')
  retryAfterHeader = new Date(Date.now() - 30_000).toUTCString()
  assert.equal((await send()).retryAfter, undefined, 'a date in the past is no hint')
  retryAfterHeader = new Date(Date.now() + 3_000).toUTCString()
  const hinted = (await send()).retryAfter
  assert.ok(hinted > 0 && hinted <= 3.5, `an HTTP-date becomes a positive delta in seconds, got ${hinted}`)
  for (const error of [await send()]) {
    assert.equal(error.status, 429)
    assert.equal(error.permanent, false, 'a 429 stays retryable')
  }
})

test('a permanent refusal carries no Retry-After steering hint', async (t) => {
  const fake = await scriptableFeishu(({ req, res, json, canned }) => {
    if (canned()) return
    if (req.url.startsWith('/open-apis/im/v1/messages?')) {
      json({ msg: 'forbidden' }, { status: 403, headers: { 'retry-after': '2' } })
      return
    }
    res.writeHead(404)
    res.end()
  })
  t.after(() => fake.close())
  const { handle } = await boot(t, fake)
  const error = await outcomeOf(handle.send({ key: 'oc_1', kind: 'direct' }, { text: 'hi' }))
  assert.equal(error.permanent, true)
  assert.equal(error.retryAfter, undefined, 'a permanent error is not retried, so the hint would only mislead')
})

// The image upload posts nothing into any chat: a timeout there is plainly
// retryable. Only the message POST behind a successful upload can duplicate.
test('a file upload timeout is retryable, while a hung final file send is unknown', async (t) => {
  let hangUpload = true
  const fake = await scriptableFeishu(({ req, res, json, canned }) => {
    if (canned()) return
    if (req.url === '/open-apis/im/v1/files') {
      if (hangUpload) return // accepted, never answered
      json({ code: 0, data: { file_key: 'file_v3_hung' } })
      return
    }
    if (req.url.startsWith('/open-apis/im/v1/messages?')) return // accepted, never answered
    res.writeHead(404)
    res.end()
  })
  t.after(() => fake.close())
  const { handle } = await boot(t, fake, { fetchTimeoutMs: 150 })
  const file = { data: Buffer.from('hello'), mediaType: 'text/plain', name: 'x.txt' }
  const uploadTimeout = await outcomeOf(handle.sendFile({ key: 'oc_1', kind: 'direct' }, file))
  assert.equal(uploadTimeout.unknown, undefined, 'the upload itself cannot duplicate a message, so its timeout stays retryable')
  assert.equal(uploadTimeout.name, 'TimeoutError')
  assert.notEqual(uploadTimeout.permanent, true)
  hangUpload = false
  const sendTimeout = await outcomeOf(handle.sendFile({ key: 'oc_1', kind: 'direct' }, file))
  assert.equal(sendTimeout.unknown, true, 'the file message POST behind the upload is a delivery: its timeout is unknown')
})

test('an image upload timeout is retryable, while a hung final image send is unknown', async (t) => {
  let hangUpload = true
  const fake = await scriptableFeishu(({ req, res, json, canned }) => {
    if (canned()) return
    if (req.url === '/open-apis/im/v1/images') {
      if (hangUpload) return // accepted, never answered
      json({ code: 0, data: { image_key: 'img_v3_hung' } })
      return
    }
    if (req.url.startsWith('/open-apis/im/v1/messages?')) return // accepted, never answered
    res.writeHead(404)
    res.end()
  })
  t.after(() => fake.close())
  const { handle } = await boot(t, fake, { fetchTimeoutMs: 150 })
  const png = { data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]), mediaType: 'image/png', name: 'x.png' }
  const uploadTimeout = await outcomeOf(handle.sendImage({ key: 'oc_1', kind: 'direct' }, png))
  assert.equal(uploadTimeout.unknown, undefined, 'the upload itself cannot duplicate a message, so its timeout stays retryable')
  assert.equal(uploadTimeout.name, 'TimeoutError')
  assert.notEqual(uploadTimeout.permanent, true)
  hangUpload = false
  const sendTimeout = await outcomeOf(handle.sendImage({ key: 'oc_1', kind: 'direct' }, png))
  assert.equal(sendTimeout.unknown, true, 'the image message POST behind the upload is a delivery: its timeout is unknown')
})

test('an image upload 429 carries the parsed Retry-After hint and never a NaN or zero one', async (t) => {
  let retryAfterHeader
  const fake = await scriptableFeishu(({ req, res, json, canned }) => {
    if (canned()) return
    if (req.url === '/open-apis/im/v1/images') {
      json({ msg: 'rate limited' }, { status: 429, headers: retryAfterHeader === undefined ? {} : { 'retry-after': retryAfterHeader } })
      return
    }
    res.writeHead(404)
    res.end()
  })
  t.after(() => fake.close())
  const { handle } = await boot(t, fake)
  const png = { data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]), mediaType: 'image/png', name: 'x.png' }
  retryAfterHeader = undefined
  const missing = await outcomeOf(handle.sendImage({ key: 'oc_1', kind: 'direct' }, png))
  assert.equal(missing.status, 429)
  assert.equal(missing.retryAfter, undefined, 'no header is no hint — Number(null) used to turn this into a zero wait')
  retryAfterHeader = 'junk'
  const malformed = await outcomeOf(handle.sendImage({ key: 'oc_1', kind: 'direct' }, png))
  assert.equal(malformed.retryAfter, undefined, 'a malformed header is no hint — Number() used to turn this into NaN')
  retryAfterHeader = '4'
  const hinted = await outcomeOf(handle.sendImage({ key: 'oc_1', kind: 'direct' }, png))
  assert.equal(hinted.retryAfter, 4)
})

test('an edit PATCH timeout stays retryable because overwriting one message is idempotent', async (t) => {
  const fake = await scriptableFeishu(({ req, res, canned }) => {
    if (canned()) return
    if (req.method === 'PATCH' && req.url.startsWith('/open-apis/im/v1/messages/')) return // accepted, never answered
    res.writeHead(404)
    res.end()
  })
  t.after(() => fake.close())
  const { handle } = await boot(t, fake, { fetchTimeoutMs: 150 })
  const error = await outcomeOf(handle.edit({ key: 'oc_1', kind: 'direct' }, 'om_1', { text: 'hi' }))
  assert.equal(error.name, 'TimeoutError')
  assert.notEqual(error.unknown, true, 'a PATCH repeats the same content, so retrying it can never duplicate')
  assert.notEqual(error.permanent, true)
})

// The token endpoint got the same bounding as the sends: a stalled socket used
// to pin the single-flight refresh forever, blocking every outbound send and
// inbound download behind it, and stop() could not abort it.
test('check() on a stalled tenant token endpoint times out instead of hanging forever', async (t) => {
  const fake = await scriptableFeishu(({ req, res }) => {
    if (req.url === '/open-apis/auth/v3/tenant_access_token/internal') return // accepted, never answered
    res.writeHead(404)
    res.end()
  })
  t.after(() => fake.close())
  const started = Date.now()
  const error = await outcomeOf(feishu.check(FIELDS, scriptableEnv(fake, { fetchTimeoutMs: 150 })))
  assert.ok(Date.now() - started < 5_000, 'the token lookup died with its deadline, not with the OS')
  assert.equal(error.name, 'TimeoutError')
  assert.notEqual(error.permanent, true, 'a token timeout is the service, not the credentials')
})

test('stop() aborts an in-flight tenant token refresh and the send behind it rejects retryably', async (t) => {
  const state = { tokens: 0, closed: 0 }
  const fake = await scriptableFeishu(({ req, res, json, canned }) => {
    if (req.url === '/open-apis/auth/v3/tenant_access_token/internal') {
      state.tokens += 1
      if (state.tokens === 1) { json({ code: 0, tenant_access_token: 'fs-tok-1', expire: 7200 }); return }
      res.on('close', () => { state.closed += 1 })
      return // the refresh is accepted and never answered
    }
    if (canned()) return
    res.writeHead(404)
    res.end()
  })
  t.after(() => fake.close())
  const { handle } = await boot(t, fake, { fetchTimeoutMs: 60_000 })
  // Two hours later the cached token is dead: the send has to refresh it first,
  // and that refresh hangs on the wire.
  const realNow = Date.now
  Date.now = () => realNow() + 7_300_000
  t.after(() => { Date.now = realNow })
  const pending = outcomeOf(handle.send({ key: 'oc_1', kind: 'direct' }, { text: 'hi' }))
  assert.equal(await until(() => state.tokens >= 2, 60), true, 'the token refresh is in flight')
  handle.stop()
  const error = await pending
  assert.equal(error.resolved, undefined)
  assert.match(error.message, /stopped before delivery/)
  assert.notEqual(error.stopped, true)
  assert.notEqual(error.unknown, true, 'the refresh hangs before any message POST, so nothing is unknown')
  assert.equal(await until(() => state.closed >= 1, 60), true, 'stop() aborted the hanging refresh instead of leaving it pinned')
})

test('a malformed expire string does not pin the tenant token forever', async (t) => {
  const state = { tokens: 0 }
  const fake = await scriptableFeishu(({ req, res, json, canned }) => {
    if (req.url === '/open-apis/auth/v3/tenant_access_token/internal') {
      state.tokens += 1
      json({ code: 0, tenant_access_token: `fs-tok-${state.tokens}`, expire: 'abc' })
      return
    }
    if (canned()) return
    if (req.url.startsWith('/open-apis/im/v1/messages?')) {
      json({ code: 0, data: { message_id: 'om_x' } })
      return
    }
    res.writeHead(404)
    res.end()
  })
  t.after(() => fake.close())
  const { handle } = await boot(t, fake)
  await handle.send({ key: 'oc_1', kind: 'direct' }, { text: 'first' })
  assert.equal(state.tokens, 1)
  // Two hours later the token must count as expired even though its expire
  // field never parsed: Math.max(60, NaN) is NaN, and NaN never goes stale.
  const realNow = Date.now
  Date.now = () => realNow() + 7_300_000
  t.after(() => { Date.now = realNow })
  await handle.send({ key: 'oc_1', kind: 'direct' }, { text: 'second' })
  assert.equal(state.tokens, 2, 'the malformed-expiry token is refreshed instead of trusted forever')
})

test('stop() racing a stalled HTTP 200 delivery body keeps unknown: true for send and sendImage', async (t) => {
  const runCase = async (kind) => {
    const fake = await scriptableFeishu(({ req, res, json, canned }) => {
      if (canned()) return
      if (req.url === '/open-apis/im/v1/images') {
        json({ code: 0, data: { image_key: 'img_stalled_200' } })
        return
      }
      if (req.url.startsWith('/open-apis/im/v1/messages?')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.write('{"code":0,"data":{"message_id":"om_maybe"')
        return
      }
      res.writeHead(404)
      res.end()
    })
    t.after(() => fake.close())
    let headersArrived
    const sawHeaders = new Promise(resolve => { headersArrived = resolve })
    const base = scriptableEnv(fake, { fetchTimeoutMs: 60_000 })
    const observingFetch = async (url, init) => {
      const response = await base.fetch(url, init)
      if (String(url).includes('/open-apis/im/v1/messages?')) headersArrived()
      return response
    }
    const statuses = []
    const handle = feishu.connect(FIELDS, { ...base, fetch: observingFetch }, {
      onMessage() {}, onAction() {}, onStatus: status => statuses.push(status),
    })
    t.after(() => handle.stop())
    assert.equal(await until(() => statuses.some(status => status.state === 'ready'), 120), true)
    const png = { data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]), mediaType: 'image/png', name: 'x.png' }
    const started = Date.now()
    const pending = outcomeOf(kind === 'image'
      ? handle.sendImage({ key: 'oc_1', kind: 'direct' }, png)
      : handle.send({ key: 'oc_1', kind: 'direct' }, { text: 'hi' }))
    await sawHeaders
    handle.stop()
    const error = await pending
    assert.ok(Date.now() - started < 5_000, `[${kind}] resolved via stop() abort rather than the 60 s deadline`)
    assert.equal(error.unknown, true, `[${kind}] 2xx headers already arrived, so stop() cannot turn delivery back into a retryable replay`)
    assert.notEqual(error.stopped, true)
    assert.notEqual(error.permanent, true)
    assert.ok(error.cause !== undefined)
  }
  await runCase('text')
  await runCase('image')
})

test('a mid-body socket reset on an HTTP 200 delivery reply is classified unknown: true', async (t) => {
  let activeRes
  let headersArrived
  const sawHeaders = new Promise(resolve => { headersArrived = resolve })
  const fake = await scriptableFeishu(({ req, res, canned }) => {
    if (canned()) return
    if (req.url.startsWith('/open-apis/im/v1/messages?')) {
      activeRes = res
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': '64' })
      res.write('{"code":0,"data":')
      return
    }
    res.writeHead(404)
    res.end()
  })
  t.after(() => fake.close())
  const base = scriptableEnv(fake, { fetchTimeoutMs: 60_000 })
  const observingFetch = async (url, init) => {
    const response = await base.fetch(url, init)
    if (String(url).includes('/open-apis/im/v1/messages?')) headersArrived()
    return response
  }
  const statuses = []
  const handle = feishu.connect(FIELDS, { ...base, fetch: observingFetch }, {
    onMessage() {}, onAction() {}, onStatus: status => statuses.push(status),
  })
  t.after(() => handle.stop())
  assert.equal(await until(() => statuses.some(status => status.state === 'ready'), 120), true)
  const pending = outcomeOf(handle.send({ key: 'oc_1', kind: 'direct' }, { text: 'hi' }))
  await sawHeaders
  activeRes.socket.destroy()
  const error = await pending
  assert.equal(error.unknown, true, 'a TCP reset mid-2xx-body leaves delivery outcome unknown instead of double-posting')
  assert.notEqual(error.permanent, true)
  assert.ok(error.cause instanceof Error)
})
