import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createSession } from '../src/host/browser/session.js'

// The cookie file is the only state a browser session keeps: closing must write the
// live context's cookies exactly once, atomically, and must never overwrite the file
// when the context could not answer — a crash is not a logout.
function fakePage() {
  const page = new EventEmitter()
  let closed = false
  Object.assign(page, {
    setDefaultTimeout() {},
    setDefaultNavigationTimeout() {},
    isClosed: () => closed,
    url: () => 'https://example.test/',
    title: async () => 'Example',
    close: async () => { closed = true; page.emit('close') },
  })
  return page
}

async function fixture(t, { cookies, cookiesImpl, withBrowser = false, withCookieFile = true } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'ds-bot-session-close-'))
  const page = fakePage()
  const counts = { cookies: 0, contextClose: 0, browserClose: 0 }
  const context = new EventEmitter()
  context.pages = () => [page]
  context.cookies = async () => {
    counts.cookies += 1
    return cookiesImpl ? cookiesImpl() : (cookies ?? [])
  }
  context.close = async () => { counts.contextClose += 1 }
  let browser
  if (withBrowser) {
    browser = new EventEmitter()
    browser.close = async () => { counts.browserClose += 1 }
  }
  const cookieFile = withCookieFile ? join(directory, 'cookies.json') : undefined
  const session = createSession({
    context, browser, page, botId: 'b1', userDataDir: directory,
    cookieFile, downloadDir: async () => directory,
  })
  t.after(async () => {
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  })
  return { session, context, browser, page, directory, cookieFile, counts }
}

const EXISTING = [{ name: 'sid', value: 'abc', domain: 'example.test', path: '/', expires: 1_900_000_000 }]

test('close writes the live context cookies atomically and extends session cookie expiry', async (t) => {
  const { session, cookieFile, directory, counts } = await fixture(t, {
    cookies: [
      { name: 'sid', value: 'abc', domain: 'example.test', path: '/', expires: -1 },
      { name: 'perm', value: 'xyz', domain: 'example.test', path: '/', expires: 2_000_000_000 },
    ],
  })
  const before = Math.floor(Date.now() / 1000)
  await session.close()
  const after = Math.floor(Date.now() / 1000)
  const written = JSON.parse(await readFile(cookieFile, 'utf8'))
  assert.equal(written.length, 2)
  const sid = written.find(cookie => cookie.name === 'sid')
  const month = 30 * 24 * 60 * 60
  assert.ok(sid.expires >= before + month && sid.expires <= after + month,
    `session cookie gains an expiry about 30 days out, got ${sid.expires}`)
  const perm = written.find(cookie => cookie.name === 'perm')
  assert.equal(perm.expires, 2_000_000_000, 'persistent cookie keeps its own expiry')
  const names = await readdir(directory)
  assert.deepEqual(names.filter(name => name.includes('partial')), [], 'no stale temp file remains')
  if (process.platform !== 'win32') {
    const info = await stat(cookieFile)
    assert.equal(info.mode & 0o777, 0o600, 'cookies are login state: the file is private')
  }
  assert.equal(counts.cookies, 1)
  assert.equal(counts.contextClose, 1)
})

test('a live context answering no cookies still writes []', async (t) => {
  const { session, cookieFile } = await fixture(t, { cookies: [] })
  await writeFile(cookieFile, JSON.stringify(EXISTING))
  await session.close()
  assert.equal(await readFile(cookieFile, 'utf8'), '[]', 'a jar the user cleared must clear the file')
})

test('a failing cookie read keeps the saved cookies untouched', async (t) => {
  const { session, cookieFile, counts } = await fixture(t, {
    cookiesImpl: () => { throw new Error('Target closed') },
  })
  const saved = JSON.stringify(EXISTING)
  await writeFile(cookieFile, saved)
  await session.close()
  assert.equal(await readFile(cookieFile, 'utf8'), saved, 'a crash must not masquerade as a logout')
  assert.equal(counts.cookies, 1, 'the read was attempted')
  assert.equal(counts.contextClose, 1, 'the context is still closed')
})

test('a non-array cookie answer keeps the saved cookies untouched', async (t) => {
  const { session, cookieFile } = await fixture(t, { cookiesImpl: () => undefined })
  const saved = JSON.stringify(EXISTING)
  await writeFile(cookieFile, saved)
  await session.close()
  assert.equal(await readFile(cookieFile, 'utf8'), saved)
})

test('a context that closed externally before close keeps the saved cookies', async (t) => {
  const { session, context, cookieFile, counts } = await fixture(t, { cookies: [] })
  const saved = JSON.stringify(EXISTING)
  await writeFile(cookieFile, saved)
  context.emit('close')
  await session.close()
  assert.equal(await readFile(cookieFile, 'utf8'), saved, 'the file is the newest state there is')
  assert.equal(counts.cookies, 0, 'a dead context is never asked for cookies')
  assert.equal(counts.contextClose, 1, 'the context close is still attempted')
})

test('a context that closes while the cookie read is in flight keeps the saved cookies', async (t) => {
  let contextRef
  const { session, context, cookieFile, counts } = await fixture(t, {
    cookiesImpl: () => {
      // The answer [] arrives only after the context has already ended: it cannot be
      // told apart from a wipe, so it must never reach the file.
      contextRef.emit('close')
      return []
    },
  })
  contextRef = context
  const saved = JSON.stringify(EXISTING)
  await writeFile(cookieFile, saved)
  await session.close()
  assert.equal(await readFile(cookieFile, 'utf8'), saved)
  assert.equal(counts.cookies, 1, 'the read started while the context still looked live')
  assert.equal(counts.contextClose, 1)
})

test('concurrent and repeated close run the teardown exactly once', async (t) => {
  const { session, cookieFile, counts } = await fixture(t, {
    cookies: [{ name: 'sid', value: 'abc', domain: 'example.test', path: '/', expires: 1_900_000_000 }],
  })
  await Promise.all([session.close(), session.close()])
  const written = await readFile(cookieFile, 'utf8')
  assert.equal(JSON.parse(written).length, 1, 'the live cookies were written')
  await session.close()
  assert.equal(counts.cookies, 1, 'cookies are read once')
  assert.equal(counts.contextClose, 1, 'the context is closed once')
  assert.equal(await readFile(cookieFile, 'utf8'), written, 'the file is not rewritten')
})

test('browser mode close closes the browser once and never touches cookies', async (t) => {
  const { session, directory, counts } = await fixture(t, {
    withBrowser: true,
    cookies: [{ name: 'sid', value: 'abc', domain: 'example.test', path: '/', expires: -1 }],
  })
  await Promise.all([session.close(), session.close()])
  await session.close()
  assert.equal(counts.browserClose, 1, 'the browser is closed exactly once')
  assert.equal(counts.cookies, 0, 'a connected browser keeps its own cookies')
  assert.equal(counts.contextClose, 0, 'the shared context is not closed')
  const names = await readdir(directory)
  assert.deepEqual(names.filter(name => name.includes('cookies')), [], 'no cookie file is written')
})

test('close without a cookie file neither throws nor writes', async (t) => {
  const { session, directory, counts } = await fixture(t, { withCookieFile: false, cookies: [] })
  await session.close()
  assert.equal(counts.cookies, 0)
  assert.equal(counts.contextClose, 1)
  assert.deepEqual(await readdir(directory), [])
})

test('close after an external close still runs its teardown once', async (t) => {
  const { session, context, counts } = await fixture(t, { cookies: [] })
  context.emit('close')
  await Promise.all([session.close(), session.close()])
  await session.close()
  assert.equal(counts.cookies, 0)
  assert.equal(counts.contextClose, 1)
})
