import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { gateScope } from '../../src/host/browser/gate.js'
import { mountBrowserPlugin } from '../../src/host/browser/mount.js'
import { openBotBrowser } from '../../src/host/browser/session.js'
import { toolDefs as taskTools } from '../../src/host/browser/task.js'

// The Chromium the tests drive: Playwright's own build, or another one named in BROWSER_EXECUTABLE_PATH.
const browserOptions = process.env.BROWSER_EXECUTABLE_PATH ? { executablePath: process.env.BROWSER_EXECUTABLE_PATH } : {}

function pageHtml() {
  return `
      <form method="post" action="/unlabeled">
        <input type="submit">
      </form>
      <form method="post" action="/submit">
        <input name="message" aria-label="Post message">
        <button type="submit">Publish</button>
      </form>
      <form method="get" action="/filter">
        <input name="query" aria-label="Filter query">
        <button type="submit">Filter</button>
      </form>
      <a href="/link">Read link</a>
      <button type="button" onclick="fetch('/delete', {method:'POST'}).then(() => document.querySelector('#status').textContent = 'Deleted')">Delete</button>
      <button type="button" onclick="document.querySelector('#status').textContent = 'Paid'">Pay now</button>
      <input autocomplete="cc-number" aria-label="Card number" oninput="document.querySelector('#card-status').textContent = this.value">
      <p id="card-status">empty</p>
      <input type="file" aria-label="Upload file" onchange="document.querySelector('#status').textContent = this.files[0]?.name ?? ''">
      <a href="/download">Download report</a>
      <form method="post" action="/hang">
        <button type="submit">Publish delayed</button>
      </form>
      <form method="post" action="/hang" target="_blank">
        <button type="submit">Publish delayed blank</button>
      </form>
      <form method="post" action="/submit" target="_blank">
        <button type="submit">Publish blank</button>
      </form>
      <form method="post" action="/redirect-submit">
        <button type="submit">Publish redirected</button>
      </form>
      <form method="post" action="/receipt-submit">
        <button type="submit">Publish receipt</button>
      </form>
      <form method="post" action="/reset-submit">
        <button type="submit">Publish reset</button>
      </form>
      <form method="post" action="/xtruncate" target="_blank">
        <button type="submit">Publish cross blank</button>
      </form>
      <form method="post" action="/truncate" target="_blank">
        <button type="submit">Publish broken blank</button>
      </form>
      <p id="status"></p>
    `
}

async function fixtureServer() {
  const counters = { submit: 0, filter: 0, hang: 0, truncate: 0, redirect: 0, confirm: 0, reset: 0, unlabeled: 0, upload: 0, delete: 0, deleteA: 0, deleteB: 0 }
  const uploads = []
  const sockets = new Set()
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? '/', `http://${request.headers.host}`).pathname
    const html = (title, body = '') => {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      response.end(`<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`)
    }
    if (path === '/') {
      html('Write safety', pageHtml())
    } else if (path === '/stop-form') {
      html('Stop form', `<form method="post" action="/hang">
        <button type="submit">Publish stopped</button>
      </form>
      <script>document.querySelector('form').addEventListener('submit', () => setTimeout(() => window.stop(), 300))</script>`)
    } else if (path === '/supersede-form') {
      html('Superseded form', `<form method="post" action="/hang">
        <button type="submit">Publish superseded</button>
      </form>
      <script>document.querySelector('form').addEventListener('submit', () => setTimeout(() => { window.location.href = '/' }, 300))</script>`)
    } else if (path === '/iframe-form') {
      html('Iframe form', `<iframe name="hidden" style="display:none"></iframe>
      <form method="post" action="/hang" target="hidden">
        <button type="submit">Publish framed</button>
      </form>
      <script>document.querySelector('form').addEventListener('submit', () => setTimeout(() => document.querySelector('iframe').remove(), 300))</script>`)
    } else if (path === '/closepop-form') {
      html('Popup close form', `<form method="post" action="/redir-close-hang" target="closepop">
        <button type="submit">Publish closed popup</button>
      </form>
      <script>document.querySelector('form').addEventListener('submit', () => setTimeout(() => {
        const popup = window.open('', 'closepop')
        if (popup) popup.close()
      }, 300))</script>`)
    } else if (path === '/redir-close-hang' && request.method === 'POST') {
      counters.redirclose = (counters.redirclose ?? 0) + 1
      request.resume()
      // The redirect answer is delayed just long enough for the write's request
      // listeners to attach to the popup, but still reaches it before the page
      // closes the window: the follow-up navigation starts and is then aborted
      // mid-flight by the close.
      request.on('end', () => setTimeout(() => {
        response.writeHead(302, { location: '/hang-get' })
        response.end()
      }, 150))
    } else if (path === '/hang-get') {
      // The navigation target the popup is closed in the middle of.
      counters.hangget = (counters.hangget ?? 0) + 1
      request.resume()
    } else if (path === '/confirm-iframe' && request.method === 'POST') {
      counters.confirmed = (counters.confirmed ?? 0) + 1
      request.resume()
      request.on('end', () => html('Confirmed', '<p>Saved</p><iframe src="/slow-stream"></iframe>'))
    } else if (path === '/confirm-iframe-form') {
      html('Iframe confirmation form', `<form method="post" action="/confirm-iframe">
        <button type="submit">Publish confirmed iframe</button>
      </form>`)
    } else if (path === '/slow-stream') {
      // A same-origin iframe that starts streaming inside the confirmation document
      // and never finishes: it belongs to the result page, not to the write.
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      response.write('<!doctype html><html><body>stream')
    } else if (path === '/bigform') {
      const pad = Number.parseInt(new URL(request.url ?? '/', `http://${request.headers.host}`).searchParams.get('pad') ?? '10', 10)
      html('Big form', `<div>${'A'.repeat(pad)}</div><a href="/link">Read more</a>`)
    } else if (path === '/same-tab-truncate-form') {
      html('Truncate form', `<form method="post" action="/drop-before-headers">
        <button type="submit">Publish broken same tab</button>
      </form>`)
    } else if (path === '/drop-before-headers' && request.method === 'POST') {
      request.resume()
      request.on('end', () => request.socket.destroy())
    } else if (path === '/upload-on-change') {
      html('Immediate upload', `<input type="file" aria-label="Send file" onchange="fetch('/upload', {method:'POST', body:this.files[0]})">`)
    } else if (path === '/review-form') {
      html('Review form',
        '<button form="review" name="audience" value="public" formaction="/submit" formmethod="post" formenctype="text/plain" formtarget="_self">Publish reviewed</button>' +
        '<form id="review" method="get" action="/unlabeled"><input name="message" aria-label="Review message">' +
        '<select name="recipients" multiple aria-label="Recipients"><option selected value="alice">Alice</option><option selected value="bob">Bob</option><option value="eve">Eve</option></select><button type="button" onclick="fetch(&quot;/upload&quot;, {method: &quot;POST&quot;, body: &quot;script payload&quot;})">Send scripted</button></form>' +
        `<button type="button" onclick="document.querySelector('[form=review]').setAttribute('formaction', '/unlabeled')">Change destination</button>` +
        `<button type="button" onclick="document.querySelector('[form=review]').setAttribute('formmethod', 'get')">Change method</button>`)
    } else if (path === '/intercept-form') {
      const mode = new URL(request.url, 'http://localhost').searchParams.get('mode')
      const handler = mode === 'inline' ? ' onsubmit="replace(event)"' : ''
      const listen = mode === 'listener' ? "document.querySelector('form').addEventListener('submit', replace)"
        : mode === 'delegated' ? "document.addEventListener('submit', replace)" : ''
      html('Intercepted form', '<form method="post" action="/submit"' + handler + '><input name="message" value="nominal payload"><button type="submit">Publish intercepted</button></form>' +
        '<script>function replace(event) { event.preventDefault(); fetch("/upload", {method: "POST", body: "different payload"}) }; ' + listen + '</script>')
    } else if (path === '/submit' && request.method === 'POST') {
      counters.submit += 1
      request.resume()
      request.on('end', () => html('Submitted', '<p>Saved</p>'))
    } else if (path === '/redirect-submit' && request.method === 'POST') {
      counters.redirect += 1
      request.resume()
      request.on('end', () => {
        response.writeHead(302, { location: '/confirm-slow' })
        response.end()
      })
    } else if (path === '/receipt-submit' && request.method === 'POST') {
      counters.receipt = (counters.receipt ?? 0) + 1
      request.resume()
      request.on('end', () => {
        response.writeHead(302, { location: '/download' })
        response.end()
      })
    } else if (path === '/xtruncate' && request.method === 'POST') {
      // A write whose outcome lives on another origin: the response redirects
      // cross-origin and then dies mid-body.
      counters.xtruncate = (counters.xtruncate ?? 0) + 1
      request.resume()
      request.on('end', () => {
        response.writeHead(302, { location: 'http://' + request.headers.host.replace('127.0.0.1', 'localhost') + '/truncate' })
        response.end()
      })
    } else if (path === '/reset-submit' && request.method === 'POST') {
      counters.reset += 1
      request.resume()
      request.on('end', () => {
        response.writeHead(205)
        response.end()
      })
    } else if (path === '/confirm-slow') {
      counters.confirm += 1
      request.resume()
    } else if (path === '/unlabeled' && request.method === 'POST') {
      counters.unlabeled += 1
      request.resume()
      request.on('end', () => html('Submitted', '<p>Submitted</p>'))
    } else if (path === '/upload' && request.method === 'POST') {
      counters.upload += 1
      request.resume()
      const chunks = []
      request.on('data', chunk => chunks.push(chunk))
      request.on('end', () => { uploads.push(Buffer.concat(chunks).toString()); html('Uploaded', '<p>Uploaded</p>') })
    } else if (path === '/delete' && request.method === 'POST') {
      counters.delete += 1
      const item = new URL(request.url ?? '/', `http://${request.headers.host}`).searchParams.get('item')
      if (item === 'A') counters.deleteA += 1
      if (item === 'B') counters.deleteB += 1
      request.resume()
      request.on('end', () => { response.writeHead(204); response.end() })
    } else if (path === '/delete-items') {
      html('Delete items', `
        <div><p>Item A</p><button type="button" onclick="fetch('/delete?item=A', {method:'POST'})">Delete</button></div>
        <div><p>Item B</p><button type="button" onclick="fetch('/delete?item=B', {method:'POST'})">Delete</button></div>
      `)
    } else if (path === '/filter') {
      counters.filter += 1
      html('Filtered', '<p>Filtered</p>')
    } else if (path === '/link') {
      html('Link target', '<p>Link opened</p>')
    } else if (path === '/cross-download') {
      const external = 'http://' + request.headers.host.replace('127.0.0.1', 'localhost') + '/download'
      html('External downloads', '<a href="' + external + '">Download external</a><a href="/download-redirect">Download redirected</a><a download="inline.txt" href="data:text/plain,inline-private-data">Download inline</a>')
    } else if (path === '/download-redirect') {
      response.writeHead(302, { location: 'http://' + request.headers.host.replace('127.0.0.1', 'localhost') + '/download' })
      response.end()
    } else if (path === '/redirect-metadata') {
      response.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' })
      response.end()
    } else if (path === '/redirect-mapped-metadata') {
      response.writeHead(302, { location: 'http://[::ffff:169.254.169.254]/latest/meta-data/' })
      response.end()
    } else if (path === '/redirect-dns-metadata') {
      response.writeHead(302, { location: 'http://rebind-meta.example/latest/meta-data/' })
      response.end()
    } else if (path === '/cors-ok') {
      counters.filter += 1
      response.writeHead(200, { 'content-type': 'text/plain', 'access-control-allow-origin': '*', 'cache-control': 'no-store' })
      response.end('ok')
    } else if (path === '/ws-check') {
      const localWs = `ws://${request.headers.host}/ws-ok`
      const port = new URL(`http://${request.headers.host}`).port
      html('WebSocket check', `<p id="out">pending</p><script>
        (async () => {
          const probe = url => new Promise(resolve => {
            const ws = new WebSocket(url)
            ws.onopen = () => { ws.close(); resolve('open') }
            ws.onclose = e => resolve('close:' + e.code)
            ws.onerror = () => {}
          })
          const a = await probe(${JSON.stringify(localWs)})
          const b = await probe('ws://169.254.169.254/ws')
          const c = await probe('ws://rebind-meta.example/ws')
          const workerCode = \`
            const probe = url => new Promise(resolve => {
              const ws = new WebSocket(url)
              const timer = setTimeout(() => { try { ws.close() } catch {} resolve('timeout') }, 3000)
              ws.onopen = () => { clearTimeout(timer); ws.close(); resolve('open') }
              ws.onclose = e => { clearTimeout(timer); resolve('closed') }
              ws.onerror = () => {}
            })
            Promise.all([
              probe(\${JSON.stringify(${JSON.stringify(localWs)})}),
              probe('ws://169.254.169.254/ws'),
              probe('ws://rebind-meta.example/ws'),
            ]).then(r => postMessage(r.join('|')))
          \`
          const workerRes = await new Promise(resolve => {
            const w = new Worker(URL.createObjectURL(new Blob([workerCode], { type: 'application/javascript' })))
            w.onmessage = e => { w.terminate(); resolve(e.data) }
          })
          const flipRes = await fetch('http://rebind-flip.example:${port}/cors-ok').then(r => 'http:' + r.status).catch(() => 'blocked')
          const pinnedRes = await fetch('http://pinned-ok.example:${port}/cors-ok').then(r => 'http:' + r.status).catch(() => 'blocked')
          document.querySelector('#out').textContent = [a, b, c, workerRes, flipRes, pinnedRes].join(' / ')
        })()
      </script>`)
    } else if (path === '/download') {
      response.writeHead(200, {
        'content-type': 'text/plain',
        'content-disposition': 'attachment; filename="report.txt"',
      })
      response.end('download contents')
    } else if (path === '/download-concurrent') {
      const value = new URL(request.url ?? '/', `http://${request.headers.host}`).searchParams.get('value') ?? ''
      response.writeHead(200, {
        'content-type': 'text/plain',
        'content-disposition': 'attachment; filename="report.txt"',
        'content-length': Buffer.byteLength(value),
      })
      setTimeout(() => response.end(value), 25)
    } else if (path === '/download-fail') {
      response.writeHead(200, {
        'content-type': 'text/plain',
        'content-disposition': 'attachment; filename="unfinished.txt"',
        'content-length': '1000',
      })
      response.write('partial')
      setTimeout(() => request.socket.destroy(), 25)
    } else if (path === '/hang' && request.method === 'POST') {
      // A write whose outcome stays unknown: the server receives it in full and
      // never answers. The teardown closes the socket.
      counters.hang += 1
      request.resume()
      request.on('end', () => {})
    } else if (path === '/truncate') {
      // The response starts and dies in the middle of the body: the navigation
      // commits but no complete document ever arrives.
      counters.truncate += 1
      request.resume()
      const truncateBody = () => {
        response.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'content-length': '1000',
        })
        response.write('<!doctype html><html><body>Still waiting', () => request.socket.destroy())
      }
      if (request.method === 'POST') request.on('end', truncateBody)
      else truncateBody()
    } else {
      response.writeHead(404)
      response.end()
    }
  })
  server.on('connection', socket => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  server.on('upgrade', (request, socket) => {
    const key = request.headers['sec-websocket-key']
    if (typeof key !== 'string') {
      socket.destroy()
      return
    }
    const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    socket.on('error', () => {})
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const url = `http://127.0.0.1:${address.port}/`
  return {
    url,
    counters,
    uploads,
    async close() {
      for (const socket of sockets) socket.destroy()
      await new Promise(resolve => server.close(resolve))
    },
  }
}

// After a page loads a new document, Playwright prefixes its refs (f2e9 instead of e9).
function findRefs(snapshot, label) {
  return snapshot.split('\n')
    .filter(value => value.match(/"([^"]*)"/)?.[1] === label && /\[ref=(?:f\d+)?e\d+\]/.test(value))
    .map(line => line.match(/\[ref=((?:f\d+)?e\d+)\]/)?.[1])
}

function findRef(snapshot, label) {
  const ref = findRefs(snapshot, label)[0]
  assert.ok(ref, `no snapshot ref for ${label} in:\n${snapshot}`)
  return ref
}

async function waitFor(check) {
  const deadline = Date.now() + 3_000
  while (!check()) {
    if (Date.now() >= deadline) throw new Error('fixture did not observe the expected request')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

// `roots(profileRoot)`: the folders an upload may come from. Newer cases pass an
// action timeout before either an options object or the roots shorthand.
async function setup(t, timeoutOrOptions = {}, rootsOrOptions) {
  const timed = typeof timeoutOrOptions === 'number'
  const supplied = timed
    ? typeof rootsOrOptions === 'function' ? { roots: rootsOrOptions } : rootsOrOptions ?? {}
    : timeoutOrOptions
  const { roots, ...options } = supplied
  const fixture = await fixtureServer()
  let profileRoot
  let session
  t.after(async () => {
    try {
      // The server goes first: its open sockets are what hanging navigations wait on,
      // and the browser context closes slowly while they are held.
      await fixture.close()
    } finally {
      await session?.close().catch(() => {})
      if (profileRoot) await rm(profileRoot, { recursive: true, force: true })
    }
  })
  profileRoot = await mkdtemp(join(tmpdir(), 'browser-write-safety-'))
  session = await openBotBrowser({
    botId: `test-${process.pid}-${Date.now()}`,
    profileRoot,
    downloadDir: join(profileRoot, 'downloads'),
    ...browserOptions,
    ...(timed ? { actionTimeout: timeoutOrOptions } : {}),
    ...options,
    ...(roots ? { uploadRoots: async () => roots(profileRoot) } : {}),
  })
  return { fixture, profileRoot, session }
}

async function mountedDownloadAndUpload(t, rootsFor) {
  const fixture = await fixtureServer()
  const profileRoot = await mkdtemp(join(tmpdir(), 'browser-mounted-download-'))
  const { roots, ...destinations } = rootsFor(profileRoot)
  await Promise.all(roots.map(root => mkdir(root, { recursive: true })))
  let cleanup
  let tool
  t.after(async () => {
    await cleanup?.()
    await fixture.close()
    await rm(profileRoot, { recursive: true, force: true })
  })
  mountBrowserPlugin({
    effect(create) { cleanup = create() },
    tools: { register(value) { tool = value } },
  }, {
    toolDefs: [{
      name: 'browser_open',
      needsBrowser: true,
      async execute(args, { session }) {
        const downloaded = await session.open(args.downloadUrl)
        const snapshot = await session.open(args.pageUrl)
        const uploaded = await session.upload(findRef(snapshot, 'Upload file'), [args.path])
        return `${downloaded}\n${uploaded}`
      },
    }],
    defineTool: value => value,
    keyOf: async () => 'bot',
    profileRoot,
    downloadRoot: join(profileRoot, 'legacy-downloads'),
    downloadRoots: async () => roots,
    uploadRoots: async () => roots,
    headless: true,
    ...browserOptions,
  })
  const result = await tool.execute({
    downloadUrl: new URL('download', fixture.url).href,
    pageUrl: fixture.url,
    path: join(roots[0], 'report.txt'),
  }, { agent: { id: 'bot' } })
  return { ...destinations, result }
}

test('unlabeled POST submits, GET forms, and links are not gated', async (t) => {
  const { fixture, session } = await setup(t)
  const actions = []
  const gate = action => { actions.push(action) }

  let snapshot = await session.open(fixture.url)
  await gateScope.run(gate, () => session.click(findRef(snapshot, 'Submit')))
  await waitFor(() => fixture.counters.unlabeled === 1)
  assert.equal(actions.length, 0)

  snapshot = await session.open(fixture.url)
  await gateScope.run(gate, () => session.click(findRef(snapshot, 'Filter')))
  await waitFor(() => fixture.counters.filter === 1)
  assert.equal(actions.length, 0)

  snapshot = await session.open(fixture.url)
  await gateScope.run(gate, () => session.click(findRef(snapshot, 'Read link')))
  assert.equal(actions.length, 0)
})

test('delete requires a checked second click even when confirm is passed first', async (t) => {
  const { fixture, session } = await setup(t)
  const actions = []
  const gate = action => { actions.push(action) }
  let snapshot = await session.open(fixture.url)
  let ref = findRef(snapshot, 'Delete')

  let result = await gateScope.run(gate, () => session.click(ref))
  assert.match(result, /This would delete "Delete".*Nothing was deleted yet/)
  assert.equal(actions.length, 0)
  assert.equal(fixture.counters.delete, 0)
  assert.doesNotMatch(result, /Deleted/)

  snapshot = await session.open(fixture.url)
  ref = findRef(snapshot, 'Delete')
  result = await gateScope.run(gate, () => session.click(ref, { confirm: true }))
  assert.match(result, /This would delete "Delete".*Nothing was deleted yet/)
  assert.equal(actions.length, 0)
  assert.equal(fixture.counters.delete, 0)
  assert.doesNotMatch(result, /Deleted/)

  ref = findRef(result, 'Delete')
  result = await gateScope.run(gate, () => session.click(ref, { confirm: true }))
  assert.equal(actions.length, 1)
  assert.equal(actions[0].kind, 'delete')
  assert.equal(actions[0].label, 'Delete')
  assert.match(result, /Deleted/)
  await waitFor(() => fixture.counters.delete === 1)
})

test('delete confirmation is bound to the clicked element', async (t) => {
  const { fixture, session } = await setup(t)
  const actions = []
  const gate = action => { actions.push(action) }
  let snapshot = await session.open(new URL('delete-items', fixture.url).href)
  let refs = findRefs(snapshot, 'Delete')
  assert.equal(refs.length, 2)

  let result = await gateScope.run(gate, () => session.click(refs[0]))
  assert.match(result, /This would delete "Delete".*Nothing was deleted yet/)
  assert.equal(fixture.counters.deleteA, 0)
  assert.equal(fixture.counters.deleteB, 0)

  refs = findRefs(result, 'Delete')
  result = await gateScope.run(gate, () => session.click(refs[1], { confirm: true }))
  assert.match(result, /This would delete "Delete".*Nothing was deleted yet/)
  assert.equal(fixture.counters.deleteA, 0)
  assert.equal(fixture.counters.deleteB, 0)
  assert.equal(actions.length, 0)

  refs = findRefs(result, 'Delete')
  result = await gateScope.run(gate, () => session.click(refs[1], { confirm: true }))
  await waitFor(() => fixture.counters.deleteB === 1)
  assert.equal(fixture.counters.deleteA, 0)
  assert.equal(fixture.counters.deleteB, 1)
  assert.equal(actions.length, 1)
  assert.equal(actions[0].kind, 'delete')
})

test('payment buttons are refused and card details are never typed', async (t) => {
  const { fixture, session } = await setup(t)
  const snapshot = await session.open(fixture.url)
  await assert.rejects(
    session.click(findRef(snapshot, 'Pay now')),
    /This looks like a payment \("Pay now" on 127\.0\.0\.1\).*call browser_handoff with reason "payment".*Nothing was done\./,
  )
  await assert.rejects(
    session.type(findRef(snapshot, 'Card number'), '4111111111111111'),
    /Payment details are entered by the user.*Nothing was typed\./,
  )
  const after = await session.snapshotText()
  assert.match(after, /empty/)
  assert.doesNotMatch(after, /4111111111111111/)
  assert.doesNotMatch(after, /Paid/)
})

test('Bot handoff can resume, while user takeover blocks browser actions', async t => {
  let hold = null
  const { fixture, session } = await setup(t, {
    getHold: () => hold,
    onHold: value => { hold = value },
  })
  const snapshot = await session.open(fixture.url)
  assert.match(session.handoff('login', 'Sign in'), /Waiting for the user/)
  assert.equal(hold.by, 'bot')
  await assert.rejects(session.click(findRef(snapshot, 'Read link')), /browser is waiting for the user/)
  assert.equal(session.resume(), 'The browser is yours again.')
  assert.equal(hold, null)

  hold = { by: 'user', reason: 'takeover', note: '' }
  assert.throws(() => session.resume(), /Only the user can give it back/)
  await assert.rejects(session.snapshotText(), /The user has taken over this browser/)
  await assert.rejects(session.open(fixture.url), /The user has taken over this browser/)
  hold = null
  assert.match(await session.open(fixture.url), /Write safety/)
})

test('POST submit clicks are gated before the server receives them', async (t) => {
  const { fixture, session } = await setup(t)
  let allowed = true
  const actions = []
  const gate = action => {
    actions.push(action)
    if (!allowed) throw new Error('approval denied')
  }

  let snapshot = await session.open(fixture.url)
  await gateScope.run(gate, () => session.click(findRef(snapshot, 'Publish')))
  await waitFor(() => fixture.counters.submit === 1)
  assert.equal(actions.length, 1)
  assert.equal(actions[0].kind, 'post')

  allowed = false
  snapshot = await session.open(fixture.url)
  await assert.rejects(
    gateScope.run(gate, () => session.click(findRef(snapshot, 'Publish'))),
    /approval denied/,
  )
  assert.equal(fixture.counters.submit, 1)
  assert.equal(actions.length, 2)

  snapshot = await session.open(fixture.url)
  await session.click(findRef(snapshot, 'Publish'))
  await waitFor(() => fixture.counters.submit === 2)
  assert.equal(actions.length, 2)
})

test('type with submit gates POST forms but not GET forms', async (t) => {
  const { fixture, session } = await setup(t)
  const actions = []
  const gate = action => { actions.push(action) }

  let snapshot = await session.open(fixture.url)
  await gateScope.run(gate, () => session.type(findRef(snapshot, 'Post message'), 'hello', true))
  await waitFor(() => fixture.counters.submit === 1)
  assert.equal(actions.length, 1)
  assert.equal(actions[0].kind, 'post')

  snapshot = await session.open(fixture.url)
  await session.type(findRef(snapshot, 'Post message'), 'hello')
  await gateScope.run(gate, () => session.press('Enter'))
  await waitFor(() => fixture.counters.submit === 2)
  assert.equal(actions.length, 2)

  snapshot = await session.open(fixture.url)
  await gateScope.run(gate, () => session.type(findRef(snapshot, 'Filter query'), 'lamp', true))
  await waitFor(() => fixture.counters.filter === 1)
  assert.equal(actions.length, 2)
})

test('a scripted Send button inside a form requires manual approval', async t => {
  const { fixture, session } = await setup(t, 1500)
  const snapshot = await session.open(new URL('review-form', fixture.url).href)
  const ref = findRef(snapshot, 'Send scripted')
  const actions = []
  await assert.rejects(gateScope.run(action => {
    actions.push(action)
    if (!action.evidenceComplete) throw new Error('manual approval required')
  }, () => session.click(ref)), /manual approval required/)
  assert.equal(actions.length, 1)
  assert.equal(actions[0].kind, 'post')
  assert.equal(actions[0].evidenceComplete, false)
  assert.equal(fixture.counters.upload, 0)
  assert.equal(fixture.counters.submit, 0)
  await gateScope.run(() => {}, () => session.click(ref))
  await waitFor(() => fixture.counters.upload === 1)
  assert.equal(fixture.counters.submit, 0, 'the handler does not submit the surrounding form')
})

for (const mode of ['inline', 'listener', 'delegated']) test('native submit intercepted by ' + mode + ' script stays manual', async t => {
  const { fixture, session } = await setup(t, 1500)
  const snapshot = await session.open(new URL('intercept-form?mode=' + mode, fixture.url).href)
  const ref = findRef(snapshot, 'Publish intercepted')
  const actions = []
  await assert.rejects(gateScope.run(action => {
    actions.push(action)
    if (!action.evidenceComplete) throw new Error('manual approval required')
  }, () => session.click(ref)), /manual approval required/)
  assert.equal(actions[0].destination, new URL('submit', fixture.url).href)
  assert.equal(actions[0].fields.find(field => field.name === 'message').value, 'nominal payload')
  assert.equal(actions[0].evidenceComplete, false)
  assert.equal(fixture.counters.submit, 0)
  assert.equal(fixture.counters.upload, 0)
  await gateScope.run(() => {}, () => session.click(ref))
  await waitFor(() => fixture.uploads.length === 1)
  assert.deepEqual(fixture.uploads, ['different payload'])
  assert.equal(fixture.counters.submit, 0)
})

for (const mode of ['type', 'press']) test(mode + ' Enter describes the nominal submitter and recipients for manual approval', async t => {
  const { fixture, session } = await setup(t, 1500)
  const snapshot = await session.open(new URL('review-form', fixture.url).href)
  const ref = findRef(snapshot, 'Review message')
  const actions = []
  if (mode === 'press') await session.type(ref, 'hello')
  await gateScope.run(action => { actions.push(action) }, () => mode === 'type' ? session.type(ref, 'hello', true) : session.press('Enter'))
  await waitFor(() => fixture.counters.submit === 1)
  assert.equal(fixture.counters.unlabeled, 0)
  assert.equal(actions.length, 1)
  const action = actions[0]
  assert.equal(action.destination, new URL('submit', fixture.url).href)
  assert.equal(action.method, 'post')
  assert.equal(action.enctype, 'text/plain')
  assert.equal(action.target, '_self')
  assert.equal(action.evidenceComplete, false)
  assert.deepEqual(action.fields.find(field => field.name === 'recipients').value, ['alice', 'bob'])
  assert.equal(action.fields.find(field => field.name === 'audience').value, 'public')
})

for (const change of ['recipients', 'destination', 'method']) test('pending form approval rejects changed ' + change, async t => {
  const { fixture, session } = await setup(t, 1500)
  const snapshot = await session.open(new URL('review-form', fixture.url).href)
  const gate = async action => {
    assert.equal(action.evidenceComplete, false)
    if (change === 'recipients') await session.select(findRef(snapshot, 'Recipients'), ['alice', 'eve'])
    else {
      await session.click(findRef(snapshot, 'Change ' + change))
      await session.type(findRef(snapshot, 'Review message'), 'hello')
    }
  }
  await assert.rejects(gateScope.run(gate, () => session.type(findRef(snapshot, 'Review message'), 'hello', true)), /action changed while approval was pending/)
  assert.equal(fixture.counters.submit, 0)
  assert.equal(fixture.counters.unlabeled, 0)
})

test('download execution stays in the reviewed directory when configuration changes', async t => {
  let destination
  const { fixture, profileRoot, session } = await setup(t, 1500, { downloadDir: async () => destination })
  const reviewed = join(profileRoot, 'reviewed')
  const changed = join(profileRoot, 'changed')
  destination = reviewed
  const result = await gateScope.run(action => {
    assert.equal(action.directory, reviewed)
    destination = changed
  }, () => session.open(new URL('download', fixture.url).href))
  assert.ok(result.includes(join(reviewed, 'report.txt')))
  assert.equal(await readFile(join(reviewed, 'report.txt'), 'utf8'), 'download contents')
  await assert.rejects(readdir(changed), { code: 'ENOENT' })
})

test('unknown POST results block repeats until the page is observed', { timeout: 15_000 }, async (t) => {
  const { fixture, session } = await setup(t, 1500)
  const actions = []
  const gate = action => { actions.push(action) }
  const snapshot = await session.open(fixture.url)
  const ref = findRef(snapshot, 'Publish delayed')

  const result = await gateScope.run(gate, () => session.click(ref))
  assert.match(result, /was sent, but its result is unknown/)
  assert.match(result, /Do not repeat it/)
  assert.equal(fixture.counters.hang, 1)
  assert.equal(actions.length, 1)

  await assert.rejects(
    gateScope.run(gate, () => session.click(ref)),
    /An earlier "Publish delayed" action.*Do not repeat it unless the page shows it did not go through/,
  )
  assert.equal(fixture.counters.hang, 1)
  assert.equal(actions.length, 1)

  // A tab whose navigation never finishes stops answering renderer protocol calls,
  // so it cannot be snapshotted while it hangs. Re-navigating cancels the pending
  // navigation, brings the renderer back, and the returned snapshot counts as the
  // observation that lifts the lock.
  const recovered = await session.open(fixture.url)
  await gateScope.run(gate, () => session.click(findRef(recovered, 'Publish delayed')))
  assert.equal(actions.length, 2)
  assert.equal(fixture.counters.hang, 2)
})

test('a bare numeric ref resolves its frame-qualified form after navigation', async (t) => {
  const { fixture, session } = await setup(t)
  const gate = () => {}
  let snapshot = await session.open(fixture.url)
  snapshot = await gateScope.run(gate, () => session.click(findRef(snapshot, 'Read link')))
  snapshot = await session.open(fixture.url)
  const qualified = findRef(snapshot, 'Publish')
  assert.match(qualified, /^f\d+e\d+$/)
  const bare = qualified.match(/e(\d+)$/)[1]
  await assert.rejects(session.click(`e${bare}`), /No element e\d+\./)
  await gateScope.run(gate, () => session.click(bare))
  await waitFor(() => fixture.counters.submit === 1)
})

test('a hanging target=_blank POST blocks its repeat until the page is observed', { timeout: 15_000 }, async (t) => {
  const { fixture, session } = await setup(t, 1500)
  const actions = []
  const gate = action => { actions.push(action) }
  const snapshot = await session.open(fixture.url)
  const ref = findRef(snapshot, 'Publish delayed blank')
  const result = await gateScope.run(gate, () => session.click(ref))
  assert.match(result, /was sent, but its result is unknown/)
  assert.match(result, /Do not repeat it/)
  assert.equal(fixture.counters.hang, 1)
  assert.equal(actions.length, 1)
  assert.match(result, /Title: /)

  // Step one: repeating the write is blocked before it reaches the gate or the
  // server. No snapshot or tab switch may happen first: both would count as
  // observing the page, which is exactly what the lock waits for. The new tab
  // may not even exist as a page while its navigation never commits; the lock
  // must hold either way.
  await assert.rejects(
    gateScope.run(gate, () => session.click(ref)),
    /An earlier "Publish delayed blank" action.*Do not repeat it unless the page shows it did not go through/,
  )
  assert.equal(fixture.counters.hang, 1)
  assert.equal(actions.length, 1)

  // Step two: observing the page lifts the lock, so the same click is gated again
  // and the server sees the repeated write.
  await session.snapshotText()
  const originalTab = (await session.tabs()).findIndex(tab => tab.url === fixture.url)
  assert.notEqual(originalTab, -1)
  const page = await session.selectTab(originalTab)
  await gateScope.run(gate, () => session.click(findRef(page, 'Publish delayed blank')))
  assert.equal(actions.length, 2)
  await waitFor(() => fixture.counters.hang === 2)
})

test('a target=_blank POST whose response dies mid-body is reported as unknown', { timeout: 15_000 }, async (t) => {
  const { fixture, session } = await setup(t, 1500)
  const actions = []
  const gate = action => { actions.push(action) }
  const snapshot = await session.open(fixture.url)
  const ref = findRef(snapshot, 'Publish broken blank')
  const result = await gateScope.run(gate, () => session.click(ref))
  assert.match(result, /was sent, but its result is unknown/)
  assert.match(result, /Do not repeat it/)
  assert.equal(fixture.counters.truncate, 1)
  assert.equal(actions.length, 1)

  // The repeat is blocked before any observation, before the gate and the server.
  await assert.rejects(
    gateScope.run(gate, () => session.click(ref)),
    /An earlier "Publish broken blank" action.*Do not repeat it unless the page shows it did not go through/,
  )
  assert.equal(fixture.counters.truncate, 1)
  assert.equal(actions.length, 1)

  // The truncated document keeps the write's own URL, so the popup itself carries
  // the evidence. Observing the popup — not the tab the write started from —
  // lifts the lock: nothing has touched the original tab up to this point.
  const popupTab = (await session.tabs()).findIndex(tab => tab.url !== fixture.url)
  assert.notEqual(popupTab, -1)
  await session.selectTab(popupTab)
  const originalTab = (await session.tabs()).findIndex(tab => tab.url === fixture.url)
  assert.notEqual(originalTab, -1)
  const page = await session.selectTab(originalTab)
  await gateScope.run(gate, () => session.click(findRef(page, 'Publish broken blank')))
  assert.equal(actions.length, 2)
  await waitFor(() => fixture.counters.truncate === 2)
})

test('a hanging popup left behind does not poison later writes from the same tab', { timeout: 20_000 }, async (t) => {
  const { fixture, session } = await setup(t, 1500)
  const actions = []
  const gate = action => { actions.push(action) }
  const snapshot = await session.open(fixture.url)

  // The first write opens a popup whose response never arrives. The write ends
  // unknown, and the hanging window stays open in the browser afterwards.
  const result = await gateScope.run(gate, () => session.click(findRef(snapshot, 'Publish delayed blank')))
  assert.match(result, /was sent, but its result is unknown/)
  assert.equal(fixture.counters.hang, 1)
  assert.equal(actions.length, 1)

  // Observing the page lifts the lock. The hanging popup is still there, and the
  // browser target list still replays it when the next write starts watching.
  await session.snapshotText()

  // A fast same-tab write from the same opener must not inherit the leftover
  // popup: it completes with its normal snapshot instead of stalling on the
  // hanging target into another unknown result.
  const publish = await gateScope.run(gate, () => session.click(findRef(result, 'Publish')))
  assert.doesNotMatch(publish, /result is unknown/)
  assert.match(publish, /Saved/)
  assert.equal(actions.length, 2)
  await waitFor(() => fixture.counters.submit === 1)
})

test('a POST redirected to a slow confirmation does not return the old form as normal', { timeout: 15_000 }, async (t) => {
  const { fixture, session } = await setup(t, 1500)
  const gate = () => {}
  const snapshot = await session.open(fixture.url)
  const result = await gateScope.run(gate, () => session.click(findRef(snapshot, 'Publish redirected')))
  assert.match(result, /was sent, but its result is unknown/)
  assert.match(result, /Do not repeat it/)
  assert.equal(fixture.counters.redirect, 1)
  assert.equal(fixture.counters.confirm, 1)
})

test('a POST answered with 205 stays a normal write result', { timeout: 15_000 }, async (t) => {
  const { fixture, session } = await setup(t)
  const gate = () => {}
  const snapshot = await session.open(fixture.url)
  const result = await gateScope.run(gate, () => session.click(findRef(snapshot, 'Publish reset')))
  assert.doesNotMatch(result, /result is unknown/)
  assert.match(result, /Publish reset/)
  assert.equal(fixture.counters.reset, 1)
})

test('a POST redirected to a same-origin receipt download is not an unknown write', { timeout: 15_000 }, async (t) => {
  const { fixture, session } = await setup(t)
  const gate = () => {}
  const snapshot = await session.open(fixture.url)
  const result = await gateScope.run(gate, () => session.click(findRef(snapshot, 'Publish receipt')))
  assert.doesNotMatch(result, /result is unknown/)
  assert.match(result, /Downloaded "report.txt" to /)
  assert.equal(fixture.counters.receipt, 1)
})

test('a POST aborted by window.stop() still counts as an unknown write', { timeout: 15_000 }, async (t) => {
  const { fixture, session } = await setup(t, 1500)
  const actions = []
  const gate = action => { actions.push(action) }
  const snapshot = await session.open(new URL('stop-form', fixture.url).href)
  const ref = findRef(snapshot, 'Publish stopped')
  // window.stop() aborts the in-flight navigation with the same net::ERR_ABORTED a
  // download handoff produces, but no download ever arrives. The server may already
  // have executed the write while its outcome is never observed: the result must
  // stay unknown and the retry lock must hold.
  const result = await gateScope.run(gate, () => session.click(ref))
  assert.match(result, /was sent, but its result is unknown/)
  assert.match(result, /Do not repeat it/)
  assert.equal(fixture.counters.hang, 1)
  assert.equal(actions.length, 1)

  await assert.rejects(
    gateScope.run(gate, () => session.click(ref)),
    /An earlier "Publish stopped" action.*Do not repeat it unless the page shows it did not go through/,
  )
  assert.equal(fixture.counters.hang, 1)
  assert.equal(actions.length, 1)
})

test('a POST superseded by another navigation still counts as an unknown write', { timeout: 15_000 }, async (t) => {
  const { fixture, session } = await setup(t, 1500)
  const actions = []
  const gate = action => { actions.push(action) }
  const snapshot = await session.open(new URL('supersede-form', fixture.url).href)
  const ref = findRef(snapshot, 'Publish superseded')
  // The in-flight write navigation is cancelled by a second navigation before its
  // response arrives. Its net::ERR_ABORTED is no download handoff: the write's
  // outcome is never observed.
  const result = await gateScope.run(gate, () => session.click(ref))
  assert.match(result, /was sent, but its result is unknown/)
  assert.equal(fixture.counters.hang, 1)
  assert.equal(actions.length, 1)

  // The second navigation replaced the document, so the element no longer
  // resolves — but the retry lock is what must answer, not a missing ref.
  await assert.rejects(
    gateScope.run(gate, () => session.click(ref)),
    /An earlier "Publish superseded" action.*Do not repeat it unless the page shows it did not go through/,
  )
  assert.equal(fixture.counters.hang, 1)
  assert.equal(actions.length, 1)
})

test('a POST into an iframe removed before the response still counts as an unknown write', { timeout: 15_000 }, async (t) => {
  const { fixture, session } = await setup(t, 1500)
  const actions = []
  const gate = action => { actions.push(action) }
  const snapshot = await session.open(new URL('iframe-form', fixture.url).href)
  const ref = findRef(snapshot, 'Publish framed')
  // Removing the iframe the write navigates aborts it with net::ERR_ABORTED, just
  // like a download handoff — except nothing ever observes the write's outcome.
  const result = await gateScope.run(gate, () => session.click(ref))
  assert.match(result, /was sent, but its result is unknown/)
  assert.match(result, /Do not repeat it/)
  assert.equal(fixture.counters.hang, 1)
  assert.equal(actions.length, 1)

  await assert.rejects(
    gateScope.run(gate, () => session.click(ref)),
    /An earlier "Publish framed" action.*Do not repeat it unless the page shows it did not go through/,
  )
  assert.equal(fixture.counters.hang, 1)
  assert.equal(actions.length, 1)
})

test('a POST in a popup closed before the response still counts as an unknown write', { timeout: 15_000 }, async (t) => {
  const { fixture, session } = await setup(t, 1500)
  const actions = []
  const gate = action => { actions.push(action) }
  const snapshot = await session.open(new URL('closepop-form', fixture.url).href)
  const ref = findRef(snapshot, 'Publish closed popup')
  // Closing the window the write navigates aborts its follow-up navigation with
  // net::ERR_ABORTED — indistinguishable on the wire from a download handoff,
  // except that no download ever arrives and the outcome is never observed.
  const result = await gateScope.run(gate, () => session.click(ref))
  assert.match(result, /was sent, but its result is unknown/)
  assert.match(result, /Do not repeat it/)
  assert.equal(fixture.counters.redirclose, 1)
  assert.equal(actions.length, 1)

  await assert.rejects(
    gateScope.run(gate, () => session.click(ref)),
    /An earlier "Publish closed popup" action.*Do not repeat it unless the page shows it did not go through/,
  )
  assert.equal(fixture.counters.redirclose, 1)
  assert.equal(actions.length, 1)
})

test('a confirmation page mounting a slow streaming iframe does not become an unknown write', { timeout: 15_000 }, async (t) => {
  const { fixture, session } = await setup(t, 1500)
  const gate = () => {}
  const snapshot = await session.open(new URL('confirm-iframe-form', fixture.url).href)
  // The write's response document mounts a same-origin sub-iframe that streams
  // forever. That navigation belongs to the result page, not to the write: it
  // must not hold the write's requests open until they time out as unknown.
  const result = await gateScope.run(gate, () => session.click(findRef(snapshot, 'Publish confirmed iframe')))
  assert.doesNotMatch(result, /result is unknown/)
  assert.match(result, /Saved/)
  assert.equal(fixture.counters.confirmed, 1)
})

test('a cross-origin truncated popup carries the write observation', { timeout: 15_000 }, async (t) => {
  const { fixture, session } = await setup(t, 1500)
  const actions = []
  const gate = action => { actions.push(action) }
  const snapshot = await session.open(fixture.url)
  const ref = findRef(snapshot, 'Publish cross blank')
  const result = await gateScope.run(gate, () => session.click(ref))
  assert.match(result, /was sent, but its result is unknown/)
  assert.equal(fixture.counters.xtruncate, 1)
  assert.equal(actions.length, 1)

  await assert.rejects(
    gateScope.run(gate, () => session.click(ref)),
    /An earlier "Publish cross blank" action.*Do not repeat it unless the page shows it did not go through/,
  )
  assert.equal(fixture.counters.xtruncate, 1)
  assert.equal(actions.length, 1)

  // The popup keeps its cross-origin URL: it is where the write's evidence lives.
  // Observing it — not only the tab the write started from — must count towards
  // lifting the lock.
  const popupTab = (await session.tabs()).findIndex(tab => tab.url !== fixture.url)
  assert.notEqual(popupTab, -1)
  const observed = await session.selectTab(popupTab)
  assert.match(observed, /localhost/)
  const originalTab = (await session.tabs()).findIndex(tab => tab.url === fixture.url)
  assert.notEqual(originalTab, -1)
  const page = await session.selectTab(originalTab)
  await gateScope.run(gate, () => session.click(findRef(page, 'Publish cross blank')))
  assert.equal(actions.length, 2)
  await waitFor(() => fixture.counters.xtruncate === 2)
})

test('cross-origin popup bindings expire after observation and do not unlock later writes', { timeout: 25_000 }, async (t) => {
  const { fixture, session } = await setup(t, 1500)
  const actions = []
  const gate = action => { actions.push(action) }
  const snapshot = await session.open(fixture.url)
  const result = await gateScope.run(gate, () => session.click(findRef(snapshot, 'Publish cross blank')))
  assert.match(result, /was sent, but its result is unknown/)

  // Observe the cross-origin popup (localhost) to lift the first 127.0.0.1 lock.
  const popupTab = (await session.tabs()).findIndex(tab => tab.url !== fixture.url)
  assert.notEqual(popupTab, -1)
  await session.selectTab(popupTab)

  // Trigger a second, unrelated unknown write on 127.0.0.1 (no popup).
  const originalTab = (await session.tabs()).findIndex(tab => tab.url === fixture.url)
  assert.notEqual(originalTab, -1)
  const backOnOriginal = await session.selectTab(originalTab)
  const secondUnknown = await gateScope.run(gate, () => session.click(findRef(backOnOriginal, 'Publish delayed')))
  assert.match(secondUnknown, /was sent, but its result is unknown/)

  // Returning to the old cross-origin popup without navigating it must NOT unlock
  // the second write: its binding belonged only to the first unknown write.
  await session.selectTab(popupTab)
  await session.open(new URL('link', fixture.url.replace('127.0.0.1', 'localhost')).href)
  const blocked = await gateScope.run(gate, () => session.open(new URL('download', fixture.url).href))
  assert.match(blocked, /An earlier "Publish delayed" action on 127\.0\.0\.1 has an unknown result/)
})

test('explicit session.open to an unrelated origin after chrome-error does not unlock the write', { timeout: 15_000 }, async (t) => {
  const { fixture, session } = await setup(t, 1500)
  const actions = []
  const gate = action => { actions.push(action) }
  const snapshot = await session.open(new URL('same-tab-truncate-form', fixture.url).href)
  const result = await gateScope.run(gate, () => session.click(findRef(snapshot, 'Publish broken same tab')))
  assert.match(result, /was sent, but its result is unknown/)
  assert.match(session.url(), /^chrome-error:\/\//)

  // Explicitly navigating away to another origin (localhost) must drop the
  // chrome-error fallback binding rather than adopting localhost as evidence for
  // the 127.0.0.1 write.
  await session.open(fixture.url.replace('127.0.0.1', 'localhost'))
  await session.open(new URL('link', fixture.url.replace('127.0.0.1', 'localhost')).href)
  const blocked = await gateScope.run(gate, () => session.open(new URL('download', fixture.url).href))
  assert.match(blocked, /An earlier "Publish broken same tab" action on 127\.0\.0\.1 has an unknown result/)
})

test('a truncated snapshot only resolves refs the model can see', { timeout: 15_000 }, async (t) => {
  const { fixture, session } = await setup(t, 1500)
  // A link past the snapshot cut never reached the model, so its ref must not
  // resolve through the bare-number fallback. The number itself is stable across
  // navigations of the same document structure: the small page reveals it.
  const small = await session.open(new URL('bigform?pad=10', fixture.url).href)
  const qualifiedSmall = findRef(small, 'Read more')
  const bare = qualifiedSmall.match(/e(\d+)$/)[1]
  const truncated = await session.open(new URL('bigform?pad=50000', fixture.url).href)
  assert.match(truncated, /snapshot cut at 40000 characters/)
  assert.doesNotMatch(truncated, /Read more/)
  await assert.rejects(session.click(bare), /No element e\d+\./)
  // The page itself is unaffected: a ref visible inside the cut still resolves
  // through the same bare-number fallback.
  const visible = truncated.match(/\[ref=((?:f\d+)?e2)\]/)?.[1]
  assert.ok(visible, `no visible ref e2 in:\n${truncated.slice(0, 400)}`)
  await session.click('2')
})

test('a fast target=_blank POST form completes with a normal snapshot', { timeout: 15_000 }, async (t) => {
  const { fixture, session } = await setup(t)
  const actions = []
  const gate = action => { actions.push(action) }
  const snapshot = await session.open(fixture.url)
  const result = await gateScope.run(gate, () => session.click(findRef(snapshot, 'Publish blank')))
  assert.doesNotMatch(result, /result is unknown/)
  assert.match(result, /Saved/)
  assert.equal(actions.length, 1)
  await waitFor(() => fixture.counters.submit === 1)
  const tabs = await session.tabs()
  assert.equal(tabs.length, 2)
  assert.equal(tabs.find(tab => tab.current)?.url, new URL('submit', fixture.url).href)

  // The write was fully observed, so nothing locks a later one on this origin.
  const originalTab = tabs.findIndex(tab => tab.url === fixture.url)
  assert.notEqual(originalTab, -1)
  const page = await session.selectTab(originalTab)
  const again = await gateScope.run(gate, () => session.click(findRef(page, 'Publish blank')))
  assert.doesNotMatch(again, /result is unknown/)
  assert.equal(actions.length, 2)
  await waitFor(() => fixture.counters.submit === 2)
})

test('browser_task driver tools inherit the outer authorization gate', async (t) => {
  const fixture = await fixtureServer()
  let profileRoot
  const registered = new Map()
  const disposers = []
  t.after(async () => {
    try {
      await Promise.all(disposers.map(dispose => dispose?.()))
    } finally {
      try {
        await fixture.close()
      } finally {
        if (profileRoot) await rm(profileRoot, { recursive: true, force: true })
      }
    }
  })
  profileRoot = await mkdtemp(join(tmpdir(), 'browser-write-task-'))
  const gateActions = []
  const ctx = {
    effect(effect) {
      disposers.push(effect())
    },
    tools: { register(tool) { registered.set(tool.name, tool) } },
  }
  let modelStep = 0
  const complete = async request => {
    modelStep += 1
    const message = (toolCalls = [], content = '') => ({
      choices: [{ message: { content, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) } }],
    })
    const call = (id, name, args) => ({
      id,
      function: { name, arguments: JSON.stringify(args) },
    })
    if (modelStep === 1) return message([call('open', 'browser_open', { url: fixture.url })])
    if (modelStep === 2) {
      const page = request.messages.filter(entry => entry.role === 'tool').at(-1).content
      return message([call('publish', 'browser_click', { ref: findRef(page, 'Publish') })])
    }
    return message([], 'Published')
  }

  mountBrowserPlugin(ctx, {
    toolDefs: taskTools,
    defineTool: spec => spec,
    keyOf: async exec => exec.botId,
    profileRoot,
    headless: true,
    ...browserOptions,
    completeFor: () => complete,
    authorize: async (_exec, _botId, action) => { gateActions.push(action) },
  })
  const tool = registered.get('browser_task')
  const result = await tool.execute({ goal: 'publish a post' }, {
    botId: 'task-bot',
    name: 'browser_task',
  })

  assert.match(result.text, /Published/)
  assert.equal(gateActions.length, 1)
  assert.equal(gateActions[0].kind, 'post')
  await waitFor(() => fixture.counters.submit === 1)
})

test('uploads are confined to allowed roots and gated before setting files', async (t) => {
  const { fixture, profileRoot, session } = await setup(t, { roots: root => [join(root, 'allowed')] })
  const allowedRoot = join(profileRoot, 'allowed')
  await mkdir(allowedRoot)
  const file = join(allowedRoot, 'notes.txt')
  const outside = join(profileRoot, 'outside.txt')
  await writeFile(file, 'hello')
  await writeFile(outside, 'private')
  const linked = join(allowedRoot, 'outside-link.txt')
  await symlink(outside, linked)
  const actions = []
  let reject = true
  const gate = action => {
    actions.push(action)
    if (reject) throw new Error('approval denied')
  }
  const snapshot = await session.open(fixture.url)
  const ref = findRef(snapshot, 'Upload file')

  await assert.rejects(
    gateScope.run(gate, () => session.upload(ref, [outside])),
    /Uploads must come from .*outside\.txt is outside them\. Nothing was uploaded\./,
  )
  await assert.rejects(
    gateScope.run(gate, () => session.upload(ref, [linked])),
    /Uploads must come from .*outside-link\.txt is outside them\. Nothing was uploaded\./,
  )
  assert.equal(actions.length, 0)

  await assert.rejects(gateScope.run(gate, () => session.upload(ref, [file])), /approval denied/)
  assert.equal(actions.length, 1)
  assert.equal(actions[0].kind, 'upload')
  assert.equal(actions[0].label, 'notes.txt')
  reject = false
  const result = await gateScope.run(gate, () => session.upload(ref, [file]))
  assert.match(result, /notes\.txt/)
  assert.equal(actions.length, 2)
  assert.equal(fixture.counters.upload, 0)
})

test('upload handlers receive no files until manual approval', async t => {
  const { fixture, profileRoot, session } = await setup(t, 1500, root => [root])
  const file = join(profileRoot, 'private.txt')
  await writeFile(file, 'private upload payload')
  const snapshot = await session.open(new URL('upload-on-change', fixture.url).href)
  const ref = findRef(snapshot, 'Send file')
  const actions = []
  await assert.rejects(gateScope.run(action => {
    actions.push(action)
    if (!action.evidenceComplete) throw new Error('Manual upload review required')
  }, () => session.upload(ref, [file])), /Manual upload review required/)
  assert.equal(actions[0].evidenceComplete, false)
  assert.equal(fixture.counters.upload, 0)
  await gateScope.run(() => {}, () => session.upload(ref, [file]))
  await waitFor(() => fixture.uploads.length === 1)
  assert.deepEqual(fixture.uploads, ['private upload payload'])
})

test('standalone uploads without configured roots are refused', async (t) => {
  const { fixture, profileRoot, session } = await setup(t)
  const file = join(profileRoot, 'notes.txt')
  await writeFile(file, 'hello')
  const snapshot = await session.open(fixture.url)
  await assert.rejects(
    session.upload(findRef(snapshot, 'Upload file'), [file]),
    /Uploads must come from an allowed folder.*Nothing was uploaded\./,
  )
  assert.doesNotMatch(await session.snapshotText(), /notes\.txt/)
})

test('uploads skip a missing legacy folder when the working folder exists', async t => {
  const { fixture, profileRoot, session } = await setup(t, {
    roots: profileRoot => [
      join(profileRoot, 'working'),
      join(profileRoot, 'browser-downloads', 'bot'),
    ],
  })
  const working = join(profileRoot, 'working')
  const file = join(working, 'notes.txt')
  await mkdir(working, { recursive: true })
  await writeFile(file, 'from working')
  const snapshot = await session.open(fixture.url)
  const result = await gateScope.run(() => {}, () => session.upload(findRef(snapshot, 'Upload file'), [file]))
  assert.match(result, /notes\.txt/u)
  assert.match(await session.snapshotText(), /notes\.txt/u)
})

test('mounted downloads and uploads use the Bot working directory', async t => {
  const { result, working } = await mountedDownloadAndUpload(t, profileRoot => ({
    roots: [join(profileRoot, 'working'), join(profileRoot, 'team')],
    working: join(profileRoot, 'working'),
  }))
  assert.match(result, /Downloaded "report\.txt" to /u)
  assert.ok(result.includes(join(working, 'report.txt')))
  assert.match(result, /report\.txt/u)
  assert.equal(await readFile(join(working, 'report.txt'), 'utf8'), 'download contents')
})

test('mounted downloads and uploads fall back to the team folder', async t => {
  const { result, team } = await mountedDownloadAndUpload(t, profileRoot => ({
    roots: [join(profileRoot, 'team')],
    team: join(profileRoot, 'team'),
  }))
  assert.match(result, /Downloaded "report\.txt" to /u)
  assert.ok(result.includes(join(team, 'report.txt')))
  assert.match(result, /report\.txt/u)
  assert.equal(await readFile(join(team, 'report.txt'), 'utf8'), 'download contents')
})

for (const label of ['Download external', 'Download redirected']) test('download evidence identifies the actual source for ' + label, async t => {
  const { fixture, profileRoot, session } = await setup(t, 1500)
  const snapshot = await session.open(new URL('cross-download', fixture.url).href)
  const actions = []
  const result = await gateScope.run(action => { actions.push(action); throw new Error('Download source denied') }, () => session.click(findRef(snapshot, label)))
  const source = new URL('download', fixture.url)
  source.hostname = 'localhost'
  assert.equal(actions.length, 1)
  assert.equal(actions[0].host, '127.0.0.1', 'the initiating page remains separate')
  assert.equal(actions[0].sourceUrl, source.href)
  assert.equal(actions[0].sourceOrigin, source.origin)
  assert.equal(actions[0].sourceHost, 'localhost')
  assert.equal(actions[0].evidenceComplete, true)
  assert.match(result, /Download source denied/)
  assert.deepEqual(await readdir(join(profileRoot, 'downloads')).catch(() => []), [])
})

for (const mode of ['query', 'inline']) test('download evidence with ' + mode + ' data stays manual without exposing it', async t => {
  const { fixture, profileRoot, session } = await setup(t, 1500)
  const snapshot = await session.open(new URL('cross-download', fixture.url).href)
  const actions = []
  const result = await gateScope.run(action => {
    actions.push(action)
    if (!action.evidenceComplete) throw new Error('Manual source review required')
  }, () => mode === 'query' ? session.open(new URL('download?token=download-private-data', fixture.url).href) : session.click(findRef(snapshot, 'Download inline')))
  assert.equal(actions.length, 1)
  assert.equal(actions[0].evidenceComplete, false)
  assert.equal(actions[0].sourceProtocol, mode === 'query' ? 'http:' : 'data:')
  assert.doesNotMatch(JSON.stringify(actions[0]), /download-private-data|inline-private-data/)
  assert.match(result, /Manual source review required/)
  assert.deepEqual(await readdir(join(profileRoot, 'downloads')).catch(() => []), [])
})

test('opening a direct attachment URL saves the download instead of throwing', async (t) => {
  const { fixture, profileRoot, session } = await setup(t)
  const actions = []
  const result = await gateScope.run(action => { actions.push(action) }, () => session.open(new URL('download', fixture.url).href))
  assert.match(result, /Downloaded "report\.txt" to .*report\.txt\./)
  assert.equal(actions.length, 1)
  assert.equal(actions[0].kind, 'download')
  assert.equal(actions[0].host, '127.0.0.1')
  assert.equal(await readFile(join(profileRoot, 'downloads', 'report.txt'), 'utf8'), 'download contents')
})

test('downloads are gated, saved without overwriting, or cancelled on refusal', async (t) => {
  const { fixture, profileRoot, session } = await setup(t)
  const downloadDir = join(profileRoot, 'downloads')
  const actions = []
  let reject = true
  const gate = action => {
    actions.push(action)
    if (reject) throw new Error('The user did not approve this download. Nothing was done.')
  }
  let snapshot = await session.open(fixture.url)
  let result = await gateScope.run(gate, () => session.click(findRef(snapshot, 'Download report')))
  assert.match(result, /The user did not approve this download/)
  assert.equal(actions.at(-1).kind, 'download')
  assert.deepEqual(await readdir(downloadDir).catch(() => []), [])

  reject = false
  snapshot = result
  result = await gateScope.run(gate, () => session.click(findRef(snapshot, 'Download report')))
  assert.match(result, new RegExp(`Downloaded "report\\.txt" to ${downloadDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[/\\\\]report\\.txt\\.`))
  assert.equal(actions.at(-1).kind, 'download')
  assert.equal(await readFile(join(downloadDir, 'report.txt'), 'utf8'), 'download contents')
  assert.equal(fixture.counters.upload, 0)
})

test('concurrent downloads reserve unique names and preserve both files', async t => {
  const fixture = await fixtureServer()
  const profileRoot = await mkdtemp(join(tmpdir(), 'browser-concurrent-downloads-'))
  const downloadDir = join(profileRoot, 'shared')
  await mkdir(downloadDir, { recursive: true })
  const sessions = []
  t.after(async () => {
    await Promise.all(sessions.map(session => session.close().catch(() => {})))
    await fixture.close()
    await rm(profileRoot, { recursive: true, force: true })
  })
  for (const botId of ['download-one', 'download-two']) {
    sessions.push(await openBotBrowser({
      botId,
      profileRoot,
      downloadDir,
      ...browserOptions,
    }))
  }
  const urls = ['first', 'second'].map(value => {
    const url = new URL('download-concurrent', fixture.url)
    url.searchParams.set('value', value)
    return url.href
  })
  const results = await Promise.all(sessions.map((session, index) => session.open(urls[index])))
  assert.ok(results.every(result => /Downloaded "report\.txt" to /u.test(result)))
  const filenames = (await readdir(downloadDir)).sort()
  assert.deepEqual(filenames, ['report (2).txt', 'report.txt'])
  const contents = await Promise.all(filenames.map(filename => readFile(join(downloadDir, filename), 'utf8')))
  assert.deepEqual(contents.sort(), ['first', 'second'])
})

test('downloads resolve a function-valued directory for every save and remove failed placeholders', async t => {
  let destination
  const { fixture, profileRoot, session } = await setup(t, { downloadDir: async () => destination })
  const first = join(profileRoot, 'first-downloads')
  const second = join(profileRoot, 'second-downloads')
  destination = first
  const firstResult = await session.open(new URL('download', fixture.url).href)
  destination = second
  const secondResult = await session.open(new URL('download', fixture.url).href)
  assert.ok(firstResult.includes(join(first, 'report.txt')))
  assert.ok(secondResult.includes(join(second, 'report.txt')))
  assert.equal(await readFile(join(first, 'report.txt'), 'utf8'), 'download contents')
  assert.equal(await readFile(join(second, 'report.txt'), 'utf8'), 'download contents')

  const failed = await session.open(new URL('download-fail', fixture.url).href)
  assert.match(failed, /Download "unfinished\.txt" failed/u)
  assert.deepEqual(await readdir(second), ['report.txt'])
})

test('session.open enforces URL safety policy and blocks HTTP redirects, DNS rebinding, and page/Worker metadata WebSockets', { timeout: 20_000 }, async t => {
  let flipCount = 0
  let pinnedCount = 0
  const dnsLookup = async (host) => {
    if (host === 'rebind-meta.example') return [{ address: '169.254.169.254', family: 4 }]
    if (host === 'rebind-meta6.example') return [{ address: 'fd00:ec2::254', family: 6 }]
    if (host === 'rebind-flip.example') {
      // Simulates TTL=0 DNS rebinding: first lookup (Fetch pre-check) returns 127.0.0.1,
      // second lookup (proxy TCP connect) flips to 169.254.169.254 and must be rejected with 403.
      flipCount += 1
      return flipCount === 1
        ? [{ address: '127.0.0.1', family: 4 }]
        : [{ address: '169.254.169.254', family: 4 }]
    }
    if (host === 'pinned-ok.example') {
      pinnedCount += 1
      return [{ address: '127.0.0.1', family: 4 }]
    }
    return [{ address: '127.0.0.1', family: 4 }]
  }
  const { fixture, session } = await setup(t, { dnsLookup })
  for (const bad of [
    'file:///etc/passwd',
    'javascript:alert(1)',
    'data:text/html,<h1>x</h1>',
    'http://user:pass@127.0.0.1/',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::ffff:169.254.169.254]/latest/meta-data/',
    'http://[fd00:ec2::254]/',
    'http://metadata.google.internal/',
    'http://rebind-meta.example/latest/meta-data/',
    'http://rebind-meta6.example/latest/meta-data/',
  ]) {
    await assert.rejects(session.open(bad), /cannot open in your browser panel/, `expected refusal: ${bad}`)
  }

  // Page & Web Worker WebSockets + subresource DNS-rebind blocking + pinned-IP proxying.
  await session.open(new URL('ws-check', fixture.url).href)
  const wsSnapshot = await session.snapshotText({ waitFor: 'open / close:1008 / close:1008 / open|closed|closed / blocked / http:200', waitMs: 5000 })
  assert.match(wsSnapshot, /open \/ close:1008 \/ close:1008 \/ open\|closed\|closed \/ blocked \/ http:200/)
  assert.ok(flipCount >= 2, 'proxy performed its own DNS check and blocked the rebind')
  assert.ok(pinnedCount >= 1, 'non-loopback hostname routed cleanly via pinned guard proxy')
  assert.equal(fixture.counters.filter, 1, 'only pinned-ok reached the server; rebind-flip was blocked by proxy')

  for (const redirPath of ['redirect-metadata', 'redirect-mapped-metadata', 'redirect-dns-metadata']) {
    await assert.rejects(
      session.open(new URL(redirPath, fixture.url).href),
      /ERR_BLOCKED_BY_CLIENT/,
      `expected redirect block: ${redirPath}`,
    )
    // Allow Chromium to settle its chrome-error navigation before the next test goto.
    await session.snapshotText().catch(() => {})
  }
})

test('cross-origin download checks both page origin and download source origin when page origin already has an observed write', { timeout: 15_000 }, async t => {
  const { fixture, session } = await setup(t, 1500)
  const gate = () => {}
  const localhostUrl = fixture.url.replace('127.0.0.1', 'localhost')

  // 1. Trigger and observe an unknown write on localhost so localhost has an observed record in unknownByOrigin.
  const localSnap = await session.open(localhostUrl)
  const localUnknown = await gateScope.run(gate, () => session.click(findRef(localSnap, 'Publish delayed')))
  assert.match(localUnknown, /was sent, but its result is unknown/)
  // Opening a fresh page on localhost replaces the hanging submit and snapshots localhost, marking it observed.
  await session.open(new URL('link', localhostUrl).href)

  // 2. Trigger an unobserved unknown write on 127.0.0.1.
  const ipSnap = await session.open(fixture.url)
  const ipUnknown = await gateScope.run(gate, () => session.click(findRef(ipSnap, 'Publish delayed')))
  assert.match(ipUnknown, /was sent, but its result is unknown/)

  // 3. Return to localhost (observed record) and attempt a cross-origin download from 127.0.0.1 (unobserved):
  // the observed localhost lock must NOT mask the unobserved 127.0.0.1 lock.
  await session.open(new URL('link', localhostUrl).href)
  const blocked = await gateScope.run(gate, () => session.open(new URL('download', fixture.url).href))
  assert.match(blocked, /An earlier "Publish delayed" action on 127\.0\.0\.1 has an unknown result/)
})
