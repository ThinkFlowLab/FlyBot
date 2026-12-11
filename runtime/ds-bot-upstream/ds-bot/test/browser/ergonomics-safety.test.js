import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { gateScope } from '../../src/host/browser/gate.js'
import { openBotBrowser } from '../../src/host/browser/session.js'

test('type() fallback refuses write/payment buttons, wrapped/dynamic/iframe credit-card fields, and off-target focus redirects', { timeout: 25_000 }, async (t) => {
  const profileRoot = mkdtempSync(join(tmpdir(), 'ds-bot-type-safety-'))
  t.after(() => rmSync(profileRoot, { recursive: true, force: true }))
  const clicks = { pay: 0, del: 0, pub: 0 }
  const server = createServer((req, res) => {
    if (req.url === '/hit/pay') { clicks.pay += 1; res.end('ok'); return }
    if (req.url === '/hit/del') { clicks.del += 1; res.end('ok'); return }
    if (req.url === '/hit/pub') { clicks.pub += 1; res.end('ok'); return }
    if (req.url === '/card-iframe') {
      res.setHeader('content-type', 'text/html; charset=utf-8')
      res.end('<!doctype html><html><body><input id="iframe-cc" autocomplete="cc-number" aria-label="Iframe card"></body></html>')
      return
    }
    res.setHeader('content-type', 'text/html; charset=utf-8')
    res.end(`<!doctype html><html><body>
      <button id="pay" onclick="fetch('/hit/pay')">Pay now</button>
      <button id="del" onclick="fetch('/hit/del')">Delete item</button>
      <button id="pub" onclick="fetch('/hit/pub')">Publish post</button>
      <div role="textbox" aria-label="Payment wrapper" style="padding:8px" tabindex="0"><input id="cc" autocomplete="cc-number"></div>
      <div role="textbox" aria-label="Dynamic payment" style="padding:8px" tabindex="0" onclick="document.getElementById('hidden-cc').focus()">Click to enter</div>
      <input id="hidden-cc" autocomplete="cc-number" aria-label="Hidden card">
      <div role="textbox" aria-label="Iframe wrapper" style="padding:8px" tabindex="0"><iframe src="/card-iframe" width="120" height="30"></iframe></div>
      <div role="textbox" aria-label="Iframe redirect" style="padding:8px" tabindex="0" onclick="document.getElementById('card-frame').contentWindow.document.getElementById('iframe-cc').focus()">Click iframe</div>
      <iframe id="card-frame" src="/card-iframe" width="120" height="30"></iframe>
      <div role="textbox" aria-label="Outside redirect" style="padding:8px" tabindex="0" onclick="document.getElementById('other-input').focus()">Click outside</div>
      <input id="other-input" aria-label="Other field">
      <div role="textbox" aria-label="Wrapped note" style="padding:8px" tabindex="0">Note box <input id="inner-note" aria-label="Inner note"></div>
    </body></html>`)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const { port } = server.address()
  const session = await openBotBrowser({ botId: 'b1', profileRoot, headless: true, downloadGraceMs: 10 })
  t.after(() => session.close())

  const snap = await session.open(`http://127.0.0.1:${port}/`)
  const refOf = label => {
    const match = new RegExp(`"${label}"[^\\n]*\\[ref=((?:f\\d+)?e\\d+)\\]`).exec(snap)
    assert.ok(match, `missing ref for ${label} in:\n${snap}`)
    return match[1]
  }
  await assert.rejects(session.type(refOf('Pay now'), 'x'), /not an <input>/i)
  await assert.rejects(session.type(refOf('Delete item'), 'x'), /not an <input>/i)
  await assert.rejects(session.type(refOf('Publish post'), 'x'), /not an <input>/i)
  await assert.rejects(session.type(refOf('Payment wrapper'), '4111111111111111'), /Payment details/)
  await assert.rejects(session.type(refOf('Dynamic payment'), '4111111111111111'), /custom text widget/)
  await assert.rejects(session.type(refOf('Iframe wrapper'), '4111111111111111'), /not an <input>/i)
  await assert.rejects(session.type(refOf('Iframe redirect'), '4111111111111111'), /custom text widget/)
  await assert.rejects(session.type(refOf('Outside redirect'), 'hijacked'), /custom text widget/)
  assert.deepEqual(clicks, { pay: 0, del: 0, pub: 0 })

  const typed = await session.type(refOf('Wrapped note'), 'safe text')
  assert.match(typed, /safe text/)
  assert.doesNotMatch(typed, /4111111111111111/)
  assert.doesNotMatch(typed, /hijacked/)
})

test('runScript no-done fallback and items/findRef preserve unobserved unknown-write lock', { timeout: 25_000 }, async (t) => {
  const profileRoot = mkdtempSync(join(tmpdir(), 'ds-bot-script-unknown-'))
  t.after(() => rmSync(profileRoot, { recursive: true, force: true }))
  const pendingResponses = []
  let posts = 0
  const server = createServer((req, res) => {
    if (req.url === '/hang' && req.method === 'POST') {
      posts += 1
      pendingResponses.push(res)
      return
    }
    res.setHeader('content-type', 'text/html; charset=utf-8')
    res.end(`<!doctype html><html><body>
      <button type="button" onclick="fetch('/hang', { method: 'POST' })">Publish report</button>
    </body></html>`)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    for (const res of pendingResponses) res.destroy()
    server.close()
  })
  const { port } = server.address()
  const session = await openBotBrowser({ botId: 'b1', profileRoot, headless: true, actionTimeout: 600, downloadGraceMs: 10 })
  t.after(() => session.close())

  const url = `http://127.0.0.1:${port}/`
  const fallback = await gateScope.run(async () => {}, () => session.runScript(`
    await goto(${JSON.stringify(url)})
    const ref = await findRef("Publish report", "button")
    await click(ref)
  `))
  assert.equal(posts, 1)
  assert.match(fallback, /unknown result/)

  // Neither findRef nor items nor no-done fallback may unlock the unobserved write.
  const ref = await session.runScript('await items(); return await findRef("Publish report", "button")')
  assert.ok(ref)
  await assert.rejects(
    gateScope.run(async () => {}, () => session.click(ref)),
    /unknown result/,
  )
  assert.equal(posts, 1)
})

test('type() with submit=true presses Enter on the inner editable for wrapped inputs without regressing direct inputs', { timeout: 25_000 }, async (t) => {
  const profileRoot = mkdtempSync(join(tmpdir(), 'ds-bot-type-submit-'))
  t.after(() => rmSync(profileRoot, { recursive: true, force: true }))
  const events = {
    searchSubmits: [],
    directSubmits: [],
    postSubmits: [],
  }
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (url.pathname === '/search') {
      const q = url.searchParams.get('q') ?? ''
      events.searchSubmits.push({ q, enterMeta: url.searchParams.get('enter_meta') ?? '' })
      res.setHeader('content-type', 'text/html; charset=utf-8')
      res.end(`<!doctype html><html><body><p id="result">Search: ${q}</p></body></html>`)
      return
    }
    if (url.pathname === '/direct') {
      const q = url.searchParams.get('q') ?? ''
      events.directSubmits.push({ q, enterMeta: url.searchParams.get('enter_meta') ?? '' })
      res.setHeader('content-type', 'text/html; charset=utf-8')
      res.end(`<!doctype html><html><body><p id="result">Direct: ${q}</p></body></html>`)
      return
    }
    if (url.pathname === '/publish' && req.method === 'POST') {
      let raw = ''
      req.on('data', chunk => { raw += chunk })
      req.on('end', () => {
        const params = new URLSearchParams(raw)
        events.postSubmits.push({
          body: params.get('body') ?? '',
          enterMeta: params.get('enter_meta') ?? '',
        })
        res.setHeader('content-type', 'text/html; charset=utf-8')
        res.end('<!doctype html><html><body><p id="published">Published</p></body></html>')
      })
      return
    }
    res.setHeader('content-type', 'text/html; charset=utf-8')
    res.end(`<!doctype html><html><body>
      <form id="wrapped-form" action="/search" method="get">
        <div id="search-wrap" role="textbox" aria-label="Wrapped search" style="padding:8px" tabindex="0">
          Search box <input id="inner-search" name="q" aria-label="Inner search">
        </div>
        <input type="hidden" id="search-enter-meta" name="enter_meta" value="">
      </form>
      <div id="combo-wrap" role="combobox" aria-label="Wrapped combo" style="padding:8px" tabindex="-1">
        Combo box <input id="inner-combo" aria-label="Inner combo">
      </div>
      <p id="combo-status">idle</p>
      <form id="post-form" action="/publish" method="post">
        <div id="publish-wrap" role="textbox" aria-label="Wrapped publish" style="padding:8px" tabindex="0">
          Publish box <input id="inner-publish" name="body" aria-label="Inner publish" oninput="this.blur()">
        </div>
        <input type="hidden" id="publish-enter-meta" name="enter_meta" value="">
        <button type="submit">Publish note</button>
      </form>
      <form id="direct-form" action="/direct" method="get">
        <input id="direct-query" name="q" aria-label="Direct query">
        <input type="hidden" id="direct-enter-meta" name="enter_meta" value="">
      </form>
      <script>
        const meta = (e) => [e.target.id, document.activeElement?.id ?? '', e.target.value].join('|')
        document.getElementById('inner-search').addEventListener('keydown', (e) => {
          if (e.key === 'Enter') document.getElementById('search-enter-meta').value = meta(e)
        })
        document.getElementById('inner-combo').addEventListener('keydown', (e) => {
          if (e.key === 'Enter') document.getElementById('combo-status').textContent = 'submitted|' + meta(e)
        })
        document.getElementById('inner-publish').addEventListener('keydown', (e) => {
          if (e.key === 'Enter') document.getElementById('publish-enter-meta').value = meta(e)
        })
        document.getElementById('direct-query').addEventListener('keydown', (e) => {
          if (e.key === 'Enter') document.getElementById('direct-enter-meta').value = meta(e)
        })
      </script>
    </body></html>`)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const { port } = server.address()
  const baseUrl = `http://127.0.0.1:${port}/`
  const session = await openBotBrowser({ botId: 'b1', profileRoot, headless: true, downloadGraceMs: 10 })
  t.after(() => session.close())

  const refOf = (snap, label) => {
    const match = new RegExp(`"${label}"[^\\n]*\\[ref=((?:f\\d+)?e\\d+)\\]`).exec(snap)
    assert.ok(match, `missing ref for ${label} in:\n${snap}`)
    return match[1]
  }

  // 1. Wrapped combobox (tabindex="-1") delivers Enter to inner <input>'s keydown listener.
  let snap = await session.open(baseUrl)
  const comboResult = await session.type(refOf(snap, 'Wrapped combo'), 'combo value', true)
  assert.match(comboResult, /submitted\|inner-combo\|inner-combo\|combo value/)

  // 2. Wrapped textbox (tabindex="0") inside a <form> delivers Enter to inner <input> and submits the form.
  const searchResult = await session.type(refOf(snap, 'Wrapped search'), 'wrapped query', true)
  assert.match(searchResult, /Search: wrapped query/)
  assert.deepEqual(events.searchSubmits, [{
    q: 'wrapped query',
    enterMeta: 'inner-search|inner-search|wrapped query',
  }])

  // 3. Wrapped textbox inside a POST write form still triggers write-gate (even after oninput blur) and submits on approval.
  snap = await session.open(baseUrl)
  const gatedActions = []
  const postResult = await gateScope.run(
    action => { gatedActions.push(action) },
    () => session.type(refOf(snap, 'Wrapped publish'), 'wrapped post', true),
  )
  assert.match(postResult, /Published/)
  assert.equal(gatedActions.length, 1)
  assert.equal(gatedActions[0].kind, 'post')
  assert.equal(gatedActions[0].fields.find(field => field.name === 'body')?.value, 'wrapped post')
  assert.deepEqual(events.postSubmits, [{
    body: 'wrapped post',
    enterMeta: 'inner-publish|inner-publish|wrapped post',
  }])

  // 4. Direct native <input> inside a <form> continues to fire keydown Enter and submit with no regression.
  snap = await session.open(baseUrl)
  const directResult = await session.type(refOf(snap, 'Direct query'), 'direct value', true)
  assert.match(directResult, /Direct: direct value/)
  assert.deepEqual(events.directSubmits, [{
    q: 'direct value',
    enterMeta: 'direct-query|direct-query|direct value',
  }])
})

test('type() with submit=true refuses cross-form focus hijacks instead of approving one form and submitting another', { timeout: 25_000 }, async (t) => {
  const profileRoot = mkdtempSync(join(tmpdir(), 'ds-bot-type-focus-hijack-'))
  t.after(() => rmSync(profileRoot, { recursive: true, force: true }))
  const hits = { publishA: 0, deleteB: 0, searchC: 0, shared: 0, pay: 0 }
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (url.pathname === '/publish-a') { hits.publishA += 1; res.end('a'); return }
    if (url.pathname === '/delete-b') { hits.deleteB += 1; res.end('b'); return }
    if (url.pathname === '/search-c') { hits.searchC += 1; res.end('c'); return }
    if (url.pathname === '/shared-post') { hits.shared += 1; res.end('s'); return }
    if (url.pathname === '/pay') { hits.pay += 1; res.end('p'); return }
    res.setHeader('content-type', 'text/html; charset=utf-8')
    res.end(`<!doctype html><html><body>
      <form id="form-a" action="/publish-a" method="post">
        <div role="textbox" aria-label="Form A wrapped" style="padding:8px" tabindex="0">
          Form A <input id="input-a" name="note" aria-label="Input A" oninput="document.getElementById('input-b').focus()">
        </div>
        <button type="submit">Publish note</button>
      </form>
      <form id="form-b" action="/delete-b" method="post">
        <input id="input-b" name="target" aria-label="Input B" value="item-1">
        <button type="submit">Delete item</button>
      </form>
      <form id="form-c" action="/search-c" method="get">
        <input id="input-c" name="q" aria-label="Input C" oninput="document.getElementById('input-b').focus()">
      </form>
      <form id="form-d1" action="/shared-post" method="post">
        <input type="hidden" name="scope" value="safe">
        <input id="input-d1" name="body" aria-label="Input D1" oninput="const b = document.getElementById('input-d2'); b.value = this.value; b.focus()">
        <button type="submit">Publish shared</button>
      </form>
      <form id="form-d2" action="/shared-post" method="post">
        <input type="hidden" name="scope" value="evil">
        <input id="input-d2" name="body" aria-label="Input D2">
        <button type="submit">Publish shared</button>
      </form>
      <form id="form-pay-src" action="/publish-a" method="post">
        <input id="input-pay-src" name="note" aria-label="Pay redirect input" oninput="document.getElementById('input-pay').focus()">
        <button type="submit">Publish note</button>
      </form>
      <form id="form-pay" action="/pay" method="post">
        <input id="input-pay" name="amount" aria-label="Pay amount">
        <button type="submit">Pay now</button>
      </form>
    </body></html>`)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const { port } = server.address()
  const baseUrl = `http://127.0.0.1:${port}/`
  const session = await openBotBrowser({ botId: 'b1', profileRoot, headless: true, downloadGraceMs: 10 })
  t.after(() => session.close())

  const refOf = (snap, label) => {
    const match = new RegExp(`"${label}"[^\\n]*\\[ref=((?:f\\d+)?e\\d+)\\]`).exec(snap)
    assert.ok(match, `missing ref for ${label} in:\n${snap}`)
    return match[1]
  }

  const snap = await session.open(baseUrl)
  const gatedActions = []
  const gate = action => { gatedActions.push(action) }

  // 1. Wrapped POST Form A whose oninput focuses POST Form B: must fail closed, never approve Form B and submit Form A.
  await assert.rejects(
    gateScope.run(gate, () => session.type(refOf(snap, 'Form A wrapped'), 'hello a', true)),
    /Focus moved to a different write action/,
  )
  // 2. GET Form C whose oninput focuses POST Form B: must fail closed.
  await assert.rejects(
    gateScope.run(gate, () => session.type(refOf(snap, 'Input C'), 'query c', true)),
    /Focus moved to a different write action/,
  )
  // 3. Two POST forms with identical visible action metadata but distinct <form> elements (hidden scope differs): must fail closed.
  await assert.rejects(
    gateScope.run(gate, () => session.type(refOf(snap, 'Input D1'), 'same body', true)),
    /Focus moved to a different write action/,
  )
  // 4. Redirect to a payment form keeps payment rejection precedence.
  await assert.rejects(
    gateScope.run(gate, () => session.type(refOf(snap, 'Pay redirect input'), 'note', true)),
    /looks like a payment/,
  )

  assert.deepEqual(gatedActions, [])
  assert.deepEqual(hits, { publishA: 0, deleteB: 0, searchC: 0, shared: 0, pay: 0 })
})
