import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createCipheriv, createHash, randomBytes } from 'node:crypto'
import { createServer as createTcpServer } from 'node:net'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { chunkMarkdown } from '../src/host/im/format.js'
import wecom from '../src/host/im/platforms/wecom.js'
import { fakeWsServer } from './fake-ws.js'
import { clearProxyEnv } from './proxy-fixture.js'

clearProxyEnv()

const execFileP = promisify(execFile)

// A fake WeCom stream: aibot_subscribe gets an errcode 0 reply, callbacks get
// pushed frames, aibot_send_msg answers through pending req_ids. Like the real
// gateway it only takes the root path and matches Connection / Upgrade in their
// exact case, so a lowercase handshake gets a 404. And like the real gateway it
// refuses an aibot_send_msg without a non-empty string chatid: the conversation
// id travels in `chatid` for group and direct chats alike, never in `userid`.
async function fakeWecom({ rejectStatus, subscribeReply, respondReply } = {}) {
  const packets = []
  const upgrades = []
  const wss = await fakeWsServer({
    checkUpgrade(req) {
      const pairs = []
      for (let at = 0; at < req.rawHeaders.length; at += 2) pairs.push([req.rawHeaders[at], req.rawHeaders[at + 1]])
      const header = name => pairs.filter(([key]) => key === name).map(([, value]) => value).join(',')
      upgrades.push({ url: req.url, header })
      // The real gateway answers 403 outside the root path.
      if (req.url !== '/') return 403
      if (rejectStatus !== undefined) return rejectStatus
      return header('Connection') === 'Upgrade' && header('Upgrade') === 'websocket' ? undefined : 404
    },
    onSocket(ws) {
      ws.on('message', (raw) => {
        const packet = JSON.parse(raw)
        packets.push(packet)
        if (packet.cmd === 'aibot_subscribe') {
          ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, ...(subscribeReply ?? { errcode: 0, errmsg: 'ok' }) }))
        }
        if (packet.cmd === 'aibot_respond_msg') {
          const reply = typeof respondReply === 'function' ? respondReply(packet) : (respondReply ?? { errcode: 0, errmsg: 'ok' })
          if (reply !== undefined) {
            ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, ...reply }))
          }
        }
        if (packet.cmd === 'aibot_send_msg') {
          const chatid = packet.body?.chatid
          if (typeof chatid !== 'string' || chatid === '') {
            ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: 40058, errmsg: 'invalid chatid' }))
            return
          }
          ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: 0, errmsg: 'ok', body: { msgid: 'w1' } }))
        }
      })
    },
  })
  return {
    url: wss.url,
    upgrades,
    packets,
    sockets: wss.sockets,
    push: (ws, packet) => ws.send(JSON.stringify(packet)),
    close: () => wss.close(),
  }
}

const env = (fake) => ({
  fetch: globalThis.fetch,
  config: { gateway: fake.url },
  runtime: { get: () => ({}), set: () => {} },
  log: { warn: (...args) => console.error('[im-wecom]', ...args) },
})
const FIELDS = { botId: 'bot-1', secret: 'sec-1' }

const until = async (fn, tries = 80) => {
  for (let at = 0; at < tries; at += 1) {
    const value = await fn()
    if (value !== undefined && value !== false) return value
    await new Promise(done => setTimeout(done, 50))
  }
  return undefined
}

test('check opens the gateway root with one standard upgrade handshake', async () => {
  const fake = await fakeWecom()
  const { account } = await wecom.check(FIELDS, env(fake))
  assert.deepEqual(account, { id: 'bot-1', name: 'bot-1' })
  assert.equal(fake.upgrades.length, 1)
  assert.equal(fake.upgrades[0].url, '/')
  assert.equal(fake.upgrades[0].header('Connection'), 'Upgrade')
  assert.equal(fake.upgrades[0].header('Upgrade'), 'websocket')
  assert.ok(fake.packets.some(packet => packet.cmd === 'aibot_subscribe' && packet.body.secret === 'sec-1'))
  await fake.close()
})

test('check reports the gateway status when the handshake is refused', async () => {
  const fake = await fakeWecom({ rejectStatus: 403 })
  await assert.rejects(() => wecom.check(FIELDS, env(fake)), /403/)
  await fake.close()
})

test('check reports the business reason when the subscription is refused', async () => {
  const fake = await fakeWecom({ subscribeReply: { errcode: 60111, errmsg: 'invalid bot' } })
  await assert.rejects(() => wecom.check(FIELDS, env(fake)), /invalid bot/)
  await fake.close()
})

test('connect opens the gateway root with one standard upgrade handshake and goes ready', async (t) => {
  const fake = await fakeWecom()
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => statuses.some(status => status.state === 'ready'))
  assert.equal(fake.upgrades.length, 1)
  assert.equal(fake.upgrades[0].url, '/')
  assert.equal(fake.upgrades[0].header('Connection'), 'Upgrade')
  assert.equal(fake.upgrades[0].header('Upgrade'), 'websocket')
  const subscribe = fake.packets.find(packet => packet.cmd === 'aibot_subscribe')
  assert.equal(subscribe.body.bot_id, 'bot-1')
  assert.equal(subscribe.body.secret, 'sec-1')
})

test('connect reports the gateway status when the handshake is refused', async (t) => {
  const fake = await fakeWecom({ rejectStatus: 403 })
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => statuses.some(status => status.state === 'error' && /403/.test(status.error)))
})

test('connect reports the business reason when the subscription is refused', async (t) => {
  const fake = await fakeWecom({ subscribeReply: { errcode: 60111, errmsg: 'invalid bot' } })
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => statuses.some(status => status.state === 'error' && status.error === 'invalid bot'))
})

test('a single chat is direct, a template-card event reports the action', async (t) => {
  const fake = await fakeWecom()
  const messages = []
  const actions = []
  const handle = wecom.connect(FIELDS, env(fake), {
    onMessage: async msg => { messages.push(msg) },
    onAction: async action => { actions.push(action) },
    onStatus: () => {},
  })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.packets.some(packet => packet.cmd === 'aibot_subscribe'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-1' }, body: { msgid: 'm1', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'hello' } } })
  fake.push(ws, { cmd: 'aibot_event_callback', headers: { req_id: 'req-2' }, body: { msgid: 'm2', chattype: 'single', from: { userid: 'u1' }, event: { event_type: 'template_card_event', template_card_event: { event_key: 'q:q1:0', userid: 'u1' } } } })
  await until(() => messages.length === 1 && actions.length === 1)
  assert.equal(messages[0].chat.kind, 'direct')
  assert.equal(messages[0].chat.key, 'u1')
  assert.equal(actions[0].data, 'q:q1:0')
})

// The official contract: 用户在群聊中@机器人或向机器人发送单聊消息时推送回调 —
// the server only ever pushes the group messages that @-ed the bot, and the
// callback carries NO mention field (the SDK's BaseMessage type defines none).
// Regression for #3415: the adapter read a guessed `mention_robot` that never
// exists on the wire, so `mentioned` was always false and the core dropped
// every group message before pairing, registration or routing.
test('a pushed group message counts as a mention without any mention field', async (t) => {
  const fake = await fakeWecom()
  const messages = []
  const handle = wecom.connect(FIELDS, env(fake), {
    onMessage: async msg => { messages.push(msg) },
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.packets.some(packet => packet.cmd === 'aibot_subscribe'))
  // The documented payload shape: "@RobotA hello robot" — verbatim mention in
  // the text, no structured mention flag anywhere.
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-g1' }, body: { msgid: 'mg1', aibotid: 'bot-1', msgtype: 'text', chattype: 'group', chatid: 'c1', from: { userid: 'u1' }, text: { content: '@RobotA 在吗' } } })
  assert.ok(await until(() => messages.length === 1), 'the group message reached the core')
  assert.equal(messages[0].chat.kind, 'group')
  assert.equal(messages[0].chat.key, 'c1')
  assert.equal(messages[0].mentioned, true, 'every pushed group message is a mention: the server only pushes @-ed ones')
  assert.equal(messages[0].text, '@RobotA 在吗', 'no reliable bot display name exists on the wire or in the config, so the text is preserved verbatim rather than cut by a guess')
})

// Non-@ group messages never arrive — the server does not push them — but a
// defensive callback without any mention in the text must still not be
// misread as a private chat, and a mentioned one keeps the group admission.
// The negative direction of the contract: `single` chats are never mentions,
// whatever fields the wire invents.
test('a direct chat is never a mention and its text is never stripped', async (t) => {
  const fake = await fakeWecom()
  const messages = []
  const handle = wecom.connect(FIELDS, env(fake), {
    onMessage: async msg => { messages.push(msg) },
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.packets.some(packet => packet.cmd === 'aibot_subscribe'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-s1' }, body: { msgid: 'ms1', msgtype: 'text', chattype: 'single', mention_robot: true, from: { userid: 'u1' }, text: { content: '@someone hello' } } })
  assert.ok(await until(() => messages.length === 1), 'the direct message reached the core')
  assert.equal(messages[0].chat.kind, 'direct')
  assert.equal(messages[0].mentioned, false, 'a direct chat is admitted by pairing, not by mention')
  assert.equal(messages[0].text, '@someone hello', 'direct text keeps every mention verbatim')
})

// Only the two documented chat types are dispatched. A frame with a missing
// or unknown chattype (a compat_info channel relay, an ai-assistant call, or
// a future type) must never fall through as a group mention: nothing was
// @-ed there, and ringing the binding flow for it would misfire.
test('a missing or unknown chattype is never dispatched', async (t) => {
  const fake = await fakeWecom()
  const messages = []
  const handle = wecom.connect(FIELDS, env(fake), {
    onMessage: async msg => { messages.push(msg) },
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.packets.some(packet => packet.cmd === 'aibot_subscribe'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-x1' }, body: { msgid: 'mx1', msgtype: 'text', chatid: 'c9', from: { userid: 'u1' }, text: { content: 'no chattype at all' } } })
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-x2' }, body: { msgid: 'mx2', msgtype: 'text', chattype: 'channel', chatid: 'c9', from: { userid: 'u1' }, text: { content: 'a future chat type' } } })
  // Both bad frames must be ignored. Then a normal group frame proves the
  // connection itself still dispatches — and it is what the assertion waits
  // on, so the negative is real evidence, not a race: inbound of one chat is
  // serialized, and the good frame shares the bad ones' chat key.
  await new Promise(done => setTimeout(done, 300))
  assert.equal(messages.length, 0, 'neither frame reached the core')
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-x3' }, body: { msgid: 'mx3', msgtype: 'text', chattype: 'group', chatid: 'c9', from: { userid: 'u1' }, text: { content: 'hello' } } })
  assert.ok(await until(() => messages.length === 1), 'the documented group frame still dispatches')
  assert.equal(messages[0].text, 'hello')
  assert.equal(messages[0].mentioned, true)
})

// A group mixed message carries its caption verbatim — mention and all — and
// its encrypted image intact: the caption is the whole instruction.
test('a group mixed message keeps its image and every text item verbatim', async (t) => {
  const { createCipheriv, randomBytes } = await import('node:crypto')
  const key = randomBytes(32)
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), randomBytes(20)])
  const pad = 32 - (png.length % 32)
  const cipher = createCipheriv('aes-256-cbc', key, key.subarray(0, 16))
  cipher.setAutoPadding(false)
  const encrypted = Buffer.concat([cipher.update(Buffer.concat([png, Buffer.alloc(pad, pad)])), cipher.final()])
  const fake = await fakeWecom()
  const messages = []
  const mediaEnv = { ...env(fake), fetch: async () => ({ ok: true, headers: { get: () => null }, arrayBuffer: async () => encrypted }) }
  const handle = wecom.connect(FIELDS, mediaEnv, { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.packets.some(packet => packet.cmd === 'aibot_subscribe'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-g2' }, body: { msgid: 'mg2', msgtype: 'mixed', chattype: 'group', chatid: 'c1', from: { userid: 'u1' }, mixed: { msg_item: [{ msgtype: 'text', text: { content: '@RobotA 看下这个' } }, { msgtype: 'image', image: { url: 'https://cdn.invalid/i', aeskey: key.toString('base64') } }, { msgtype: 'text', text: { content: '重点看第二列' } }] } } })
  assert.ok(await until(() => messages.length === 1), 'the mixed message reached the core')
  assert.equal(messages[0].mentioned, true)
  assert.equal(messages[0].text, '@RobotA 看下这个\n重点看第二列', 'no text item is cut by a mention guess — a later "@someone" item is the user\'s own words')
  assert.equal(messages[0].images.length, 1)
  assert.equal(messages[0].images[0].mediaType, 'image/png')
})

test('a send replies through the callback req_id, and after that window aibot_send_msg', async (t) => {
  const fake = await fakeWecom()
  const messages = []
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-9' }, body: { msgid: 'm1', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'hi' } } })
  await until(() => messages.length === 1)
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'answer' })
  await until(() => fake.packets.some(packet => packet.cmd === 'aibot_respond_msg'))
  const respond = fake.packets.find(packet => packet.cmd === 'aibot_respond_msg')
  assert.ok(respond, 'responded through the callback')
  assert.equal(respond.headers.req_id, 'req-9')
  assert.equal(respond.body.msgtype, 'markdown')
})

test('a dropped socket reconnects and subscribes again', async (t) => {
  const fake = await fakeWecom()
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  ws.close()
  await until(() => fake.sockets.length === 2)
  await until(() => fake.packets.filter(packet => packet.cmd === 'aibot_subscribe').length === 2)
})

// A file message carries no filename: it arrives on content-disposition, and the
// encrypted body is AES-256-CBC padded to a 32-byte block, not Node's default 16.
test('a file message arrives as bytes with the name from content-disposition', async (t) => {
  const { createCipheriv, randomBytes } = await import('node:crypto')
  const key = randomBytes(32)
  const plain = Buffer.from('hello 文件内容')
  const pad = 32 - (plain.length % 32)
  const cipher = createCipheriv('aes-256-cbc', key, key.subarray(0, 16))
  cipher.setAutoPadding(false)
  const encrypted = Buffer.concat([cipher.update(Buffer.concat([plain, Buffer.alloc(pad, pad)])), cipher.final()])

  const fake = await fakeWecom()
  const messages = []
  let disposition = `attachment; filename*=UTF-8''${encodeURIComponent('季度报告.pdf')}`
  const mediaEnv = {
    ...env(fake),
    fetch: async () => ({
      ok: true,
      headers: { get: name => (name.toLowerCase() === 'content-disposition' ? disposition : null) },
      arrayBuffer: async () => encrypted,
    }),
  }
  const handle = wecom.connect(FIELDS, mediaEnv, { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-f' }, body: { msgid: 'm-f', msgtype: 'file', chattype: 'single', from: { userid: 'u1' }, file: { url: 'https://cdn.invalid/f', aeskey: key.toString('base64') } } })
  const delivered = await until(() => messages.find(msg => msg.files?.length === 1))
  assert.ok(delivered, 'the file reached onMessage')
  assert.equal(delivered.files[0].name, '季度报告.pdf')
  assert.equal(delivered.files[0].data.toString(), plain.toString())
  // The header grammar allows a semicolon inside a quoted name, so the name must
  // not be cut there and lose its extension.
  disposition = 'attachment; filename="report;final.pdf"'
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-f2' }, body: { msgid: 'm-f2', msgtype: 'file', chattype: 'single', from: { userid: 'u1' }, file: { url: 'https://cdn.invalid/f2', aeskey: key.toString('base64') } } })
  const quoted = await until(() => messages.find(msg => msg.messageId === 'm-f2'))
  assert.equal(quoted.files[0].name, 'report;final.pdf')
})

test('a video message arrives as a file, and a text message still carries none', async (t) => {
  const { createCipheriv, randomBytes } = await import('node:crypto')
  const key = randomBytes(32)
  const cipher = createCipheriv('aes-256-cbc', key, key.subarray(0, 16))
  cipher.setAutoPadding(false)
  const encrypted = Buffer.concat([cipher.update(Buffer.alloc(32, 1)), cipher.final()])

  const fake = await fakeWecom()
  const messages = []
  const mediaEnv = { ...env(fake), fetch: async () => ({ ok: true, headers: { get: () => null }, arrayBuffer: async () => encrypted }) }
  const handle = wecom.connect(FIELDS, mediaEnv, { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-v' }, body: { msgid: 'm-v', msgtype: 'video', chattype: 'single', from: { userid: 'u1' }, video: { url: 'https://cdn.invalid/v', aeskey: key.toString('base64') } } })
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-t' }, body: { msgid: 'm-t', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'hi' } } })
  await until(() => messages.length === 2)
  // A video has no name to find, so the message id stands in for one. Neither
  // frame waits on the other, so the two are picked by id rather than by order.
  const video = messages.find(msg => msg.messageId === 'm-v')
  const plainText = messages.find(msg => msg.messageId === 'm-t')
  assert.equal(video.files.length, 1)
  assert.equal(video.files[0].name, 'wecom-m-v')
  assert.equal(plainText.files.length, 0)
})

test('a voice message forwards its transcription as the text', async (t) => {
  const fake = await fakeWecom()
  const messages = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-voice' }, body: { msgid: 'm-voice', msgtype: 'voice', chattype: 'single', from: { userid: 'u1' }, voice: { content: '发个文件给我' } } })
  const delivered = await until(() => messages.find(msg => msg.messageId === 'm-voice'))
  assert.equal(delivered.text, '发个文件给我')
  assert.equal(delivered.files.length, 0)
})

// A PNG of every 32-byte length residue decrypts to real PNG bytes, and its media
// type comes from the bytes: the callback never says which format it is. Padding
// lengths 17-32 are the ones Node's 16-byte unpad would have refused.
test('a decrypted PNG is declared image/png across every padding length', async (t) => {
  const { createCipheriv, randomBytes } = await import('node:crypto')
  const key = randomBytes(32)
  const fake = await fakeWecom()
  const messages = []
  // Send every residue on one connection, then check each PNG landed as image/png.
  const pngs = []
  for (let pad = 1; pad <= 32; pad += 1) {
    // Pad length `pad` in 1..32, with the filler making the total a whole number
    // of 32-byte blocks, the way the protocol always is.
    const filler = (32 - ((8 + pad) % 32)) % 32
    const body = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), randomBytes(filler), Buffer.alloc(pad, pad)])
    const cipher = createCipheriv('aes-256-cbc', key, key.subarray(0, 16))
    cipher.setAutoPadding(false)
    // What arrives is the message without its padding, not the padded buffer.
    pngs.push({ id: `m-png-${pad}`, encrypted: Buffer.concat([cipher.update(body), cipher.final()]), plain: body.subarray(0, body.length - pad) })
  }
  let current
  const mediaEnv = { ...env(fake), fetch: async () => ({ ok: true, headers: { get: () => null }, arrayBuffer: async () => current }) }
  const handle = wecom.connect(FIELDS, mediaEnv, { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  for (const png of pngs) {
    current = png.encrypted
    fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: `req-${png.id}` }, body: { msgid: png.id, msgtype: 'image', chattype: 'single', from: { userid: 'u1' }, image: { url: `https://cdn.invalid/${png.id}`, aeskey: key.toString('base64') } } })
    const arrived = await until(() => messages.find(msg => msg.messageId === png.id))
    assert.ok(arrived, `${png.id} arrived`)
    assert.equal(arrived.images.length, 1, `${png.id} kept its image`)
    assert.equal(arrived.images[0].mediaType, 'image/png', `${png.id} declared as PNG`)
    assert.equal(arrived.images[0].data, png.plain.toString('base64'), `${png.id} decrypted intact`)
  }
})

test('a JPEG keeps image/jpeg, and unknown bytes fall back on the name', async (t) => {
  const { createCipheriv, randomBytes } = await import('node:crypto')
  const key = randomBytes(32)
  const fake = await fakeWecom()
  const messages = []
  const encrypt = (plain) => {
    const pad = 32 - (plain.length % 32)
    const cipher = createCipheriv('aes-256-cbc', key, key.subarray(0, 16))
    cipher.setAutoPadding(false)
    return Buffer.concat([cipher.update(Buffer.concat([plain, Buffer.alloc(pad, pad)])), cipher.final()])
  }
  const jpeg = encrypt(Buffer.concat([Buffer.from('ffd8ff', 'hex'), randomBytes(40)]))
  const odd = encrypt(Buffer.from('not an image at all, but named webp', 'utf8'))
  let current = jpeg
  const mediaEnv = {
    ...env(fake),
    fetch: async () => ({
      ok: true,
      headers: { get: name => (name.toLowerCase() === 'content-disposition' && current === odd ? 'attachment; filename="picture.webp"' : null) },
      arrayBuffer: async () => current,
    }),
  }
  const handle = wecom.connect(FIELDS, mediaEnv, { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-j' }, body: { msgid: 'm-jpeg', msgtype: 'image', chattype: 'single', from: { userid: 'u1' }, image: { url: 'https://cdn.invalid/j', aeskey: key.toString('base64') } } })
  const jpg = await until(() => messages.find(msg => msg.messageId === 'm-jpeg'))
  assert.equal(jpg.images[0].mediaType, 'image/jpeg')
  current = odd
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-o' }, body: { msgid: 'm-odd', msgtype: 'image', chattype: 'single', from: { userid: 'u1' }, image: { url: 'https://cdn.invalid/o', aeskey: key.toString('base64') } } })
  const unknown = await until(() => messages.find(msg => msg.messageId === 'm-odd'))
  assert.equal(unknown.images[0].mediaType, 'image/webp')
})

// The cap has to bite before the body is in memory, or it guards nothing. A body
// that reports how much was pulled proves the transfer stops early, and that a
// declared length settles it before any chunk is read at all.
test('an oversized file stops downloading early instead of buffering first', async (t) => {
  // Only the key is used: the body is never decrypted, because it is refused first.
  const { randomBytes } = await import('node:crypto')
  const key = randomBytes(32)
  const fake = await fakeWecom()
  const messages = []
  const warnings = []

  // 4 MB chunks: the 100 MB cap must be crossed after ~26 of them, not all 200.
  const CHUNK = 4 * 1024 * 1024
  const TOTAL = 200 * CHUNK
  let pulled = 0
  let cancelled = false
  const streamedBody = () => ({
    getReader: () => ({
      read: async () => {
        if (pulled >= TOTAL) return { done: true, value: undefined }
        pulled += CHUNK
        return { done: false, value: new Uint8Array(CHUNK) }
      },
      cancel: async () => { cancelled = true },
    }),
  })

  const mediaEnv = {
    ...env(fake),
    log: { warn: (...args) => warnings.push(args.join(' ')) },
    fetch: async () => ({ ok: true, headers: { get: (h) => (h.toLowerCase() === 'content-length' ? null : null) }, body: streamedBody(), arrayBuffer: async () => { throw new Error('the whole body must not be read') } }),
  }
  const handle = wecom.connect(FIELDS, mediaEnv, { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-big' }, body: { msgid: 'm-big', msgtype: 'file', chattype: 'single', from: { userid: 'u1' }, file: { url: 'https://cdn.invalid/big', aeskey: key.toString('base64') } } })
  const delivered = await until(() => messages.find(msg => msg.messageId === 'm-big'))
  assert.ok(delivered, 'the frame still reached onMessage')
  assert.equal(delivered.files.length, 0, 'the oversized file was not attached')
  assert.ok(pulled <= 27 * CHUNK, `stopped near the cap, pulled ${pulled / CHUNK} of ${TOTAL / CHUNK} chunks`)
  assert.ok(cancelled, 'the transfer was cancelled rather than drained')
  assert.ok(warnings.some(w => w.includes('over the')), 'the skip was logged')

  // A declared length larger than the cap decides it before the first read.
  pulled = 0
  mediaEnv.fetch = async () => ({
    ok: true,
    headers: { get: (h) => (h.toLowerCase() === 'content-length' ? String(TOTAL) : null) },
    body: streamedBody(),
    arrayBuffer: async () => { throw new Error('the whole body must not be read') },
  })
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-huge' }, body: { msgid: 'm-huge', msgtype: 'video', chattype: 'single', from: { userid: 'u1' }, video: { url: 'https://cdn.invalid/huge', aeskey: key.toString('base64') } } })
  const huge = await until(() => messages.find(msg => msg.messageId === 'm-huge'))
  assert.equal(huge.files.length, 0)
  assert.equal(pulled, 0, 'content-length settled it without reading a byte')
})

test('a body with no stream is still capped after it is read whole', async (t) => {
  const { createCipheriv, randomBytes } = await import('node:crypto')
  const key = randomBytes(32)
  const fake = await fakeWecom()
  const messages = []
  const over = Buffer.alloc(101 * 1024 * 1024)
  const cipher = createCipheriv('aes-256-cbc', key, key.subarray(0, 16))
  cipher.setAutoPadding(false)
  const padded = Buffer.alloc(over.length + (32 - (over.length % 32)), 32)
  const encrypted = Buffer.concat([cipher.update(padded), cipher.final()])
  const mediaEnv = { ...env(fake), fetch: async () => ({ ok: true, headers: { get: () => null }, arrayBuffer: async () => encrypted }) }
  const handle = wecom.connect(FIELDS, mediaEnv, { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-nostream' }, body: { msgid: 'm-nostream', msgtype: 'file', chattype: 'single', from: { userid: 'u1' }, file: { url: 'https://cdn.invalid/ns', aeskey: key.toString('base64') } } })
  const delivered = await until(() => messages.find(msg => msg.messageId === 'm-nostream'))
  assert.equal(delivered.files.length, 0, 'the no-stream fallback still refused it')
})

// A mixed message carries its words as items, and they are the instruction: a
// picture without its caption loses the request, and a text-only one would arrive
// empty and be dropped entirely.
test('a mixed message keeps its text items along with its images', async (t) => {
  const { createCipheriv, randomBytes } = await import('node:crypto')
  const key = randomBytes(32)
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), randomBytes(20)])
  const pad = 32 - (png.length % 32)
  const cipher = createCipheriv('aes-256-cbc', key, key.subarray(0, 16))
  cipher.setAutoPadding(false)
  const encrypted = Buffer.concat([cipher.update(Buffer.concat([png, Buffer.alloc(pad, pad)])), cipher.final()])
  const fake = await fakeWecom()
  const messages = []
  const mediaEnv = { ...env(fake), fetch: async () => ({ ok: true, headers: { get: () => null }, arrayBuffer: async () => encrypted }) }
  const handle = wecom.connect(FIELDS, mediaEnv, { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])

  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-mix' }, body: { msgid: 'm-mix', msgtype: 'mixed', chattype: 'single', from: { userid: 'u1' }, mixed: { msg_item: [{ msgtype: 'text', text: { content: 'Summarize this chart' } }, { msgtype: 'image', image: { url: 'https://cdn.invalid/i', aeskey: key.toString('base64') } }, { msgtype: 'text', text: { content: 'in two lines' } }] } } })
  const delivered = await until(() => messages.find(msg => msg.messageId === 'm-mix'))
  assert.equal(delivered.text, 'Summarize this chart\nin two lines')
  assert.equal(delivered.images.length, 1)

  // A mixed message of text alone must still arrive rather than be dropped.
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-mixtext' }, body: { msgid: 'm-mixtext', msgtype: 'mixed', chattype: 'single', from: { userid: 'u1' }, mixed: { msg_item: [{ msgtype: 'text', text: { content: 'just words' } }] } } })
  const textOnly = await until(() => messages.find(msg => msg.messageId === 'm-mixtext'))
  assert.equal(textOnly.text, 'just words')
  assert.equal(textOnly.images.length, 0)
})

// A declared oversized length must stop the transfer, not leave it downloading.
test('a declared oversized length cancels the response body', async (t) => {
  const { randomBytes } = await import('node:crypto')
  const key = randomBytes(32)
  const fake = await fakeWecom()
  const messages = []
  let cancelled = false
  const mediaEnv = {
    ...env(fake),
    fetch: async () => ({
      ok: true,
      headers: { get: (h) => (h.toLowerCase() === 'content-length' ? String(400 * 1024 * 1024) : null) },
      body: { cancel: async () => { cancelled = true }, getReader: () => ({ read: async () => ({ done: true }), cancel: async () => {} }) },
    }),
  }
  const handle = wecom.connect(FIELDS, mediaEnv, { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-cxl' }, body: { msgid: 'm-cxl', msgtype: 'file', chattype: 'single', from: { userid: 'u1' }, file: { url: 'https://cdn.invalid/cxl', aeskey: key.toString('base64') } } })
  const delivered = await until(() => messages.find(msg => msg.messageId === 'm-cxl'))
  assert.equal(delivered.files.length, 0)
  assert.ok(cancelled, 'the rejected transfer was cancelled rather than left open')
})

test('loading wecom does not load ws at import time', async () => {
  const script = `
    import { registerHooks } from 'node:module'
    registerHooks({ resolve(specifier, context, next) {
      if (specifier === 'ws') throw new Error('ws loaded at import time')
      return next(specifier, context)
    } })
    await import(${JSON.stringify(new URL('../src/host/im/platforms/wecom.js', import.meta.url).href)})
  `
  await execFileP(process.execPath, ['--input-type=module', '-e', script])
})

test('stop before opening prevents creating a socket', async (t) => {
  const fake = await fakeWecom()
  t.after(() => fake.close())
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  handle.stop()
  await new Promise(done => setTimeout(done, 80))
  assert.equal(fake.upgrades.length, 0)
})

// A reply on a dead socket used to resolve with nothing sent: sendFrame silently
// dropped it and the core believed it delivered. The core only retries a send
// that rejects, so a disconnected socket must fail the send at once — and with a
// retryable error, since the reconnect already underway is expected to heal it.
test('a send on a disconnected socket rejects at once and is retryable', async (t) => {
  const fake = await fakeWecom()
  const messages = []
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-d1' }, body: { msgid: 'm-d1', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'hi' } } })
  await until(() => messages.length === 1)
  await until(() => statuses.some(status => status.state === 'ready'))
  ws.close()
  await until(() => statuses.some(status => status.state === 'connecting' && statuses.indexOf(status) > statuses.findIndex(each => each.state === 'ready')))
  // The gateway is gone for good, so nothing sent can arrive — zero frames ever
  // landing is exactly what rejecting instead of resolving has to mean.
  await fake.close()
  for (const chat of [{ key: 'u1', kind: 'direct' }, { key: 'u9', kind: 'direct' }]) {
    const sent = handle.send(chat, { text: 'lost?' })
    await assert.rejects(sent, /not connected/)
    const error = await sent.catch(reason => reason)
    assert.notEqual(error.permanent, true, 'a disconnect is transient and stays retryable')
    assert.notEqual(error.stopped, true)
  }
})

// An active aibot_send_msg waiting on its acknowledgement must not stall the full
// 15s when the socket it went out on closes: the answer can never arrive, so the
// send rejects the moment the close lands and the core can retry it at once.
test('an in-flight aibot_send_msg rejects when the socket closes instead of stalling', async (t) => {
  const packets = []
  const wss = await fakeWsServer({
    checkUpgrade: () => undefined,
    onSocket(ws) {
      ws.on('message', (raw) => {
        const packet = JSON.parse(raw)
        packets.push(packet)
        if (packet.cmd === 'aibot_subscribe') ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: 0, errmsg: 'ok' }))
        // aibot_send_msg is never answered: the close must end the wait, not the timer.
      })
    },
  })
  const quiet = {
    url: wss.url,
    close: () => wss.close(),
  }
  const statuses = []
  const handle = wecom.connect(FIELDS, env(quiet), { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); wss.close() })
  await until(() => statuses.some(status => status.state === 'ready'))
  const ws = await until(() => wss.sockets[0])
  const began = Date.now()
  const sent = handle.send({ key: 'u1', kind: 'direct' }, { text: 'hello' })
  await until(() => packets.some(packet => packet.cmd === 'aibot_send_msg'))
  ws.close()
  await assert.rejects(sent, /socket closed/)
  const error = await sent.catch(reason => reason)
  assert.notEqual(error.permanent, true, 'the retry must be allowed')
  assert.ok(Date.now() - began < 5_000, 'the send rejected at the close, not after the 15s answer wait')
})

// A callback without a req_id carries nothing a passive reply could use: storing
// the empty string would send later answers into a dead aibot_respond_msg instead
// of the active aibot_send_msg they must take.
test('an empty callback req_id is ignored and the answer goes out through aibot_send_msg', async (t) => {
  const fake = await fakeWecom()
  const messages = []
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: '' }, body: { msgid: 'm-e1', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'hi' } } })
  await until(() => messages.length === 1)
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'answer' })
  const active = await until(() => fake.packets.find(packet => packet.cmd === 'aibot_send_msg'))
  assert.ok(active, 'the answer fell back to an active send')
  assert.equal(active.body.markdown.content, 'answer')
  // The gateway addresses every conversation through `chatid` — a direct chat
  // takes the user's id there, and a userid-only frame is refused.
  assert.equal(active.body.chatid, 'u1')
  assert.equal(active.body.userid, undefined)
  assert.equal(fake.packets.some(packet => packet.cmd === 'aibot_respond_msg'), false)
})

// A callback req_id belongs to the socket session that issued it: after a
// reconnect the gateway no longer knows it, so sending through it is silently
// refused. The ids are dropped with the session and the answer takes aibot_send_msg.
test('a reconnect drops the callback req_id and the answer goes out through aibot_send_msg', async (t) => {
  const fake = await fakeWecom()
  const messages = []
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-r1' }, body: { msgid: 'm-r1', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'hi' } } })
  await until(() => messages.length === 1)
  ws.close()
  const next = await until(() => fake.sockets[1])
  assert.ok(next !== undefined, 'the adapter reconnected')
  // The send must wait for the second subscription to land: an open but
  // unsubscribed socket routes nothing, so the adapter holds sends back until
  // then — a second ready status is exactly that moment.
  await until(() => statuses.filter(status => status.state === 'ready').length >= 2)
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'answer' })
  const active = await until(() => fake.packets.find(packet => packet.cmd === 'aibot_send_msg'))
  assert.ok(active, 'the answer fell back to an active send after the reconnect')
  assert.equal(active.body.chatid, 'u1')
  assert.equal(active.body.userid, undefined)
  assert.equal(fake.packets.some(packet => packet.cmd === 'aibot_respond_msg'), false, 'the dead req_id was never reused')
})

// The passive reply window is short-lived; outside it aibot_respond_msg goes
// nowhere. An answer sent after the window must fall back to aibot_send_msg
// rather than trust a req_id the gateway has long forgotten.
test('the answer falls back to aibot_send_msg once the passive reply window has passed', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const fake = await fakeWecom()
  const messages = []
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-t1' }, body: { msgid: 'm-t1', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'hi' } } })
  await until(() => messages.length === 1)
  t.mock.timers.setTime(1_000_000 + 6 * 60_000)
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'answer' })
  const active = await until(() => fake.packets.find(packet => packet.cmd === 'aibot_send_msg'))
  assert.ok(active, 'the expired req_id fell back to an active send')
  assert.equal(active.body.chatid, 'u1')
  assert.equal(active.body.userid, undefined)
  assert.equal(fake.packets.some(packet => packet.cmd === 'aibot_respond_msg'), false)
})

// The window ends early locally: a reply handed to the gateway at the very edge
// of five minutes would expire in transit, so the last thirty seconds already
// fall back to the active send.
test('the answer falls back to aibot_send_msg inside the edge margin of the window', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const fake = await fakeWecom()
  const messages = []
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-m1' }, body: { msgid: 'm-m1', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'hi' } } })
  await until(() => messages.length === 1)
  t.mock.timers.setTime(1_000_000 + 4 * 60_000 + 45_000)
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'answer' })
  const active = await until(() => fake.packets.find(packet => packet.cmd === 'aibot_send_msg'))
  assert.ok(active, 'the margin-expired req_id fell back to an active send')
  assert.equal(active.body.chatid, 'u1')
  assert.equal(fake.packets.some(packet => packet.cmd === 'aibot_respond_msg'), false)
})

// A clock that jumps backwards would make a dead req_id look fresh forever:
// the entry is distrusted and the answer takes the active path.
test('a req_id whose timestamp lies in the future is distrusted after a clock rollback', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const fake = await fakeWecom()
  const messages = []
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-c1' }, body: { msgid: 'm-c1', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'hi' } } })
  await until(() => messages.length === 1)
  t.mock.timers.setTime(500_000)
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'answer' })
  const active = await until(() => fake.packets.find(packet => packet.cmd === 'aibot_send_msg'))
  assert.ok(active, 'the rolled-back req_id fell back to an active send')
  assert.equal(active.body.chatid, 'u1')
  assert.equal(fake.packets.some(packet => packet.cmd === 'aibot_respond_msg'), false)
})

// Before the window passes the passive reply is still the right path: the
// callback req_id answers with aibot_respond_msg and no active send is opened.
test('inside the passive reply window the answer still rides the callback req_id', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const fake = await fakeWecom()
  const messages = []
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-w1' }, body: { msgid: 'm-w1', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'hi' } } })
  await until(() => messages.length === 1)
  t.mock.timers.setTime(1_000_000 + 4 * 60_000)
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'answer' })
  await until(() => fake.packets.some(packet => packet.cmd === 'aibot_respond_msg'))
  assert.equal(fake.packets.some(packet => packet.cmd === 'aibot_send_msg'), false)
})

// A long answer goes out as several chunks. When one of them fails, the core
// retries the very same message object: the chunks already delivered must not be
// sent again, or the chat reads them twice.
test('a retried multi-chunk send resumes at the chunk that failed', async (t) => {
  const packets = []
  let dropNextSend = false
  const wss = await fakeWsServer({
    checkUpgrade: () => undefined,
    onSocket(ws) {
      ws.on('message', (raw) => {
        const packet = JSON.parse(raw)
        packets.push(packet)
        if (packet.cmd === 'aibot_subscribe') ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: 0, errmsg: 'ok' }))
        if (packet.cmd === 'aibot_send_msg') {
          if (typeof packet.body?.chatid !== 'string' || packet.body.chatid === '') {
            ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: 40058, errmsg: 'invalid chatid' }))
            return
          }
          if (dropNextSend && packet.body?.markdown?.content?.startsWith('part1')) {
            dropNextSend = false
            // A transient refusal the core would retry: this chunk never leaves,
            // but the chunks before it are already delivered.
            ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: -1, errmsg: 'system busy' }))
            return
          }
          ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: 0, errmsg: 'ok', body: { msgid: 'w1' } }))
        }
      })
    },
  })
  const quiet = { url: wss.url, close: () => wss.close() }
  const statuses = []
  const handle = wecom.connect(FIELDS, env(quiet), { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); wss.close() })
  await until(() => statuses.some(status => status.state === 'ready'))
  const long = Array.from({ length: 3 }, (_, index) => `part${index} ${'x'.repeat(3990)}`).join('\n\n')
  const expected = chunkMarkdown(long, 4000)
  assert.equal(expected.length, 3, 'the answer goes out as three chunks')
  const chunksOf = () => packets.filter(packet => packet.cmd === 'aibot_send_msg').map(packet => packet.body.markdown.content)
  // The middle chunk is refused: the send fails, and the retry must repeat only
  // that chunk and the one after it — the first is already delivered.
  dropNextSend = true
  const message = { text: long }
  const first = handle.send({ key: 'u1', kind: 'direct' }, message)
  await assert.rejects(first)
  assert.equal(chunksOf().length, 2, 'the send stalled on the second chunk')
  const second = handle.send({ key: 'u1', kind: 'direct' }, message)
  await assert.doesNotReject(second)
  const chunks = chunksOf()
  assert.equal(chunks.length, 4, 'only the undelivered chunks went out again')
  assert.equal(chunks.filter(chunk => chunk === expected[0]).length, 1, 'the delivered first chunk was never repeated')
  assert.equal(chunks.filter(chunk => chunk === expected[1]).length, 2, 'the refused middle chunk went out once per attempt')
  assert.equal(chunks.filter(chunk => chunk === expected[2]).length, 1)
  assert.ok(packets.filter(packet => packet.cmd === 'aibot_send_msg').every(packet => packet.body.chatid === 'u1'), 'every chunk carried the chatid')
  assert.ok(packets.filter(packet => packet.cmd === 'aibot_send_msg').every(packet => packet.body.userid === undefined), 'no chunk carried a userid')
})

// A busy or rate-limited gateway heals on its own: those receipts must stay
// retryable for the core, while a refusal that names the message or the
// configuration is permanent. Either way the connection itself is fine — a
// refused send is a failed job, not a broken connection.
test('a busy or rate-limited refusal is retryable, other errcodes are permanent, and neither errors the connection', async (t) => {
  const packets = []
  let nextRefusal
  const wss = await fakeWsServer({
    checkUpgrade: () => undefined,
    onSocket(ws) {
      ws.on('message', (raw) => {
        const packet = JSON.parse(raw)
        packets.push(packet)
        if (packet.cmd === 'aibot_subscribe') ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: 0, errmsg: 'ok' }))
        if (packet.cmd === 'aibot_send_msg') {
          const refusal = nextRefusal
          nextRefusal = undefined
          if (refusal !== undefined) {
            ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: refusal.errcode, errmsg: refusal.errmsg }))
            return
          }
          ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: 0, errmsg: 'ok', body: { msgid: 'w1' } }))
        }
      })
    },
  })
  const quiet = { url: wss.url, close: () => wss.close() }
  const statuses = []
  const handle = wecom.connect(FIELDS, env(quiet), { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); wss.close() })
  await until(() => statuses.some(status => status.state === 'ready'))

  for (const errcode of [-1, 45009, 45011]) {
    nextRefusal = { errcode, errmsg: `refusal ${errcode}` }
    const sent = handle.send({ key: 'u1', kind: 'direct' }, { text: `transient ${errcode}` })
    await assert.rejects(sent, new RegExp(`refusal ${errcode}`))
    const error = await sent.catch(reason => reason)
    assert.notEqual(error.permanent, true, `errcode ${errcode} stays retryable`)
  }
  for (const errcode of [40014, 48002, 99999]) {
    nextRefusal = { errcode, errmsg: `refusal ${errcode}` }
    const sent = handle.send({ key: 'u1', kind: 'direct' }, { text: `permanent ${errcode}` })
    await assert.rejects(sent, new RegExp(`refusal ${errcode}`))
    const error = await sent.catch(reason => reason)
    assert.equal(error.permanent, true, `errcode ${errcode} is permanent`)
  }
  // None of the refusals put the connection into error: the status never left
  // ready, and the next send goes out and is acknowledged as usual.
  assert.equal(statuses.some(status => status.state === 'error'), false)
  await assert.doesNotReject(handle.send({ key: 'u1', kind: 'direct' }, { text: 'healthy' }))
  assert.equal(statuses.at(-1).state, 'ready')
})

// Between the socket opening and the subscription landing the gateway routes
// nothing: a send attempted in that window must fail fast as retryable instead
// of being refused by the gateway — and a later retry goes through once the
// subscription is acknowledged.
test('a send before the subscription lands fails fast as retryable and succeeds after it', async (t) => {
  const packets = []
  const wss = await fakeWsServer({
    checkUpgrade: () => undefined,
    onSocket(ws) {
      ws.on('message', (raw) => {
        const packet = JSON.parse(raw)
        packets.push(packet)
        if (packet.cmd === 'aibot_subscribe') {
          // The receipt is deliberately delayed: the send below races ahead of it.
          setTimeout(() => ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: 0, errmsg: 'ok' })), 200)
        }
        if (packet.cmd === 'aibot_send_msg') ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: 0, errmsg: 'ok', body: { msgid: 'w1' } }))
      })
    },
  })
  const quiet = { url: wss.url, close: () => wss.close() }
  const statuses = []
  const handle = wecom.connect(FIELDS, env(quiet), { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); wss.close() })
  await until(() => packets.some(packet => packet.cmd === 'aibot_subscribe'))
  const early = handle.send({ key: 'u1', kind: 'direct' }, { text: 'too early' })
  await assert.rejects(early, /not connected/)
  const error = await early.catch(reason => reason)
  assert.notEqual(error.permanent, true)
  assert.notEqual(error.stopped, true)
  assert.notEqual(error.unknown, true)
  assert.equal(packets.some(packet => packet.cmd === 'aibot_send_msg'), false, 'nothing reached the wire before the subscription')
  await until(() => statuses.some(status => status.state === 'ready'))
  await assert.doesNotReject(handle.send({ key: 'u1', kind: 'direct' }, { text: 'now' }))
})

// When the connection stops mid-send — a settings save restarts it — the
// in-flight send is indistinguishable from a socket close: its frame may or may
// not have left. It must reject as retryable and without the stopped marker, so
// the core hands the job to the replacement runner instead of dropping it.
test('an in-flight send interrupted by stop rejects as retryable, not as stopped', async (t) => {
  const packets = []
  const wss = await fakeWsServer({
    checkUpgrade: () => undefined,
    onSocket(ws) {
      ws.on('message', (raw) => {
        const packet = JSON.parse(raw)
        packets.push(packet)
        if (packet.cmd === 'aibot_subscribe') ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: 0, errmsg: 'ok' }))
        // aibot_send_msg is never answered: the stop must end the wait.
      })
    },
  })
  const quiet = { url: wss.url, close: () => wss.close() }
  const statuses = []
  const handle = wecom.connect(FIELDS, env(quiet), { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); wss.close() })
  await until(() => statuses.some(status => status.state === 'ready'))
  const sent = handle.send({ key: 'u1', kind: 'direct' }, { text: 'in flight' })
  await until(() => packets.some(packet => packet.cmd === 'aibot_send_msg'))
  handle.stop()
  await assert.rejects(sent, /stopped/)
  const error = await sent.catch(reason => reason)
  assert.notEqual(error.stopped, true, 'an interrupted send stays recoverable for the core')
  assert.notEqual(error.permanent, true)
  assert.notEqual(error.unknown, true)
})

// Once stopped, a send must not touch the wire at all, and its rejection carries
// the stopped marker so the core drops it instead of retrying a dead connection.
test('a send after stop rejects as stopped', async (t) => {
  const fake = await fakeWecom()
  t.after(() => fake.close())
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  await until(() => fake.sockets[0])
  await until(() => fake.packets.some(packet => packet.cmd === 'aibot_subscribe'))
  handle.stop()
  const sent = handle.send({ key: 'u1', kind: 'direct' }, { text: 'late' })
  await assert.rejects(sent)
  const error = await sent.catch(reason => reason)
  assert.equal(error.stopped, true)
  assert.equal(fake.packets.some(packet => packet.cmd === 'aibot_send_msg' || packet.cmd === 'aibot_respond_msg'), false)
})

// If a socket opens and sends aibot_subscribe but never gets a matching receipt,
// unrelated errcode:0 frames must not mark the connection ready, and the socket
// must time out and reconnect so the bot can subscribe cleanly on the next try.
test('a missing subscribe receipt times out, reconnects, and never marks ready on unrelated errcode:0 frames', async (t) => {
  let connectionCount = 0
  let firstClosed = false
  const wss = await fakeWsServer({
    checkUpgrade: () => undefined,
    onSocket(ws) {
      const idx = ++connectionCount
      ws.on('close', () => { if (idx === 1) firstClosed = true })
      ws.on('message', (raw) => {
        const packet = JSON.parse(raw)
        if (packet.cmd === 'aibot_subscribe') {
          if (idx === 1) {
            // Send an unrelated errcode:0 frame (e.g. stray pong) without answering subscribe.
            ws.send(JSON.stringify({ headers: { req_id: 'stray-pong' }, errcode: 0, errmsg: 'ok' }))
            return
          }
          ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: 0, errmsg: 'ok' }))
          return
        }
        if (packet.cmd === 'aibot_send_msg') {
          ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: 0, body: { msgid: 'm-sub-ok' } }))
        }
      })
    },
  })
  // Node HTTP upgrade sockets have allowHalfOpen enabled; apply passive TCP EOF
  // half-close so server-side close fires when the client terminates the socket.
  wss.server.on('upgrade', (_req, socket) => socket.on('end', () => socket.end()))
  const statuses = []
  const baseEnv = env({ url: wss.url, close: () => wss.close() })
  const handle = wecom.connect(
    FIELDS,
    { ...baseEnv, config: { ...baseEnv.config, subscribeTimeoutMs: 80 } },
    { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) },
  )
  t.after(() => { handle.stop(); wss.close() })
  await until(() => firstClosed, 2000)
  assert.equal(statuses.some(status => status.state === 'ready'), false, 'must not mark ready before subscribe receipt')
  await until(() => connectionCount >= 2 && statuses.some(status => status.state === 'ready'), 5000)
  const res = await handle.send({ key: 'u1', kind: 'direct' }, { text: 'after reconnect' })
  assert.equal(res.messageId, 'm-sub-ok')
})

// A raw TCP server that accepts the connection and reads the HTTP Upgrade
// request but never sends 101 Switching Protocols: the handshake+subscribe
// deadline must fire BEFORE open, terminate the CONNECTING socket without
// crashing with an unhandled ws 'error', and reconnect cleanly.
test('a hung WebSocket Upgrade handshake times out before open, terminates cleanly, and reconnects', async (t) => {
  const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
  const encodeTextFrame = (text) => {
    const payload = Buffer.from(text, 'utf8')
    const head = payload.length < 126 ? Buffer.from([0x81, payload.length]) : Buffer.from([0x81, 126, payload.length >> 8, payload.length & 0xff])
    return Buffer.concat([head, payload])
  }
  const sockets = []
  let attempts = 0
  let firstSawUpgrade = false
  let firstClosed = false
  const server = createTcpServer((socket) => {
    sockets.push(socket)
    const idx = ++attempts
    let rawReq = ''
    let upgraded = false
    let frameBuf = Buffer.alloc(0)
    socket.on('end', () => {
      if (idx === 1) firstClosed = true
      socket.end()
    })
    socket.on('close', () => { if (idx === 1) firstClosed = true })
    socket.on('error', () => {})
    socket.on('data', (chunk) => {
      if (!upgraded) {
        rawReq += chunk.toString('latin1')
        if (!rawReq.includes('\r\n\r\n')) return
        if (idx === 1) {
          // Accept TCP + HTTP Upgrade request and deliberately never respond.
          firstSawUpgrade = rawReq.includes('Upgrade: websocket')
          return
        }
        const keyMatch = /Sec-WebSocket-Key:\s*([^\r\n]+)/i.exec(rawReq)
        const accept = createHash('sha1').update((keyMatch?.[1]?.trim() ?? '') + GUID).digest('base64')
        upgraded = true
        socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
        return
      }
      frameBuf = Buffer.concat([frameBuf, chunk])
      while (frameBuf.length >= 2) {
        const masked = (frameBuf[1] & 0x80) !== 0
        let len = frameBuf[1] & 0x7f
        let at = 2
        if (len === 126) { if (frameBuf.length < 4) break; len = frameBuf.readUInt16BE(2); at = 4 }
        const maskAt = at
        if (masked) at += 4
        if (frameBuf.length < at + len) break
        const payload = Buffer.from(frameBuf.subarray(at, at + len))
        if (masked) {
          const mask = frameBuf.subarray(maskAt, maskAt + 4)
          for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4]
        }
        frameBuf = frameBuf.subarray(at + len)
        const packet = JSON.parse(payload.toString('utf8'))
        if (packet.cmd === 'aibot_subscribe') {
          socket.write(encodeTextFrame(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: 0, errmsg: 'ok' })))
        }
      }
    })
  })
  t.after(() => {
    for (const sock of sockets) { try { sock.destroy() } catch { /* down */ } }
    server.close()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const wsUrl = `ws://127.0.0.1:${server.address().port}`
  const statuses = []
  const handle = wecom.connect(
    FIELDS,
    {
      fetch: globalThis.fetch,
      config: { gateway: wsUrl, subscribeTimeoutMs: 120 },
      runtime: { get: () => ({}), set: () => {} },
      log: { warn() {} },
    },
    { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) },
  )
  t.after(() => handle.stop())

  assert.equal(await until(() => firstSawUpgrade, 80), true, 'first connection sent Upgrade request')
  assert.equal(await until(() => firstClosed, 80), true, 'handshake deadline terminated the hung CONNECTING socket')
  assert.equal(await until(() => attempts >= 2 && statuses.some(status => status.state === 'ready'), 120), true, 'reconnect completed upgrade + subscribe and reached ready')
})

test('a passive aibot_respond_msg rate-limit (45009) rejects retryably instead of reporting send success', async (t) => {
  let passiveAttempt = 0
  const fake = await fakeWecom({
    respondReply: () => {
      passiveAttempt += 1
      if (passiveAttempt === 1) return { errcode: 45009, errmsg: 'api freq out of limit' }
      if (passiveAttempt === 2) return { errcode: 0, errmsg: 'ok' }
      return { errcode: 40058, errmsg: 'invalid passive reply' }
    },
  })
  const messages = []
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-rate' }, body: { msgid: 'm-rate', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'hi' } } })
  await until(() => messages.length === 1)

  // First passive reply gets 45009 rate limit: must reject as retryable (NOT resolve as success).
  await assert.rejects(
    () => handle.send({ key: 'u1', kind: 'direct' }, { text: 'rate limited reply' }),
    error => /api freq out of limit/.test(error.message) && error.permanent !== true && error.stopped !== true,
  )
  // Retry succeeds on errcode 0.
  await assert.doesNotReject(() => handle.send({ key: 'u1', kind: 'direct' }, { text: 'rate limited reply' }))
  // Non-transient passive refusal is marked permanent.
  await assert.rejects(
    () => handle.send({ key: 'u1', kind: 'direct' }, { text: 'bad passive' }),
    error => /invalid passive reply/.test(error.message) && error.permanent === true,
  )
})

test('a timed-out passive req_id is retired and serialized so late acks never settle later sends', async (t) => {
  const sentPackets = []
  let activeAttempts = 0
  const wss = await fakeWsServer({
    checkUpgrade: () => undefined,
    onSocket(ws) {
      ws.on('message', (raw) => {
        const packet = JSON.parse(raw)
        sentPackets.push(packet)
        if (packet.cmd === 'aibot_subscribe') {
          ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: 0, errmsg: 'ok' }))
          return
        }
        if (packet.cmd === 'aibot_respond_msg') {
          // Deliberately withhold ack so passive reply #1 times out.
          return
        }
        if (packet.cmd === 'aibot_send_msg') {
          activeAttempts += 1
          if (activeAttempts === 1) {
            // Replay #1's late success ack on the poisoned passive req_id right
            // before sending #2's 45009 rate limit on its own fresh req_id.
            ws.send(JSON.stringify({ headers: { req_id: 'req-poison' }, errcode: 0, errmsg: 'ok' }))
            ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: 45009, errmsg: 'api freq out of limit' }))
            return
          }
          if (activeAttempts === 2) {
            ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: 0, body: { msgid: 'm-active-ok' } }))
            return
          }
          // Concurrent fallback test: late success ack for req-serial followed by 45009 for the fallback send.
          ws.send(JSON.stringify({ headers: { req_id: 'req-serial' }, errcode: 0, errmsg: 'ok' }))
          ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: 45009, errmsg: 'api freq out of limit' }))
        }
      })
    },
  })
  const messages = []
  const statuses = []
  const baseEnv = env({ url: wss.url, close: () => wss.close() })
  const handle = wecom.connect(
    FIELDS,
    { ...baseEnv, config: { ...baseEnv.config, sendTimeoutMs: 60 } },
    { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: status => statuses.push(status) },
  )
  t.after(() => { handle.stop(); wss.close() })
  const ws = await until(() => wss.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))

  // 1. Sequential case: passive reply #1 times out -> req-poison is retired ->
  // reply #2 falls back to active aibot_send_msg with a fresh req_id and honors
  // its own 45009 instead of being falsely settled by #1's late success ack.
  ws.send(JSON.stringify({ cmd: 'aibot_msg_callback', headers: { req_id: 'req-poison' }, body: { msgid: 'm-p1', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'hi' } } }))
  await until(() => messages.length === 1)

  await assert.rejects(
    () => handle.send({ key: 'u1', kind: 'direct' }, { text: 'passive #1' }),
    error => /did not answer/.test(error.message) && error.unknown === true,
  )

  await assert.rejects(
    () => handle.send({ key: 'u1', kind: 'direct' }, { text: 'reply #2' }),
    error => /api freq out of limit/.test(error.message) && error.permanent !== true && error.stopped !== true,
  )
  const passiveOnPoison = sentPackets.filter(p => p.cmd === 'aibot_respond_msg' && p.headers?.req_id === 'req-poison')
  assert.equal(passiveOnPoison.length, 1, 'timed-out req_id must never be reused by reply #2')
  const firstActive = sentPackets.find(p => p.cmd === 'aibot_send_msg')
  assert.ok(firstActive !== undefined, 'reply #2 fell back to active aibot_send_msg')
  assert.equal(firstActive.body.chatid, 'u1')
  assert.notEqual(firstActive.headers.req_id, 'req-poison')

  // Even if the poisoned req_id arrives again in the same socket session, it stays retired.
  ws.send(JSON.stringify({ cmd: 'aibot_msg_callback', headers: { req_id: 'req-poison' }, body: { msgid: 'm-p2', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'again' } } }))
  await until(() => messages.length === 2)
  const res3 = await handle.send({ key: 'u1', kind: 'direct' }, { text: 'reply #3' })
  assert.equal(res3.messageId, 'm-active-ok')
  assert.equal(sentPackets.filter(p => p.cmd === 'aibot_respond_msg' && p.headers?.req_id === 'req-poison').length, 1, 'retired req_id stays blacklisted')

  // 2. Concurrent case: two passive sends on the same req_id serialize so only
  // one frame goes out on req-serial; when #1 times out, #2 sees req-serial
  // retired and falls back cleanly to aibot_send_msg instead of sharing req-serial.
  ws.send(JSON.stringify({ cmd: 'aibot_msg_callback', headers: { req_id: 'req-serial' }, body: { msgid: 'm-s1', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'concurrent' } } }))
  await until(() => messages.length === 3)

  const sendA = handle.send({ key: 'u1', kind: 'direct' }, { text: 'concurrent #1' })
  const sendB = handle.send({ key: 'u1', kind: 'direct' }, { text: 'concurrent #2' })
  await until(() => sentPackets.some(p => p.cmd === 'aibot_respond_msg' && p.headers?.req_id === 'req-serial'))
  assert.equal(
    sentPackets.filter(p => p.cmd === 'aibot_respond_msg' && p.headers?.req_id === 'req-serial').length,
    1,
    'second passive send waits while first is in flight on the same req_id',
  )
  await assert.rejects(sendA, error => /did not answer/.test(error.message) && error.unknown === true)
  await assert.rejects(sendB, error => /api freq out of limit/.test(error.message) && error.permanent !== true && error.stopped !== true)
  assert.equal(
    sentPackets.filter(p => p.cmd === 'aibot_respond_msg' && p.headers?.req_id === 'req-serial').length,
    1,
    'queued second send never reuses the timed-out req_id and falls back to active send',
  )
})

test('after 1000 timed-out passive req_ids on one socket session, passive reuse stays disabled instead of evicting old IDs', async (t) => {
  const sentPackets = []
  const wss = await fakeWsServer({
    checkUpgrade: () => undefined,
    onSocket(ws) {
      ws.on('message', (raw) => {
        const packet = JSON.parse(raw)
        sentPackets.push(packet)
        if (packet.cmd === 'aibot_subscribe') {
          ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: 0, errmsg: 'ok' }))
          return
        }
        if (packet.cmd === 'aibot_send_msg') {
          ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: 0, errmsg: 'ok', body: { msgid: 'm-active' } }))
        }
      })
    },
  })
  const statuses = []
  let callbackCount = 0
  const handle = wecom.connect(
    FIELDS,
    {
      fetch: globalThis.fetch,
      config: { gateway: wss.url, sendTimeoutMs: 15 },
      runtime: { get: () => ({}), set: () => {} },
      log: { warn() {} },
    },
    { onMessage: () => { callbackCount += 1 }, onAction: () => {}, onStatus: status => statuses.push(status) },
  )
  t.after(() => { handle.stop(); wss.close() })
  const ws = await until(() => wss.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))

  // Retire 1,001 distinct passive req_ids in parallel batches (1ms timeout each)
  // to exceed LAST_REQ_ID_MAX (1,000) within a single socket session.
  for (let batch = 0; batch < 21; batch += 1) {
    const start = batch * 50
    const end = Math.min(1001, start + 50)
    const tasks = []
    for (let i = start; i < end; i += 1) {
      const chatKey = `u-${i}`
      const reqId = `req-evict-${i}`
      ws.send(JSON.stringify({ cmd: 'aibot_msg_callback', headers: { req_id: reqId }, body: { msgid: `m-${i}`, msgtype: 'text', chattype: 'single', from: { userid: chatKey }, text: { content: 'hi' } } }))
      tasks.push({ chatKey, reqId })
    }
    await until(() => callbackCount >= end)
    await Promise.allSettled(tasks.map(({ chatKey }) => handle.send({ key: chatKey, kind: 'direct' }, { text: 'timeout' })))
  }

  // Replaying the very first timed-out req_id must NOT re-enable passive reply;
  // it must go through active aibot_send_msg instead.
  const beforePassive = sentPackets.filter(p => p.cmd === 'aibot_respond_msg' && p.headers?.req_id === 'req-evict-0').length
  ws.send(JSON.stringify({ cmd: 'aibot_msg_callback', headers: { req_id: 'req-evict-0' }, body: { msgid: 'm-replay-0', msgtype: 'text', chattype: 'single', from: { userid: 'u-0' }, text: { content: 'replay' } } }))
  await until(() => callbackCount >= 1002)
  const res = await handle.send({ key: 'u-0', kind: 'direct' }, { text: 'after 1000 timeouts' })
  assert.equal(res.messageId, 'm-active')
  assert.equal(
    sentPackets.filter(p => p.cmd === 'aibot_respond_msg' && p.headers?.req_id === 'req-evict-0').length,
    beforePassive,
    'earliest timed-out req_id must never be reused even after >1000 timeouts in one socket session',
  )
})

// Encrypted media the way the CDN serves it: AES-256-CBC with a 32-byte pad,
// keyed by the per-link aeskey.
const encryptMedia = (plain, key) => {
  const pad = 32 - (plain.length % 32)
  const cipher = createCipheriv('aes-256-cbc', key, key.subarray(0, 16))
  cipher.setAutoPadding(false)
  return Buffer.concat([cipher.update(Buffer.concat([plain, Buffer.alloc(pad, pad)])), cipher.final()])
}

// An encrypted image followed by a quick text used to overtake: each callback
// ran concurrently, so the text reached onMessage while the first download was
// still decrypting and the chat read the two in reverse. One chat now runs its
// callbacks in arrival order, while other chats never wait on it.
test('a slow image download cannot let a later same-chat message overtake it', async (t) => {
  const key = randomBytes(32)
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 8])
  const encrypted = encryptMedia(png, key)
  const fake = await fakeWecom()
  const messages = []
  const base = env(fake)
  let downloadStarted = false
  let releaseDownload
  const gate = new Promise(resolve => { releaseDownload = resolve })
  const fetch = async (url, init) => {
    if (String(url) === 'https://cdn.invalid/slow') {
      downloadStarted = true
      await gate
      return { ok: true, headers: { get: () => null }, arrayBuffer: async () => encrypted }
    }
    return base.fetch(url, init)
  }
  const handle = wecom.connect(FIELDS, { ...base, fetch }, { onMessage: async msg => { messages.push(msg) }, onAction() {}, onStatus() {} })
  t.after(() => { releaseDownload(); handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-slow' }, body: { msgid: 'm-slow', msgtype: 'image', chattype: 'single', from: { userid: 'u1' }, image: { url: 'https://cdn.invalid/slow', aeskey: key.toString('base64') } } })
  await until(() => downloadStarted)
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-fast' }, body: { msgid: 'm-fast', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: '帮看这张图' } } })
  // The text is pure local work: if callbacks still raced it would arrive now.
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(messages.length, 0, 'the text waits behind the image download of its own chat')
  releaseDownload()
  await until(() => messages.length === 2)
  assert.deepEqual(messages.map(msg => msg.messageId), ['m-slow', 'm-fast'])
  assert.equal(messages[0].images.length, 1)
  assert.equal(messages[0].images[0].mediaType, 'image/png')
})

test('a blocked download in one chat never holds back another chat', async (t) => {
  const key = randomBytes(32)
  const fake = await fakeWecom()
  const messages = []
  const base = env(fake)
  let downloadStarted = false
  let releaseDownload
  const gate = new Promise(resolve => { releaseDownload = resolve })
  const fetch = async (url, init) => {
    if (String(url) === 'https://cdn.invalid/slow') {
      downloadStarted = true
      await gate
    }
    return base.fetch(url, init)
  }
  const handle = wecom.connect(FIELDS, { ...base, fetch }, { onMessage: async msg => { messages.push(msg) }, onAction() {}, onStatus() {} })
  t.after(() => { releaseDownload(); handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-slow' }, body: { msgid: 'm-slow', msgtype: 'image', chattype: 'single', from: { userid: 'u1' }, image: { url: 'https://cdn.invalid/slow', aeskey: key.toString('base64') } } })
  await until(() => downloadStarted)
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-other' }, body: { msgid: 'm-other', msgtype: 'text', chattype: 'single', from: { userid: 'u2' }, text: { content: 'hi' } } })
  const arrived = await until(() => messages.find(msg => msg.messageId === 'm-other'))
  assert.ok(arrived, 'the other chat arrives without waiting for the blocked download')
  assert.equal(arrived.text, 'hi')
})

test('a failing message handler does not stall the next message of the chat', async (t) => {
  const fake = await fakeWecom()
  const messages = []
  const warnings = []
  const log = { warn: (...args) => warnings.push(args.join(' ')) }
  const handle = wecom.connect(FIELDS, { ...env(fake), log }, {
    onMessage: async (msg) => {
      if (msg.messageId === 'm-bad') throw new Error('boom')
      messages.push(msg)
    },
    onAction() {}, onStatus() {},
  })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-bad' }, body: { msgid: 'm-bad', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'first' } } })
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-good' }, body: { msgid: 'm-good', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'second' } } })
  const arrived = await until(() => messages.find(msg => msg.messageId === 'm-good'))
  assert.ok(arrived, 'the message after the failing one still arrives')
  assert.equal(arrived.text, 'second')
  assert.ok(warnings.some(warning => /boom/.test(warning)), 'the failure was logged')
})

// The passive reply req_id belongs to the message being handled: a second
// callback's req_id must not replace it while the first is still downloading,
// or a reply started for the first would ride the second's frame — one the
// chat has not even read yet.
test('a passive reply req_id is only replaced once its own message is handled', async (t) => {
  const key = randomBytes(32)
  const fake = await fakeWecom()
  const messages = []
  const statuses = []
  const base = env(fake)
  let downloadStarted = false
  let releaseDownload
  const gate = new Promise(resolve => { releaseDownload = resolve })
  const fetch = async (url, init) => {
    if (String(url) === 'https://cdn.invalid/slow') {
      downloadStarted = true
      await gate
      return { ok: true, headers: { get: () => null }, arrayBuffer: async () => encryptMedia(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), key) }
    }
    return base.fetch(url, init)
  }
  const handle = wecom.connect(FIELDS, { ...base, fetch }, { onMessage: async msg => { messages.push(msg) }, onAction() {}, onStatus: status => statuses.push(status) })
  t.after(() => { releaseDownload(); handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-first' }, body: { msgid: 'm-first', msgtype: 'image', chattype: 'single', from: { userid: 'u1' }, image: { url: 'https://cdn.invalid/slow', aeskey: key.toString('base64') } } })
  await until(() => downloadStarted)
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-second' }, body: { msgid: 'm-second', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'second' } } })
  // The second callback is already on the socket but not yet handled: the chat's
  // passive id is still the first message's, because that is the one being read.
  await new Promise(resolve => setTimeout(resolve, 100))
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'early answer' })
  const early = await until(() => fake.packets.find(packet => packet.cmd === 'aibot_respond_msg'))
  assert.ok(early, 'the early answer rides the passive callback')
  assert.equal(early.headers.req_id, 'req-first', 'the second req_id never clobbered the first before its turn')
  releaseDownload()
  await until(() => messages.length === 2)
  assert.deepEqual(messages.map(msg => msg.messageId), ['m-first', 'm-second'])
  // Once both are handled the latest id is the second one's, in delivery order.
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'late answer' })
  const late = await until(() => fake.packets.find(packet => packet.cmd === 'aibot_respond_msg' && packet.headers.req_id === 'req-second'))
  assert.ok(late, 'after handling, the latest req_id in order answers')
})

// A callback that waits out a reconnect behind a slow download must not bring
// its req_id back to life on the new socket: the gateway forgot it with the old
// session, so a reply sent through it would go nowhere. The message itself is
// still delivered — its answer simply takes the active aibot_send_msg.
test('a reconnect during a slow download does not resurrect the dead socket req_id', async (t) => {
  const key = randomBytes(32)
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 8])
  const encrypted = encryptMedia(png, key)
  const fake = await fakeWecom()
  const messages = []
  const statuses = []
  const base = env(fake)
  let downloadStarted = false
  let releaseDownload
  const gate = new Promise(resolve => { releaseDownload = resolve })
  const fetch = async (url, init) => {
    if (String(url) === 'https://cdn.invalid/slow') {
      downloadStarted = true
      await gate
      return { ok: true, headers: { get: () => null }, arrayBuffer: async () => encrypted }
    }
    return base.fetch(url, init)
  }
  const handle = wecom.connect(FIELDS, { ...base, fetch }, { onMessage: async msg => { messages.push(msg) }, onAction() {}, onStatus: status => statuses.push(status) })
  t.after(() => { releaseDownload(); handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-old-1' }, body: { msgid: 'm-old-1', msgtype: 'image', chattype: 'single', from: { userid: 'u1' }, image: { url: 'https://cdn.invalid/slow', aeskey: key.toString('base64') } } })
  await until(() => downloadStarted)
  // The second callback is already queued behind the download when the socket dies.
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-old-2' }, body: { msgid: 'm-old-2', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'second' } } })
  ws.close()
  await until(() => fake.sockets[1])
  await until(() => statuses.filter(status => status.state === 'ready').length >= 2)
  releaseDownload()
  await until(() => messages.length === 2)
  assert.deepEqual(messages.map(msg => msg.messageId), ['m-old-1', 'm-old-2'], 'both messages still arrive in order after the reconnect')
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'answer' })
  const active = await until(() => fake.packets.find(packet => packet.cmd === 'aibot_send_msg'))
  assert.ok(active, 'the answer fell back to an active send: neither dead req_id was resurrected')
  assert.equal(active.body.chatid, 'u1')
  assert.equal(fake.packets.some(packet => packet.cmd === 'aibot_respond_msg'), false, 'no reply ever rode a dead socket req_id')
})

// A callback still queued when the connection stops has nothing left to do: its
// socket is gone, so starting the CDN download would only spend a fetch on a
// message that is never delivered.
test('a callback still queued at stop never starts its download', async (t) => {
  const key = randomBytes(32)
  const encrypted = encryptMedia(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), key)
  const fake = await fakeWecom()
  const messages = []
  const downloads = []
  const base = env(fake)
  let downloadStarted = false
  let releaseDownload
  const gate = new Promise(resolve => { releaseDownload = resolve })
  const fetch = async (url, init) => {
    if (String(url).startsWith('https://cdn.invalid/')) {
      downloads.push(String(url))
      if (String(url) === 'https://cdn.invalid/blocking') {
        downloadStarted = true
        await gate
      }
      return { ok: true, headers: { get: () => null }, arrayBuffer: async () => encrypted }
    }
    return base.fetch(url, init)
  }
  const handle = wecom.connect(FIELDS, { ...base, fetch }, { onMessage: async msg => { messages.push(msg) }, onAction() {}, onStatus() {} })
  t.after(() => { releaseDownload(); handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-blocking' }, body: { msgid: 'm-blocking', msgtype: 'image', chattype: 'single', from: { userid: 'u1' }, image: { url: 'https://cdn.invalid/blocking', aeskey: key.toString('base64') } } })
  await until(() => downloadStarted)
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-queued' }, body: { msgid: 'm-queued', msgtype: 'image', chattype: 'single', from: { userid: 'u1' }, image: { url: 'https://cdn.invalid/queued', aeskey: key.toString('base64') } } })
  // The second callback is now waiting in the chat's queue. Stopping here must
  // keep it from ever touching the network.
  handle.stop()
  releaseDownload()
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.equal(downloads.includes('https://cdn.invalid/queued'), false, 'the queued callback never started its download after stop')
  assert.equal(messages.some(msg => msg.messageId === 'm-queued'), false, 'the queued message was not delivered after stop')
})

// The core's handler may answer a message the moment it arrives: send() is
// independent of the inbound queue, so a synchronous reply inside onMessage
// must resolve instead of waiting on the very callback it runs in.
test('a send started synchronously inside onMessage does not deadlock', async (t) => {
  const fake = await fakeWecom()
  const messages = []
  const statuses = []
  const sends = []
  const handle = wecom.connect(FIELDS, env(fake), {
    onMessage: async (msg) => {
      messages.push(msg)
      sends.push(handle.send({ key: msg.chat.key, kind: msg.chat.kind }, { text: `re: ${msg.text}` }))
    },
    onAction() {},
    onStatus: status => statuses.push(status),
  })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-sync' }, body: { msgid: 'm-sync', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'ping' } } })
  await until(() => messages.length === 1)
  assert.equal(sends.length, 1, 'the synchronous send started inside onMessage')
  await assert.doesNotReject(sends[0], 'the reply resolves instead of deadlocking on its own callback')
  const respond = await until(() => fake.packets.find(packet => packet.cmd === 'aibot_respond_msg'))
  assert.ok(respond, 'the synchronous answer rode the passive callback')
  assert.equal(respond.headers.req_id, 'req-sync')
})
