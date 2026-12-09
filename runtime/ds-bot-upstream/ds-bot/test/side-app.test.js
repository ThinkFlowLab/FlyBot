import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { install } from '../src/host/side-app.js'

// A minimal runtime: the realpath helpers behave like folders.js, ownership maps
// hold one Bot chat `s1` working in `root`, and the listeners ctx.on collects are
// fired by hand. A caller needing a real Cordis context (the webServer lifecycle
// tests) passes it in as `ctx`; the hand-fired listeners then stay empty.
function harness({ root, ctx: customCtx } = {}) {
  const listeners = new Map()
  const ctx = customCtx ?? {
    on: (name, listener) => { listeners.set(name, [...(listeners.get(name) ?? []), listener]) },
    effect: () => {},
    get: () => undefined,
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
    resolveAgent: async id => ({ id, session: { id, header: { cwd: root } } }),
    sessionFolder: session => (session?.id === 's1' ? root : undefined),
  }
  install(rt)
  const fireExecute = async (exec, result) => {
    for (const listener of listeners.get('tools/execute') ?? []) {
      await listener(exec, async () => result)
    }
  }
  return { rt, listeners, fireExecute, bot }
}

function fixture(t) {
  // Realpath it at once: every comparison in the module happens on real paths,
  // and macOS tempdirs are symlinks.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-side-app-')))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  return dir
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
  const [json] = text.split('\n')
  return JSON.parse(json)
}

test('open_canvas validates the file, leaves a descriptor and a pending open', async (t) => {
  const root = fixture(t)
  write(root, 'draft.html', '<h1>hi</h1>')
  const { rt } = harness({ root })
  const descriptor = await openWithTool(rt, root, 'draft.html')
  assert.equal(descriptor.v, 1)
  assert.equal(descriptor.app, 'canvas')
  assert.equal(descriptor.sessionId, 's1')
  assert.equal(descriptor.displayPath, 'draft.html')
  assert.equal(typeof descriptor.workspaceTag, 'string')
  assert.equal(rt.sideAppInternals.pendingOpens.size, 1)
  const view = rt.sideAppOpensView()
  assert.equal(view.s1.displayPath, 'draft.html')
  // consumed once
  assert.deepEqual(await rt.sideAppEndpoint('side-app-opened', { openId: view.s1.openId }), { consumed: true })
  assert.deepEqual(await rt.sideAppEndpoint('side-app-opened', { openId: view.s1.openId }), { consumed: false })
})

test('open_canvas refuses wrong extensions, missing files and traversal, registering nothing', async (t) => {
  const root = fixture(t)
  write(root, 'notes.md', '# hi')
  writeFileSync(join(root, 'outside.txt'), 'x')
  const { rt } = harness({ root })
  assert.match(await tool(rt, 'open_canvas').execute({ path: 'notes.md' }, execIn('s1', root)), /Could not open the file: Canvas opens HTML files/)
  assert.match(await tool(rt, 'open_canvas').execute({ path: 'gone.html' }, execIn('s1', root)), /Could not open the file: The file is no longer there/)
  assert.match(await tool(rt, 'open_canvas').execute({ path: '../outside.txt' }, execIn('s1', root)), /Could not open the file: That path leaves the working folder/)
  assert.match(await tool(rt, 'open_canvas').execute({ path: 'https://evil.example/x.html' }, execIn('s1', root)), /not a URL/)
  assert.equal(rt.sideAppInternals.pendingOpens.size, 0)
})

test('open_reader accepts md, markdown and mdx but not txt', async (t) => {
  const root = fixture(t)
  write(root, 'a.md', '# a')
  write(root, 'b.markdown', '# b')
  write(root, 'c.mdx', '# c')
  write(root, 'd.txt', 'd')
  const { rt } = harness({ root })
  for (const path of ['a.md', 'b.markdown', 'c.mdx']) {
    const text = await tool(rt, 'open_reader').execute({ path }, execIn('s1', root))
    assert.match(text, /^Reader opened for /m, path)
  }
  assert.match(await tool(rt, 'open_reader').execute({ path: 'd.txt' }, execIn('s1', root)), /Reader opens Markdown files/)
})

test('background tasks and group sessions cannot open a panel, IM origin included', async (t) => {
  const root = fixture(t)
  write(root, 'draft.html', '<h1>hi</h1>')
  const { rt } = harness({ root })
  rt.taskOwners.set('task1', { botId: 'b1', taskId: 't1' })
  assert.match(await tool(rt, 'open_canvas').execute({ path: 'draft.html' }, execIn('task1', root)), /Background tasks cannot open/)
  rt.groupOwners.set('g1', { botId: 'b1', roomId: 'r1' })
  rt.roomOf = id => (id === 'r1' || id === 'g1' ? { id: 'r1', members: ['b1'] } : undefined)
  assert.match(await tool(rt, 'open_canvas').execute({ path: 'draft.html' }, execIn('g1', root)), /only opens from your own chat/)
  rt.roomHasImOrigin = () => true
  assert.match(await tool(rt, 'open_canvas').execute({ path: 'draft.html' }, execIn('g1', root)), /only opens from your own chat/)
  assert.equal(rt.sideAppInternals.pendingOpens.size, 0)
})

test('side-app-read returns text with a content revision and honors knownRevision', async (t) => {
  const root = fixture(t)
  write(root, 'draft.html', '<h1>one</h1>')
  const { rt } = harness({ root })
  const descriptor = await openWithTool(rt, root, 'draft.html')
  const first = await rt.sideAppEndpoint('side-app-read', fileBody(descriptor))
  assert.equal(first.kind, 'text')
  assert.equal(first.text, '<h1>one</h1>')
  const again = await rt.sideAppEndpoint('side-app-read', fileBody(descriptor, { knownRevision: first.revision }))
  assert.deepEqual(again, { kind: 'unchanged', revision: first.revision })
  await writeFile(join(root, 'draft.html'), '<h1>two</h1>')
  const changed = await rt.sideAppEndpoint('side-app-read', fileBody(descriptor, { knownRevision: first.revision }))
  assert.equal(changed.kind, 'text')
  assert.equal(changed.text, '<h1>two</h1>')
  assert.notEqual(changed.revision, first.revision)
})

test('a same-length rewrite still changes the revision', async (t) => {
  const root = fixture(t)
  write(root, 'draft.html', 'aaaa')
  const { rt } = harness({ root })
  const descriptor = await openWithTool(rt, root, 'draft.html')
  const first = await rt.sideAppEndpoint('side-app-read', fileBody(descriptor))
  await writeFile(join(root, 'draft.html'), 'bbbb')
  const changed = await rt.sideAppEndpoint('side-app-read', fileBody(descriptor, { knownRevision: first.revision }))
  assert.equal(changed.kind, 'text', 'a content revision never collapses same-size writes')
})

test('reads refuse binary and oversized files with the documented error codes', async (t) => {
  const root = fixture(t)
  write(root, 'draft.html', '<h1>hi</h1>')
  const { rt } = harness({ root })
  const descriptor = await openWithTool(rt, root, 'draft.html')
  await writeFile(join(root, 'draft.html'), Buffer.from([0xff, 0xfe, 0x00, 0x61]))
  await assert.rejects(rt.sideAppEndpoint('side-app-read', fileBody(descriptor)), error => error?.code === 'bot/invalid' && /UTF-8/.test(error.message))
  await writeFile(join(root, 'draft.html'), 'x'.repeat(4 * 1024 * 1024 + 1))
  await assert.rejects(rt.sideAppEndpoint('side-app-read', fileBody(descriptor)), error => error?.code === 'bot/too-large')
})

test('a stale workspaceTag is refused as workspace-changed', async (t) => {
  const root = fixture(t)
  write(root, 'draft.html', '<h1>hi</h1>')
  const { rt } = harness({ root })
  const descriptor = await openWithTool(rt, root, 'draft.html')
  const stale = { ...descriptor, workspaceTag: 'deadbeef' }
  await assert.rejects(rt.sideAppEndpoint('side-app-read', fileBody(stale)), error => error?.code === 'bot/workspace-changed')
})

test('endpoint reads cannot escape the root even when the descriptor lies', async (t) => {
  const root = fixture(t)
  write(root, 'draft.html', '<h1>hi</h1>')
  const { rt } = harness({ root })
  const descriptor = await openWithTool(rt, root, 'draft.html')
  const lying = { ...descriptor, displayPath: '../../etc/passwd' }
  await assert.rejects(rt.sideAppEndpoint('side-app-read', fileBody(lying)), error => error?.code === 'bot/forbidden')
  const lyingApp = { ...descriptor, app: 'reader' }
  await assert.rejects(rt.sideAppEndpoint('side-app-preview', fileBody(lyingApp)), error => error?.code === 'bot/invalid')
})

test('write/edit results feed the diff base once per turn, first before to last after', async (t) => {
  const root = fixture(t)
  write(root, 'draft.html', 'v1')
  const { rt, fireExecute } = harness({ root })
  rt.live.set('s1', { turn: 7 })
  const exec = { name: 'edit', arguments: { file_path: 'draft.html' }, agent: { id: 's1', session: { id: 's1', header: { cwd: root } } } }
  await fireExecute(exec, { value: { before: 'v1', after: 'v2' } })
  await fireExecute(exec, { value: { before: 'v2', after: 'v3' } })
  // The module keys bases by the real path as the platform spells it; tests must
  // seed with the same key, never a hand-folded one (Linux does not fold case).
  const entries = [...rt.sideAppInternals.diffBases.entries()]
  assert.equal(entries.length, 1)
  const [baseKey, entry] = entries[0]
  assert.equal(entry.before, 'v1')
  assert.equal(entry.after, 'v3')
  assert.equal(entry.turn, 7)
  // served only when the requested revision matches the captured after text.
  // The tag must come from the same production path the endpoints use: realpath
  // normalization of a raw root string is not reproducible on every Windows fs.
  const { rt: rt2 } = harness({ root })
  rt2.sideAppInternals.diffBases.set(baseKey, entry)
  const root2 = await rt2.sideAppInternals.workRootOf({ id: 's1', header: { cwd: root } })
  const descriptor = { app: 'canvas', sessionId: 's1', displayPath: 'draft.html', workspaceTag: rt2.sideAppInternals.rootTag(root2) }
  const miss = await rt2.sideAppEndpoint('side-app-diff', { file: descriptor, revision: 'nope' })
  assert.equal(miss.kind, 'unavailable')
  const hit = await rt2.sideAppEndpoint('side-app-diff', { file: descriptor, revision: entry.afterRevision })
  assert.equal(hit.kind, 'host')
  assert.equal(hit.before, 'v1')
})

test('created files use an empty before as their base', async (t) => {
  const root = fixture(t)
  write(root, 'draft.html', 'x')
  const { rt, fireExecute } = harness({ root })
  rt.live.set('s1', { turn: 1 })
  const exec = { name: 'write', arguments: { file_path: 'draft.html' }, agent: { id: 's1', session: { id: 's1', header: { cwd: root } } } }
  await fireExecute(exec, { value: { before: null, after: 'whole file' } })
  const entries = [...rt.sideAppInternals.diffBases.values()]
  assert.equal(entries.length, 1)
  assert.equal(entries[0].before, '')
  assert.equal(entries[0].after, 'whole file')
})

test('apply_patch per-file changes feed bases for each written file', async (t) => {
  const root = fixture(t)
  write(root, 'one.html', 'a')
  write(root, 'two.html', 'b')
  const { rt, fireExecute } = harness({ root })
  rt.live.set('s1', { turn: 3 })
  const exec = { name: 'apply_patch', arguments: { patch: '***' }, agent: { id: 's1', session: { id: 's1', header: { cwd: root } } } }
  await fireExecute(exec, {
    value: {
      operations: [
        { changes: [{ path: join(root, 'one.html'), before: 'a', after: 'a2' }] },
        { changes: [{ path: join(root, 'two.html'), before: null, after: 'b2' }, { path: join(root, 'gone.html'), before: 'x', after: null }] },
      ],
    },
  })
  const bases = [...rt.sideAppInternals.diffBases.values()]
  assert.equal(bases.length, 2, 'deletions produce no base and each file gets its own entry')
  assert.deepEqual(bases.map(entry => [entry.before, entry.after]).sort(), [['', 'b2'], ['a', 'a2']])
})

test('failed writes and writes outside the root leave no base', async (t) => {
  const root = fixture(t)
  const { rt, fireExecute } = harness({ root })
  const exec = { name: 'edit', arguments: { file_path: 'draft.html' }, agent: { id: 's1', session: { id: 's1', header: { cwd: root } } } }
  await fireExecute(exec, { isError: true, value: { before: 'a', after: 'b' } })
  await fireExecute({ ...exec, arguments: { file_path: '../elsewhere.html' } }, { value: { before: 'a', after: 'b' } })
  assert.equal(rt.sideAppInternals.diffBases.size, 0)
})

test('preview tickets serve the entry and same-directory assets with the CSP', async (t) => {
  const root = fixture(t)
  write(root, 'page/draft.html', '<link rel="stylesheet" href="style.css"><h1>hi</h1>')
  write(root, 'page/style.css', 'body{color:red}')
  const { rt } = harness({ root })
  const ticket = rt.sideAppInternals.issueTicket({ entryReal: await realpath(join(root, 'page', 'draft.html')), displayPath: 'page/draft.html', sessionId: 's1' })
  const serve = path => rt.sideAppInternals.serveAsset(ticket, `/api/bot-canvas/${ticket.id}/${path}`)
  const entry = await serve('draft.html')
  assert.equal(entry.status, 200)
  assert.equal(entry.headers.get('content-type'), 'text/html; charset=utf-8')
  const csp = entry.headers.get('content-security-policy')
  assert.match(csp, /connect-src 'none'/)
  assert.match(csp, /default-src 'none'/)
  assert.match(csp, /form-action 'none'/)
  assert.equal(entry.headers.get('referrer-policy'), 'no-referrer')
  assert.equal((await entry.text()).includes('<h1>hi</h1>'), true)
  const css = await serve('style.css')
  assert.equal(css.status, 200)
  assert.equal(css.headers.get('content-type'), 'text/css; charset=utf-8')
})

test('the canvas route never serves traversal, dotfiles, secrets or disallowed types', async (t) => {
  const root = fixture(t)
  write(root, 'page/draft.html', '<h1>hi</h1>')
  write(root, 'page/secret.pem', 'PRIVATE KEY')
  write(root, 'page/.env', 'TOKEN=1')
  write(root, 'page/data.bin', '\x00\x01')
  write(root, 'outside.html', '<h1>out</h1>')
  const { rt } = harness({ root })
  const ticket = rt.sideAppInternals.issueTicket({ entryReal: await realpath(join(root, 'page', 'draft.html')), displayPath: 'page/draft.html', sessionId: 's1' })
  const serve = path => rt.sideAppInternals.serveAsset(ticket, `/api/bot-canvas/${ticket.id}/${path}`)
  assert.equal((await serve('secret.pem')).status, 404)
  assert.equal((await serve('.env')).status, 404)
  assert.equal((await serve('data.bin')).status, 404, 'unlisted extension')
  assert.equal((await serve('../outside.html')).status, 404, 'traversal never escapes the entry directory')
  assert.equal((await serve(encodeURIComponent('../outside.html'))).status, 404)
  assert.equal((await serve('sub/../../outside.html')).status, 404)
  assert.equal((await serve('')).status, 404, 'no directory listing')
})

test('symlink and junction escapes are refused even when the link itself sits inside the tree', async (t) => {
  const root = fixture(t)
  write(root, 'page/draft.html', '<h1>hi</h1>')
  const outside = mkdtempSync(join(tmpdir(), 'ds-bot-side-out-'))
  t.after(() => rmSync(outside, { recursive: true, force: true, maxRetries: 5 }))
  writeFileSync(join(outside, 'stolen.txt'), 'top secret')
  let linked = false
  try {
    symlinkSync(join(outside, 'stolen.txt'), join(root, 'page', 'linked.txt'))
    linked = true
  } catch {
    try {
      // Directory junctions need no privilege on Windows; the escape vector is the same.
      symlinkSync(outside, join(root, 'page', 'linked-dir'), 'junction')
      linked = true
    } catch (error) {
      t.skip(`links unavailable here: ${error.message}`)
      return
    }
  }
  assert.equal(linked, true)
  const { rt } = harness({ root })
  const ticket = rt.sideAppInternals.issueTicket({ entryReal: await realpath(join(root, 'page', 'draft.html')), displayPath: 'page/draft.html', sessionId: 's1' })
  for (const rel of ['linked.txt', 'linked-dir/stolen.txt']) {
    const response = await rt.sideAppInternals.serveAsset(ticket, `/api/bot-canvas/${ticket.id}/${rel}`)
    assert.equal(response.status, 404, `${rel} must not escape the tree`)
  }
})

test('expired tickets answer nothing and renewal only extends a live ticket', async (t) => {
  const root = fixture(t)
  write(root, 'page/draft.html', '<h1>hi</h1>')
  const { rt } = harness({ root })
  const ticket = rt.sideAppInternals.issueTicket({ entryReal: await realpath(join(root, 'page', 'draft.html')), displayPath: 'page/draft.html', sessionId: 's1' })
  assert.ok(rt.sideAppInternals.renewTicket(ticket.id, 's1'))
  assert.equal(rt.sideAppInternals.renewTicket(ticket.id, 'other-session'), undefined, 'another session cannot renew it')
  ticket.expiresAt = Date.now() - 1
  assert.equal(rt.sideAppInternals.renewTicket(ticket.id, 's1'), undefined, 'an expired ticket stays dead')
  assert.equal(rt.sideAppInternals.tickets.has(ticket.id), false)
})

test('the preview revision follows entry bytes and asset changes', async (t) => {
  const root = fixture(t)
  write(root, 'page/draft.html', '<h1>one</h1>')
  write(root, 'page/app.js', 'console.log(1)')
  const { rt } = harness({ root })
  const ticket = rt.sideAppInternals.issueTicket({ entryReal: await realpath(join(root, 'page', 'draft.html')), displayPath: 'page/draft.html', sessionId: 's1' })
  const first = await rt.sideAppInternals.previewRevision(ticket)
  const same = await rt.sideAppInternals.previewRevision(ticket)
  assert.equal(same.revision, first.revision)
  await writeFile(join(root, 'page', 'app.js'), 'console.log(2)')
  const changed = await rt.sideAppInternals.previewRevision(ticket)
  assert.notEqual(changed.revision, first.revision, 'asset bytes participate in the preview revision')
  await writeFile(join(root, 'page', 'draft.html'), '<h1>two</h1>')
  const entryChanged = await rt.sideAppInternals.previewRevision(ticket)
  assert.notEqual(entryChanged.revision, changed.revision)
})

test('side-app-preview issues a ticketed frameUrl and honors knownPreviewRevision', async (t) => {
  const root = fixture(t)
  write(root, 'draft.html', '<h1>hi</h1>')
  const { rt } = harness({ root })
  const descriptor = await openWithTool(rt, root, 'draft.html')
  const first = await rt.sideAppEndpoint('side-app-preview', fileBody(descriptor))
  assert.equal(first.kind, 'preview')
  assert.match(first.frameUrl, new RegExp(`^/api/bot-canvas/[^/]+/${encodeURIComponent('draft.html')}$`))
  assert.equal(typeof first.expiresAt, 'number')
  const again = await rt.sideAppEndpoint('side-app-preview', fileBody(descriptor, { knownPreviewRevision: first.previewRevision }))
  assert.equal(again.kind, 'unchanged')
  assert.equal(again.previewRevision, first.previewRevision)
  await writeFile(join(root, 'draft.html'), '<h1>changed</h1>')
  const changed = await rt.sideAppEndpoint('side-app-preview', fileBody(descriptor, { knownPreviewRevision: first.previewRevision }))
  assert.equal(changed.kind, 'preview')
})

test('side-app-open revalidates and reports size limits honestly', async (t) => {
  const root = fixture(t)
  write(root, 'draft.html', '<h1>hi</h1>')
  const { rt } = harness({ root })
  const descriptor = await openWithTool(rt, root, 'draft.html')
  const answer = await rt.sideAppEndpoint('side-app-open', { ...fileBody(descriptor), app: 'canvas' })
  assert.equal(answer.file.displayPath, 'draft.html')
  assert.equal(answer.previewAvailable, true)
  assert.equal(answer.textLimited, false)
  assert.equal(typeof answer.revision, 'string')
  await assert.rejects(rt.sideAppEndpoint('side-app-open', { ...fileBody(descriptor), app: 'reader' }), error => error?.code === 'bot/invalid')
})

test('the tab argument lands in the descriptor and bad values die at schema validation', async (t) => {
  const root = fixture(t)
  write(root, 'draft.html', '<h1>hi</h1>')
  const { rt } = harness({ root })
  const text = await tool(rt, 'open_canvas').execute({ path: 'draft.html', tab: 'source' }, execIn('s1', root))
  assert.equal(JSON.parse(text.split('\n')[0]).tab, 'source')
  await assert.rejects(tool(rt, 'open_canvas').execute({ path: 'draft.html', tab: 'weird' }, execIn('s1', root)), /must be one of/)
})

test('isUtf8 accepts real text and rejects truncation and surrogates', async (t) => {
  const root = fixture(t)
  const { rt } = harness({ root })
  const { isUtf8 } = rt.sideAppInternals
  assert.equal(isUtf8(Buffer.from('hello 世界 ✓', 'utf8')), true)
  assert.equal(isUtf8(Buffer.from([0xe4, 0xb8])), false, 'truncated sequence')
  assert.equal(isUtf8(Buffer.from([0xed, 0xa0, 0x80])), false, 'lone surrogate half')
  assert.equal(isUtf8(Buffer.from([0x61, 0xff, 0x62])), false)
})

test('side-app-bytes serves whitelisted images and refuses other types, escapes and oversized files', async (t) => {
  const root = fixture(t)
  write(root, 'guide.md', '# guide')
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  writeFileSync(join(root, 'pic.png'), png)
  write(root, 'page.html', '<h1>x</h1>')
  write(root, '.env', 'TOKEN=1')
  write(root, 'cert.pem', 'KEY')
  const { rt } = harness({ root })
  const descriptor = await openWithTool(rt, root, 'guide.md', 'open_reader')
  const image = { app: 'reader', sessionId: 's1', displayPath: 'pic.png', workspaceTag: descriptor.workspaceTag, article: 'guide.md' }
  const first = await rt.sideAppEndpoint('side-app-bytes', { file: image })
  assert.equal(first.kind, 'bytes')
  assert.equal(first.mime, 'image/png')
  assert.equal(Buffer.from(first.data, 'base64').equals(png), true)
  assert.deepEqual(await rt.sideAppEndpoint('side-app-bytes', { file: image, knownRevision: first.revision }), { kind: 'unchanged', revision: first.revision })
  write(root, 'badge.svg', '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
  for (const rel of ['page.html', '.env', 'cert.pem', 'guide.md', 'badge.svg']) {
    await assert.rejects(
      rt.sideAppEndpoint('side-app-bytes', { file: { ...image, displayPath: rel } }),
      error => error?.code === 'bot/invalid' && /image files/.test(error.message),
      `${rel} must not be served as bytes`,
    )
  }
  await assert.rejects(
    rt.sideAppEndpoint('side-app-bytes', { file: { ...image, displayPath: '../outside.png' } }),
    error => error?.code === 'bot/forbidden',
  )
  writeFileSync(join(root, 'huge.png'), Buffer.alloc(4 * 1024 * 1024 + 1, 1))
  await assert.rejects(
    rt.sideAppEndpoint('side-app-bytes', { file: { ...image, displayPath: 'huge.png' } }),
    error => error?.code === 'bot/too-large',
  )
  const wrongTag = await rt.sideAppEndpoint('side-app-bytes', { file: { ...image, workspaceTag: 'wrong' } }).catch(error => error)
  assert.equal(wrongTag.code, 'bot/workspace-changed')
})

test('side-app-bytes accepts the body the Reader sends for an image beside a nested article', async (t) => {
  const root = fixture(t)
  mkdirSync(join(root, 'docs', 'img'), { recursive: true })
  write(root, 'docs/post.md', '![fig](img/a.png)')
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  writeFileSync(join(root, 'docs', 'img', 'a.png'), png)
  const { rt } = harness({ root })
  const descriptor = await openWithTool(rt, root, 'docs/post.md', 'open_reader')
  // Shape of ds-bot/src/client/side-file-source.js fetchImage: sessionId beside `file`, not inside it.
  const body = { sessionId: 's1', file: { app: descriptor.app, displayPath: 'docs/img/a.png', workspaceTag: descriptor.workspaceTag, article: 'docs/post.md' } }
  const got = await rt.sideAppEndpoint('side-app-bytes', body)
  assert.equal(got.kind, 'bytes')
  assert.equal(got.mime, 'image/png')
  assert.equal(Buffer.from(got.data, 'base64').equals(png), true)
  assert.deepEqual(await rt.sideAppEndpoint('side-app-bytes', { ...body, knownRevision: got.revision }), { kind: 'unchanged', revision: got.revision })
})

test('the channel routes side-app endpoints and unknown ones fail closed', async (t) => {
  const root = fixture(t)
  write(root, 'draft.html', '<h1>hi</h1>')
  const { rt } = harness({ root })
  await assert.rejects(rt.sideAppEndpoint('side-app-nope', {}), error => error?.code === 'bot/not-found')
  // consumption is idempotent and unknown opens never fail the caller
  assert.deepEqual(await rt.sideAppEndpoint('side-app-opened', { openId: 'never-issued' }), { consumed: false })
  assert.deepEqual(await rt.sideAppEndpoint('side-app-opened', {}), { consumed: false })
})

test('tools are listed for the team catalog and count as user-facing instant work', async () => {
  const { TEAM_TOOLS, USER_UI_TOOLS, INSTANT_WORK_TOOLS } = await import('../src/host/constants.js')
  assert.ok(TEAM_TOOLS.includes('open_canvas') && TEAM_TOOLS.includes('open_reader'))
  assert.ok(USER_UI_TOOLS.has('open_canvas') && USER_UI_TOOLS.has('open_reader'))
  assert.ok(INSTANT_WORK_TOOLS.has('open_canvas') && INSTANT_WORK_TOOLS.has('open_reader'))
})

test('a card from an earlier own-chat part reopens through the current part', async (t) => {
  const root = fixture(t)
  write(root, 'draft.html', '<h1>hi</h1>')
  const { rt, bot } = harness({ root })
  const live = await openWithTool(rt, root, 'draft.html')
  bot.segments.push({ sessionId: 'old-part' })
  rt.pastOwners.set('old-part', { botId: 'b1' })
  const resolved = []
  const resolveLive = rt.resolveAgent
  rt.resolveAgent = async (id) => {
    resolved.push(id)
    if (id === 'old-part') throw Object.assign(new Error('Session unavailable'), { code: 'session/not-found' })
    return resolveLive(id)
  }
  const historical = { ...live, sessionId: 'old-part' }
  const read = await rt.sideAppEndpoint('side-app-read', fileBody(historical))
  assert.equal(read.kind, 'text')
  assert.equal(read.text, '<h1>hi</h1>')
  assert.equal(resolved.includes('old-part'), false, 'the archived part itself is never the authorization root')
  assert.equal(resolved[0], 's1', 'the current part of the same thread authorizes the card')
})

test('an earlier own-chat part card refuses after the current folder changes', async (t) => {
  const root = fixture(t)
  const otherRoot = fixture(t)
  write(root, 'draft.html', '<h1>hi</h1>')
  const { rt, bot } = harness({ root })
  const live = await openWithTool(rt, root, 'draft.html')
  bot.segments.push({ sessionId: 'old-part' })
  rt.pastOwners.set('old-part', { botId: 'b1' })
  rt.resolveAgent = async id => ({ id, session: { id, header: { cwd: otherRoot } } })
  rt.sessionFolder = session => session?.header?.cwd
  const historical = { ...live, sessionId: 'old-part' }
  await assert.rejects(
    rt.sideAppEndpoint('side-app-read', fileBody(historical)),
    error => error?.code === 'bot/workspace-changed',
  )
})

test('a card written by a task part is refused instead of re-entering the foreground chat', async (t) => {
  const root = fixture(t)
  write(root, 'draft.html', '<h1>hi</h1>')
  const { rt, bot } = harness({ root })
  const live = await openWithTool(rt, root, 'draft.html')
  bot.tasks = [{ id: 'task-one', sessionId: 'task-current', status: 'running', segments: [{ sessionId: 'old-task-part' }] }]
  rt.pastOwners.set('old-task-part', { botId: 'b1' })
  const historical = { ...live, sessionId: 'old-task-part' }
  await assert.rejects(
    rt.sideAppEndpoint('side-app-read', fileBody(historical)),
    error => error?.code === 'bot/not-found' && /Unknown session/.test(error.message),
  )
})

test('endpoint cards for group, room and task sessions are refused', async (t) => {
  const root = fixture(t)
  write(root, 'draft.html', '<h1>hi</h1>')
  const { rt } = harness({ root })
  const descriptor = await openWithTool(rt, root, 'draft.html')
  const refusesUnknown = async sessionId => assert.rejects(
    rt.sideAppEndpoint('side-app-read', fileBody({ ...descriptor, sessionId })),
    error => error?.code === 'bot/not-found' && /Unknown session/.test(error.message),
    `${sessionId} must not authorize a Side App read`,
  )
  rt.groupOwners.set('group-session', { botId: 'b1', roomId: 'r1' })
  rt.chatOwners.set('group-session', 'b1')
  await refusesUnknown('group-session')
  rt.roomOf = id => (id === 'room-session' ? { id: 'r1', sessionId: 'room-session' } : undefined)
  rt.chatOwners.set('room-session', 'b1')
  await refusesUnknown('room-session')
  rt.taskOwners.set('task-session', { botId: 'b1', taskId: 'task-one' })
  rt.chatOwners.set('task-session', 'b1')
  await refusesUnknown('task-session')
  rt.pastOwners.set('old-group-part', { botId: 'b1', roomId: 'r1' })
  await refusesUnknown('old-group-part')
})

test('files inside a private Bot folder are refused before reading', async (t) => {
  const root = fixture(t)
  write(root, 'draft.html', '<h1>hi</h1>')
  const { rt } = harness({ root })
  const descriptor = await openWithTool(rt, root, 'draft.html')
  rt.privateOwnerOf = async () => ({ id: 'private-bot', name: 'Diary' })
  await assert.rejects(
    rt.sideAppEndpoint('side-app-read', fileBody(descriptor)),
    error => error?.code === 'bot/forbidden' && /private Bot/.test(error.message),
  )
})

test('private Bot assets are neither served nor hashed into the preview revision', async (t) => {
  const root = fixture(t)
  write(root, 'page/draft.html', '<h1>hi</h1>')
  write(root, 'page/secret.js', 'window.secret = 1')
  write(root, 'page/open.js', 'window.openValue = 1')
  const { rt } = harness({ root })
  const owner = { id: 'private-bot', name: 'Diary' }
  rt.privateOwnerOf = async path => (path.endsWith('secret.js') ? owner : undefined)
  const ticket = rt.sideAppInternals.issueTicket({ entryReal: await realpath(join(root, 'page', 'draft.html')), displayPath: 'page/draft.html', sessionId: 's1', ownerBot: 'b1' })
  const serve = path => rt.sideAppInternals.serveAsset(ticket, `/api/bot-canvas/${ticket.id}/${path}`)
  assert.equal((await serve('secret.js')).status, 404, 'a private asset never serves')
  assert.equal((await serve('open.js')).status, 200, 'an open asset still serves')
  const first = await rt.sideAppInternals.previewRevision(ticket)
  await writeFile(join(root, 'page', 'secret.js'), 'window.secret = 2')
  const second = await rt.sideAppInternals.previewRevision(ticket)
  assert.equal(second.revision, first.revision, 'private file bytes stay out of the scan')
  await writeFile(join(root, 'page', 'open.js'), 'window.openValue = 2')
  const third = await rt.sideAppInternals.previewRevision(ticket)
  assert.notEqual(third.revision, first.revision, 'open assets still participate in the revision')
})

test('a directory owned by a private Bot is skipped before its files are walked', async (t) => {
  const root = fixture(t)
  write(root, 'page/draft.html', '<h1>hi</h1>')
  write(root, 'page/closed/inside.js', 'window.inside = 1')
  const { rt } = harness({ root })
  const closedReal = await realpath(join(root, 'page', 'closed'))
  const owner = { id: 'private-bot', name: 'Diary' }
  rt.privateOwnerOf = async path => (path === closedReal ? owner : undefined)
  const ticket = rt.sideAppInternals.issueTicket({ entryReal: await realpath(join(root, 'page', 'draft.html')), displayPath: 'page/draft.html', sessionId: 's1', ownerBot: 'b1' })
  const first = await rt.sideAppInternals.previewRevision(ticket)
  await writeFile(join(root, 'page', 'closed', 'inside.js'), 'window.inside = 2')
  const second = await rt.sideAppInternals.previewRevision(ticket)
  assert.equal(second.revision, first.revision, 'the closed directory is pruned before its children can enter the hash')
})

test('canvas refuses hidden and credential entries up front while reader stays unaffected', async (t) => {
  const root = fixture(t)
  write(root, '.draft.html', '<h1>hidden</h1>')
  write(root, '.git/entry.html', '<h1>git</h1>')
  write(root, '.hidden/index.html', '<h1>dot folder</h1>')
  write(root, '.notes.md', '# hidden notes')
  write(root, 'normal.html', '<h1>normal</h1>')
  const { rt } = harness({ root })
  assert.match(await tool(rt, 'open_canvas').execute({ path: '.draft.html' }, execIn('s1', root)), /hidden or credential files/)
  assert.match(await tool(rt, 'open_canvas').execute({ path: '.git/entry.html' }, execIn('s1', root)), /hidden or credential files/)
  assert.match(await tool(rt, 'open_canvas').execute({ path: '.hidden/index.html' }, execIn('s1', root)), /hidden or credential files/, 'a plain dot directory is a hidden entry even though no name in it is a credential')
  const normal = await openWithTool(rt, root, 'normal.html')
  for (const displayPath of ['.draft.html', '.git/entry.html', '.hidden/index.html']) {
    await assert.rejects(
      rt.sideAppEndpoint('side-app-open', { ...fileBody({ ...normal, displayPath }), app: 'canvas' }),
      error => error?.code === 'bot/forbidden' && /hidden or credential files/.test(error.message),
      `${displayPath} must be refused before a preview can open`,
    )
  }
  const reader = await tool(rt, 'open_reader').execute({ path: '.notes.md' }, execIn('s1', root))
  assert.match(reader, /^Reader opened for /m, 'Reader does not take the Canvas-only hidden-entry rule')
})

test('authorized extra project folders open and read normally, and cards invalidate once the extra folder is removed', async (t) => {
  const root = fixture(t)
  const extra = fixture(t)
  write(extra, 'docs/spec.md', '# Extra folder spec\n\nBody text.\n')
  const { rt } = harness({ root })
  let extras = [extra]
  rt.extraDirsOfSession = () => extras
  const raw = await tool(rt, 'open_reader').execute({ path: join(extra, 'docs', 'spec.md') }, execIn('s1', root))
  assert.match(raw, /^Reader opened for docs\/spec\.md/m)
  const descriptor = JSON.parse(raw.split('\n', 1)[0])
  assert.equal(descriptor.displayPath, 'docs/spec.md')
  assert.notEqual(descriptor.workspaceTag, rt.sideAppInternals.rootTag(await realpath(root)))
  const read = await rt.sideAppEndpoint('side-app-read', fileBody(descriptor))
  assert.equal(read.kind, 'text')
  assert.match(read.text, /Extra folder spec/)
  // Once the extra folder is revoked, the old card stops working immediately.
  extras = []
  await assert.rejects(
    rt.sideAppEndpoint('side-app-read', fileBody(descriptor)),
    error => error?.code === 'bot/workspace-changed',
  )
})

test('side-app-open opens workspace files directly by path and optional authorized root', async (t) => {
  const root = fixture(t)
  const extra = fixture(t)
  const outside = fixture(t)
  write(root, 'demo/index.html', '<h1>Canvas</h1>')
  write(extra, 'notes/plan.md', '# Plan\n\nDetails.\n')
  write(outside, 'secret.md', '# Secret\n')
  const { rt } = harness({ root })
  rt.extraDirsOfSession = () => [extra]

  const canvasRes = await rt.sideAppEndpoint('side-app-open', { app: 'canvas', sessionId: 's1', path: 'demo/index.html' })
  assert.equal(canvasRes.file.app, 'canvas')
  assert.equal(canvasRes.file.displayPath, 'demo/index.html')
  assert.equal(canvasRes.file.workspaceTag, rt.sideAppInternals.rootTag(await realpath(root)))

  const readerRes = await rt.sideAppEndpoint('side-app-open', { app: 'reader', sessionId: 's1', path: 'notes/plan.md', root: extra })
  assert.equal(readerRes.file.app, 'reader')
  assert.equal(readerRes.file.displayPath, 'notes/plan.md')
  assert.equal(readerRes.file.workspaceTag, rt.sideAppInternals.rootTag(await realpath(extra)))

  await assert.rejects(
    rt.sideAppEndpoint('side-app-open', { app: 'reader', sessionId: 's1', path: 'secret.md', root: outside }),
    error => error?.code === 'bot/forbidden',
  )
  await assert.rejects(
    rt.sideAppEndpoint('side-app-open', { app: 'canvas', sessionId: 's1', path: 'notes/plan.md', root: extra }),
    error => error?.code === 'bot/invalid',
  )
})

test('consecutive opens in the same session are surfaced FIFO instead of dropping earlier opens', async (t) => {
  const root = fixture(t)
  write(root, 'a.html', '<h1>A</h1>')
  write(root, 'b.md', '# B\n')
  const { rt } = harness({ root })
  await tool(rt, 'open_canvas').execute({ path: 'a.html' }, execIn('s1', root))
  await tool(rt, 'open_reader').execute({ path: 'b.md' }, execIn('s1', root))
  const firstView = rt.sideAppOpensView()
  assert.equal(firstView.s1.displayPath, 'a.html')
  assert.deepEqual(await rt.sideAppEndpoint('side-app-opened', { openId: firstView.s1.openId, claimant: 'win-a' }), { consumed: true })
  // Winning claimant retrying after a dropped HTTP response is idempotent, while another window is rejected.
  assert.deepEqual(await rt.sideAppEndpoint('side-app-opened', { openId: firstView.s1.openId, claimant: 'win-a' }), { consumed: true })
  assert.deepEqual(await rt.sideAppEndpoint('side-app-opened', { openId: firstView.s1.openId, claimant: 'win-b' }), { consumed: false })
  const secondView = rt.sideAppOpensView()
  assert.equal(secondView.s1.displayPath, 'b.md')
  assert.deepEqual(await rt.sideAppEndpoint('side-app-opened', { openId: secondView.s1.openId, claimant: 'win-a' }), { consumed: true })
  assert.deepEqual(rt.sideAppOpensView(), {})
})


// ---- webServer lifecycle: the Canvas route follows the service, not install time ----
//
// These run install() inside a real Cordis plugin fiber. The WebServer service in
// the harness is a plain object provided through `ctx.provide`, exactly the shape
// the webserver package publishes (register returns a disposer; duplicate paths
// throw). What they prove is the fiber contract install() relies on: the route is
// live exactly while a webServer instance is active, never twice, never leaked.

async function until(condition, message) {
  for (let tick = 0; tick < 400; tick += 1) {
    if (await condition()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.fail(`timed out waiting: ${message}`)
}

function fakeWebServer() {
  const routes = new Map()
  return {
    routes,
    register(route) {
      if (routes.has(route.path)) throw new Error(`duplicate ${route.kind} route "${route.path}"`)
      routes.set(route.path, route)
      return () => { routes.delete(route.path) }
    },
    getOrigin: () => 'http://unit.test',
  }
}

async function cordisHost(t) {
  const { Context } = await import('@deepseek-ai/cordis')
  const root = new Context()
  t.after(() => root.fiber.dispose())
  return root
}

// Starts install(rt) inside a fiber of its own, the way dsh loads the ds-bot
// plugin: disposing that fiber (an in-place reload) must retire everything
// install() ever registered.
async function installInPlugin(t, root) {
  let fiberCtx
  const fiber = root.plugin({
    name: 'ds-bot-under-test',
    apply(c) {
      fiberCtx = c
      harness({ root: fixture(t), ctx: c })
    },
  })
  await fiber
  return { fiber, ctx: fiberCtx }
}

test('a webServer provided before install mounts the canvas route', async (t) => {
  const root = await cordisHost(t)
  const web = fakeWebServer()
  root.provide('webServer', web)
  await installInPlugin(t, root)
  await until(() => web.routes.has('/api/bot-canvas'), 'canvas route on the already-provided webServer')
  const route = web.routes.get('/api/bot-canvas')
  assert.equal(route.kind, 'prefix')
  assert.equal(typeof route.handler, 'function')
  assert.equal(web.routes.size, 1, 'exactly one registration, never doubled')
})

test('a webServer provided after install mounts the canvas route dynamically', async (t) => {
  const root = await cordisHost(t)
  await installInPlugin(t, root)
  // Registration must not happen while no webServer exists; nothing may throw.
  const web = fakeWebServer()
  assert.equal(web.routes.size, 0)
  root.provide('webServer', web)
  await until(() => web.routes.has('/api/bot-canvas'), 'canvas route registered after the late webServer arrived')
  assert.equal(web.routes.size, 1)
})

test('replacing the webServer unregisters the old route and re-registers on the new instance', async (t) => {
  const root = await cordisHost(t)
  await installInPlugin(t, root)
  // The webServer lives on a fiber of its own, as the WebServer service does in
  // the harness: disposing that fiber reproduces an in-place service reload.
  const first = fakeWebServer()
  let providerFiber = root.plugin({ name: 'webserver-provider', apply(c) { c.provide('webServer', first) } })
  await providerFiber
  await until(() => first.routes.has('/api/bot-canvas'), 'canvas route on the first webServer')
  await providerFiber.dispose()
  await until(() => !first.routes.has('/api/bot-canvas'), 'the retired webServer no longer carries the route')
  assert.equal(first.routes.size, 0, 'the old instance is left with no leaked handler')
  const second = fakeWebServer()
  providerFiber = root.plugin({ name: 'webserver-provider', apply(c) { c.provide('webServer', second) } })
  await providerFiber
  await until(() => second.routes.has('/api/bot-canvas'), 'canvas route re-registered on the replacement webServer')
  assert.equal(second.routes.size, 1, 'the replacement carries exactly one route — the duplicate-registration throw would have failed the fiber')
  assert.equal(first.routes.size, 0, 'the old instance stays clean after the handover')
})

test('disposing the ds-bot plugin fiber unregisters the canvas route', async (t) => {
  const root = await cordisHost(t)
  const web = fakeWebServer()
  root.provide('webServer', web)
  const { fiber } = await installInPlugin(t, root)
  await until(() => web.routes.has('/api/bot-canvas'), 'canvas route before teardown')
  await fiber.dispose()
  await until(() => !web.routes.has('/api/bot-canvas'), 'the route is gone once ds-bot is gone')
  assert.equal(web.routes.size, 0)
})

test('the lightweight mock fallback registers exactly once through ctx.get and ctx.effect', async (t) => {
  const web = fakeWebServer()
  const effects = []
  const ctx = {
    on: () => {},
    // Real Cordis effects execute immediately and hand back the collected
    // disposer; this mock keeps the same shape so the fallback path is honest.
    effect: (execute, label) => { effects.push({ dispose: execute(), label }) },
    get: name => (name === 'webServer' ? web : undefined),
  }
  harness({ root: fixture(t), ctx })
  assert.equal(web.routes.size, 1, 'a mock without ctx.inject still mounts the route at install time')
  const route = effects.find(effect => effect.label === 'ds-bot: canvas route')
  assert.equal(typeof route?.dispose, 'function', 'the registration effect hands back the webServer disposer')
  route.dispose()
  assert.equal(web.routes.size, 0, 'the fallback disposer unregisters the route')
})

test('ctx.inject wins over the fallback when both inject and get exist, so nothing registers twice', async (t) => {
  const web = fakeWebServer()
  let injected
  let attachFn
  const ctx = {
    on: () => {},
    effect: (execute) => { execute() },
    inject(deps, fn) { injected = deps; attachFn = fn },
    get: name => (name === 'webServer' ? web : undefined),
  }
  harness({ root: fixture(t), ctx })
  assert.deepEqual(injected, ['webServer'])
  assert.equal(web.routes.size, 0, 'the fallback must not also register — a second prefix route would throw')
  attachFn({ webServer: web, effect: execute => execute() })
  assert.equal(web.routes.size, 1, 'exactly one registration after the injection resolves')
})

test('a webServer without register is skipped instead of throwing', async (t) => {
  const ctx = {
    on: () => {},
    effect: (execute) => { execute() },
    get: name => (name === 'webServer' ? {} : undefined),
  }
  harness({ root: fixture(t), ctx })
  assert.equal(true, true, 'install completes with the route simply absent')
})
