import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createBrowserChannel, pageText, partEnd, safeOpenBrowserUrl } from '../src/host/browser.js'

const ids = items => items.map(item => item.id)

test('a read with no window that shows the Bot answers at once', async () => {
  const channel = createBrowserChannel()
  assert.deepEqual(await channel.read('bot-a'), { absent: true })
  const other = channel.wait('window-1', { 'bot-b': {} })
  // The window is connected but shows another Bot's page: still absent, now marked.
  assert.deepEqual(await channel.read('bot-a'), { absent: true, clientPresent: true })
  channel.dispose()
  assert.deepEqual(await other, [])
})

test('a read with a connected window that has no page for the Bot reports clientPresent', async () => {
  const channel = createBrowserChannel({ waitMs: 5000 })
  // No window at all: absent without clientPresent.
  const nobody = await channel.read('bot-a')
  assert.equal(nobody.absent, true)
  assert.equal(nobody.clientPresent, undefined)
  // A polling window that has no page for this Bot: absent, but the desktop client is there.
  const polled = channel.wait('window-1', { 'bot-b': { url: 'https://example.com/' } })
  const connected = await channel.read('bot-a')
  assert.equal(connected.absent, true)
  assert.equal(connected.clientPresent, true)
  channel.dispose()
  await polled
})

test('a read with a polling window that reports no pages at all reports clientPresent', async () => {
  const channel = createBrowserChannel({ waitMs: 5000 })
  const polled = channel.wait('window-1', {})
  const connected = await channel.read('bot-a')
  assert.deepEqual(connected, { absent: true, clientPresent: true })
  channel.dispose()
  await polled
})

test('a read wakes the waiting window and resolves with its result', async () => {
  const channel = createBrowserChannel({ waitMs: 5000 })
  const polled = channel.wait('window-1', { 'bot-a': { url: 'https://example.com/' } })
  const read = channel.read('bot-a', { from: 40 })
  const [request] = await polled
  assert.deepEqual({ botId: request.botId, from: request.from }, { botId: 'bot-a', from: 40 })
  assert.equal(channel.result({ id: request.id, ok: true, page: { title: 'Example' } }), true)
  assert.deepEqual(await read, { page: { title: 'Example' } })
  // A repeated answer is ignored.
  assert.equal(channel.result({ id: request.id, ok: true, page: {} }), false)
  channel.dispose()
})

test('a newer poll ends the older one empty', async () => {
  const channel = createBrowserChannel({ waitMs: 5000 })
  const older = channel.wait('window-1', { 'bot-a': {} })
  const newer = channel.wait('window-1', { 'bot-a': {}, 'bot-b': {} })
  assert.deepEqual(await older, [])
  const read = channel.read('bot-b')
  const [request] = await newer
  channel.result({ id: request.id, ok: false, error: 'boom' })
  assert.deepEqual(await read, { error: 'boom' })
  channel.dispose()
})

test('a request handed to a lost poll is handed out again after the resend time', async () => {
  let clock = 0
  const channel = createBrowserChannel({ now: () => clock, waitMs: 5000, resendMs: 50 })
  const lost = channel.wait('window-1', { 'bot-a': {} })
  const read = channel.read('bot-a')
  const [request] = await lost
  // Within the resend time the next poll waits; a request it already got is not repeated.
  clock = 20
  const next = channel.wait('window-1', { 'bot-a': {} })
  clock = 60
  assert.deepEqual(ids(await next), [request.id])
  channel.result({ id: request.id, ok: true, page: { url: 'u' } })
  assert.deepEqual(await read, { page: { url: 'u' } })
  channel.dispose()
})

test('a window that stopped polling is gone after the stale time', async () => {
  let clock = 0
  const channel = createBrowserChannel({ now: () => clock, waitMs: 1, staleMs: 30_000 })
  await channel.wait('window-1', { 'bot-a': {} })
  clock = 29_000
  assert.deepEqual(Object.keys(channel.openPages()), ['bot-a'])
  clock = 31_000
  assert.deepEqual(await channel.read('bot-a'), { absent: true })
  assert.deepEqual(channel.openPages(), {})
  channel.dispose()
})

test('an unanswered read times out and leaves the queue', async () => {
  const channel = createBrowserChannel({ waitMs: 1, readTimeoutMs: 20, resendMs: 0 })
  await channel.wait('window-1', { 'bot-a': {} })
  const result = await channel.read('bot-a')
  assert.match(result.error, /did not answer in time/)
  assert.deepEqual(await channel.wait('window-1', { 'bot-a': {} }), [])
  channel.dispose()
})

test('dispose ends polls and pending reads', async () => {
  const channel = createBrowserChannel({ waitMs: 60_000, readTimeoutMs: 60_000 })
  const polled = channel.wait('window-1', { 'bot-a': {} })
  const read = channel.read('bot-a')
  await polled
  const idle = channel.wait('window-1', { 'bot-a': {} })
  channel.dispose()
  assert.deepEqual(await idle, [])
  assert.match((await read).error, /stopped/)
})

test('pageText pages long text and lists controls on the first page only', () => {
  const page = {
    url: 'https://example.com/a',
    title: '  Example\n Page ',
    selection: 'picked words',
    text: 'x'.repeat(25),
    items: [
      { role: 'link', name: 'Docs', href: 'https://example.com/docs' },
      { role: 'textbox', name: 'Search', value: 'dsh' },
      { role: 'button', name: 'Go', disabled: true },
    ],
  }
  const first = pageText(page, { size: 10, itemsMax: 2 })
  assert.match(first, /^Your browser page, read just now\./)
  assert.match(first, /Title: Example Page/)
  assert.match(first, /Selected by the user: "picked words"/)
  assert.match(first, /Text \(characters 0–10 of 25; call read_browser with from: 10 for more\):\nxxxxxxxxxx\n/)
  assert.match(first, /\[1\] link "Docs" → https:\/\/example\.com\/docs/)
  assert.match(first, /\[2\] textbox "Search" \(value "dsh"\)/)
  assert.match(first, /… and 1 more/)
  const last = pageText(page, { from: 20, size: 10 })
  assert.match(last, /Text \(characters 20–25 of 25\):\nxxxxx$/)
  assert.doesNotMatch(last, /Links and controls/)
  assert.match(pageText({ url: 'about:blank', text: '' }), /Text: \(the page shows no text\)/)
})

test('pageText reads Markdown in parts cut at line breaks, and each part lists the controls it marks', () => {
  const rows = Array.from({ length: 6 }, (_, index) => `| r${index} | link[#${index + 2}] |`).join('\n')
  const text = `# Title[#1]\n\nIntro paragraph.\n\n| a | b |\n| --- | --- |\n${rows}`
  const items = [{ role: 'link', name: 'Title', href: 'https://example.com/#t' }, ...Array.from({ length: 6 }, (_, index) => ({ role: 'link', name: `r${index}`, href: `https://example.com/${index}` }))]
  const page = { url: 'https://example.com/', title: 'Example', format: 'markdown', text, items, truncated: 'reading took longer than 1500 ms' }
  const first = pageText(page, { size: 80 })
  assert.match(first, /Note: the page was too large to read whole \(reading took longer than 1500 ms\); the text stops there\./)
  const cut = partEnd(text, 0, 80)
  // The first part ends at a line break, after a whole table row.
  assert.equal(text[cut - 1], '\n')
  assert.ok(cut <= 80 && cut >= 48)
  assert.ok(first.includes(`Text as Markdown; [#n] marks a link or control, listed below (characters 0–${cut} of ${text.length}; call read_browser with from: ${cut} for more):\n${text.slice(0, cut)}\n`))
  assert.match(first, /Links and controls in this part:\n\[#1\] link "Title" → https:\/\/example\.com\/#t\n\[#2\] link "r0"/)
  assert.doesNotMatch(first, /\[#7\] link/)
  const rest = pageText(page, { from: cut, size: 10_000 })
  assert.match(rest, new RegExp(`characters ${cut}–${text.length} of ${text.length}\\):`))
  assert.match(rest, /\[#7\] link "r5" → https:\/\/example\.com\/5$/)
  assert.doesNotMatch(rest, /\[#1\] link/)
  // A mark the list does not have, and a part with too many marks.
  assert.doesNotMatch(pageText({ ...page, text: 'see [#99]' }), /Links and controls/)
  assert.match(pageText(page, { itemsMax: 2 }), /Links and controls in this part \(the first 2 of 7\):\n\[#1\][^\n]*\n\[#2\][^\n]*$/)
})

test('partEnd prefers a blank line, then a line break, and cuts hard only without either', () => {
  assert.equal(partEnd('aaaaaaaa\n\nbb\ncc', 0, 14), 10)
  assert.equal(partEnd('aaaaaa\nbbbbbbbbbb', 0, 10), 7)
  assert.equal(partEnd('a\n' + 'b'.repeat(20), 0, 10), 10)
  assert.equal(partEnd('short', 0, 10), 5)
})

test('the desktop window idle browser poll drains before the update deadline', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const channel = createBrowserChannel()
  let drained = false
  const poll = channel.wait('desktop-window', {}).then(result => { drained = true; return result })
  t.mock.timers.tick(8_000)
  await Promise.resolve()
  t.mock.timers.tick(1_999)
  await Promise.resolve()
  const drainedBeforeDeadline = drained
  channel.dispose()
  assert.deepEqual(await poll, [])
  assert.equal(drainedBeforeDeadline, true, 'the idle browser-wait request is still admitted after 9,999 ms')
})

test('disconnecting a browser poll frees it without disturbing other windows', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const channel = createBrowserChannel()
  t.after(() => channel.dispose())
  const disconnected = new AbortController()
  const out = channel.wait('one', { a: {} }, disconnected.signal)
  let otherFinished = false
  const other = channel.wait('two', { b: {} }).then(requests => { otherFinished = true; return requests })
  disconnected.abort()
  assert.deepEqual(await out, [])
  assert.equal(otherFinished, false)
  const reading = channel.read('b')
  const [request] = await other
  assert.equal(request.botId, 'b')
  assert.equal(channel.result({ id: request.id, ok: true, page: { title: 'Other window' } }), true)
  assert.deepEqual(await reading, { page: { title: 'Other window' } })
})

test('safeOpenBrowserUrl allows credential-free http(s) and refuses dangerous addresses', () => {
  assert.equal(safeOpenBrowserUrl('http://localhost:5173/demo'), 'http://localhost:5173/demo')
  assert.equal(safeOpenBrowserUrl('https://example.com/a?x=1'), 'https://example.com/a?x=1')
  assert.equal(safeOpenBrowserUrl('  http://127.0.0.1:8080/path  '), 'http://127.0.0.1:8080/path')
  assert.equal(safeOpenBrowserUrl('http://[::1]:5173/'), 'http://[::1]:5173/')
  for (const bad of [
    'file:///etc/passwd',
    'javascript:alert(1)',
    'data:text/html,<h1>hi</h1>',
    'http://user:pass@localhost:5173/',
    'https://user@example.com/',
    'http://169.254.169.254/latest/meta-data/',
    // IPv4-mapped IPv6 spellings of the metadata address: new URL() normalizes
    // them to hex form (::ffff:a9fe:a9fe), which must still be refused.
    'http://[::ffff:169.254.169.254]/latest/meta-data/',
    'http://[0:0:0:0:0:ffff:169.254.169.254]/',
    'http://[::ffff:a9fe:a9fe]/',
    'http://[::ffff:169.254.1.1]/',
    'http://[fd00:ec2::254]/',
    'http://metadata.google.internal/',
    'ftp://example.com/file',
    '',
    'not a url',
    42,
    null,
  ]) {
    assert.equal(safeOpenBrowserUrl(bad), null, `expected refusal: ${String(bad)}`)
  }
})

test('channel.open wakes any present window even when no page is open yet', async () => {
  const channel = createBrowserChannel({ waitMs: 5000 })
  // No window at all: absent at once, never queued.
  assert.deepEqual(await channel.open('bot-a', 'http://localhost:5173/'), { absent: true })
  const polled = channel.wait('window-1', {})
  const opened = channel.open('bot-a', 'http://localhost:5173/demo')
  const [request] = await polled
  assert.equal(request.botId, 'bot-a')
  assert.equal(request.url, 'http://localhost:5173/demo')
  assert.equal(request.open, true)
  assert.equal(channel.result({ id: request.id, ok: true, opened: true }), true)
  const openedResult = await opened
  assert.equal(openedResult.opened, true)
  assert.equal(openedResult.error, undefined)
  channel.dispose()
})

test('channel.open reaches only the newest window and ignores repeat answers', async () => {
  const channel = createBrowserChannel({ waitMs: 5000 })
  const oldPoll = channel.wait('window-old', { 'bot-a': { url: 'https://example.com/' } })
  await new Promise(resolve => setTimeout(resolve, 5))
  const newPoll = channel.wait('window-new', {})
  const opened = channel.open('bot-a', 'http://localhost:3000/')
  const [request] = await newPoll
  assert.equal(request.botId, 'bot-a')
  channel.result({ id: request.id, ok: false, error: 'nope' })
  assert.deepEqual(await opened, { error: 'nope' })
  assert.equal(channel.result({ id: request.id, ok: true, opened: true }), false)
  channel.dispose()
  await oldPoll
})
