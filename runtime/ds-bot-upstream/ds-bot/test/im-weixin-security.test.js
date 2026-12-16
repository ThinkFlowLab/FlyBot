import assert from 'node:assert/strict'
import { createCipheriv } from 'node:crypto'
import { createServer } from 'node:http'
import { test } from 'node:test'
import weixin from '../src/host/im/platforms/weixin.js'

// Negative security tests for inbound media downloads: the relay supplies the
// URLs, so a malicious or compromised self-hosted relay must never turn those
// downloads into SSRF against the user's network, a redirect onto another
// host, or a fetch with embedded credentials. Legitimate flows — the relay's
// own host, the configured CDN, and production Tencent CDN hosts — must keep
// working byte for byte.

// A slim fake iLink: getupdates serves one scripted answer, media GETs are
// counted per path so a skipped download can be proven never to have fired.
async function fakeIlink() {
  const media = new Map()
  const hits = []
  const server = createServer((req, res) => {
    if (req.method === 'GET') {
      hits.push(req.url)
      const entry = media.get(req.url) ?? { status: 404, body: Buffer.alloc(0) }
      if (entry.redirectTo !== undefined) {
        res.writeHead(302, { location: entry.redirectTo })
        res.end()
        return
      }
      res.writeHead(entry.status ?? 200, { 'content-type': 'application/octet-stream' })
      res.end(entry.body ?? Buffer.alloc(0))
      return
    }
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      const params = JSON.parse(body || '{}')
      if (req.url === '/ilink/bot/msg/notifystart') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ret: 0 }))
        return
      }
      if (req.url === '/ilink/bot/getupdates') {
        if (server.redirectTo !== undefined) {
          res.writeHead(302, { location: server.redirectTo })
          res.end()
          return
        }
        const answer = typeof server.scripted === 'function' ? server.scripted(params) : { ret: 0, msgs: [], get_updates_buf: 'c1' }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(answer))
        return
      }
      if (req.url === '/ilink/bot/getuploadurl') {
        if (server.uploadRedirectTo !== undefined) {
          res.writeHead(302, { location: server.uploadRedirectTo })
          res.end()
          return
        }
        const answer = typeof server.scriptedUpload === 'function' ? server.scriptedUpload(params) : { ret: 0 }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(answer))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ret: 0 }))
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return {
    base: `http://127.0.0.1:${server.address().port}/`,
    media, hits, server,
    close: () => { server.closeAllConnections?.(); server.close() },
  }
}

const KEY_HEX = '00112233445566778899aabbccddeeff'
const encrypt = (plain) => {
  const cipher = createCipheriv('aes-128-ecb', Buffer.from(KEY_HEX, 'hex'), null)
  return Buffer.concat([cipher.update(plain), cipher.final()])
}
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xaa, 0xbb])

const makeEnv = (fake, runtime, warns, fetchOverride) => ({
  fetch: fetchOverride ?? globalThis.fetch,
  config: { api: fake.base, qr: fake.base, cdn: `${fake.base}cdn`, startRetryDelaysMs: [5] },
  runtime: { get: () => runtime, set: patch => Object.assign(runtime, patch) },
  log: { warn: (...args) => warns.push(args.join(' ')) },
})

const until = async (fn, tries = 80) => {
  for (let at = 0; at < tries; at += 1) {
    const value = await fn()
    if (value !== undefined && value !== false) return value
    await new Promise(done => setTimeout(done, 25))
  }
  return undefined
}

// Poll until one media-bearing message is delivered (or skipped) and the poll
// settled back to the idle answer, so every download outcome is final.
async function runOneMessage(fake, items, envOverrides = {}, connectFields = {}) {
  const runtime = {}
  const warns = []
  const messages = []
  fake.server.scripted = (params) => {
    if (params.get_updates_buf === 'c1') return { ret: 0, msgs: [], get_updates_buf: 'c1' }
    return {
      ret: 0,
      get_updates_buf: 'c1',
      msgs: [{
        from_user_id: 'u1',
        client_id: 'm-sec',
        context_token: 'tok-u1',
        item_list: [{ type: 1, text_item: { text: 'anchor' } }, ...items],
      }],
    }
  }
  const { config: configOverride, ...restOverrides } = envOverrides
  const env = { ...makeEnv(fake, runtime, warns), ...restOverrides }
  if (configOverride !== undefined) env.config = { ...env.config, ...configOverride }
  const handle = weixin.connect({ token: 'wx-tok', baseUrl: '', ...connectFields }, env, {
    onMessage: async msg => { messages.push(msg) },
    onAction: () => {},
    onStatus: () => {},
  })
  await until(() => messages.length === 1)
  // Give skipped downloads a beat to (wrongly) fire before counting hits.
  await new Promise(done => setTimeout(done, 100))
  handle.stop()
  await fake.close()
  return { messages, warns, hits: fake.hits }
}

test('inbound media to a non-allowlisted host is never fetched (SSRF blocked)', async () => {
  const fake = await fakeIlink()
  // An "internal service" canary on the same loopback but a different port:
  // same-host-different-port fails the exact host match, so a relay pointing
  // media at it must produce zero hits — the precise shape of SSRF to a
  // sibling service or cloud metadata endpoint.
  const canaryHits = []
  const canary = createServer((req, res) => {
    canaryHits.push(req.url)
    res.writeHead(200, { 'content-type': 'application/octet-stream' })
    res.end(encrypt(PNG))
  })
  await new Promise(resolve => canary.listen(0, '127.0.0.1', resolve))
  const items = [
    { type: 2, image_item: { media: { full_url: `http://127.0.0.1:${canary.address().port}/latest/meta-data`, aes_key: Buffer.from(KEY_HEX, 'utf8').toString('base64') } } },
    { type: 2, image_item: { media: { full_url: 'http://169.254.169.254/latest/meta-data', aes_key: Buffer.from(KEY_HEX, 'utf8').toString('base64') } } },
    { type: 4, file_item: { file_name: 'x.bin', media: { full_url: 'https://attacker.example/collect', aes_key: Buffer.from(KEY_HEX, 'utf8').toString('base64') } } },
    // A trusted host spelling smuggled behind userinfo must not pass either.
    { type: 2, image_item: { media: { full_url: `http://userinfo@127.0.0.1:${fake.server.address().port}/img-png`, aes_key: Buffer.from(KEY_HEX, 'utf8').toString('base64') } } },
  ]
  try {
    const { messages, warns } = await runOneMessage(fake, items)
    assert.equal(messages.length, 1, 'the text part is still delivered')
    assert.equal(messages[0].text, 'anchor')
    assert.equal(messages[0].images.length, 0)
    assert.equal(messages[0].files.length, 0)
    assert.equal(canaryHits.length, 0, `the internal service was never hit: ${JSON.stringify(canaryHits)}`)
    assert.equal(fake.hits.length, 0, `no media URL was fetched from the relay either: ${JSON.stringify(fake.hits)}`)
    assert.ok(warns.filter(line => /untrusted host/.test(line)).length >= 4, JSON.stringify(warns))
  } finally {
    canary.closeAllConnections?.()
    canary.close()
  }
})

test('a redirect from a trusted media host is refused instead of followed', async () => {
  const fake = await fakeIlink()
  // The redirect target is a canary that serves valid encrypted media: if the
  // redirect were followed the image would decrypt and arrive, so the test
  // fails loudly against any build that still follows redirects.
  const canaryHits = []
  const canary = createServer((req, res) => {
    canaryHits.push(req.url)
    res.writeHead(200, { 'content-type': 'application/octet-stream' })
    res.end(encrypt(PNG))
  })
  await new Promise(resolve => canary.listen(0, '127.0.0.1', resolve))
  fake.media.set('/img-png', { redirectTo: `http://127.0.0.1:${canary.address().port}/stolen` })
  fake.media.set('/cdn/download?encrypted_query_param=qp-redir', { redirectTo: `http://127.0.0.1:${canary.address().port}/stolen` })
  const items = [
    { type: 2, image_item: { media: { full_url: `${fake.base}img-png`, aes_key: Buffer.from(KEY_HEX, 'utf8').toString('base64') } } },
    { type: 2, image_item: { aeskey: KEY_HEX, media: { encrypt_query_param: 'qp-redir' } } },
  ]
  try {
    const { messages, warns } = await runOneMessage(fake, items)
    assert.equal(messages.length, 1)
    assert.equal(messages[0].images.length, 0, 'redirected media is dropped, never followed')
    assert.equal(canaryHits.length, 0, `the redirect target was never fetched: ${JSON.stringify(canaryHits)}`)
    assert.ok(fake.hits.length >= 1, 'the initial fetch to the trusted host did fire')
    assert.ok(warns.some(line => /image download failed/.test(line)), JSON.stringify(warns))
  } finally {
    canary.closeAllConnections?.()
    canary.close()
  }
})

test('legitimate media on the relay and CDN hosts and trusted production CDN hosts still download', async () => {
  const fake = await fakeIlink()
  fake.media.set('/img-png', { body: encrypt(PNG) })
  fake.media.set('/cdn/download?encrypted_query_param=qp-ok', { body: encrypt(PNG) })
  const requested = []
  const fetchSpy = async (url, init) => {
    requested.push(String(url))
    if (String(url).startsWith('https://novac2c.cdn.weixin.qq.com/')) {
      return new Response(encrypt(PNG), { status: 200, headers: { 'content-type': 'application/octet-stream' } })
    }
    return globalThis.fetch(url, init)
  }
  const items = [
    { type: 2, image_item: { media: { full_url: `${fake.base}img-png`, aes_key: Buffer.from(KEY_HEX, 'utf8').toString('base64') } } },
    { type: 2, image_item: { aeskey: KEY_HEX, media: { encrypt_query_param: 'qp-ok' } } },
    // Production CDN host names pass the trust rule even with no local relay
    // backing them: the fetch spy answers them so nothing real is contacted.
    { type: 2, image_item: { media: { full_url: 'https://novac2c.cdn.weixin.qq.com/c2c/download?x=1', aes_key: Buffer.from(KEY_HEX, 'utf8').toString('base64') } } },
  ]
  const { messages } = await runOneMessage(fake, items, { fetch: fetchSpy })
  assert.equal(messages.length, 1)
  assert.equal(messages[0].images.length, 3, `relay, CDN-constructed and production CDN media all download: ${JSON.stringify(messages[0].images.length)}`)
  assert.ok(messages[0].images.every(image => image.mediaType === 'image/png'))
  assert.ok(messages[0].images.every(image => image.data === PNG.toString('base64')))
  assert.ok(requested.some(url => url.startsWith('https://novac2c.cdn.weixin.qq.com/')), 'production CDN URL was actually requested')
})

test('the connection-scanned baseUrl is trusted for media even without config.api', async () => {
  const fake = await fakeIlink()
  fake.media.set('/img-png', { body: encrypt(PNG) })
  const runtime = {}
  const warns = []
  const messages = []
  fake.server.scripted = (params) => {
    if (params.get_updates_buf === 'c1') return { ret: 0, msgs: [], get_updates_buf: 'c1' }
    return {
      ret: 0,
      get_updates_buf: 'c1',
      msgs: [{
        from_user_id: 'u1',
        client_id: 'm-scan',
        context_token: 'tok-u1',
        item_list: [
          { type: 1, text_item: { text: 'anchor' } },
          { type: 2, image_item: { media: { full_url: `${fake.base}img-png`, aes_key: Buffer.from(KEY_HEX, 'utf8').toString('base64') } } },
        ],
      }],
    }
  }
  // No config.api/cdn at all: only fields.baseUrl (what the QR scan provisioned)
  // names this relay, and media on it must still download.
  const env = {
    fetch: globalThis.fetch,
    config: { api: fake.base, qr: fake.base, startRetryDelaysMs: [5] },
    runtime: { get: () => runtime, set: patch => Object.assign(runtime, patch) },
    log: { warn: (...args) => warns.push(args.join(' ')) },
  }
  delete env.config.api
  const handle = weixin.connect({ token: 'wx-tok', baseUrl: fake.base }, env, {
    onMessage: async msg => { messages.push(msg) },
    onAction: () => {},
    onStatus: () => {},
  })
  await until(() => messages.length === 1)
  handle.stop()
  await fake.close()
  assert.equal(messages.length, 1)
  assert.equal(messages[0].images.length, 1, 'media on the scanned relay host downloads without config.api')
})

// A fetch spy for origin-rule tests: API calls aimed at the (unreachable)
// external base are rewritten onto the local fake iLink server, media or
// upload URLs are answered (or merely counted) directly, and every non-API
// request is recorded so a blocked URL can be proven never to have fired —
// zero bytes fetched, not merely zero bytes delivered.
function originSpy(fake, { serve = {} } = {}) {
  const hits = []
  const spy = async (url, init) => {
    const href = String(url)
    // Loopback traffic is the local fake iLink itself: pass it through.
    if (/^https?:\/\/(127\.|localhost|\[::1\])/.test(href)) return globalThis.fetch(href, init)
    // API calls aimed at the (unreachable) external base are rewritten onto the fake.
    const api = /^https:\/\/[^/]+(\/ilink\/bot\/.*)$/.exec(href)
    if (api) return globalThis.fetch(`${fake.base}${api[1].slice(1)}`, init)
    hits.push({ url: href, method: init?.method ?? 'GET', bytes: init?.body !== undefined ? Buffer.byteLength(init.body) : 0 })
    const served = serve[href]
    if (served !== undefined) return new Response(served.body ?? encrypt(PNG), { status: served.status ?? 200, headers: served.headers ?? { 'content-type': 'application/octet-stream' } })
    // A URL under test that wrongly fires still receives valid encrypted media:
    // if it were fetched the image would decrypt, arrive, and fail loudly.
    return new Response(encrypt(PNG), { status: 200, headers: { 'content-type': 'application/octet-stream' } })
  }
  return { spy, hits }
}

test('an https-scanned ilink base never legitimizes plaintext http media on the same host', async () => {
  const fake = await fakeIlink()
  // Regression test for the host-vs-origin downgrade: URL.host strips default
  // ports, so a host-only comparison lets http://ilinkai.weixin.qq.com (port 80,
  // plaintext) inherit the trust of the scanned https://ilinkai.weixin.qq.com
  // base (port 443). Exact origins keep the schemes apart: the http URL must
  // produce zero fetches while the genuine https media on the same host —
  // byte-identical but for the scheme — still downloads.
  const { spy, hits } = originSpy(fake)
  const items = [
    { type: 2, image_item: { media: { full_url: 'http://ilinkai.weixin.qq.com/c2c/plaintext-img', aes_key: Buffer.from(KEY_HEX, 'utf8').toString('base64') } } },
    { type: 2, image_item: { media: { full_url: 'https://ilinkai.weixin.qq.com/c2c/secure-img', aes_key: Buffer.from(KEY_HEX, 'utf8').toString('base64') } } },
  ]
  const { messages, warns } = await runOneMessage(fake, items, { fetch: spy }, { baseUrl: 'https://ilinkai.weixin.qq.com/' })
  assert.equal(messages.length, 1)
  assert.equal(messages[0].images.length, 1, 'only the exact-origin https media arrives')
  assert.equal(messages[0].images[0].data, PNG.toString('base64'))
  const plaintext = hits.filter(hit => hit.url.startsWith('http://'))
  assert.equal(plaintext.length, 0, `zero bytes fetched over plaintext http: ${JSON.stringify(plaintext)}`)
  assert.ok(hits.some(hit => hit.url === 'https://ilinkai.weixin.qq.com/c2c/secure-img'), 'the https positive control was actually fetched')
  assert.ok(warns.some(line => /untrusted host/.test(line)), JSON.stringify(warns))
})

test('an https custom relay base never legitimizes http or off-port media on the same host', async () => {
  const fake = await fakeIlink()
  // Same downgrade shape for a configured self-hosted relay/CDN: the exact
  // https origin downloads, while the plaintext http spelling and a non-default
  // port pivot on the same hostname are both refused before any fetch.
  const { spy, hits } = originSpy(fake)
  const items = [
    { type: 2, image_item: { media: { full_url: 'http://relay.example.com/img', aes_key: Buffer.from(KEY_HEX, 'utf8').toString('base64') } } },
    { type: 2, image_item: { media: { full_url: 'https://relay.example.com:444/img', aes_key: Buffer.from(KEY_HEX, 'utf8').toString('base64') } } },
    { type: 2, image_item: { media: { full_url: 'https://relay.example.com/img', aes_key: Buffer.from(KEY_HEX, 'utf8').toString('base64') } } },
  ]
  const env = { fetch: spy, config: { cdn: 'https://relay.example.com/' } }
  const { messages, warns } = await runOneMessage(fake, items, env)
  assert.equal(messages.length, 1)
  assert.equal(messages[0].images.length, 1, 'only the exact-origin https relay media arrives')
  assert.equal(messages[0].images[0].data, PNG.toString('base64'))
  const blocked = hits.filter(hit => hit.url !== 'https://relay.example.com/img')
  assert.equal(blocked.length, 0, `zero bytes fetched for http or off-port media: ${JSON.stringify(blocked)}`)
  assert.ok(hits.some(hit => hit.url === 'https://relay.example.com/img'), 'the exact-origin positive control was actually fetched')
  assert.equal(warns.filter(line => /untrusted host/.test(line)).length, 2, JSON.stringify(warns))
})

// driveUpload connects with a fetch spy, scripts one getuploadurl answer, and
// returns the connected handle plus the spy hits for upload-target assertions.
async function driveUpload(fake, { uploadFullUrl, connectFields = {}, serve = {} }) {
  const runtime = {}
  const warns = []
  fake.server.scriptedUpload = () => ({ ret: 0, upload_full_url: uploadFullUrl })
  const { spy, hits } = originSpy(fake, { serve })
  const env = { ...makeEnv(fake, runtime, warns), fetch: spy }
  delete env.config.cdn
  const handle = weixin.connect({ token: 'wx-tok', baseUrl: '', ...connectFields }, env, {
    onMessage: async () => {},
    onAction: () => {},
    onStatus: () => {},
  })
  return { handle, hits, warns }
}

test('sendImage trusts the connection-scanned baseUrl for the upload target', async () => {
  const fake = await fakeIlink()
  // The upload target the server hands back may sit on the connection's own
  // relay even when no config.api/cdn override names it: now that the trust
  // rule compares exact origins, sharing the scanned baseUrl with sendImage
  // widens nothing a downgrade could exploit, so the upload goes out.
  const { handle, hits } = await driveUpload(fake, {
    uploadFullUrl: 'https://relay.example.com/upload/x',
    connectFields: { baseUrl: 'https://relay.example.com/' },
    serve: { 'https://relay.example.com/upload/x': { body: Buffer.alloc(0), headers: { 'x-encrypted-param': 'dl-param' } } },
  })
  try {
    const result = await handle.sendImage({ key: 'u1' }, { data: PNG })
    assert.equal(typeof result.messageId, 'string')
    const upload = hits.filter(hit => hit.url === 'https://relay.example.com/upload/x' && hit.method === 'POST')
    assert.equal(upload.length, 1, `the encrypted image was POSTed to the relay origin: ${JSON.stringify(hits)}`)
    assert.ok(upload[0].bytes > 0, 'the upload carried the encrypted image bytes')
  } finally {
    handle.stop()
    await fake.close()
  }
})

test('sendImage refuses an upload target downgraded to plaintext http on the scanned relay host', async () => {
  const fake = await fakeIlink()
  // The exact mirror image of the inbound fix on the upload path: a scanned
  // https relay base must never satisfy an http upload URL — the encrypted
  // image bytes would cross the network in plaintext-readable form before the
  // scheme is ever re-checked. Zero bytes must leave the process.
  const { handle, hits } = await driveUpload(fake, {
    uploadFullUrl: 'http://relay.example.com/upload/x',
    connectFields: { baseUrl: 'https://relay.example.com/' },
  })
  try {
    await assert.rejects(
      () => handle.sendImage({ key: 'u1' }, { data: PNG }),
      error => /Untrusted upload address/.test(error?.message ?? '') && error.permanent === true,
    )
    const plaintext = hits.filter(hit => hit.url.startsWith('http://'))
    assert.equal(plaintext.length, 0, `zero bytes fetched over plaintext http: ${JSON.stringify(plaintext)}`)
  } finally {
    handle.stop()
    await fake.close()
  }
})

test('the shared iLink request() refuses HTTP 302 redirects to an SSRF canary', async () => {
  // Regression test for the redirect-following hole in request(): every host
  // request to the relay (the getupdates long poll, getuploadurl, sends) used
  // fetch's default redirect:'follow', so a compromised relay could 302 the
  // host onto internal or cloud-metadata addresses. Redirects are now refused
  // outright on every iLink request — zero bytes reach the redirect target.
  const canaryHits = []
  const canary = createServer((req, res) => {
    canaryHits.push(req.url)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"ret":0,"msgs":[],"get_updates_buf":"x"}')
  })
  await new Promise(resolve => canary.listen(0, '127.0.0.1', resolve))
  const canaryUrl = `http://127.0.0.1:${canary.address().port}/latest/meta-data`
  try {
    // 1) The bare connectivity probe (check -> request -> getupdates).
    const fakeCheck = await fakeIlink()
    fakeCheck.server.redirectTo = canaryUrl
    try {
      await assert.rejects(
        () => weixin.check({ token: 'wx-tok', baseUrl: fakeCheck.base }, makeEnv(fakeCheck, {}, [])),
        'a 302-answering relay must never read as a healthy poll',
      )
    } finally {
      await fakeCheck.close()
    }
    assert.equal(canaryHits.length, 0, `the redirect target was never hit by check(): ${JSON.stringify(canaryHits)}`)

    // 2) getuploadurl (the upload-address lookup behind sendImage), through
    //    the same shared request() transport.
    const fakeUpload = await fakeIlink()
    fakeUpload.server.uploadRedirectTo = canaryUrl
    const { handle, hits } = await driveUpload(fakeUpload, {})
    try {
      await assert.rejects(
        () => handle.sendImage({ key: 'u1' }, { data: PNG }),
        'sendImage must fail when getuploadurl answers a redirect',
      )
      assert.equal(canaryHits.length, 0, `the redirect target was never hit by getuploadurl: ${JSON.stringify(canaryHits)}`)
    } finally {
      handle.stop()
      await fakeUpload.close()
    }
    assert.ok(true, `${hits.length} non-API media fetches fired`)
  } finally {
    canary.closeAllConnections?.()
    canary.close()
  }
})

test('sendImage refuses a blob: upload target even when it embeds a trusted https origin', async () => {
  // Regression test for the scheme-before-origin hole in trustedMediaUrl:
  // URL.origin of blob:https://relay.example.com/<uuid> IS the inner
  // https://relay.example.com, so without the protocol gate the blob spelling
  // inherits the exact-origin trust of a configured https relay. The scheme
  // check now runs before any origin comparison.
  const fake = await fakeIlink()
  const { handle, hits } = await driveUpload(fake, {
    uploadFullUrl: 'blob:https://relay.example.com/9f0d2e1c-0000-0000-0000-abcdefabcdef',
    connectFields: { baseUrl: 'https://relay.example.com/' },
  })
  try {
    await assert.rejects(
      () => handle.sendImage({ key: 'u1' }, { data: PNG }),
      error => /Untrusted upload address/.test(error?.message ?? '') && error.permanent === true,
    )
    const attempted = hits.filter(hit => hit.url.startsWith('blob:'))
    assert.equal(attempted.length, 0, `zero bytes fetched for the blob upload target: ${JSON.stringify(attempted)}`)
  } finally {
    handle.stop()
    await fake.close()
  }
})

test('inbound media with a blob: URL never downloads even when it embeds a trusted https origin', async () => {
  const fake = await fakeIlink()
  const { spy, hits } = originSpy(fake)
  const items = [
    { type: 2, image_item: { media: { full_url: 'blob:https://relay.example.com/9f0d2e1c-0000-0000-0000-abcdefabcdef', aes_key: Buffer.from(KEY_HEX, 'utf8').toString('base64') } } },
    // The exact-origin https positive control keeps downloading.
    { type: 2, image_item: { media: { full_url: 'https://relay.example.com/img', aes_key: Buffer.from(KEY_HEX, 'utf8').toString('base64') } } },
  ]
  const env = { fetch: spy, config: { cdn: 'https://relay.example.com/' } }
  const { messages } = await runOneMessage(fake, items, env)
  assert.equal(messages.length, 1)
  assert.equal(messages[0].images.length, 1, 'only the genuine https media arrives')
  const blobs = hits.filter(hit => hit.url.startsWith('blob:'))
  assert.equal(blobs.length, 0, `zero bytes fetched for blob media: ${JSON.stringify(blobs)}`)
})

test('QR login rejects untrusted internal, metadata, downgraded, and off-origin baseurl values', async () => {
  const maliciousBases = [
    'http://127.0.0.1:8080',
    'http://169.254.169.254',
    'http://169.254.169.254/latest/meta-data/',
    'https://attacker.example/',
    'http://ilinkai.weixin.qq.com/',
    'https://ilinkai.weixin.qq.com:8443/',
    'https://user:pass@ilinkai.weixin.qq.com/',
    'blob:https://ilinkai.weixin.qq.com/9f0d2e1c-0000-0000-0000-abcdefabcdef',
    'https://ilinkai.weixin.qq.com/?evil=1',
    'https://ilinkai.weixin.qq.com.evil.com/',
  ]

  // 1) Default production config (no env.config override): every malicious or
  // downgraded baseurl returned by QR status must be refused before persisting.
  for (const malicious of maliciousBases) {
    const warns = []
    const fetchMock = async (url) => {
      const href = String(url)
      if (href.includes('/ilink/bot/get_bot_qrcode')) {
        return new Response(JSON.stringify({ qrcode: 'qr-sec-1', qrcode_img_content: 'weixin://qr/sec' }), {
          status: 200, headers: { 'content-type': 'application/json' },
        })
      }
      if (href.includes('/ilink/bot/get_qrcode_status')) {
        return new Response(JSON.stringify({
          status: 'confirmed',
          bot_token: 'wx-tok',
          baseurl: malicious,
          ilink_bot_id: 'bot-1',
          ilink_user_id: 'owner-1',
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      throw new Error(`unexpected fetch: ${href}`)
    }
    const env = {
      fetch: fetchMock,
      config: {},
      runtime: { get: () => ({}), set: () => {} },
      log: { warn: (...args) => warns.push(args.join(' ')) },
    }
    const { loginId } = await weixin.loginStart(env)
    await assert.rejects(
      () => weixin.loginWait(loginId, env),
      error => /untrusted server address/i.test(error?.message ?? '') && error.permanent === true,
      `QR login must reject baseurl=${malicious}`,
    )
    assert.ok(warns.some(line => /untrusted baseurl/.test(line)), `expected warning for ${malicious}: ${JSON.stringify(warns)}`)
    // Rejected loginId must be invalidated so it cannot be replayed.
    assert.deepEqual(await weixin.loginWait(loginId, env), { status: 'expired' })
  }

  // 2) Explicitly configured local relay: a different loopback port or metadata
  // origin must still be rejected — only the exact configured origin passes.
  const fake = await fakeIlink()
  try {
    for (const malicious of ['http://127.0.0.1:8080', 'http://169.254.169.254']) {
      const warns = []
      const fetchMock = async (url) => {
        const href = String(url)
        if (href.includes('/ilink/bot/get_bot_qrcode')) {
          return new Response(JSON.stringify({ qrcode: 'qr-sec-2', qrcode_img_content: 'weixin://qr/sec2' }), {
            status: 200, headers: { 'content-type': 'application/json' },
          })
        }
        return new Response(JSON.stringify({
          status: 'confirmed',
          bot_token: 'wx-tok',
          baseurl: malicious,
          ilink_bot_id: 'bot-1',
          ilink_user_id: 'owner-1',
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      const env = makeEnv(fake, {}, warns, fetchMock)
      const { loginId } = await weixin.loginStart(env)
      await assert.rejects(
        () => weixin.loginWait(loginId, env),
        error => /untrusted server address/i.test(error?.message ?? '') && error.permanent === true,
        `configured relay must still reject baseurl=${malicious}`,
      )
      assert.ok(warns.some(line => /untrusted baseurl/.test(line)))
    }
  } finally {
    await fake.close()
  }
})

test('QR login accepts official iLink HTTPS origins and exact configured baseUrl origins', async () => {
  const runLogin = async (baseurl, config = {}) => {
    const fetchMock = async (url) => {
      const href = String(url)
      if (href.includes('/ilink/bot/get_bot_qrcode')) {
        return new Response(JSON.stringify({ qrcode: 'qr-ok', qrcode_img_content: 'weixin://qr/ok' }), {
          status: 200, headers: { 'content-type': 'application/json' },
        })
      }
      const payload = {
        status: 'confirmed',
        bot_token: 'wx-tok',
        ilink_bot_id: 'bot-1',
        ilink_user_id: 'owner-1',
        ...(baseurl !== undefined ? { baseurl } : {}),
      }
      return new Response(JSON.stringify(payload), {
        status: 200, headers: { 'content-type': 'application/json' },
      })
    }
    const env = {
      fetch: fetchMock,
      config,
      runtime: { get: () => ({}), set: () => {} },
      log: { warn: () => {} },
    }
    const { loginId } = await weixin.loginStart(env)
    return weixin.loginWait(loginId, env)
  }

  // Official iLink origins pass with no custom config.
  const prodDefault = await runLogin('https://ilinkai.weixin.qq.com')
  assert.equal(prodDefault.status, 'done')
  assert.equal(prodDefault.connection.settings.baseUrl, 'https://ilinkai.weixin.qq.com')

  const prodShard = await runLogin('https://sz.ilinkai.weixin.qq.com/')
  assert.equal(prodShard.status, 'done')
  assert.equal(prodShard.connection.settings.baseUrl, 'https://sz.ilinkai.weixin.qq.com/')

  // Omitted baseurl falls back to the default official QR_BASE.
  const omitted = await runLogin(undefined)
  assert.equal(omitted.status, 'done')
  assert.equal(omitted.connection.settings.baseUrl, 'https://ilinkai.weixin.qq.com/')

  // Exact origin configured in baseUrl passes, while a downgraded scheme fails.
  const custom = await runLogin('https://relay.example.com/', { baseUrl: 'https://relay.example.com/' })
  assert.equal(custom.status, 'done')
  assert.equal(custom.connection.settings.baseUrl, 'https://relay.example.com/')

  await assert.rejects(
    () => runLogin('http://relay.example.com/', { baseUrl: 'https://relay.example.com/' }),
    error => /untrusted server address/i.test(error?.message ?? '') && error.permanent === true,
  )

  // Empty query or empty fragment (`?` / `#`) must also be rejected so path concatenation never lands in query/hash.
  for (const bad of ['https://ilinkai.weixin.qq.com/?', 'https://ilinkai.weixin.qq.com/#', 'https://ilinkai.weixin.qq.com?']) {
    await assert.rejects(
      () => runLogin(bad),
      error => /untrusted server address/i.test(error?.message ?? '') && error.permanent === true,
      `empty query/fragment baseurl ${bad} must be rejected`,
    )
  }
})

test('weixin QR login: in-flight concurrent poll cannot complete after another poll invalidates loginId', async () => {
  let pollCount = 0
  let releaseSecondPoll
  const secondPollGate = new Promise((resolve) => { releaseSecondPoll = resolve })
  const fetchMock = async (url) => {
    const href = String(url)
    if (href.includes('/ilink/bot/get_bot_qrcode')) {
      return new Response(JSON.stringify({ qrcode: 'qr-race', qrcode_img_content: 'weixin://qr/race' }), {
        status: 200, headers: { 'content-type': 'application/json' },
      })
    }
    pollCount += 1
    if (pollCount === 1) {
      return new Response(JSON.stringify({
        status: 'confirmed',
        baseurl: 'http://127.0.0.1:8080/',
        bot_token: 'bad-tok',
        ilink_bot_id: 'bot-1',
        ilink_user_id: 'owner-1',
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    await secondPollGate
    return new Response(JSON.stringify({
      status: 'confirmed',
      baseurl: 'https://ilinkai.weixin.qq.com/',
      bot_token: 'good-tok',
      ilink_bot_id: 'bot-1',
      ilink_user_id: 'owner-1',
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  const env = {
    fetch: fetchMock,
    config: {},
    runtime: { get: () => ({}), set: () => {} },
    log: { warn: () => {} },
  }
  const { loginId } = await weixin.loginStart(env)
  const first = weixin.loginWait(loginId, env)
  const second = weixin.loginWait(loginId, env)
  await assert.rejects(
    () => first,
    error => /untrusted server address/i.test(error?.message ?? '') && error.permanent === true,
  )
  releaseSecondPoll()
  const secondRes = await second
  assert.equal(secondRes.status, 'expired', 'in-flight poll must see expired once loginId was invalidated')
})
