import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import slack from '../src/host/im/platforms/slack.js'
import { fakeContext } from './fake-ctx.js'
import { fakeWsServer, rawWsServer } from './fake-ws.js'
import { clearProxyEnv } from './proxy-fixture.js'

clearProxyEnv()

// A fake Slack: the Web API answers from `replies`, apps.connections.open hands
// back the fake Socket Mode URL; envelopes pushed by the test must be ACKed.
async function fakeSlack() {
  const calls = []
  const replies = {}
  const packets = []
  const acks = []
  const http = createServer((req, res) => {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      const method = req.url.slice(1)
      const params = JSON.parse(body || '{}')
      calls.push({ method, params, auth: req.headers.authorization })
      let answer = replies[method]
      if (answer === undefined && method === 'auth.test') answer = { result: { ok: true, user_id: 'U81', user: 'fakebot' } }
      if (answer === undefined && method === 'apps.connections.open') answer = { result: { ok: true, url: wss.url } }
      if (typeof answer === 'function') answer = answer(params)
      if (answer === undefined) answer = { result: { ok: true, ts: '1700.1' } }
      // A `raw` answer plays an edge proxy or an outage: any status, any body,
      // HTML or empty instead of the JSON Slack's API itself would return.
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
    })
  })
  const wss = await fakeWsServer({
    onSocket(ws) {
      ws.on('message', (raw) => {
        const packet = JSON.parse(raw)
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

const env = (fake, runtime = {}) => ({
  fetch: globalThis.fetch,
  WebSocket: globalThis.WebSocket,
  config: { api: fake.api },
  runtime: { get: () => runtime, set: patch => Object.assign(runtime, patch) },
  log: { warn: (...args) => console.error('[im-slack]', ...args) },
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

test('check validates the bot token with auth.test', async () => {
  const fake = await fakeSlack()
  const { account } = await slack.check(FIELDS, env(fake))
  assert.deepEqual(account, { id: 'U81', name: '@fakebot' })
  assert.ok(fake.calls.some(call => call.method === 'auth.test' && call.auth === 'Bearer xoxb-b'))
  await fake.close()
})

test('a message in an im channel is direct, app_mention is group, every envelope is ACKed', async (t) => {
  const fake = await fakeSlack()
  const messages = []
  const handle = slack.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.calls.some(call => call.method === 'apps.connections.open' && call.auth === 'Bearer xapp-a'))
  fake.push(ws, envelope({ type: 'message', channel_type: 'im', channel: 'D1', user: 'U2', text: 'hello', ts: '1.0' }))
  fake.push(ws, envelope({ type: 'app_mention', channel: 'C1', user: 'U3', text: '<@U81> ping', ts: '2.0' }))
  fake.push(ws, envelope({ type: 'message', channel_type: 'channel', channel: 'C1', user: 'U3', text: 'noise', ts: '3.0' }))
  fake.push(ws, envelope({ type: 'message', channel_type: 'im', channel: 'D1', user: 'U2', text: 'bot echo', bot_id: 'B1', ts: '4.0' }))
  await until(() => messages.length === 2)
  assert.equal(messages[0].chat.kind, 'direct')
  assert.equal(messages[1].chat.kind, 'group')
  assert.equal(messages[1].mentioned, true)
  assert.equal(messages[1].text, 'ping')
  await until(() => fake.acks.length === 4)
})

test('stop and card commands pass through direct messages and mentioned group messages alike', async (t) => {
  const fake = await fakeSlack()
  const messages = []
  const handle = slack.connect(FIELDS, env(fake), { onMessage: msg => messages.push(msg), onAction() {}, onStatus() {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  const commands = ['/stop', '!card V3\n1: first  line\nsecond\tline', '/card V3 1,3']
  for (const text of commands) {
    fake.push(ws, envelope({ type: 'message', channel_type: 'im', channel: 'D1', user: 'U2', text }))
    fake.push(ws, envelope({ type: 'app_mention', channel: 'C1', user: 'U2', text: `<@U81> ${text}` }))
  }
  await until(() => messages.length === commands.length * 2)
  assert.deepEqual(messages.map(msg => msg.text), commands.flatMap(text => [text, text]))
  assert.deepEqual(messages.map(msg => msg.mentioned), commands.flatMap(() => [false, true]))
})

test('a block_actions envelope reports the action', async (t) => {
  const fake = await fakeSlack()
  const actions = []
  const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: async action => { actions.push(action) }, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.sockets.length === 1)
  fake.push(ws, {
    envelope_id: 'ev1', type: 'interactive',
    payload: { type: 'block_actions', channel: { id: 'D1' }, user: { id: 'U2', name: 'Fei' }, actions: [{ action_id: 'b0', value: 'q:q1:0' }], message: { ts: '9.9' } },
  })
  await until(() => actions.length === 1)
  assert.equal(actions[0].data, 'q:q1:0')
  assert.equal(actions[0].messageId, '9.9')
})

test('send posts blocks with buttons, edit calls chat.update', async (t) => {
  const fake = await fakeSlack()
  const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  const { messageId } = await handle.send({ key: 'D1', kind: 'direct' }, { text: 'hello', buttons: [{ data: 'q:q1:0', label: 'yes' }, { data: 'q:q1:1', label: 'no' }] })
  const post = fake.calls.find(call => call.method === 'chat.postMessage')
  assert.ok(post, 'chat.postMessage called')
  assert.equal(post.params.channel, 'D1')
  const buttons = post.params.blocks.at(-1).elements
  assert.equal(buttons.length, 2)
  assert.equal(buttons[0].value, 'q:q1:0')
  assert.equal(messageId, '1700.1')
  await handle.edit({ key: 'D1', kind: 'direct' }, '9.9', { text: 'done', buttons: [] })
  const update = fake.calls.find(call => call.method === 'chat.update')
  assert.ok(update, 'chat.update called')
  assert.equal(update.params.ts, '9.9')
})

test('a disconnect frame and a dropped socket both reconnect', async (t) => {
  const fake = await fakeSlack()
  const statuses = []
  const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, { type: 'disconnect', reason: 'link_disabled' })
  await until(() => fake.sockets.length === 2)
  assert.ok(statuses.some(status => status.state === 'ready'))
})

test('bold Markdown reaches Slack as bold, not as italic', async (t) => {
  // Slack writes bold as *text* and italic as _text_. The converter used to turn
  // **bold** into *bold* and then read that same *bold* as an italic phrase, so bold
  // text arrived italicised whenever it started a line or followed a space.
  const fake = await fakeSlack()
  const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  await handle.send({ key: 'D1', kind: 'direct' }, { text: 'this is **important** and *emphatic* here' })
  const post = fake.calls.find(call => call.method === 'chat.postMessage')
  const rendered = post.params.blocks.map(block => block.text?.text ?? '').join('\n')
  assert.equal(rendered, 'this is *important* and _emphatic_ here')
  // A bold run that opens the message is the case the old order got wrong.
  fake.calls.length = 0
  await handle.send({ key: 'D1', kind: 'direct' }, { text: '**Start** of the line' })
  const first = fake.calls.find(call => call.method === 'chat.postMessage')
  assert.equal(first.params.blocks[0].text.text, '*Start* of the line')
})


test('a long message keeps every section block under Slack\'s 3000-character limit', async (t) => {
  // Slack rejects the whole message with invalid_blocks when a section's text runs past
  // 3000 characters, so a single 3500-character reply never reached the channel at all.
  const fake = await fakeSlack()
  const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  const text = Array.from({ length: 70 }, (_, index) => `line ${index} ${'x'.repeat(40)}`).join('\n')
  assert.ok(text.length > 3000 && text.length < 4000, `fixture is ${text.length} characters`)
  await handle.send({ key: 'D1', kind: 'direct' }, { text, buttons: [{ data: 'q:q1:0', label: 'yes' }] })
  const posts = fake.calls.filter(call => call.method === 'chat.postMessage')
  assert.ok(posts.length > 0, 'chat.postMessage called')
  for (const post of posts) {
    const sections = post.params.blocks.filter(block => block.type === 'section')
    for (const section of sections) {
      assert.ok(section.text.text.length <= 3000, `section text is ${section.text.text.length} characters`)
    }
    const joined = sections.map(section => section.text.text).join('\n')
    assert.ok(joined.includes('line 0 '), 'the first line still arrives')
    assert.ok(joined.includes('line 69 '), 'the last line still arrives')
  }
  assert.equal(posts.at(-1).params.blocks.at(-1).type, 'actions')
})

test('an edit rebuilds only the chunk it is updating', async (t) => {
  // `send` spreads a long card over several messages and answers with the last one. An
  // edit that rebuilt the whole card put every earlier section back into that message.
  const fake = await fakeSlack()
  const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  const text = Array.from({ length: 160 }, (_, index) => `line ${index} ${'y'.repeat(40)}`).join('\n')
  assert.ok(text.length > 4000, `fixture is ${text.length} characters`)
  await handle.edit({ key: 'D1', kind: 'direct' }, '1700.1', { text })
  const update = fake.calls.find(call => call.method === 'chat.update')
  assert.ok(update !== undefined, 'chat.update called')
  assert.ok(update.params.text.length <= 4000, `text is ${update.params.text.length} characters`)
  const joined = update.params.blocks.filter(block => block.type === 'section').map(block => block.text.text).join('\n')
  assert.ok(joined.includes('line 159 '), 'the tail of the message is what the edit shows')
  assert.ok(!joined.includes('line 0 '), 'the earlier chunks keep their own messages')
})

test('a fenced block that spans sections is closed and reopened', async (t) => {
  const fake = await fakeSlack()
  const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  const code = Array.from({ length: 200 }, (_, index) => `  return value${index};`).join('\n')
  const text = `before\n\`\`\`js\n${code}\n\`\`\`\nafter`
  assert.ok(text.length > 3000, `fixture is ${text.length} characters`)
  await handle.send({ key: 'D1', kind: 'direct' }, { text })
  const posts = fake.calls.filter(call => call.method === 'chat.postMessage')
  const sections = posts.flatMap(post => post.params.blocks.filter(block => block.type === 'section'))
  assert.ok(sections.length > 1, 'the block spans several sections')
  for (const section of sections) {
    const body = section.text.text
    assert.ok(body.length <= 3000, `section text is ${body.length} characters`)
    const fences = body.split('\n').filter(line => line.trimStart().startsWith('```')).length
    assert.equal(fences % 2, 0, 'every section closes the fence it opens')
  }
  const bodies = sections.map(section => section.text.text)
  assert.ok(bodies[0].startsWith('before'), 'the section before the block keeps its text')
  assert.ok(bodies.slice(1).some(body => body.startsWith('```js')), 'a continued section reopens the fence')
  assert.ok(bodies.at(-1).includes('after'), 'the section after the block keeps its text')
})

test('a cut at the limit does not split an emoji', async (t) => {
  const fake = await fakeSlack()
  const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  // One ASCII character shifts every pair, so the limit itself lands inside an emoji.
  const text = `a${'\u{1F600}'.repeat(1600)}`
  await handle.send({ key: 'D1', kind: 'direct' }, { text })
  const posts = fake.calls.filter(call => call.method === 'chat.postMessage')
  const sections = posts.flatMap(post => post.params.blocks.filter(block => block.type === 'section'))
  for (const section of sections) {
    const body = section.text.text
    assert.ok(body.length <= 3000, `section text is ${body.length} characters`)
    assert.ok(!/[\uD800-\uDBFF]$/.test(body), 'a section must not end on a lone high surrogate')
    assert.ok(!/^[\uDC00-\uDFFF]/.test(body), 'a section must not start on a lone low surrogate')
  }
})

test('an answered card keeps its body when the answer pushes it past the limit', async (t) => {
  // Settling a card edits with the card plus `\n— <answer>`. Cutting that combined text
  // again moves the boundaries: a card that nearly filled the message came back as the
  // answer alone, so the card the user answered disappeared from the chat.
  const fake = await fakeSlack()
  const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  const card = `Which branch?\n${'z'.repeat(3985)}`
  assert.equal(card.length, 3999, 'the card nearly fills the limit')
  await handle.edit({ key: 'D1', kind: 'direct' }, '1700.1', { text: `${card}\n— Yes`, sentLength: card.length })
  const update = fake.calls.find(call => call.method === 'chat.update')
  assert.ok(update !== undefined, 'chat.update called')
  const joined = update.params.blocks.filter(block => block.type === 'section').map(block => block.text.text).join('\n')
  assert.ok(joined.includes('Which branch?'), 'the card keeps its body')
  assert.ok(joined.endsWith('— Yes'), 'the answer still shows')
})

test('a fence that ends before the cut the split settles on is not closed', async (t) => {
  // Moving the cut back to make room for the reopened fence can land before the line that
  // opened it. The markers were read at the first cut, so that section got a closing
  // marker with nothing open and the next one a reopened block that was never entered.
  const fake = await fakeSlack()
  const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  const text = `${'x'.repeat(2989)}\n\`\`\`js\n${'z'.repeat(40)}\n\`\`\`\n` + 'tail\n'.repeat(900)
  assert.ok(text.length > 3000, `fixture is ${text.length} characters`)
  await handle.send({ key: 'D1', kind: 'direct' }, { text })
  const posts = fake.calls.filter(call => call.method === 'chat.postMessage')
  const sections = posts.flatMap(post => post.params.blocks.filter(block => block.type === 'section'))
  for (const section of sections) {
    const body = section.text.text
    assert.ok(body.length <= 3000, `section text is ${body.length} characters`)
    const fences = body.split('\n').filter(line => line.trimStart().startsWith('```')).length
    assert.equal(fences % 2, 0, 'every section leaves the fence the way it found it')
  }
})

test('a fence line longer than a section still splits', async (t) => {
  // Reopening a fence costs a marker line out of the section's budget. A fence whose info
  // string is itself longer than the budget left no room, and prefixing it back grew the
  // pending text on every pass, so `sectionsOf` never finished.
  const fake = await fakeSlack()
  const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  const text = `\`\`\`${'i'.repeat(2500)}\nbody line\n`.repeat(3)
  await handle.send({ key: 'D1', kind: 'direct' }, { text })
  const posts = fake.calls.filter(call => call.method === 'chat.postMessage')
  assert.ok(posts.length > 0, 'the reply still goes out')
  for (const post of posts) {
    for (const section of post.params.blocks.filter(block => block.type === 'section')) {
      assert.ok(section.text.text.length <= 3000, `section text is ${section.text.text.length} characters`)
    }
  }
})

test('an answered card keeps a fenced block, and the answer, out of each other', async (t) => {
  // Trimming the settled card to the 4,000-character message limit before rendering cut
  // the closing fence off a card that nearly filled it. `toMrkdwn` only keeps code verbatim
  // between matched fences, so the code was reformatted as prose (`**FLAGS**` became
  // `*FLAGS*`) and the answer was swallowed into the block that never closed.
  const fake = await fakeSlack()
  const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  const code = '```\nflag = "**FLAGS**"\n```'
  const card = `${'z'.repeat(3997 - code.length - 1)}\n${code}`
  assert.equal(card.length, 3997, 'the card leaves no room for the answer')
  await handle.edit({ key: 'D1', kind: 'direct' }, '1700.1', { text: `${card}\n— yes!!`, sentLength: card.length })
  const update = fake.calls.find(call => call.method === 'chat.update')
  assert.ok(update !== undefined, 'chat.update called')
  assert.ok(update.params.text.length <= 4000, `text is ${update.params.text.length} characters`)
  const sections = update.params.blocks.filter(block => block.type === 'section').map(block => block.text.text)
  for (const body of sections) assert.ok(body.length <= 3000, `section text is ${body.length} characters`)
  const joined = sections.join('\n')
  assert.ok(joined.includes('flag = "**FLAGS**"'), 'the code block keeps its text verbatim')
  assert.ok(joined.endsWith('— yes!!'), 'the answer still shows')
  const answering = sections.filter(body => body.includes('— yes!!'))
  assert.equal(answering.length, 1, 'the answer lands in exactly one section')
  const fences = answering[0].split('\n').filter(line => line.trimStart().startsWith('```')).length
  assert.equal(fences % 2, 0, 'the answer is not inside a fence that never closes')
})

test('a settled card\'s fallback text names the question and the answer', async (t) => {
  // Slack shows the top-level `text` to screen readers and in notifications instead of the
  // blocks. Trimming the combined card plus answer to the 4,000-character field left the
  // answer alone — `— yes!!` — so the fallback named neither the question nor the card it
  // settled. The summary has to keep the head of the card and append the answer.
  const fake = await fakeSlack()
  const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  const card = `Deploy the release branch?\n${'z'.repeat(3970)}`
  assert.equal(card.length, 3997, 'the card leaves no room for the answer')
  await handle.edit({ key: 'D1', kind: 'direct' }, '1700.2', { text: `${card}\n— yes!!`, sentLength: card.length })
  const update = fake.calls.find(call => call.method === 'chat.update')
  assert.ok(update !== undefined, 'chat.update called')
  assert.ok(update.params.text.length <= 4000, `text is ${update.params.text.length} characters`)
  assert.ok(update.params.text.startsWith('Deploy the release branch?'), 'the fallback keeps the question')
  assert.ok(update.params.text.endsWith('— yes!!'), 'the fallback ends with the answer')
})

test('a card sent as two messages keeps the answer in its fallback text', async (t) => {
  // `sentLength` counts the whole card, but an edit only rewrites the last message, so the
  // offset is longer than the chunk it is applied to. Comparing the two made the answer
  // look empty and the top-level `text` came out without it.
  const fake = await fakeSlack()
  const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  // Two messages: 3,990 characters, then 3,996 more. The edit rewrites the second message
  // and appends the answer, which pushes it past the 4,000-character field.
  const card = `${'w'.repeat(3990)}\n${'v'.repeat(3996)}`
  assert.equal(card.length, 7987, `fixture is ${card.length} characters`)
  await handle.send({ key: 'D1', kind: 'direct' }, { text: card, buttons: [{ data: 'q:q1:0', label: 'yes' }] })
  const posts = fake.calls.filter(call => call.method === 'chat.postMessage')
  assert.equal(posts.length, 2, `the card was sent as ${posts.length} messages`)
  const sent = posts.at(-1).params.blocks.filter(block => block.type === 'section').map(block => block.text.text).join('')
  assert.ok(sent.length > 3990, `the last message is ${sent.length} characters`)
  await handle.edit({ key: 'D1', kind: 'direct' }, '1700.3', { text: `${card}\n— yes!!`, sentLength: card.length })
  const update = fake.calls.find(call => call.method === 'chat.update')
  assert.ok(update !== undefined, 'chat.update called')
  assert.ok(update.params.text.length <= 4000, `text is ${update.params.text.length} characters`)
  assert.ok(update.params.text.startsWith('v'.repeat(40)), 'the fallback keeps the head of the message it rewrites')
  assert.ok(update.params.text.endsWith('— yes!!'), 'the fallback ends with the answer')
})

test('blank edges the split strips do not shift the answer in the fallback text', async (t) => {
  // `chunkMarkdown` drops the blank first lines, so the chunk is shorter than the card and
  // an offset measured on the card lands inside the answer. That cut `— yes!!` down to its
  // last few characters in the field screen readers read.
  const fake = await fakeSlack()
  const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  const opening = '\n\n\n\nDeploy the release branch?\n'
  const card = `${opening}${'z'.repeat(3999 - opening.length)}`
  assert.equal(card.length, 3999, `fixture is ${card.length} characters`)
  await handle.edit({ key: 'D1', kind: 'direct' }, '1700.4', { text: `${card}\n— yes!!`, sentLength: card.length })
  const update = fake.calls.find(call => call.method === 'chat.update')
  assert.ok(update !== undefined, 'chat.update called')
  assert.ok(update.params.text.length <= 4000, `text is ${update.params.text.length} characters`)
  assert.ok(update.params.text.startsWith('Deploy the release branch?'), 'the fallback keeps the question')
  assert.ok(update.params.text.endsWith('— yes!!'), 'the fallback ends with the answer')
})

test('a one-line fenced snippet does not turn the text after it into code', async (t) => {
  // A backtick fence's info string may not contain a backtick, so ```npm test``` is
  // literal text, not an opening marker. Counting it as one made the split close the
  // section with a fence line of its own, and Slack rendered the rest of it as code.
  const fake = await fakeSlack()
  const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  const text = `Deploy notes\n\`\`\`npm test\`\`\`\n${'p'.repeat(3100)}`
  await handle.send({ key: 'D1', kind: 'direct' }, { text })
  const posts = fake.calls.filter(call => call.method === 'chat.postMessage')
  const sections = posts.flatMap(post => post.params.blocks.filter(block => block.type === 'section'))
  assert.ok(sections.length > 1, 'the answer spans several sections')
  for (const section of sections) {
    const body = section.text.text
    assert.ok(body.length <= 3000, `section text is ${body.length} characters`)
    assert.ok(!body.split('\n').some(line => line.trim() === '```'), 'no section carries a fence line the text never opened')
  }
})

// -------------------------------------------------------- transient failures
// An outage at Slack or an edge proxy used to kill the connection for good:
// `apps.connections.open` failures were read from the error string alone, so a
// bare `HTTP 502` was marked permanent, no reconnect was ever scheduled, and the
// send queue dropped its retries the same way. These tests pin the contract:
// transient HTTP statuses and Slack's transient error codes retry and recover,
// while genuine verdicts like invalid_auth stay permanent.

// apps.connections.open answers `failure` once, then hands out the socket URL.
const flakyOpen = (fake, failure) => {
  let opened = 0
  fake.replies['apps.connections.open'] = () => {
    opened += 1
    if (opened === 1) return failure
    return { result: { ok: true, url: fake.wsUrl } }
  }
  return () => opened
}

test('a 502 HTML page from apps.connections.open is retried and the socket recovers', async (t) => {
  const fake = await fakeSlack()
  const opened = flakyOpen(fake, { status: 502, raw: '<html><body>Bad Gateway</body></html>' })
  const statuses = []
  const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  assert.ok(ws !== undefined, 'the socket connects after the transient 502')
  await until(() => opened() >= 2)
  assert.ok(opened() >= 2, 'apps.connections.open was retried')
  await until(() => statuses.some(status => status.state === 'ready'))
  assert.ok(statuses.some(status => status.state === 'error'), 'the outage was reported while it lasted')
})

test('a 429 with Retry-After from apps.connections.open is retried and recovers', async (t) => {
  const fake = await fakeSlack()
  const opened = flakyOpen(fake, { status: 429, raw: '{"ok":false,"error":"ratelimited"}', headers: { 'retry-after': '1', 'content-type': 'application/json' } })
  const statuses = []
  const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  assert.ok(ws !== undefined, 'the socket connects after the rate limit')
  assert.ok(opened() >= 2, 'apps.connections.open was retried')
  await until(() => statuses.some(status => status.state === 'ready'))
})

test('transient Slack error codes from apps.connections.open are retried and recover', async () => {
  for (const code of ['ratelimited', 'service_unavailable', 'request_timeout', 'fatal_error', 'internal_error']) {
    const fake = await fakeSlack()
    const opened = flakyOpen(fake, { error: code })
    const statuses = []
    const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
    try {
      const ws = await until(() => fake.sockets[0])
      assert.ok(ws !== undefined, `the socket connects after ${code}`)
      assert.ok(opened() >= 2, `apps.connections.open was retried after ${code}`)
      await until(() => statuses.some(status => status.state === 'ready'))
    } finally {
      handle.stop()
      await fake.close()
    }
  }
})

test('invalid_auth from apps.connections.open stays permanent and never reconnects', async (t) => {
  const fake = await fakeSlack()
  let opened = 0
  fake.replies['apps.connections.open'] = () => { opened += 1; return { error: 'invalid_auth' } }
  const statuses = []
  const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => statuses.some(status => status.state === 'error'))
  // A wrongly retryable verdict would fire the first backoff after 250 ms.
  await new Promise(done => setTimeout(done, 600))
  assert.equal(opened, 1, 'apps.connections.open is not retried for a permanent failure')
  assert.equal(fake.sockets.length, 0, 'no socket is opened')
})

test('a WebSocket constructor that throws once is retried like any transient failure', async (t) => {
  const fake = await fakeSlack()
  let constructions = 0
  class FlakySocket extends globalThis.WebSocket {
    constructor(url) {
      constructions += 1
      if (constructions === 1) throw new Error('fixture: constructor refused')
      super(url)
    }
  }
  const environment = { ...env(fake), WebSocket: FlakySocket }
  const statuses = []
  const handle = slack.connect(FIELDS, environment, { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  assert.ok(ws !== undefined, 'the socket connects once the constructor stops throwing')
  assert.ok(constructions >= 2, 'the constructor was retried')
  assert.ok(statuses.some(status => status.state === 'error' && /could not open a socket/.test(status.error ?? '')), 'the throw was reported')
  await until(() => statuses.some(status => status.state === 'ready'))
})

// Runs `act` against one faked API failure and hands back the error it throws.
const captureFailure = async (fake, method, answer, act) => {
  fake.replies[method] = answer
  try {
    await act()
    return undefined
  } catch (error) {
    return error
  } finally {
    delete fake.replies[method]
  }
}

test('transient send and edit failures are retryable, genuine ones stay permanent', async (t) => {
  const fake = await fakeSlack()
  const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  const send = () => handle.send({ key: 'D1', kind: 'direct' }, { text: 'hello' })
  const edit = () => handle.edit({ key: 'D1', kind: 'direct' }, '9.9', { text: 'done' })
  const acts = [['chat.postMessage', send], ['chat.update', edit]]
  for (const [label, answer] of [
    ['a 502 HTML page', { status: 502, raw: '<html><body>Bad Gateway</body></html>' }],
    ['a 503 empty body', { status: 503, raw: '' }],
    ['a 408 timeout', { status: 408, raw: '' }],
    ['a ratelimited error', { error: 'ratelimited' }],
    ['a service_unavailable error', { error: 'service_unavailable' }],
    ['a request_timeout error', { error: 'request_timeout' }],
    ['an internal_error', { error: 'internal_error' }],
  ]) {
    for (const [method, act] of acts) {
      const error = await captureFailure(fake, method, answer, act)
      assert.ok(error instanceof Error, `${label} on ${method} throws`)
      assert.equal(error.permanent, false, `${label} on ${method} is retryable`)
      if (answer.status === 408) {
        // failClass in im/index.js reads any 4xx status except 429 as permanent
        // on its own, so a retryable 408 must not carry one.
        assert.equal(error.status, undefined, 'a retryable 408 carries no status failClass would read as permanent')
      } else if (typeof answer.status === 'number') {
        assert.equal(error.status, answer.status, `${label} on ${method} keeps its status`)
      }
    }
  }
  for (const [label, answer] of [
    ['channel_not_found', { error: 'channel_not_found' }],
    ['invalid_auth', { error: 'invalid_auth' }],
    ['not_in_channel', { error: 'not_in_channel' }],
    ['an HTTP 404', { status: 404, raw: 'not found' }],
  ]) {
    for (const [method, act] of acts) {
      const error = await captureFailure(fake, method, answer, act)
      assert.ok(error instanceof Error, `${label} on ${method} throws`)
      assert.equal(error.permanent, true, `${label} on ${method} is permanent`)
    }
  }
})

test('a 429 keeps its Retry-After hint and stays retryable', async (t) => {
  const fake = await fakeSlack()
  const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  const error = await captureFailure(fake, 'chat.postMessage',
    { status: 429, raw: '{"ok":false,"error":"ratelimited"}', headers: { 'retry-after': '2', 'content-type': 'application/json' } },
    () => handle.send({ key: 'D1', kind: 'direct' }, { text: 'hello' }))
  assert.ok(error instanceof Error, 'the send throws')
  assert.equal(error.permanent, false, 'a 429 is retryable')
  assert.equal(error.retryAfter, 2, 'the Retry-After hint survives in seconds')
  assert.equal(error.status, 429, 'the status is kept')
})

test('a rate limit without a Retry-After header is still retryable', async (t) => {
  const fake = await fakeSlack()
  const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  const error = await captureFailure(fake, 'chat.update',
    { status: 429, raw: '' },
    () => handle.edit({ key: 'D1', kind: 'direct' }, '9.9', { text: 'done' }))
  assert.ok(error instanceof Error, 'the edit throws')
  assert.equal(error.permanent, false, 'a bare 429 is retryable')
  assert.equal(error.retryAfter, undefined, 'no hint without the header')
})

// -------------------------------------------------------- stalled error bodies
// A response that carries any HTTP status at all is a definite answer: Slack
// refused the request and nothing was delivered. When the error body itself
// stalls (or the stream resets) and the read aborts or times out, the verdict
// must be rebuilt from the status and headers — permanent 4xx stays permanent,
// 429 keeps its Retry-After, 503/408 stay retryable — instead of surfacing as
// a bare transport error that retries a 401 forever, or worse, being wrapped
// as `unknown` so the send queue drops an image reply Slack never accepted.

// A fake Slack whose paths answer from `respond`: `{ stall: status, headers }`
// flushes headers (and a partial body) but never finishes; `{ reset: status }`
// destroys the socket mid-body; anything else is the usual JSON body. Connects
// and uploads are answered normally so sends reach the endpoint under test.
async function stalledSlack(respond) {
  const wss = await fakeWsServer({ onSocket(ws) { ws.send(JSON.stringify({ type: 'hello' })) } })
  const http = createServer((req, res) => {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      const method = req.url?.slice(1) ?? ''
      const instruction = respond(method)
      if (instruction?.stall !== undefined) {
        res.writeHead(instruction.stall, { 'content-type': 'application/json', ...instruction.headers })
        res.write('{"ok":false,')
        res.flushHeaders()
        return
      }
      if (instruction?.reset !== undefined) {
        res.writeHead(instruction.reset, { 'content-type': 'application/json', ...instruction.headers })
        res.write('{"ok":false,')
        res.flushHeaders()
        setImmediate(() => { try { res.socket.destroy() } catch { /* down */ } })
        return
      }
      const fallback = method === 'auth.test'
        ? { ok: true, user_id: 'U81', user: 'fakebot' }
        : method === 'apps.connections.open'
          ? { ok: true, url: wss.url }
          : { ok: true, ts: '1700.1' }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(instruction?.body ?? fallback))
    })
  })
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve))
  return {
    api: `http://127.0.0.1:${http.address().port}`,
    wsUrl: wss.url,
    sockets: wss.sockets,
    close: () => { wss.close(); http.closeAllConnections?.(); http.close() },
  }
}

const TIMEOUT_ENV = (fake) => ({
  fetch: globalThis.fetch,
  WebSocket: globalThis.WebSocket,
  config: { api: fake.api, fetchTimeoutMs: 250 },
  log: { warn() {} },
})
const NOOP_HANDLERS = { onMessage() {}, onAction() {}, onStatus() {} }

// Connects an adapter over the stalled fixture, runs `act`, and stops it.
const captureStalled = async (t, fake, act) => {
  const handle = slack.connect({ appToken: 'xapp-1', botToken: 'xoxb-1' }, TIMEOUT_ENV(fake), NOOP_HANDLERS)
  t.after(() => handle.stop())
  try {
    await act(handle)
    return undefined
  } catch (error) {
    return error
  }
}

test('a non-2xx error page whose body stalls keeps its status and verdict instead of degrading to a bare transport error', async (t) => {
  for (const [label, instruction, check] of [
    ['a stalled 429 keeps its Retry-After and stays retryable', { stall: 429, headers: { 'retry-after': '3' } }, (error) => {
      assert.equal(error.permanent, false, 'a 429 is retryable')
      assert.equal(error.unknown, undefined, 'a definite refusal is never unknown')
      assert.equal(error.status, 429, 'the status survives the stalled error body')
      assert.equal(error.retryAfter, 3, 'the Retry-After hint survives the stalled error body')
      assert.equal(error.cause?.name, 'TimeoutError', 'the transport error is kept as the cause')
    }],
    ['a stalled 503 stays retryable with its status', { stall: 503 }, (error) => {
      assert.equal(error.permanent, false, 'a 503 is retryable')
      assert.equal(error.unknown, undefined, 'a definite refusal is never unknown')
      assert.equal(error.status, 503, 'the status survives the stalled error body')
    }],
    ['a stalled 403 is permanent instead of retrying forever', { stall: 403 }, (error) => {
      assert.equal(error.permanent, true, 'a definite 403 refusal is permanent even when its body never finishes')
      assert.equal(error.unknown, undefined, 'a definite refusal is never unknown')
      assert.equal(error.status, 403, 'the status survives the stalled error body')
    }],
    ['a reset 401 stream is permanent instead of retrying forever', { reset: 401 }, (error) => {
      assert.equal(error.permanent, true, 'a definite 401 refusal is permanent even when its body resets')
      assert.equal(error.status, 401, 'the status survives the reset error body')
    }],
  ]) {
    for (const [method, act] of [
      ['chat.postMessage', handle => handle.send({ key: 'D1', kind: 'direct' }, { text: 'hello' })],
      ['chat.update', handle => handle.edit({ key: 'D1', kind: 'direct' }, '9.9', { text: 'done' })],
    ]) {
      const fake = await stalledSlack(() => instruction)
      t.after(() => fake.close())
      const error = await captureStalled(t, fake, act)
      assert.ok(error instanceof Error, `${label} on ${method} throws`)
      check(error)
    }
  }
})

test('a non-2xx stalled body on files.completeUploadExternal keeps its verdict instead of dropping the image as unknown', async (t) => {
  const img = { data: Buffer.from([0x89, 0x50, 0x4e, 0x47]), mediaType: 'image/png', name: 'a.png' }
  for (const [label, instruction, check] of [
    ['a stalled 503 stays retryable and never unknown', { stall: 503 }, (error) => {
      assert.equal(error.permanent, false, 'a 503 is retryable')
      assert.equal(error.unknown, undefined, 'a refused image must not be dropped as unknown')
      assert.equal(error.status, 503, 'the status survives the stalled error body')
    }],
    ['a stalled 429 keeps its Retry-After', { stall: 429, headers: { 'retry-after': '2' } }, (error) => {
      assert.equal(error.permanent, false, 'a 429 is retryable')
      assert.equal(error.unknown, undefined, 'a refused image must not be dropped as unknown')
      assert.equal(error.retryAfter, 2, 'the Retry-After hint survives the stalled error body')
    }],
    ['a stalled 400 is permanent instead of retrying a refused image', { stall: 400 }, (error) => {
      assert.equal(error.permanent, true, 'a definite 400 refusal is permanent even when its body never finishes')
      assert.equal(error.unknown, undefined, 'a refused image must not be dropped as unknown')
      assert.equal(error.status, 400, 'the status survives the stalled error body')
    }],
  ]) {
    const fake = await stalledSlack((method) => {
      if (method === 'files.getUploadURLExternal') return { body: { ok: true, file_id: 'F1', upload_url: `${fake.api}/upload` } }
      if (method === 'upload') return { body: { ok: true } }
      if (method === 'files.completeUploadExternal') return instruction
      return undefined
    })
    t.after(() => fake.close())
    // The fixture needs its own api URL before respond() can use it, so the
    // closure above reads `fake` lazily — the connect below happens after.
    const error = await captureStalled(t, fake, handle => handle.sendImage({ key: 'C1', kind: 'group' }, img))
    assert.ok(error instanceof Error, `${label} throws`)
    check(error)
  }
})

test('a stalled permanent refusal on files.completeUploadExternal keeps its verdict even when stop() races the error body', async (t) => {
  const fake = await stalledSlack((method) => {
    if (method === 'files.getUploadURLExternal') return { body: { ok: true, file_id: 'F1', upload_url: `${fake.api}/upload` } }
    if (method === 'upload') return { body: { ok: true } }
    if (method === 'files.completeUploadExternal') return { stall: 400 }
    return undefined
  })
  t.after(() => fake.close())
  let completeHeadArrived
  const completeHead = new Promise(resolve => { completeHeadArrived = resolve })
  const observingFetch = async (url, init) => {
    const response = await globalThis.fetch(url, init)
    if (String(url).endsWith('/files.completeUploadExternal')) completeHeadArrived()
    return response
  }
  const handle = slack.connect(
    { appToken: 'xapp-1', botToken: 'xoxb-1' },
    { ...TIMEOUT_ENV(fake), fetch: observingFetch },
    NOOP_HANDLERS,
  )
  t.after(() => handle.stop())
  const img = { data: Buffer.from([0x89, 0x50, 0x4e, 0x47]), mediaType: 'image/png', name: 'a.png' }
  const sending = handle.sendImage({ key: 'C1', kind: 'group' }, img)
  await completeHead
  handle.stop()
  // There is no point handing the restarted connection an image Slack already
  // refused: the permanent verdict survives the race with stop().
  await assert.rejects(sending, error => error?.permanent === true && error?.status === 400 && error?.unknown !== true && error?.stopped !== true)
})

test('stop() during a stalled transient non-2xx error body on files.completeUploadExternal stays a retryable interruption', async (t) => {
  const fake = await stalledSlack((method) => {
    if (method === 'files.getUploadURLExternal') return { body: { ok: true, file_id: 'F1', upload_url: `${fake.api}/upload` } }
    if (method === 'upload') return { body: { ok: true } }
    if (method === 'files.completeUploadExternal') return { stall: 503 }
    return undefined
  })
  t.after(() => fake.close())
  let completeHeadArrived
  const completeHead = new Promise(resolve => { completeHeadArrived = resolve })
  const observingFetch = async (url, init) => {
    const response = await globalThis.fetch(url, init)
    if (String(url).endsWith('/files.completeUploadExternal')) completeHeadArrived()
    return response
  }
  const handle = slack.connect(
    { appToken: 'xapp-1', botToken: 'xoxb-1' },
    { ...TIMEOUT_ENV(fake), fetch: observingFetch },
    NOOP_HANDLERS,
  )
  t.after(() => handle.stop())
  const img = { data: Buffer.from([0x89, 0x50, 0x4e, 0x47]), mediaType: 'image/png', name: 'a.png' }
  const sending = handle.sendImage({ key: 'C1', kind: 'group' }, img)
  await completeHead
  handle.stop()
  // A transient 503 interrupted by stop() stays retryable WITHOUT stopped/unknown:
  // the restarted connection preserves the image reply instead of dropping it.
  await assert.rejects(sending, error => /stopped before delivery/i.test(error?.message ?? '') && error?.stopped !== true && error?.permanent !== true && error?.unknown !== true)
})

test('a stalled 401 on files.getUploadURLExternal is permanent instead of retrying forever', async (t) => {
  const fake = await stalledSlack((method) => {
    if (method === 'files.getUploadURLExternal') return { stall: 401 }
    return undefined
  })
  t.after(() => fake.close())
  const img = { data: Buffer.from([0x89, 0x50, 0x4e, 0x47]), mediaType: 'image/png', name: 'a.png' }
  const error = await captureStalled(t, fake, handle => handle.sendImage({ key: 'C1', kind: 'group' }, img))
  assert.ok(error instanceof Error, 'the image send throws')
  assert.equal(error.permanent, true, 'a definite 401 refusal is permanent even when its body never finishes')
  assert.equal(error.status, 401, 'the status survives the stalled error body')
  assert.equal(error.unknown, undefined, 'a definite refusal is never unknown')
})

test('a stalled 403 error page on apps.connections.open is permanent and never reconnects', async (t) => {
  let opened = 0
  const fake = await stalledSlack((method) => {
    if (method === 'apps.connections.open') {
      opened += 1
      return { stall: 403 }
    }
    return undefined
  })
  t.after(() => fake.close())
  const statuses = []
  const handle = slack.connect({ appToken: 'xapp-1', botToken: 'xoxb-1' }, TIMEOUT_ENV(fake), { onMessage() {}, onAction() {}, onStatus: status => statuses.push(status) })
  t.after(() => handle.stop())
  await until(() => statuses.some(status => status.state === 'error'))
  // A bare transport error carried no verdict and reconnected forever; the
  // definite 403 is permanent even though its error page never finished, so
  // apps.connections.open is never retried and no socket is opened.
  await new Promise(done => setTimeout(done, 900))
  assert.equal(opened, 1, 'apps.connections.open is not retried for a permanent failure')
  assert.equal(fake.sockets.length, 0, 'no socket is opened')
})

test('a stalled 429 error page on apps.connections.open still recovers through its retry', async (t) => {
  let opened = 0
  const fake = await stalledSlack((method) => {
    if (method === 'apps.connections.open') {
      opened += 1
      if (opened === 1) return { stall: 429, headers: { 'retry-after': '1' } }
    }
    return undefined
  })
  t.after(() => fake.close())
  const statuses = []
  const handle = slack.connect({ appToken: 'xapp-1', botToken: 'xoxb-1' }, TIMEOUT_ENV(fake), { onMessage() {}, onAction() {}, onStatus: status => statuses.push(status) })
  t.after(() => handle.stop())
  const ws = await until(() => fake.sockets[0])
  assert.ok(ws !== undefined, 'the socket connects once the rate limit lifts')
  assert.ok(opened >= 2, 'apps.connections.open was retried')
  await until(() => statuses.some(status => status.state === 'ready'))
})

test('a non-2xx answer carrying a success body is a refusal, never a phantom delivery', async (t) => {
  // An edge proxy can replay a cached success page with a failing status. The
  // HTTP status is part of the verdict, so neither chat.postMessage nor
  // files.completeUploadExternal may treat it as delivered.
  for (const [method, answer] of [
    ['chat.postMessage', { raw: '{"ok":true,"ts":"1700.9"}', status: 500, headers: { 'content-type': 'application/json' } }],
    ['chat.update', { raw: '{"ok":true}', status: 502, headers: { 'content-type': 'application/json' } }],
  ]) {
    const fake = await fakeSlack()
    t.after(() => fake.close())
    const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
    t.after(() => handle.stop())
    await until(() => fake.sockets[0])
    fake.replies[method] = answer
    const act = method === 'chat.postMessage'
      ? () => handle.send({ key: 'D1', kind: 'direct' }, { text: 'hello' })
      : () => handle.edit({ key: 'D1', kind: 'direct' }, '9.9', { text: 'done' })
    await assert.rejects(act, error => error?.permanent === false && error?.status === answer.status)
    delete fake.replies[method]
  }
})

test('Retry-After as an HTTP-date converts to seconds, while zero, past, and garbage stay no hint', async (t) => {
  const fake = await fakeSlack()
  const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  const send = () => handle.send({ key: 'D1', kind: 'direct' }, { text: 'hello' })
  const rateLimited = headers => ({ status: 429, raw: '{"ok":false,"error":"ratelimited"}', headers: { 'retry-after': '1', ...headers, 'content-type': 'application/json' } })

  const dated = await captureFailure(fake, 'chat.postMessage',
    rateLimited({ 'retry-after': new Date(Date.now() + 10_000).toUTCString() }), send)
  assert.equal(dated.permanent, false, 'a 429 stays retryable')
  assert.ok(dated.retryAfter >= 7 && dated.retryAfter <= 11, `an HTTP-date ten seconds out converts to about ten seconds, got ${dated.retryAfter}`)

  const past = await captureFailure(fake, 'chat.postMessage',
    rateLimited({ 'retry-after': new Date(Date.now() - 10_000).toUTCString() }), send)
  assert.equal(past.retryAfter, undefined, 'a past HTTP-date is no hint')

  const zero = await captureFailure(fake, 'chat.postMessage', rateLimited({ 'retry-after': '0' }), send)
  assert.equal(zero.retryAfter, undefined, 'zero seconds is no hint')

  const garbage = await captureFailure(fake, 'chat.postMessage', rateLimited({ 'retry-after': 'soon' }), send)
  assert.equal(garbage.retryAfter, undefined, 'an unreadable value is no hint')
})

test('stop() aborts an in-flight chat.postMessage (headers or stalled body) and never reports success', async (t) => {
  const stalledSockets = new Set()
  let postEntered
  let postHeadersFlushed = new Promise(resolve => { postEntered = resolve })
  const server = createServer((req, res) => {
    const method = req.url?.slice(1) ?? ''
    if (method === 'auth.test') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, user_id: 'U81', user: 'fakebot' }))
      return
    }
    if (method === 'apps.connections.open') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, url: wss.url }))
      return
    }
    if (method === 'chat.postMessage') {
      stalledSockets.add(res.socket)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.flushHeaders()
      postEntered()
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
  })
  const wss = await fakeWsServer({
    onSocket(ws) { ws.send(JSON.stringify({ type: 'hello' })) },
  })
  t.after(() => {
    for (const sock of stalledSockets) { try { sock.destroy() } catch { /* down */ } }
    wss.close()
    server.closeAllConnections?.()
    server.close()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const api = `http://127.0.0.1:${server.address().port}`
  const handle = slack.connect(FIELDS, {
    fetch: globalThis.fetch,
    WebSocket: globalThis.WebSocket,
    config: { api },
    runtime: { get: () => ({}), set: () => {} },
    log: { warn() {} },
  }, { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => handle.stop())
  await until(() => wss.sockets[0])

  const sending = handle.send({ key: 'D1', kind: 'direct' }, { text: 'abort me' })
  await postHeadersFlushed
  const stoppedAt = Date.now()
  handle.stop()
  await assert.rejects(
    sending,
    error => /stopped before delivery/i.test(error?.message ?? '') && error?.stopped !== true && error?.permanent !== true && error?.unknown !== true,
  )
  assert.ok(Date.now() - stoppedAt < 1_000, 'stop() aborted the stalled chat.postMessage immediately')

  // A send invoked after stop() rejects immediately with stopped=true without touching the wire.
  await assert.rejects(() => handle.send({ key: 'D1', kind: 'direct' }, { text: 'after stop' }), error => error?.stopped === true)
})

test('saving settings (im-update) while Slack send stalls on a 503 body preserves the reply for the new connection', async (t) => {
  const stalledSockets = new Set()
  const delivered = []
  let markStalled503
  const stalled503Started = new Promise(resolve => { markStalled503 = resolve })
  const wss = await fakeWsServer({
    onSocket(ws) {
      ws.send(JSON.stringify({ type: 'hello' }))
    },
  })
  const http = createServer((req, res) => {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      const method = req.url?.slice(1) ?? ''
      if (method === 'auth.test') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, user_id: 'U81', user: 'fakebot' }))
        return
      }
      if (method === 'apps.connections.open') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, url: wss.url }))
        return
      }
      if (method === 'chat.postMessage') {
        if (req.headers.authorization === 'Bearer xoxb-1') {
          stalledSockets.add(res.socket)
          res.writeHead(503, { 'content-type': 'application/json' })
          res.write('{"ok":false,')
          res.flushHeaders()
          markStalled503()
          return
        }
        const params = JSON.parse(body || '{}')
        delivered.push({ auth: req.headers.authorization, text: params.text, channel: params.channel })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, ts: `1700.${delivered.length}` }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    })
  })
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve))
  const api = `http://127.0.0.1:${http.address().port}`
  const home = mkdtempSync(join(tmpdir(), 'dsb-im-slack-handoff-'))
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
  const rt = createRuntime(ctx, { home, im: { slack: { api } } })
  t.after(async () => {
    for (const sock of stalledSockets) { try { sock.destroy() } catch { /* down */ } }
    await ctx.dispose()
    wss.close()
    http.closeAllConnections?.()
    http.close()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  const conn = await rt.imEndpoint('im-add', { platform: 'slack', botId: 'a', fields: { appToken: 'xapp-1', botToken: 'xoxb-1' } })
  rt.state.im.connections[conn.id].paired.push({ id: 'U1', name: 'U1', at: 1 })
  await rt.save()
  const ws1 = await until(() => wss.sockets[0])
  await until(() => rt.imStatusView()[conn.id]?.state === 'ready')

  // Inbound DM claims channel D1 on bot a.
  ws1.send(JSON.stringify(envelope({ type: 'message', channel_type: 'im', channel: 'D1', user: 'U1', text: 'hi', ts: '1700.0' })))
  await until(() => prompts.length === 1)
  const reqId1 = prompts[0].requestId
  const emitEvent = (sessionId, type, data) => {
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id: sessionId }, { type, data, time: Date.now() })
    }
  }
  emitEvent('a', 'turn/start', { turn: 1 })
  emitEvent('a', 'user/message', { source: { kind: 'user', rpcId: reqId1 }, content: [{ type: 'text', text: 'hi' }] })
  emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'preserve me across settings save' }] } })
  emitEvent('a', 'turn/end', { turn: 1 })

  // Old Slack connection receives 503 headers and stalls reading the body.
  await stalled503Started

  // Saving settings via im-update triggers stop() on the old connection and
  // connects the replacement with the updated bot token.
  const handoffStarted = Date.now()
  await rt.imEndpoint('im-update', { id: conn.id, fields: { botToken: 'xoxb-2' } })
  await until(() => wss.sockets[1])
  await rt.imWhenIdle()

  // The interrupted 503 send must be preserved (error state awaiting retry),
  // NEVER dropped as `stopped: true`.
  assert.equal(rt.imStatusView()[conn.id]?.state, 'error', 'undelivered 503 reply is retained instead of dropped')
  assert.equal(delivered.length, 0)

  // Retrying delivers the preserved reply cleanly through the new Slack connection.
  await rt.imEndpoint('im-retry', { id: conn.id })
  await until(() => delivered.some(item => item.text === 'preserve me across settings save') && rt.imStatusView()[conn.id]?.state === 'ready')
  assert.equal(delivered.length, 1)
  assert.equal(delivered[0].auth, 'Bearer xoxb-2', 'preserved reply delivered by the restarted Slack connection')
  assert.ok(Date.now() - handoffStarted < 3_000, 'settings-save handoff completed promptly without waiting on the old 503 body')
})

test('stop() during a stalled HTTP 200 body on chat.postMessage or files.completeUploadExternal marks unknown to prevent duplicates', async (t) => {
  const stalled = []
  let post200Started
  const post200Ready = new Promise(resolve => { post200Started = resolve })
  let img200Started
  const img200Ready = new Promise(resolve => { img200Started = resolve })
  const server = createServer((req, res) => {
    if (req.url === '/chat.postMessage') {
      stalled.push(res.socket)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.write('{"ok":')
      res.flushHeaders()
      post200Started()
      return
    }
    if (req.url === '/files.getUploadURLExternal') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, file_id: 'F-DUP', upload_url: `http://127.0.0.1:${server.address().port}/upload` }))
      return
    }
    if (req.url === '/upload') {
      res.writeHead(200)
      res.end('ok')
      return
    }
    if (req.url === '/files.completeUploadExternal') {
      stalled.push(res.socket)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.write('{"ok":')
      res.flushHeaders()
      img200Started()
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
  })
  t.after(() => {
    for (const sock of stalled) { try { sock.destroy() } catch { /* down */ } }
    server.closeAllConnections?.()
    server.close()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const api = `http://127.0.0.1:${server.address().port}`

  let post200HeadArrived
  const post200Head = new Promise(resolve => { post200HeadArrived = resolve })
  let img200HeadArrived
  const img200Head = new Promise(resolve => { img200HeadArrived = resolve })
  const observingFetch = async (url, init) => {
    const res = await globalThis.fetch(url, init)
    if (String(url).endsWith('/chat.postMessage')) post200HeadArrived()
    if (String(url).endsWith('/files.completeUploadExternal')) img200HeadArrived()
    return res
  }

  const h1 = slack.connect(
    { appToken: 'xapp-1', botToken: 'xoxb-1' },
    { fetch: observingFetch, WebSocket: globalThis.WebSocket, config: { api, fetchTimeoutMs: 5_000 }, log: { warn() {} } },
    { onStatus() {}, onMessage() {}, onAction() {} },
  )
  t.after(() => h1.stop())
  const textPromise = h1.send({ key: 'D1', kind: 'direct' }, { text: 'no duplicate text' })
  await Promise.all([post200Ready, post200Head])
  h1.stop()
  await assert.rejects(textPromise, error => error?.unknown === true && error?.stopped !== true)

  const h2 = slack.connect(
    { appToken: 'xapp-1', botToken: 'xoxb-1' },
    { fetch: observingFetch, WebSocket: globalThis.WebSocket, config: { api, fetchTimeoutMs: 5_000 }, log: { warn() {} } },
    { onStatus() {}, onMessage() {}, onAction() {} },
  )
  t.after(() => h2.stop())
  const imgPromise = h2.sendImage({ key: 'D1', kind: 'direct' }, { data: Buffer.from([0x89, 0x50, 0x4e, 0x47]), name: 'a.png', mediaType: 'image/png' })
  await Promise.all([img200Ready, img200Head])
  h2.stop()
  await assert.rejects(imgPromise, error => error?.unknown === true && error?.stopped !== true)
})

// A disconnect frame asks the client to close and reconnect. When the server
// then blackholes the close handshake — no answering close frame, ever — a
// bare close() would sit in CLOSING until the 30s ws close timeout with the
// status still saying ready. closeOrTerminate bounds the wait: the transport
// is terminated after the grace window, the close event fires, and the
// reconnect lands in seconds.
test('a disconnect frame over a blackholed close handshake reconnects in seconds, not after the 30s close timeout', async (t) => {
  const raw = await rawWsServer({
    script(conn) {
      conn.send(JSON.stringify({ type: 'hello' }))
      conn.onFrame = () => {}
      if (conn.index === 0) {
        // Let the client settle, then ask for the reconnect and blackhole:
        // the close frame answering the disconnect is read but never answered.
        setTimeout(() => {
          if (conn.tcp.destroyed) return
          conn.send(JSON.stringify({ type: 'disconnect', reason: 'refresh' }))
          conn.onFrame = () => {}
        }, 60)
      }
    },
  })
  t.after(() => raw.close())
  const fake = await fakeSlack()
  t.after(() => fake.close())
  fake.replies['apps.connections.open'] = { result: { ok: true, url: raw.url } }
  const statuses = []
  const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => handle.stop())

  assert.equal(await until(() => statuses.some(status => status.state === 'ready'), 120), true, 'the session is ready before the disconnect')
  const first = await until(() => raw.connections[0])
  assert.equal(await until(() => first.closeReceived, 120), true, 'the disconnect is answered with a close frame')
  const second = await until(() => raw.connections[1], 120)
  assert.ok(second, 'the bounded terminate() delivers the close event and the reconnect lands in seconds')
  assert.equal(await until(() => statuses.filter(status => status.state === 'ready').length >= 2, 120), true, 'the replacement socket reaches ready')
})
