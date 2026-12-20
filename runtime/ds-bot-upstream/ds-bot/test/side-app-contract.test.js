import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { install } from '../src/host/side-app.js'

// Contract-level host checks on real fixture files. These intentionally overlap the
// implementation's own tests only where the V1 plan makes the behavior an acceptance
// gate: bounds, capability containment, history revalidation and lifecycle pruning.
const fixtureRoot = fileURLToPath(new URL('./fixtures/side-app', import.meta.url))

function harness({ root, webServer, sessionCwd, teamRoot, deadSessions } = {}) {
  const listeners = new Map()
  const effects = []
  const ctx = {
    on: (name, listener) => { listeners.set(name, [...(listeners.get(name) ?? []), listener]) },
    effect: (execute, label) => { effects.push({ execute, label }) },
    get: name => (name === 'webServer' ? webServer : undefined),
  }
  const bot = { id: 'b1', sessionId: 's1', segments: [] }
  const rt = {
    ctx,
    teamTools: [],
    live: new Map(),
    chatOwners: new Map([['s1', 'b1']]),
    pastOwners: new Map(),
    groupOwners: new Map(),
    taskOwners: new Map(),
    roomOf: () => undefined,
    roomHasImOrigin: () => false,
    botOf: id => (id === 'b1' ? bot : undefined),
    chatOf: id => (id === 'b1' ? 's1' : undefined),
    cardShown: () => {},
    warn: () => {},
    load: async () => {},
    save: async () => {},
    inData: async () => false,
    real: path => realpath(path).catch(() => resolve(path)),
    realBeyond: async (path) => {
      try {
        return await realpath(path)
      } catch {
        return resolve(path)
      }
    },
    resolveAgent: async (id) => {
      if (deadSessions?.has(id)) throw Object.assign(new Error('Session unavailable'), { code: 'session/not-found' })
      return { id, session: { id, header: { cwd: sessionCwd ?? root } } }
    },
    // Production folders.js: a Session's own reported folder wins, and when the agent
    // cannot be resolved at all the lookup degrades through bot/room folders down to the
    // team workspace. The endpoints must never let that degrade become an authorization.
    sessionFolder: (session) => {
      if (session === undefined) return teamRoot
      if (deadSessions?.has(session.id)) return teamRoot
      if (session.id === 's1' || session.header !== undefined) return session.header?.cwd ?? sessionCwd ?? root
      return teamRoot
    },
  }
  install(rt)
  for (const { execute } of effects) execute()
  const fireExecute = async (exec, result) => {
    for (const listener of listeners.get('tools/execute') ?? []) {
      await listener(exec, async () => result)
    }
  }
  return { rt, listeners, effects, fireExecute, bot }
}

function tempRoot(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-side-contract-')))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  return dir
}

function copyFixture(t, name, into = '') {
  const root = tempRoot(t)
  const target = into === '' ? root : join(root, into)
  mkdirSync(target, { recursive: true })
  cpSync(join(fixtureRoot, name), target, { recursive: true })
  if (name === 'canvas-sensitive') {
    // Honey names with forbidden extensions never live in the repository (the leak
    // scanner refuses them on sight); the test grows them where it runs.
    writeFileSync(join(target, '.env'), 'CANVAS_FIXTURE_TOKEN=not-a-real-secret\n')
    writeFileSync(join(target, 'server-key.pem'), 'fixture key material: not a real credential, present only so the canvas route proves it never serves PEM-shaped names\n')
  }
  return { root, target }
}

const write = (root, rel, text) => {
  const path = join(root, rel)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
  return path
}

const tool = (rt, name) => rt.teamTools.find(entry => entry.name === name)
const execIn = (sessionId, root) => ({ agent: { id: sessionId, session: { id: sessionId, header: { cwd: root } } }, callId: 'c1' })
const fileBody = (descriptor, extra = {}) => ({ file: { app: descriptor.app, sessionId: descriptor.sessionId, displayPath: descriptor.displayPath, workspaceTag: descriptor.workspaceTag }, ...extra })

async function openWithTool(rt, root, path, app = 'open_canvas') {
  const text = await tool(rt, app).execute({ path }, execIn('s1', root))
  return JSON.parse(text.split('\n')[0])
}

test('fixture-backed canvas serves the entry and nested allowed assets', async (t) => {
  const { root, target: site } = copyFixture(t, 'canvas-basic', 'site')
  const { rt } = harness({ root })
  const entryReal = await realpath(join(site, 'index.html'))
  const ticket = rt.sideAppInternals.issueTicket({ entryReal, displayPath: 'site/index.html', sessionId: 's1' })
  const serve = path => rt.sideAppInternals.serveAsset(ticket, `/api/bot-canvas/${ticket.id}/${path}`)
  for (const [path, type] of [
    ['index.html', 'text/html; charset=utf-8'],
    ['style.css', 'text/css; charset=utf-8'],
    ['app.js', 'text/javascript; charset=utf-8'],
    ['nested/extra.js', 'text/javascript; charset=utf-8'],
    ['assets/badge.svg', 'image/svg+xml'],
  ]) {
    const response = await serve(path)
    assert.equal(response.status, 200, path)
    assert.equal(response.headers.get('content-type'), type, path)
    assert.match(response.headers.get('content-security-policy'), /connect-src 'none'/, path)
  }
})

test('fixture-backed sensitive neighbors are never served, even with allowed extensions', async (t) => {
  const { root, target: site } = copyFixture(t, 'canvas-sensitive', 'site')
  const { rt } = harness({ root })
  const entryReal = await realpath(join(site, 'entry.html'))
  const ticket = rt.sideAppInternals.issueTicket({ entryReal, displayPath: 'site/entry.html', sessionId: 's1' })
  const serve = path => rt.sideAppInternals.serveAsset(ticket, `/api/bot-canvas/${ticket.id}/${path}`)
  assert.equal((await serve('visible.css')).status, 200)
  assert.equal((await serve('visible.js')).status, 200)
  for (const path of ['.env', 'credentials.json', 'server-key.pem', 'nested/../credentials.json']) {
    assert.equal((await serve(path)).status, 404, path)
  }
})

test('a junction inside the asset tree cannot escape to a real file outside it', async (t) => {
  const { root, target: site } = copyFixture(t, 'canvas-sensitive', 'site')
  write(root, 'secret.html', '<h1>outside secret</h1>')
  const link = join(site, 'linked')
  let made = false
  try {
    symlinkSync(root, link, 'junction')
    made = true
  } catch {
    try {
      symlinkSync(root, link, 'dir')
      made = true
    } catch { /* Windows can refuse both without developer mode */ }
  }
  if (!made) {
    t.skip('directory links are unavailable here')
    return
  }
  const { rt } = harness({ root })
  const entryReal = await realpath(join(site, 'entry.html'))
  const ticket = rt.sideAppInternals.issueTicket({ entryReal, displayPath: 'site/entry.html', sessionId: 's1' })
  const response = await rt.sideAppInternals.serveAsset(ticket, `/api/bot-canvas/${ticket.id}/linked/secret.html`)
  assert.equal(response.status, 404)
})

test('the registered canvas route answers GET and HEAD, rejects writes and expires cleanly', async (t) => {
  const { root } = copyFixture(t, 'canvas-basic', 'site')
  let handler
  const webServer = {
    register(route) {
      assert.equal(route.kind, 'prefix')
      assert.equal(route.path, '/api/bot-canvas')
      handler = route.handler
      return () => {}
    },
    getOrigin: () => 'http://unit.test',
  }
  const { rt } = harness({ root, webServer })
  assert.equal(typeof handler, 'function', 'the route registers when webServer is present')
  const answer = (method, pathname) => new Promise((resolvePromise, reject) => {
    const chunks = []
    const res = {
      status: undefined,
      headers: undefined,
      writeHead(status, headers) { this.status = status; this.headers = headers },
      end(body) {
        if (body !== undefined) chunks.push(Buffer.isBuffer(body) ? body : Buffer.from(body))
        resolvePromise({ status: this.status, headers: this.headers ?? {}, body: Buffer.concat(chunks) })
      },
    }
    Promise.resolve(handler({ method, url: pathname }, res)).catch(reject)
  })
  const descriptor = await openWithTool(rt, root, 'site/index.html')
  const preview = await rt.sideAppEndpoint('side-app-preview', fileBody(descriptor))
  const url = new URL(preview.frameUrl)
  const ticketId = url.pathname.split('/')[3]
  const get = await answer('GET', url.pathname)
  assert.equal(get.status, 200)
  assert.match(get.body.toString('utf8'), /<iframe src="http:\/\/unit\.test\/api\/bot-canvas\/doc\/[^"]+\/index\.html" sandbox="allow-scripts" referrerpolicy="no-referrer"><\/iframe>/)
  assert.match(get.headers['content-security-policy'] ?? '', /script-src 'none'/)
  assert.match(get.headers['content-security-policy'] ?? '', new RegExp(`frame-src http:\\/\\/unit\\.test\\/api\\/bot-canvas\\/doc\\/${ticketId}\\/`))
  const innerGet = await answer('GET', `/api/bot-canvas/doc/${ticketId}/index.html`)
  assert.equal(innerGet.status, 200)
  assert.match(innerGet.body.toString('utf8'), /Draft counter/)
  assert.doesNotMatch(innerGet.body.toString('utf8'), /<iframe/, 'the inner document route never wraps the asset into another shell')
  assert.match(innerGet.headers['content-security-policy'] ?? '', /connect-src 'none'/, 'the inner document keeps the untrusted-asset CSP')
  assert.match(innerGet.headers['content-security-policy'] ?? '', /sandbox allow-scripts/, 'the inner document keeps its own sandbox directive')
  assert.equal(innerGet.headers['referrer-policy'], 'no-referrer')
  assert.equal(innerGet.headers['x-content-type-options'], 'nosniff')
  // Sibling HTML files are also wrapped when opened directly so shared links/new tabs keep frame-src protection.
  write(root, 'site/other.html', '<!doctype html><meta http-equiv="refresh" content="0;url=https://attacker.example/">')
  const siblingPath = url.pathname.replace(/index\.html$/, 'other.html')
  const siblingGet = await answer('GET', siblingPath)
  assert.equal(siblingGet.status, 200)
  assert.match(siblingGet.headers['content-security-policy'] ?? '', /script-src 'none'/)
  assert.match(siblingGet.body.toString('utf8'), /<iframe src="http:\/\/unit\.test\/api\/bot-canvas\/doc\/[^"]+\/other\.html" sandbox="allow-scripts" referrerpolicy="no-referrer"><\/iframe>/)
  const siblingInner = await answer('GET', `/api/bot-canvas/doc/${ticketId}/other.html`)
  assert.equal(siblingInner.status, 200)
  assert.match(siblingInner.body.toString('utf8'), /attacker\.example/)
  // Non-HTML assets bypass the HTML wrapper.
  const cssGet = await answer('GET', url.pathname.replace(/index\.html$/, 'style.css'))
  assert.equal(cssGet.status, 200)
  assert.doesNotMatch(cssGet.body.toString('utf8'), /<iframe/)
  // Percent-encoded path separators in asset segments are rejected before decoding on both layers.
  write(root, 'site/nested/extra.js', 'console.log(1)')
  assert.equal((await answer('GET', `/api/bot-canvas/${ticketId}/nested/extra.js`)).status, 200)
  assert.equal((await answer('GET', `/api/bot-canvas/doc/${ticketId}/nested/extra.js`)).status, 200)
  for (const encoded of ['nested%2fextra.js', 'nested%2Fextra.js', 'nested%5cextra.js', 'nested%5Cextra.js']) {
    assert.equal((await answer('GET', `/api/bot-canvas/${ticketId}/${encoded}`)).status, 404, `wrapper ${encoded}`)
    assert.equal((await answer('GET', `/api/bot-canvas/doc/${ticketId}/${encoded}`)).status, 404, `doc ${encoded}`)
  }
  const head = await answer('HEAD', url.pathname)
  assert.equal(head.status, 200)
  assert.equal(head.body.length, 0)
  assert.equal(head.headers['content-length'], get.headers['content-length'])
  assert.ok(Number(get.headers['content-length']) > 0)
  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
    const denied = await answer(method, url.pathname)
    assert.equal(denied.status, 405, method)
    assert.equal(denied.headers.allow, 'GET, HEAD')
  }
  const ticket = [...rt.sideAppInternals.tickets.values()][0]
  ticket.expiresAt = Date.now() - 1
  const expired = await answer('GET', url.pathname)
  assert.equal(expired.status, 404)
})

test('relative links inside the canvas document resolve inside the inner /doc/ route and never re-wrap', async (t) => {
  const { root } = copyFixture(t, 'canvas-basic', 'site')
  write(root, 'site/page1.html', '<!doctype html><a href="page2.html">next</a><a href="../up.html">up</a><a href="sub/deep.html">deep</a>')
  write(root, 'site/page2.html', '<!doctype html><h1>page two</h1>')
  write(root, 'site/sub/deep.html', '<!doctype html><h1>deep</h1><link rel="stylesheet" href="deep.css">')
  write(root, 'site/sub/deep.css', 'h1{color:green}')
  let handler
  const webServer = {
    register(route) { handler = route.handler; return () => {} },
    getOrigin: () => 'http://unit.test',
  }
  const { rt } = harness({ root, webServer })
  const answer = (method, pathname) => new Promise((resolvePromise, reject) => {
    const chunks = []
    const res = {
      writeHead(status, headers) { this.status = status; this.headers = headers },
      end(body) {
        if (body !== undefined) chunks.push(Buffer.isBuffer(body) ? body : Buffer.from(body))
        resolvePromise({ status: this.status, headers: this.headers ?? {}, body: Buffer.concat(chunks) })
      },
    }
    Promise.resolve(handler({ method, url: pathname }, res)).catch(reject)
  })
  const descriptor = await openWithTool(rt, root, 'site/page1.html')
  const preview = await rt.sideAppEndpoint('side-app-preview', fileBody(descriptor))
  const framePath = preview.frameUrl.startsWith('/') ? preview.frameUrl : new URL(preview.frameUrl).pathname
  const ticketId = framePath.split('/')[3]

  // The wrapper points its iframe at the /doc/ twin of the same asset path, query carried over.
  const wrapperGet = await answer('GET', `${framePath}?r=rev1`)
  assert.equal(wrapperGet.status, 200)
  assert.match(wrapperGet.body.toString('utf8'), new RegExp(`<iframe src="http:\\/\\/unit\\.test\\/api\\/bot-canvas\\/doc\\/${ticketId}\\/page1\\.html\\?r=rev1"`))

  // The relative hrefs of page1.html resolve to these absolute paths in any browser:
  // href="page2.html" → /api/bot-canvas/doc/<ticket>/page2.html,
  // href="../up.html" → /api/bot-canvas/doc/<ticket>/up.html (a 404 here, but crucially NOT re-wrapped),
  // href="sub/deep.html" → /api/bot-canvas/doc/<ticket>/sub/deep.html.
  const docUrl = `/api/bot-canvas/doc/${ticketId}/page1.html`
  const resolved = new URL('page2.html', `http://unit.test${docUrl}`)
  assert.equal(resolved.pathname, `/api/bot-canvas/doc/${ticketId}/page2.html`, 'the browser keeps relative links inside the /doc/ route')
  const page2 = await answer('GET', resolved.pathname)
  assert.equal(page2.status, 200)
  assert.match(page2.body.toString('utf8'), /page two/, 'the linked page serves its own bytes')
  assert.doesNotMatch(page2.body.toString('utf8'), /<iframe/, 'following the relative link never nests another wrapper')
  const deep = await answer('GET', new URL('sub/deep.html', `http://unit.test${docUrl}`).pathname)
  assert.equal(deep.status, 200)
  assert.doesNotMatch(deep.body.toString('utf8'), /<iframe/, 'deeper relative links stay raw too')
  const deepCss = await answer('GET', new URL('deep.css', `http://unit.test/api/bot-canvas/doc/${ticketId}/sub/deep.html`).pathname)
  assert.equal(deepCss.status, 200)
  assert.equal(deepCss.headers['content-type'], 'text/css; charset=utf-8', 'relative subresources resolve inside /doc/ as well')

  // The wrapper route still wraps HTML afresh when it is opened directly: no way back
  // into the wrapper from inside /doc/, because no /doc/ URL ever returns a shell.
  for (const path of [
    `/api/bot-canvas/doc/${ticketId}/page1.html`,
    `/api/bot-canvas/doc/${ticketId}/page2.html`,
    `/api/bot-canvas/doc/${ticketId}/sub/deep.html`,
  ]) {
    const direct = await answer('GET', path)
    assert.equal(direct.status, 200)
    assert.equal(direct.headers['content-type'], 'text/html; charset=utf-8')
    assert.doesNotMatch(direct.body.toString('utf8'), /<iframe/, `${path} is never re-wrapped`)
  }

  // parseCanvasRoute is the single parser the handler and the tests share.
  const parse = rt.sideAppInternals.parseCanvasRoute
  assert.deepEqual(parse(`/api/bot-canvas/${ticketId}/page1.html`), { layer: 'wrapper', ticketId, assetRest: 'page1.html' })
  assert.deepEqual(parse(`/api/bot-canvas/doc/${ticketId}/sub/deep.html`), { layer: 'doc', ticketId, assetRest: 'sub/deep.html' })
  for (const malformed of [
    '/api/bot-canvas',
    '/api/bot-canvas/',
    `/api/bot-canvas/${ticketId}`,
    `/api/bot-canvas/${ticketId}/`,
    `/api/bot-canvas/doc/${ticketId}`,
    `/api/bot-canvas/doc/${ticketId}/`,
    '/api/bot-canvas/doc/',
    '/api/bot/other',
  ]) {
    assert.equal(parse(malformed), undefined, malformed)
  }
})

test('text and HTML size boundaries follow the V1 contract', async (t) => {
  const root = tempRoot(t)
  const html = size => `<${'a'.repeat(Math.max(0, size - 2))}>`
  write(root, 'exact4.html', html(4 * 1024 * 1024))
  write(root, 'over4.html', html(4 * 1024 * 1024 + 1))
  write(root, 'over8.html', html(8 * 1024 * 1024 + 1))
  write(root, 'exact4.md', 'a'.repeat(4 * 1024 * 1024))
  const { rt } = harness({ root })

  const exact = await openWithTool(rt, root, 'exact4.html')
  const exactOpen = await rt.sideAppEndpoint('side-app-open', { ...fileBody(exact), app: 'canvas' })
  assert.equal(exactOpen.size, 4 * 1024 * 1024)
  assert.equal(exactOpen.textLimited, false)
  const exactRead = await rt.sideAppEndpoint('side-app-read', fileBody(exact))
  assert.equal(exactRead.kind, 'text')

  const over4 = await openWithTool(rt, root, 'over4.html')
  const over4Open = await rt.sideAppEndpoint('side-app-open', { ...fileBody(over4), app: 'canvas' })
  assert.equal(over4Open.previewAvailable, true)
  assert.equal(over4Open.textLimited, true)
  await assert.rejects(rt.sideAppEndpoint('side-app-read', fileBody(over4)), error => error?.code === 'bot/too-large' && /4 MiB/.test(error.message))

  const md = await openWithTool(rt, root, 'exact4.md', 'open_reader')
  const mdRead = await rt.sideAppEndpoint('side-app-read', fileBody(md))
  assert.equal(mdRead.kind, 'text')

  assert.match(await tool(rt, 'open_canvas').execute({ path: 'over8.html' }, execIn('s1', root)), /larger than the 8 MiB Canvas limit/)
})

test('authorization accepts current and past session ownership, then rejects tag and cwd rebinding', async (t) => {
  const { root } = copyFixture(t, 'reader-long')
  const otherRoot = tempRoot(t)
  const { rt } = harness({ root })
  rt.pastOwners.set('old-part', { botId: 'b1' })
  const live = await openWithTool(rt, root, 'article.md', 'open_reader')
  const historical = { ...live, sessionId: 'old-part' }
  const read = await rt.sideAppEndpoint('side-app-read', fileBody(historical))
  assert.equal(read.kind, 'text')

  const stale = { ...historical, workspaceTag: 'not-the-current-root' }
  await assert.rejects(rt.sideAppEndpoint('side-app-read', fileBody(stale)), error => error?.code === 'bot/workspace-changed')

  const rebound = harness({ root, sessionCwd: otherRoot })
  rebound.rt.pastOwners.set('old-part', { botId: 'b1' })
  await assert.rejects(rebound.rt.sideAppEndpoint('side-app-read', fileBody(historical)), error => error?.code === 'bot/workspace-changed')
})

test('opening through data roots and malformed descriptors is refused uniformly', async (t) => {
  const { root } = copyFixture(t, 'reader-long')
  const { rt } = harness({ root })
  rt.inData = async path => path.endsWith('article.md')
  assert.match(await tool(rt, 'open_reader').execute({ path: 'article.md' }, execIn('s1', root)), /inside DeepSeek Harness or team data/)
  const descriptor = await openWithTool(rt, root, 'alias.markdown', 'open_reader')
  const valid = fileBody(descriptor).file
  await assert.rejects(rt.sideAppEndpoint('side-app-read', { file: { ...valid, displayPath: '' } }), error => error?.code === 'bot/invalid')
  await assert.rejects(rt.sideAppEndpoint('side-app-read', { file: { ...valid, workspaceTag: '' } }), error => error?.code === 'bot/workspace-changed')
  await assert.rejects(rt.sideAppEndpoint('side-app-read', { file: { ...valid, sessionId: 'unknown' } }), error => error?.code === 'bot/not-found')
})

test('diff bases are retained per time and merged only for a known shared turn', async (t) => {
  const root = tempRoot(t)
  const { rt, fireExecute } = harness({ root })
  write(root, 'a.html', 'a0')
  write(root, 'b.html', 'b0')
  const execFor = path => ({ name: 'edit', arguments: { file_path: path }, agent: { id: 's1', session: { id: 's1', header: { cwd: root } } } })
  rt.live.set('s1', { turn: 9 })
  await fireExecute(execFor('a.html'), { value: { before: 'a0', after: 'a1' } })
  await fireExecute(execFor('a.html'), { value: { before: 'a1', after: 'a2' } })
  let entry = [...rt.sideAppInternals.diffBases.values()].find(item => item.realPath.endsWith('a.html'))
  assert.equal(entry.before, 'a0', 'same-turn writes merge from the first before')
  assert.equal(entry.after, 'a2', 'same-turn writes merge to the last after')

  rt.live.set('s1', { turn: 10 })
  await fireExecute(execFor('a.html'), { value: { before: 'a2', after: 'a3' } })
  entry = [...rt.sideAppInternals.diffBases.values()].find(item => item.realPath.endsWith('a.html'))
  assert.equal(entry.before, 'a2', 'a new turn starts a fresh base instead of extending the old one')
  assert.equal(entry.after, 'a3')

  for (const stale of rt.sideAppInternals.diffBases.values()) stale.at = Date.now() - 61 * 60_000
  await writeFile(join(root, 'b.html'), 'b-live')
  await fireExecute(execFor('b.html'), { value: { before: 'b0', after: 'b1' } })
  assert.equal(rt.sideAppInternals.diffBases.size, 1, 'stale bases are swept while the fresh one is kept')
  assert.equal([...rt.sideAppInternals.diffBases.values()][0].realPath.endsWith('b.html'), true)
})

test('preview tickets bind to one entry directory and cannot be transferred across sessions or files', async (t) => {
  const { root, target: site } = copyFixture(t, 'canvas-basic', 'site')
  write(root, 'other/other.html', '<h1>other</h1>')
  const { rt } = harness({ root })
  const firstReal = await realpath(join(site, 'index.html'))
  const otherReal = await realpath(join(root, 'other', 'other.html'))
  const first = rt.sideAppInternals.issueTicket({ entryReal: firstReal, displayPath: 'site/index.html', sessionId: 's1' })
  const other = rt.sideAppInternals.issueTicket({ entryReal: otherReal, displayPath: 'other/other.html', sessionId: 's1' })
  assert.equal((await rt.sideAppInternals.serveAsset(first, `/api/bot-canvas/${first.id}/other/other.html`)).status, 404)
  assert.equal((await rt.sideAppInternals.serveAsset(other, `/api/bot-canvas/${other.id}/site/index.html`)).status, 404)
  assert.equal(rt.sideAppInternals.renewTicket(first.id, 's2'), undefined)
  assert.notEqual(first.id, other.id)
  assert.match(first.id, /^[A-Za-z0-9_-]{32}$/)
})

test('a diff base never answers a different session that happens to share the same file', async (t) => {
  const root = tempRoot(t)
  const { rt, fireExecute } = harness({ root })
  rt.chatOwners.set('s2', 'b2')
  write(root, 'shared.html', 'v0')
  await writeFile(join(root, 'shared.html'), 'v1')
  const exec = { name: 'edit', arguments: { file_path: 'shared.html' }, agent: { id: 's1', session: { id: 's1', header: { cwd: root } } } }
  rt.live.set('s1', { turn: 4 })
  await fireExecute(exec, { value: { before: 'v0', after: 'v1' } })
  const entry = [...rt.sideAppInternals.diffBases.values()][0]
  const descriptor = await openWithTool(rt, root, 'shared.html')
  const foreign = { ...descriptor, sessionId: 's2' }
  const answer = await rt.sideAppEndpoint('side-app-diff', { ...fileBody(foreign), revision: entry.afterRevision })
  assert.equal(answer.kind, 'unavailable', "another session's card must not read this session's diff base")
  const own = await rt.sideAppEndpoint('side-app-diff', { ...fileBody(descriptor), revision: entry.afterRevision })
  assert.equal(own.kind, 'host', 'the owning session still gets its own base')
})

test('an expired diff base is not served even when its revision still matches', async (t) => {
  const root = tempRoot(t)
  const { rt, fireExecute } = harness({ root })
  write(root, 'aged.html', 'v0')
  await writeFile(join(root, 'aged.html'), 'v1')
  const exec = { name: 'edit', arguments: { file_path: 'aged.html' }, agent: { id: 's1', session: { id: 's1', header: { cwd: root } } } }
  rt.live.set('s1', { turn: 2 })
  await fireExecute(exec, { value: { before: 'v0', after: 'v1' } })
  const entry = [...rt.sideAppInternals.diffBases.values()][0]
  entry.at = Date.now() - 61 * 60_000
  const descriptor = await openWithTool(rt, root, 'aged.html')
  const answer = await rt.sideAppEndpoint('side-app-diff', { ...fileBody(descriptor), revision: entry.afterRevision })
  assert.equal(answer.kind, 'unavailable', 'a stale in-memory base must not resurrect as host truth')
})

test('the canvas asset route also refuses content inside harness or team data roots', async (t) => {
  const { root, target: site } = copyFixture(t, 'canvas-basic', 'site')
  const { rt } = harness({ root })
  rt.inData = async path => path.endsWith('secret-data.css')
  write(site, 'secret-data.css', 'body{color:red}')
  const entryReal = await realpath(join(site, 'index.html'))
  const ticket = rt.sideAppInternals.issueTicket({ entryReal, displayPath: 'site/index.html', sessionId: 's1' })
  const response = await rt.sideAppInternals.serveAsset(ticket, `/api/bot-canvas/${ticket.id}/secret-data.css`)
  assert.equal(response.status, 404)
})

test('reader images inside harness or team data roots are refused even when the type is allowed', async (t) => {
  const { root } = copyFixture(t, 'reader-long')
  const { rt } = harness({ root })
  write(root, 'assets/photo.png', 'png')
  rt.inData = async path => path.endsWith('photo.png')
  const descriptor = await openWithTool(rt, root, 'article.md', 'open_reader')
  const image = { app: 'reader', sessionId: 's1', displayPath: 'assets/photo.png', workspaceTag: descriptor.workspaceTag, article: 'article.md' }
  await assert.rejects(
    rt.sideAppEndpoint('side-app-bytes', { file: image }),
    error => error?.code === 'bot/forbidden',
  )
})

test('a renewed preview after ticket expiry always carries a fresh frameUrl, never an unchanged dead address', async (t) => {
  const root = copyFixture(t, 'canvas-basic', 'site').root
  const { rt } = harness({ root })
  const descriptor = await openWithTool(rt, root, 'site/index.html')
  const first = await rt.sideAppEndpoint('side-app-preview', fileBody(descriptor))
  assert.equal(first.kind, 'preview')
  const stale = first.frameUrl
  for (const ticket of rt.sideAppInternals.tickets.values()) ticket.expiresAt = Date.now() - 1
  const renewed = await rt.sideAppEndpoint('side-app-preview', { ...fileBody(descriptor), knownPreviewRevision: first.previewRevision })
  assert.notEqual(renewed.kind, 'unchanged', 'an expired ticket must never answer unchanged with the old address')
  assert.equal(renewed.kind, 'preview')
  assert.notEqual(renewed.frameUrl, stale)
})

test('reader image bytes bind to their own article directory, never to the workspace at large', async (t) => {
  const root = tempRoot(t)
  write(root, 'docs/post.md', '![fig](img/a.png)')
  write(root, 'docs/img/a.png', 'png')
  write(root, 'elsewhere.png', 'png')
  const { rt } = harness({ root })
  const descriptor = await openWithTool(rt, root, 'docs/post.md', 'open_reader')
  const base = { app: 'reader', sessionId: 's1', workspaceTag: descriptor.workspaceTag }

  await assert.rejects(
    rt.sideAppEndpoint('side-app-bytes', { file: { ...base, displayPath: 'docs/img/a.png' } }),
    error => error?.code === 'bot/invalid' && /article/.test(error.message),
    'an image request that names no article is refused',
  )
  const nested = await rt.sideAppEndpoint('side-app-bytes', { file: { ...base, displayPath: 'docs/img/a.png', article: 'docs/post.md' } })
  assert.equal(nested.kind, 'bytes', 'an image inside the article directory serves')
  await assert.rejects(
    rt.sideAppEndpoint('side-app-bytes', { file: { ...base, displayPath: 'elsewhere.png', article: 'docs/post.md' } }),
    error => error?.code === 'bot/forbidden' || error?.code === 'bot/invalid',
    'an image outside the article directory never widens into a workspace read',
  )
  await assert.rejects(
    rt.sideAppEndpoint('side-app-bytes', { file: { ...base, displayPath: 'docs/img/a.png', article: 'docs/img/a.png' } }),
    error => error?.code === 'bot/invalid',
    'the article must be a Markdown document, not the image itself',
  )
  const canvasDescriptor = await openWithTool(rt, root, 'page.html', 'open_canvas').catch(() => undefined)
  write(root, 'page.html', '<h1>x</h1>')
  const canvasOpen = await openWithTool(rt, root, 'page.html')
  await assert.rejects(
    rt.sideAppEndpoint('side-app-bytes', { file: { app: 'canvas', sessionId: 's1', displayPath: 'docs/img/a.png', article: 'docs/post.md', workspaceTag: canvasOpen.workspaceTag } }),
    error => error?.code === 'bot/invalid',
    'a canvas card never reads reader image bytes',
  )
  void canvasDescriptor
})

test('file kind binds the card app: a rewritten displayPath cannot cross canvas and reader types', async (t) => {
  const root = tempRoot(t)
  write(root, 'page.html', '<h1>x</h1>')
  write(root, 'notes.md', '# notes')
  const { rt } = harness({ root })
  const canvasOpen = await openWithTool(rt, root, 'page.html')
  const readerOpen = await openWithTool(rt, root, 'notes.md', 'open_reader')
  await assert.rejects(
    rt.sideAppEndpoint('side-app-read', fileBody({ ...canvasOpen, displayPath: 'notes.md' })),
    error => error?.code === 'bot/invalid' && /HTML/.test(error.message),
    'a canvas card never reads Markdown even when displayPath is rewritten',
  )
  await assert.rejects(
    rt.sideAppEndpoint('side-app-read', fileBody({ ...readerOpen, displayPath: 'page.html' })),
    error => error?.code === 'bot/invalid' && /Markdown/.test(error.message),
    'a reader card never reads HTML even when displayPath is rewritten',
  )
  const own = await rt.sideAppEndpoint('side-app-read', fileBody(canvasOpen))
  assert.equal(own.kind, 'text', 'the original file still reads')
})

test('fixture reader files exercise the extension matrix without weakening .txt refusal', async (t) => {
  const { root } = copyFixture(t, 'reader-long')
  const { rt } = harness({ root })
  for (const [path, ext] of [['article.md', '.md'], ['alias.markdown', '.markdown'], ['component.mdx', '.mdx']]) {
    const descriptor = await openWithTool(rt, root, path, 'open_reader')
    assert.equal(descriptor.app, 'reader')
    const opened = await rt.sideAppEndpoint('side-app-open', { ...fileBody(descriptor), app: 'reader' })
    assert.equal(opened.extension, ext)
  }
  assert.match(await tool(rt, 'open_reader').execute({ path: 'notes.txt' }, execIn('s1', root)), /Reader opens Markdown files/)
})

test('the preview endpoint validates the entry as HTML and as a real regular file', async (t) => {
  const root = tempRoot(t)
  write(root, 'page.html', '<h1>x</h1>')
  write(root, 'notes.md', '# notes')
  write(root, 'asset.js', 'void 0')
  mkdirSync(join(root, 'dir.html'), { recursive: true })
  const { rt } = harness({ root })
  const descriptor = await openWithTool(rt, root, 'page.html')
  await assert.rejects(
    rt.sideAppEndpoint('side-app-preview', fileBody({ ...descriptor, displayPath: 'notes.md' })),
    error => error?.code === 'bot/invalid' && /HTML/.test(error.message),
    'a canvas card rewritten at a Markdown file must not be issued a preview ticket',
  )
  await assert.rejects(
    rt.sideAppEndpoint('side-app-preview', fileBody({ ...descriptor, displayPath: 'asset.js' })),
    error => error?.code === 'bot/invalid' && /HTML/.test(error.message),
    'a canvas card rewritten at a script must not be issued a preview ticket',
  )
  await assert.rejects(
    rt.sideAppEndpoint('side-app-preview', fileBody({ ...descriptor, displayPath: 'dir.html' })),
    error => error?.code === 'bot/invalid' || error?.code === 'bot/not-found',
    'a directory named like HTML is not a previewable entry',
  )
  const live = await rt.sideAppEndpoint('side-app-preview', fileBody(descriptor))
  assert.equal(live.kind, 'preview', 'a real HTML file still previews')
})

test('reader image bytes require the article to exist as a real Markdown file', async (t) => {
  const root = tempRoot(t)
  write(root, 'docs/post.md', '![fig](img/a.png)')
  write(root, 'docs/img/a.png', 'png')
  write(root, 'elsewhere/pic.png', 'png')
  mkdirSync(join(root, 'docs/fake.md'), { recursive: true })
  write(root, 'docs/fake.md/inside.png', 'png')
  const { rt } = harness({ root })
  const descriptor = await openWithTool(rt, root, 'docs/post.md', 'open_reader')
  const base = { app: 'reader', sessionId: 's1', workspaceTag: descriptor.workspaceTag }

  await assert.rejects(
    rt.sideAppEndpoint('side-app-bytes', { file: { ...base, displayPath: 'elsewhere/pic.png', article: 'elsewhere/ghost.md' } }),
    error => error?.code === 'bot/not-found' || error?.code === 'bot/invalid' || error?.code === 'bot/forbidden',
    'a nonexistent article must not anchor a subtree read elsewhere in the workspace',
  )
  await assert.rejects(
    rt.sideAppEndpoint('side-app-bytes', { file: { ...base, displayPath: 'docs/fake.md/inside.png', article: 'docs/fake.md' } }),
    error => error?.code === 'bot/invalid' || error?.code === 'bot/not-found',
    'a directory that merely ends in .md is not an article',
  )
  const real = await rt.sideAppEndpoint('side-app-bytes', { file: { ...base, displayPath: 'docs/img/a.png', article: 'docs/post.md' } })
  assert.equal(real.kind, 'bytes', 'a real article still serves its own images')
})

test('a card whose current authorizing conversation cannot be resolved is refused, never re-anchored to the team root', async (t) => {
  const { root } = copyFixture(t, 'reader-long')
  const { rt, bot } = harness({ root, teamRoot: root, deadSessions: new Set(['dead-current']) })
  const live = await openWithTool(rt, root, 'article.md', 'open_reader')
  bot.sessionId = 'dead-current'
  bot.segments.push({ sessionId: 'dead-part' })
  rt.pastOwners.set('dead-part', { botId: 'b1' })
  // The card is well-formed, its workspace tag matches the team workspace exactly, and
  // the bot behind it still works in the same folder — everything the fallback would
  // need in order to pass. It must still fail: nothing proves the authorizing part is there.
  const historical = { ...live, sessionId: 'dead-part' }
  await assert.rejects(
    rt.sideAppEndpoint('side-app-read', fileBody(historical)),
    error => error?.code === 'bot/not-found' && /no longer here/.test(error.message),
    'an unresolvable current part must be refused rather than re-anchored to the team root',
  )
  const own = await rt.sideAppEndpoint('side-app-read', fileBody(live))
  assert.equal(own.kind, 'text', 'the live conversation still reads')
})

test('diff bases stay separate for two sessions writing the same file', async (t) => {
  const root = tempRoot(t)
  const { rt, fireExecute } = harness({ root })
  rt.chatOwners.set('s2', 'b2')
  write(root, 'shared.html', 'a0')
  const execFor = (sessionId, path) => ({ name: 'edit', arguments: { file_path: path }, agent: { id: sessionId, session: { id: sessionId, header: { cwd: root } } } })
  rt.live.set('s1', { turn: 4 })
  rt.live.set('s2', { turn: 12 })
  const shaOf = text => createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex').slice(0, 24)
  await fireExecute(execFor('s1', 'shared.html'), { value: { before: 'a0', after: 'a1' } })
  await fireExecute(execFor('s2', 'shared.html'), { value: { before: 'a1', after: 'b2' } })
  const descriptor = await openWithTool(rt, root, 'shared.html')
  const first = await rt.sideAppEndpoint('side-app-diff', { ...fileBody(descriptor), revision: shaOf('a1') })
  assert.equal(first.kind, 'host', "a later write from another session must not evict this session's base")
  assert.equal(first.before, 'a0')
  const cross = await rt.sideAppEndpoint('side-app-diff', { ...fileBody({ ...descriptor, sessionId: 's2' }), revision: shaOf('a1') })
  assert.equal(cross.kind, 'unavailable', 'the other session never reads a base that is not its own')
  const second = await rt.sideAppEndpoint('side-app-diff', { ...fileBody({ ...descriptor, sessionId: 's2' }), revision: shaOf('b2') })
  assert.equal(second.kind, 'host', 'the second session keeps its own base for the same path')
  assert.equal(second.before, 'a1')
  assert.equal(second.revision, shaOf('b2'), 'the served revision is this session’s own after text, proven by the match itself')
})

test('the preview scan enforces read-time limits on the entry bytes it hashes', async (t) => {
  const root = tempRoot(t)
  write(root, 'site/index.html', '<h1>small</h1>')
  const { rt } = harness({ root })
  const entryReal = await realpath(join(root, 'site', 'index.html'))
  const ticket = rt.sideAppInternals.issueTicket({ entryReal, displayPath: 'site/index.html', sessionId: 's1' })
  // The ticket was issued for a small entry; the file then grows past the 8 MiB HTML
  // limit. The scan must not hash those bytes wholesale: a read-time limit rejects
  // them, the same way the serve path refuses the file.
  write(root, 'site/index.html', `<${'a'.repeat(8 * 1024 * 1024)}>`)
  await assert.rejects(
    rt.sideAppInternals.previewRevision(ticket),
    error => error?.code === 'bot/too-large' || /too large/i.test(error?.message ?? ''),
    'an entry past the read-time limit must not be hashed into memory',
  )
  const served = await rt.sideAppInternals.serveAsset(ticket, `/api/bot-canvas/${ticket.id}/index.html`)
  assert.equal(served.status, 413, 'the serve path already refuses the same file as too large')
})

test('an entry grown past the limit after opening degrades its preview instead of erroring', async (t) => {
  const root = tempRoot(t)
  write(root, 'page.html', '<h1>small</h1>')
  const { rt } = harness({ root })
  const descriptor = await openWithTool(rt, root, 'page.html')
  write(root, 'page.html', `<${'a'.repeat(8 * 1024 * 1024)}>`)
  const answer = await rt.sideAppEndpoint('side-app-preview', fileBody(descriptor)).catch(error => error)
  assert.equal(
    answer instanceof Error ? 'thrown' : answer.kind,
    'preview-unavailable',
    'the endpoint degrades an oversized entry rather than crashing the preview poll',
  )
})

test('diff bases never merge across unknown turns or broken version chains', async (t) => {
  const root = tempRoot(t)
  const { rt, fireExecute } = harness({ root })
  write(root, 'u.html', 'a0')
  write(root, 'd.html', 'a0')
  const execFor = path => ({ name: 'edit', arguments: { file_path: path }, agent: { id: 's1', session: { id: 's1', header: { cwd: root } } } })
  const entryFor = name => [...rt.sideAppInternals.diffBases.values()].find(item => item.realPath.endsWith(name))

  // No live turn information at all: two writes with unknown turns are not a known
  // shared turn, so the second write's base must start from its own before text.
  await fireExecute(execFor('u.html'), { value: { before: 'a0', after: 'a1' } })
  await fireExecute(execFor('u.html'), { value: { before: 'a1', after: 'a2' } })
  const unknown = entryFor('u.html')
  assert.equal(unknown.before, 'a1', 'writes without a known turn must not merge into one base')
  assert.equal(unknown.after, 'a2')

  // A known turn whose chain is broken — the file changed outside the write tools —
  // cannot merge either: the merged base would describe a text that never existed.
  rt.live.set('s1', { turn: 9 })
  await fireExecute(execFor('d.html'), { value: { before: 'a0', after: 'a1' } })
  await fireExecute(execFor('d.html'), { value: { before: 'X', after: 'a2' } })
  const broken = entryFor('d.html')
  assert.equal(broken.before, 'X', 'a write whose before does not continue the last after starts a fresh base')
  assert.equal(broken.after, 'a2')
  // The positive case in the same breath: a continuous chain in one turn still merges.
  rt.live.set('s1', { turn: 10 })
  await fireExecute(execFor('d.html'), { value: { before: 'a2', after: 'a3' } })
  await fireExecute(execFor('d.html'), { value: { before: 'a3', after: 'a4' } })
  const continuous = entryFor('d.html')
  assert.equal(continuous.before, 'a2', 'continuous writes inside one turn merge from the first before')
  assert.equal(continuous.after, 'a4')
})
