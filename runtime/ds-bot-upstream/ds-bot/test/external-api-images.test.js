import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createRuntime } from '../index.js'
import { readBodyBuffer } from '../src/host/api/routes.js'
import { fakeContext } from './fake-ctx.js'

const CLI_PATH = fileURLToPath(new URL('../bin/ds-bot-cli.mjs', import.meta.url))

// Minimal valid 1x1 PNG & JPEG magic headers for deterministic image tests.
const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0KsAAAAASUVORK5CYII=',
  'base64',
)
const PNG_BYTES_ALT = Buffer.concat([PNG_BYTES, Buffer.from([0x00, 0x01])])
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9])

function createHarness() {
  const home = mkdtempSync(join(tmpdir(), 'dsb-api-images-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['b1'],
    bots: {
      b1: { id: 'b1', name: 'Chief', role: 'Chief of Staff', createdAt: 1 },
      b2: { id: 'b2', name: 'Secret', role: 'Private', private: true, createdAt: 2 },
    },
    rooms: {
      r1: { id: 'r1', name: 'Design', named: true, members: ['b1'], mode: 'everyone', createdAt: 3, log: [], seq: 0 },
    },
    exchanges: [],
    exchangeTurns: {},
    revision: 1,
  }))

  const fileUploads = new Map()
  let uploadCounter = 0
  const ctx = fakeContext({
    services: {
      fileUploads: {
        uploadStream: async ({ sessionId, name, data }) => {
          const chunks = []
          for await (const chunk of data) chunks.push(Buffer.from(chunk))
          const receiptId = `rcpt_${++uploadCounter}`
          fileUploads.set(receiptId, { sessionId, name, bytes: Buffer.concat(chunks) })
          return { receiptId }
        },
      },
    },
  })
  ctx.workspaceRegistry = { get: () => undefined, list: () => [] }
  ctx.sessions = { flush: async () => {}, rename: async () => {} }

  const prompted = []

  let seq = 1
  const sessions = new Map()
  const ensureSession = (sid) => {
    let s = sessions.get(sid)
    if (!s) {
      s = { id: sid, header: { cwd: home }, events: [], snapshotEvents: () => s.events }
      sessions.set(sid, s)
    }
    return s
  }
  const emitEvent = (sid, event) => {
    const s = ensureSession(sid)
    s.events.push(event)
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      listener(s, event)
    }
  }
  ctx.sessionController = {
    resolveAgent: async sid => ({
      agent: {
        id: sid,
        session: ensureSession(sid),
        followup() {},
        cancel() {},
      },
    }),
    page: async ({ address }) => ({
      records: ensureSession(address?.sessionId).events.map(event => ({ event })),
      hasMore: false,
    }),
    prompt: async ({ requestId, sessionId, content }) => {
      prompted.push({ requestId, sessionId, content })
      const text = (content ?? []).filter(b => b.type === 'text').map(b => b.text).join('\n')
      const imageCount = (content ?? []).filter(b => b.type === 'image').length
      emitEvent(sessionId, { type: 'turn/start', seq: ++seq, time: Date.now(), data: { turn: 1 } })
      emitEvent(sessionId, { type: 'user/message', seq: ++seq, time: Date.now(), data: { content, source: { kind: 'user', rpcId: requestId } } })
      setTimeout(() => {
        if (sessionId === 'r1') {
          const room = rt.roomOf('r1')
          const callId = `c_${++seq}`
          emitEvent(sessionId, { type: 'tool/call', seq: ++seq, time: Date.now(), data: { name: 'group_relay', callId } })
          // The real `group_relay` execution drains `rt.roomInbox` and the
          // orchestrator turn ends once the relay is yielded to the round.
          rt.roomInbox.delete(room.id)
          emitEvent(sessionId, { type: 'turn/end', seq: ++seq, time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } })
          room.seq = (room.seq ?? 0) + 1
          room.log.push({ seq: room.seq, botId: 'b1', who: 'Chief', text: `Group got ${imageCount} img: ${text}`, time: Date.now() })
          emitEvent(sessionId, { type: 'tool/result', seq: ++seq, time: Date.now(), data: { message: { toolCallId: callId, content: [{ type: 'text', text: '{}' }] } } })
          rt.publishFeed?.('room', { roomId: room.id })
          return
        }
        emitEvent(sessionId, { type: 'assistant/message', seq: ++seq, time: Date.now(), data: { message: { content: [{ type: 'text', text: `Reply (${imageCount} img): ${text}` }] } } })
        emitEvent(sessionId, { type: 'turn/end', seq: ++seq, time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } })
      }, 10)
    },
  }

  const rt = createRuntime(ctx, { home })
  return {
    home,
    ctx,
    rt,
    prompted,
    fileUploads,
    stop: async () => {
      await ctx.dispose()
      rmSync(home, { recursive: true, force: true, maxRetries: 5 })
    },
  }
}

test('OpenAI compatibility layer accepts data-URL images, sniffs real MIME, blocks remote URLs, and honors idempotency', async (t) => {
  const h = createHarness()
  t.after(h.stop)
  await h.rt.load()
  await h.rt.apiEndpoint('api-set', { enabled: true, port: 0, openaiCompat: true })
  const { token } = await h.rt.apiEndpoint('api-token-create', {
    name: 'OpenAI Client',
    scopes: ['read', 'message'],
    targetScope: 'all_public',
  })
  const view = h.rt.apiView()
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
  const pngUrl = `data:image/png;base64,${PNG_BYTES.toString('base64')}`
  const jpegMislabelledUrl = `data:image/png;base64,${JPEG_BYTES.toString('base64')}`

  // 1. Text + image_url object
  const res1 = await fetch(`${view.openaiUrl}/chat/completions`, {
    method: 'POST',
    headers: { ...headers, 'Idempotency-Key': 'oai-img-1' },
    body: JSON.stringify({
      model: 'dsbot/bot/b1',
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: 'Describe this screenshot' },
          { type: 'image_url', image_url: { url: pngUrl } },
        ],
      }],
    }),
  })
  assert.equal(res1.status, 200)
  const data1 = await res1.json()
  assert.equal(data1.choices[0].message.content, 'Reply (1 img): Describe this screenshot')
  const sent1 = h.prompted.at(-1)
  assert.deepEqual(sent1.content, [
    { type: 'text', text: 'Describe this screenshot' },
    { type: 'image', mediaType: 'image/png', data: PNG_BYTES.toString('base64') },
  ])

  // 2. Idempotent replay with same image does not re-prompt; different image returns 409
  const countBefore = h.prompted.length
  const replay = await fetch(`${view.openaiUrl}/chat/completions`, {
    method: 'POST',
    headers: { ...headers, 'Idempotency-Key': 'oai-img-1' },
    body: JSON.stringify({
      model: 'dsbot/bot/b1',
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: 'Describe this screenshot' },
          { type: 'image_url', image_url: { url: pngUrl } },
        ],
      }],
    }),
  })
  assert.equal(replay.status, 200)
  assert.equal(h.prompted.length, countBefore)

  const conflict = await fetch(`${view.openaiUrl}/chat/completions`, {
    method: 'POST',
    headers: { ...headers, 'Idempotency-Key': 'oai-img-1' },
    body: JSON.stringify({
      model: 'dsbot/bot/b1',
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: 'Describe this screenshot' },
          { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG_BYTES_ALT.toString('base64')}` } },
        ],
      }],
    }),
  })
  assert.equal(conflict.status, 409)

  // 3. Image-only message (no text) + mislabelled MIME is sniffed from bytes
  const resImgOnly = await fetch(`${view.openaiUrl}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: 'dsbot/bot/b1',
      messages: [{
        role: 'user',
        content: [{ type: 'input_image', image_url: jpegMislabelledUrl }],
      }],
    }),
  })
  assert.equal(resImgOnly.status, 200)
  const sentImgOnly = h.prompted.at(-1)
  assert.deepEqual(sentImgOnly.content, [
    { type: 'image', mediaType: 'image/jpeg', data: JPEG_BYTES.toString('base64') },
  ])

  // 4. Multimodal JSON payload larger than the standard 2 MiB JSON limit succeeds
  const largePng = Buffer.concat([PNG_BYTES, Buffer.alloc(2.1 * 1024 * 1024, 0x42)])
  const resLarge = await fetch(`${view.openaiUrl}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: 'dsbot/bot/b1',
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: 'Large image' },
          { type: 'image_url', image_url: { url: `data:image/png;base64,${largePng.toString('base64')}` } },
        ],
      }],
    }),
  })
  assert.equal(resLarge.status, 200)
  assert.equal(h.prompted.at(-1).content.find(b => b.type === 'image').mediaType, 'image/png')

  // 5. Rejects remote HTTP(S) / file URLs (SSRF guard) and non-image payloads
  for (const badUrl of [
    'https://example.com/photo.png',
    'http://127.0.0.1:8080/internal.png',
    'file:///etc/passwd',
    'data:image/svg+xml;base64,' + Buffer.from('<svg/>').toString('base64'),
    'data:image/png;base64,' + Buffer.from('not really a png').toString('base64'),
    'data:image/png,raw-not-base64',
    '',
  ]) {
    const res = await fetch(`${view.openaiUrl}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: 'dsbot/bot/b1',
        messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: badUrl } }] }],
      }),
    })
    assert.equal(res.status, 400, `expected 400 for ${badUrl}`)
    const err = await res.json()
    assert.equal(err.error.code, 'api/invalid-attachment')
  }

  // 5b. Unsupported OpenAI content part types return 400 explicitly instead of being silently dropped
  const unsupportedPart = await fetch(`${view.openaiUrl}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: 'dsbot/bot/b1',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'check' }, { type: 'input_file', file_id: 'file_123' }] }],
    }),
  })
  assert.equal(unsupportedPart.status, 400)
  assert.equal((await unsupportedPart.json()).error.code, 'api/invalid-attachment')

  // 6. OpenAI stream: true with image + group target dsbot/group/r1
  const streamRes = await fetch(`${view.openaiUrl}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: 'dsbot/bot/b1',
      stream: true,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: 'Stream with image' },
          { type: 'image_url', image_url: { url: pngUrl } },
        ],
      }],
    }),
  })
  assert.equal(streamRes.status, 200)
  const streamBody = await streamRes.text()
  assert.ok(streamBody.includes('Reply (1 img): Stream with image'))
  assert.ok(streamBody.includes('data: [DONE]'))

  const groupRes = await fetch(`${view.openaiUrl}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: 'dsbot/group/r1',
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: 'Group OpenAI img' },
          { type: 'image_url', image_url: { url: pngUrl } },
        ],
      }],
    }),
  })
  assert.equal(groupRes.status, 200)
  const groupData = await groupRes.json()
  assert.ok(groupData.choices[0].message.content.includes('Group got 1 img: Group OpenAI img'))

  // 7. REST /v1/uploads JSON data URL + invalid base64 rejection + inline REST attachment
  const jsonDataUrlUpload = await fetch(`${view.baseUrl}/v1/uploads`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ name: 'from-data-url.png', data: pngUrl }),
  })
  assert.equal(jsonDataUrlUpload.status, 201)
  const uploadedFromUrl = await jsonDataUrlUpload.json()
  assert.equal(uploadedFromUrl.mime, 'image/png')

  const badJsonUpload = await fetch(`${view.baseUrl}/v1/uploads`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ name: 'bad.png', data: 'not-valid-base64!!!' }),
  })
  assert.equal(badJsonUpload.status, 400)

  const inlineRest = await fetch(`${view.baseUrl}/v1/bots/b1/messages`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      text: 'Inline REST image',
      attachments: [{ name: 'inline.png', data: `data:image/png;base64,${largePng.toString('base64')}` }],
      wait: 5,
    }),
  })
  assert.equal(inlineRest.status, 200)
  const inlineRun = await inlineRest.json()
  assert.equal(inlineRun.output.text, 'Reply (1 img): Inline REST image')

  // 8. Attachment fan-out cap (> 20 attachments per message rejected)
  const tooMany = await fetch(`${view.baseUrl}/v1/bots/b1/messages`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      text: 'Too many',
      attachments: Array.from({ length: 21 }, (_, idx) => ({ name: `a${idx}.png`, data: pngUrl })),
    }),
  })
  assert.equal(tooMany.status, 400)
  assert.equal((await tooMany.json()).error.code, 'api/invalid-attachment')

  // 9. Read-only token is rejected before buffering >2 MiB payloads on OpenAI, REST messages, and MCP
  const { token: readOnlyToken } = await h.rt.apiEndpoint('api-token-create', {
    name: 'Read Only',
    scopes: ['read'],
    targetScope: 'all_public',
  })
  const roHeaders = { Authorization: `Bearer ${readOnlyToken}`, 'Content-Type': 'application/json' }
  const bigBody = JSON.stringify({ model: 'dsbot/bot/b1', messages: [{ role: 'user', content: 'x'.repeat(2.2 * 1024 * 1024) }] })
  const roOpenAi = await fetch(`${view.openaiUrl}/chat/completions`, { method: 'POST', headers: roHeaders, body: bigBody })
  assert.equal(roOpenAi.status, 403)
  const roRest = await fetch(`${view.baseUrl}/v1/bots/b1/messages`, { method: 'POST', headers: roHeaders, body: bigBody })
  assert.equal(roRest.status, 403)
  const roMcp = await fetch(view.mcpUrl, { method: 'POST', headers: roHeaders, body: bigBody })
  assert.equal(roMcp.status, 413)
})

test('MCP supports image attachments on send tools and dsbot_read_file returns native image blocks with authorization checks', async (t) => {
  const h = createHarness()
  t.after(h.stop)
  await h.rt.load()
  await h.rt.apiEndpoint('api-set', { enabled: true, port: 0 })
  const { token: fullToken } = await h.rt.apiEndpoint('api-token-create', {
    name: 'MCP Full',
    scopes: ['read', 'message'],
    targetScope: 'all_public',
  })
  const { token: msgOnlyToken } = await h.rt.apiEndpoint('api-token-create', {
    name: 'MCP MsgOnly',
    scopes: ['message'],
    targetScope: 'all_public',
  })
  const { token: privateToken } = await h.rt.apiEndpoint('api-token-create', {
    name: 'MCP Private',
    scopes: ['read', 'message'],
    targetScope: 'selected',
    privateBotIds: ['b2'],
    confirmPrivate: true,
  })
  const view = h.rt.apiView()

  const mcpCall = async (token, method, params, id = 1) => {
    const res = await fetch(view.mcpUrl, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    })
    assert.equal(res.status, 200)
    return res.json()
  }

  // 1. tools/list exposes dsbot_read_file only when token has read scope, and attachments on send tools
  const fullTools = (await mcpCall(fullToken, 'tools/list')).result.tools
  assert.ok(fullTools.some(tool => tool.name === 'dsbot_read_file'))
  const sendBotSpec = fullTools.find(tool => tool.name === 'dsbot_send_to_bot')
  assert.ok(sendBotSpec.inputSchema.properties.attachments)
  assert.deepEqual(sendBotSpec.inputSchema.required, ['bot'])

  const msgOnlyTools = (await mcpCall(msgOnlyToken, 'tools/list')).result.tools
  assert.equal(msgOnlyTools.some(tool => tool.name === 'dsbot_read_file'), false)

  // 2. dsbot_send_to_bot with inline base64 image (no text)
  const sentBot = await mcpCall(fullToken, 'tools/call', {
    name: 'dsbot_send_to_bot',
    arguments: {
      bot: 'Chief',
      attachments: [{ name: 'shot.png', data: `data:image/png;base64,${PNG_BYTES.toString('base64')}` }],
      waitSeconds: 5,
    },
  })
  assert.equal(sentBot.result.isError, undefined)
  assert.equal(sentBot.result.structuredContent.status, 'completed')
  assert.equal(sentBot.result.structuredContent.output.text, 'Reply (1 img):')
  assert.deepEqual(h.prompted.at(-1).content, [
    { type: 'image', mediaType: 'image/png', data: PNG_BYTES.toString('base64') },
  ])

  // 3. dsbot_send_to_group with staged uploadId
  const uplRes = await fetch(`${view.baseUrl}/v1/uploads`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${fullToken}`, 'Content-Type': 'image/jpeg', 'X-Filename': 'board.jpg' },
    body: JPEG_BYTES,
  })
  assert.equal(uplRes.status, 201)
  const { uploadId } = await uplRes.json()
  const sentGroup = await mcpCall(fullToken, 'tools/call', {
    name: 'dsbot_send_to_group',
    arguments: {
      group: 'Design',
      text: 'Review this mockup',
      attachments: [{ uploadId }],
      waitSeconds: 5,
    },
  })
  assert.equal(sentGroup.result.isError, undefined)
  assert.equal(sentGroup.result.structuredContent.status, 'completed')
  assert.ok(sentGroup.result.structuredContent.output.text.includes('Group got 1 img: Review this mockup'))

  // 4. dsbot_send_to_bot rejects remote URLs in inline data
  const badMcp = await mcpCall(fullToken, 'tools/call', {
    name: 'dsbot_send_to_bot',
    arguments: {
      bot: 'Chief',
      attachments: [{ data: 'https://attacker.example/a.png' }],
    },
  })
  assert.equal(badMcp.result.isError, true)
  assert.equal(JSON.parse(badMcp.result.content[0].text).error.code, 'api/invalid-attachment')

  // 5. Group history maps imageRefs & fileRefs to downloadable fileRefs; dsbot_read_file returns native image block
  const origMobile = h.rt.mobileEndpoint
  h.rt.mobileEndpoint = async (endpoint, body) => {
    if (endpoint === 'room-chat') {
      return {
        items: [{
          id: '10',
          kind: 'user',
          text: 'See attachments',
          images: 1,
          imageRefs: [{ attachmentId: 'att_img_1', mime: 'image/png', name: 'preview.png' }],
          fileRefs: [
            { attachmentId: 'att_txt_1', name: 'spec.json', bytes: 15 },
            { attachmentId: 'att_fake_png', name: 'fake.png', bytes: 12 },
          ],
        }],
        cursor: null,
        running: false,
        speaking: null,
      }
    }
    if (endpoint === 'image' && body.attachmentId === 'att_img_1') {
      return { mime: 'image/png', data: PNG_BYTES.toString('base64') }
    }
    if (endpoint === 'file-download' && body.attachmentId === 'att_txt_1') {
      return { mime: 'application/json; charset=utf-8', name: 'spec.json', bytes: Buffer.from('{"ok":true}').toString('base64') }
    }
    if (endpoint === 'file-download' && body.attachmentId === 'att_fake_png') {
      return { mime: 'image/png', name: 'fake.png', bytes: Buffer.from('not an image').toString('base64') }
    }
    return origMobile(endpoint, body)
  }

  const groupHist = await fetch(`${view.baseUrl}/v1/groups/r1/messages`, {
    headers: { Authorization: `Bearer ${fullToken}` },
  }).then(r => r.json())
  assert.equal(groupHist.items[0].files.length, 3)
  const [imgFile, txtFile, fakePngFile] = groupHist.items[0].files
  assert.ok(imgFile.fileRef.startsWith('file_'))
  assert.ok(txtFile.fileRef.startsWith('file_'))
  assert.ok(fakePngFile.fileRef.startsWith('file_'))

  // Download group image via REST /v1/files/{fileRef}
  const dlImg = await fetch(`${view.baseUrl}/v1/files/${imgFile.fileRef}`, {
    headers: { Authorization: `Bearer ${fullToken}` },
  })
  assert.equal(dlImg.status, 200)
  assert.equal(dlImg.headers.get('content-type'), 'image/png')
  assert.deepEqual(Buffer.from(await dlImg.arrayBuffer()), PNG_BYTES)

  // Read image via MCP dsbot_read_file -> native MCP image content block
  const mcpImg = await mcpCall(fullToken, 'tools/call', {
    name: 'dsbot_read_file',
    arguments: { fileRef: imgFile.fileRef },
  })
  assert.equal(mcpImg.result.isError, undefined)
  assert.equal(mcpImg.result.content[0].type, 'image')
  assert.equal(mcpImg.result.content[0].mimeType, 'image/png')
  assert.equal(mcpImg.result.content[0].data, PNG_BYTES.toString('base64'))
  assert.equal(mcpImg.result.structuredContent.name, 'preview.png')

  // Read parameterized JSON text file via MCP dsbot_read_file -> inline text content
  const mcpTxt = await mcpCall(fullToken, 'tools/call', {
    name: 'dsbot_read_file',
    arguments: { fileRef: txtFile.fileRef },
  })
  assert.equal(mcpTxt.result.isError, undefined)
  assert.equal(mcpTxt.result.content[0].text, '{"ok":true}')

  // Mislabelled .png with non-image bytes is downgraded to octet-stream and never emitted as an MCP image block
  const mcpFakePng = await mcpCall(fullToken, 'tools/call', {
    name: 'dsbot_read_file',
    arguments: { fileRef: fakePngFile.fileRef },
  })
  assert.equal(mcpFakePng.result.isError, undefined)
  assert.equal(mcpFakePng.result.content[0].type, 'text')
  assert.equal(mcpFakePng.result.structuredContent.mime, 'application/octet-stream')

  // Unauthorized token (only authorized for private b2, not r1) cannot read r1's fileRef
  const denied = await mcpCall(privateToken, 'tools/call', {
    name: 'dsbot_read_file',
    arguments: { fileRef: imgFile.fileRef },
  })
  assert.equal(denied.result.isError, true)

  // 6. Bot DM history maps both imageRefs and fileRefs to downloadable fileRefs
  const origChatPage = h.rt.chatPage
  h.rt.chatPage = async () => ({
    items: [{
      id: '20',
      kind: 'user',
      text: 'DM with files',
      images: 1,
      imageRefs: [{ attachmentId: 'att_img_1', mime: 'image/png', name: 'dm.png' }],
      fileRefs: [{ attachmentId: 'att_txt_1', name: 'spec.json', bytes: 11 }],
    }],
    cursor: null,
  })
  t.after(() => { h.rt.chatPage = origChatPage })
  const botHist = await fetch(`${view.baseUrl}/v1/bots/b1/messages`, {
    headers: { Authorization: `Bearer ${fullToken}` },
  }).then(r => r.json())
  assert.equal(botHist.items[0].files.length, 2)
  const [dmImg, dmTxt] = botHist.items[0].files
  const dmTxtMcp = await mcpCall(fullToken, 'tools/call', {
    name: 'dsbot_read_file',
    arguments: { fileRef: dmTxt.fileRef },
  })
  assert.equal(dmTxtMcp.result.isError, undefined)
  assert.equal(dmTxtMcp.result.content[0].text, '{"ok":true}')
  assert.ok(dmImg.fileRef.startsWith('file_'))
})

test('ds-bot CLI send --attach uploads single, multiple, image-only, and UTF-8 named attachments', async (t) => {
  const h = createHarness()
  t.after(h.stop)
  await h.rt.load()
  await h.rt.apiEndpoint('api-set', { enabled: true, port: 0 })
  const { token } = await h.rt.apiEndpoint('api-token-create', {
    name: 'CLI Attach User',
    scopes: ['read', 'message'],
    targetScope: 'all_public',
  })

  const img1 = join(h.home, 'shot-1.png')
  const img2 = join(h.home, '测试截图.jpg')
  const doc1 = join(h.home, '说明文档.txt')
  const emptyFile = join(h.home, 'empty.png')
  writeFileSync(img1, PNG_BYTES)
  writeFileSync(img2, JPEG_BYTES)
  writeFileSync(doc1, 'hello utf8 filename')
  writeFileSync(emptyFile, Buffer.alloc(0))

  const env = { ...process.env, DS_BOT_HOME: h.home, DS_BOT_API_TOKEN: token }
  const runCli = (args) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], { env })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', reject)
    child.on('close', code => resolve({ code, stdout, stderr }))
  })

  // 1. Multiple images + UTF-8 non-image attachment with text
  const multi = await runCli([
    'send', '--bot', 'Chief',
    '--text', 'Compare these',
    '--attach', img1,
    '--attach', img2,
    '--attach', doc1,
    '--wait', '5', '--json',
  ])
  assert.equal(multi.code, 0, multi.stderr)
  const multiRun = JSON.parse(multi.stdout)
  assert.equal(multiRun.status, 'completed')
  assert.equal(multiRun.output.text, 'Reply (2 img): Compare these')
  const lastPrompt = h.prompted.at(-1)
  const imgBlocks = lastPrompt.content.filter(b => b.type === 'image')
  assert.equal(imgBlocks.length, 2)
  assert.equal(imgBlocks[0].mediaType, 'image/png')
  assert.equal(imgBlocks[1].mediaType, 'image/jpeg')
  const fileBlock = lastPrompt.content.find(b => b.type === 'file')
  assert.equal(h.fileUploads.get(fileBlock.receiptId).name, '说明文档.txt')

  // 2. Image-only send without --text + idempotent retry with same file succeeds without re-prompting
  const imgOnly = await runCli(['send', '--bot', 'Chief', '--attach', img1, '--idempotency-key', 'cli-attach-1', '--wait', '5', '--json'])
  assert.equal(imgOnly.code, 0, imgOnly.stderr)
  const imgOnlyRun = JSON.parse(imgOnly.stdout)
  assert.equal(imgOnlyRun.output.text, 'Reply (1 img):')

  const beforeRetry = h.prompted.length
  const retrySame = await runCli(['send', '--bot', 'Chief', '--attach', img1, '--idempotency-key', 'cli-attach-1', '--wait', '5', '--json'])
  assert.equal(retrySame.code, 0, retrySame.stderr)
  assert.equal(JSON.parse(retrySame.stdout).runId, imgOnlyRun.runId)
  assert.equal(h.prompted.length, beforeRetry)

  const retryDifferent = await runCli(['send', '--bot', 'Chief', '--attach', img2, '--idempotency-key', 'cli-attach-1', '--wait', '5', '--json'])
  assert.equal(retryDifferent.code, 1)

  // 3. Invalid --attach arguments fail cleanly
  const missingVal = await runCli(['send', '--bot', 'Chief', '--attach'])
  assert.equal(missingVal.code, 2)
  const missingFile = await runCli(['send', '--bot', 'Chief', '--attach', join(h.home, 'missing.png')])
  assert.equal(missingFile.code, 1)
  const emptyRes = await runCli(['send', '--bot', 'Chief', '--attach', emptyFile])
  assert.equal(emptyRes.code, 1)
})

test('aggregate in-flight body budget bounds concurrent large requests and releases cleanly', async () => {
  const s1 = new PassThrough()
  s1.headers = { 'content-length': '600' }
  const s2 = new PassThrough()
  s2.headers = { 'content-length': '500' }

  const p1 = readBodyBuffer(s1, 1_000, { budgetLimit: 1_000 })
  await assert.rejects(
    () => readBodyBuffer(s2, 1_000, { budgetLimit: 1_000 }),
    error => error.status === 429 && error.code === 'api/payload-budget-exceeded',
  )

  // Chunked stream without content-length also respects remaining budget
  const chunked = new PassThrough()
  chunked.headers = {}
  const pChunked = readBodyBuffer(chunked, 1_000, { budgetLimit: 1_000 })
  chunked.write(Buffer.alloc(300, 1))
  chunked.write(Buffer.alloc(200, 2))
  await assert.rejects(
    () => pChunked,
    error => error.status === 429 && error.code === 'api/payload-budget-exceeded',
  )

  s1.end(Buffer.alloc(600, 3))
  const buf1 = await p1
  assert.equal(buf1.length, 600)

  // Budget is fully released after completion
  const s3 = new PassThrough()
  s3.headers = { 'content-length': '900' }
  const p3 = readBodyBuffer(s3, 1_000, { budgetLimit: 1_000 })
  s3.end(Buffer.alloc(900, 4))
  assert.equal((await p3).length, 900)
})

test('pre-dispatch client abort (raw AbortError) releases Idempotency-Key for retry, and in-flight consumed uploads are protected from eviction', async (t) => {
  const h = createHarness()
  t.after(h.stop)
  await h.rt.load()
  await h.rt.apiEndpoint('api-set', { enabled: true, port: 0 })
  const { token } = await h.rt.apiEndpoint('api-token-create', {
    name: 'Retry & Quota',
    scopes: ['read', 'message'],
    targetScope: 'all_public',
  })
  const view = h.rt.apiView()
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }

  // 1. Stall uploadStream so abort rejects directly with a real DOMException AbortError (code: 20)
  const origFileUploads = h.ctx.get('fileUploads')
  let stallMode = 'abort'
  let resolveStallReady
  let releaseHold
  let stallReady = new Promise(resolve => { resolveStallReady = resolve })
  const origGet = h.ctx.get
  h.ctx.get = name => {
    if (name !== 'fileUploads') return origGet(name)
    return {
      uploadStream: async (opts) => {
        if (stallMode === 'abort') {
          stallMode = 'none'
          resolveStallReady()
          return await new Promise((_res, rej) => {
            const fail = () => rej(new DOMException('The operation was aborted', 'AbortError'))
            if (opts.signal?.aborted) fail()
            else opts.signal?.addEventListener('abort', fail, { once: true })
          })
        }
        if (stallMode === 'hold') {
          stallMode = 'none'
          resolveStallReady()
          await new Promise(res => { releaseHold = res })
        }
        return origFileUploads.uploadStream(opts)
      },
    }
  }

  const upl = await fetch(`${view.baseUrl}/v1/uploads`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream', 'X-Filename': 'big.txt' },
    body: Buffer.from('attachment payload'),
  }).then(r => r.json())

  // Test both Bot DM and group chat pre-dispatch raw AbortError recovery
  for (const [label, path] of [
    ['abort-bot-dm', '/v1/bots/b1/messages'],
    ['abort-group', '/v1/groups/r1/messages'],
  ]) {
    stallMode = 'abort'
    stallReady = new Promise(resolve => { resolveStallReady = resolve })
    const ac = new AbortController()
    const abortedReq = fetch(`${view.baseUrl}${path}`, {
      method: 'POST',
      headers: { ...headers, 'Idempotency-Key': label },
      body: JSON.stringify({ text: `Send doc ${label}`, attachments: [{ uploadId: upl.uploadId }], wait: 5 }),
      signal: ac.signal,
    }).catch(err => err)

    await stallReady
    ac.abort()
    await abortedReq
    await new Promise(resolve => setTimeout(resolve, 60))

    const beforeRetryPrompts = h.prompted.length
    const retryRes = await fetch(`${view.baseUrl}${path}`, {
      method: 'POST',
      headers: { ...headers, 'Idempotency-Key': label },
      body: JSON.stringify({ text: `Send doc ${label}`, attachments: [{ uploadId: upl.uploadId }], wait: 5 }),
    })
    assert.equal(retryRes.status, 200, `${label} retry should succeed`)
    const retryRun = await retryRes.json()
    assert.equal(retryRun.status, 'completed', `${label} retry should complete instead of replaying failed run`)
    assert.equal(h.prompted.length, beforeRetryPrompts + 1)
  }

  // 2. Concurrent in-flight send referencing a previously-consumed uploadId cannot have its staged file evicted
  stallMode = 'hold'
  stallReady = new Promise(resolve => { resolveStallReady = resolve })
  const inFlightSend = fetch(`${view.baseUrl}/v1/bots/b1/messages`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ text: 'In-flight reuse', attachments: [{ uploadId: upl.uploadId }], wait: 5 }),
  })
  await stallReady

  // Fill and churn 22 sequential uploads while `upl.uploadId` is held in-flight:
  // consumed idle uploads get reclaimed, while `upl.uploadId` stays protected until released.
  for (let i = 0; i < 22; i += 1) {
    const up = await fetch(`${view.baseUrl}/v1/uploads`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'image/png', 'X-Filename': `img-${i}.png` },
      body: PNG_BYTES,
    })
    assert.equal(up.status, 201, `upload ${i} should succeed by reclaiming idle consumed uploads`)
    const { uploadId } = await up.json()
    const send = await fetch(`${view.baseUrl}/v1/bots/b1/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ text: `msg ${i}`, attachments: [{ uploadId }], wait: 5 }),
    })
    assert.equal(send.status, 200)
  }

  releaseHold?.()
  const finishedInFlight = await inFlightSend
  assert.equal(finishedInFlight.status, 200)
  assert.equal((await finishedInFlight.json()).status, 'completed')
})
