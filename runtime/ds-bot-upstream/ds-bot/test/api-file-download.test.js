// Real node:http wire-contract tests for GET /v1/files/{fileRef} download headers
// (RFC 6266 Content-Disposition with RFC 5987 filename* encoding) and for the
// sendError internal-error sanitization. Real server responses are mandatory
// here: only node:http's writeHead runs the actual ERR_INVALID_CHAR header
// validation that used to 500 every non-ASCII filename.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createApiAuth } from '../src/host/api/auth.js'
import { contentDispositionAttachment, createApiRoutes, httpError, sendError } from '../src/host/api/routes.js'

function apiHarness(t, { downloads, descriptors, mobileEndpointImpl } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-api-files-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const bots = { b1: { id: 'b1', name: 'Chief', private: false } }
  const rooms = { r1: { id: 'r1', name: 'Core', members: ['b1'], mode: 'everyone' } }
  const rt = {
    home,
    ctx: { get: () => undefined },
    state: { bots, rooms },
    botOf: id => bots[id],
    roomOf: id => rooms[id],
    mobileEndpoint: mobileEndpointImpl ?? (async (endpoint, body) => {
      if (endpoint !== 'file-download' && endpoint !== 'image') {
        throw new Error(`unexpected mobile endpoint ${endpoint}`)
      }
      const key = body.attachmentId ?? `${body.seq}:${body.index}`
      const entry = downloads?.[key]
      if (entry === undefined) throw new Error(`no fixture for ${endpoint} ${key}`)
      return entry
    }),
  }
  const auth = createApiAuth(rt)
  const runs = { getFileDescriptor: ref => descriptors?.[ref] }
  const routes = createApiRoutes(rt, { auth, runs, sseClients: new Set() })
  const audit = {}

  // Mirrors src/host/api/index.js onRequest: authenticate, dispatch, and turn a
  // thrown error into a sendError response before headers are sent.
  const server = createServer((req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`)
        const check = await auth.authenticate(req)
        if (!check.ok) {
          sendError(res, httpError(check.status, check.code, check.message, check.details))
          return
        }
        if (await routes.handleV1(req, res, url, check.token, audit)) return
        sendError(res, httpError(404, 'api/not-found', `Unknown API route: ${req.method} ${url.pathname}`))
      } catch (error) {
        if (!res.headersSent) sendError(res, error)
        else if (!res.writableEnded) res.end()
      }
    })()
  })
  t.after(async () => {
    await routes.dispose()
    await auth.dispose()
    await new Promise((resolve) => {
      server.closeAllConnections?.()
      server.close(() => resolve())
    })
  })

  return {
    auth,
    routes,
    home,
    async listen() {
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', resolve)
      })
      return `http://127.0.0.1:${server.address().port}`
    },
    async token(input = {}) {
      const created = auth.createToken({ name: 'Test', scopes: ['read', 'message'], targetScope: 'all_public', ...input })
      return { authorization: `Bearer ${created.token}` }
    },
  }
}

// Parses the Content-Disposition header built by contentDispositionAttachment.
function parseDisposition(header) {
  const filename = /filename="([^"]*)"/.exec(header)?.[1]
  const star = /filename\*=UTF-8''([^;]+)/.exec(header)?.[1]
  return { filename, star: star === undefined ? undefined : decodeURIComponent(star) }
}

// Mirrors the sanitization inside contentDispositionAttachment so expectations
// are derived from the same rules, not hand-computed copies.
function sanitizedName(name) {
  // eslint-disable-next-line no-control-regex
  return String(name).replace(/[\x00-\x1f\x7f]/g, '_').toWellFormed()
}

function expectDisposition(header, originalName) {
  assert.match(header, /^attachment; /)
  // The whole header value must be valid ASCII — otherwise node:http would
  // have thrown ERR_INVALID_CHAR before it ever reached the client.
  assert.ok(/^[\x20-\x7e]*$/.test(header), `Content-Disposition must be printable ASCII: ${JSON.stringify(header)}`)
  const { filename, star } = parseDisposition(header)
  assert.equal(typeof filename, 'string', 'ASCII filename fallback present')
  assert.ok(!/[^\x20-\x7e]|["\\]/.test(filename), `ASCII fallback has no quotes/backslashes/non-ASCII: ${JSON.stringify(filename)}`)
  const derived = sanitizedName(originalName).replace(/[^\x20-\x7e]|["\\]/g, '_')
  const expectedFallback = derived.trim() === '' ? 'file' : derived
  assert.equal(filename, expectedFallback, 'ASCII fallback matches the sanitization rules')
  assert.equal(star, sanitizedName(originalName), 'RFC 5987 filename* recovers the exact sanitized name')
}

test('GET /v1/files serves any non-ASCII or hostile filename as a valid RFC 6266 download over real HTTP', async t => {
  const cases = [
    ['ascii', 'quarterly-report.pdf', 'application/pdf'],
    ['latin-naive', 'naïve-café.txt', 'text/plain'],
    ['latin-ete', 'rapport-été.pdf', 'application/pdf'],
    ['latin-umlaut', 'Ärger.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    ['cjk', '报告.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    ['cjk-long', '会议纪要-2026.pdf', 'application/pdf'],
    ['emoji', '🦊-report.png', 'image/png'],
    ['injection', 'a"b\\c\r\nX-Injected: 1(test)\'!.txt', 'text/plain'],
    ['lone-surrogate', 'bad-\uD800-name.txt', 'text/plain'],
    ['whitespace-only', '   ', 'text/plain'],
  ]
  const descriptors = {}
  const downloads = {}
  const payloads = {}
  for (const [key, name, mime] of cases) {
    descriptors[`f_${key}`] = {
      kind: 'attachment', sessionId: 's1', botId: 'b1', attachmentId: `att_${key}`, name, mime,
    }
    const bytes = Buffer.from(`payload-${key}-é🦊`)
    downloads[`att_${key}`] = { bytes: bytes.toString('base64'), mime, name }
    payloads[key] = bytes
  }
  const h = apiHarness(t, { descriptors, downloads })
  const base = await h.listen()
  const headers = await h.token()

  for (const [key, name, mime] of cases) {
    const res = await fetch(`${base}/v1/files/f_${key}`, { headers })
    assert.equal(res.status, 200, `${key}: must not 500 — ${res.status}`)
    assert.equal(res.headers.get('content-type'), mime, `${key}: content-type`)
    const body = Buffer.from(await res.arrayBuffer())
    assert.deepEqual(body, payloads[key], `${key}: body bytes intact`)
    expectDisposition(res.headers.get('content-disposition'), name)
    // RFC 5987 attr-char: !'()* must never appear raw in the encoding.
    const star = /filename\*=UTF-8''([^;]+)/.exec(res.headers.get('content-disposition'))[1]
    assert.ok(!/[!'()*]/.test(star.replace(/%[0-9A-Fa-f]{2}/g, '')),
      `${key}: attr-char encoding percent-encodes !'()*`)
  }

  // The whitespace-only name must degrade to the 'file' fallback instead of an empty filename.
  const ws = await fetch(`${base}/v1/files/f_whitespace-only`, { headers })
  assert.match(ws.headers.get('content-disposition'), /filename="file"/)
})

test('presented and image descriptor kinds download with correct names and bytes', async t => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
  const report = Buffer.from('会议内容记录')
  const h = apiHarness(t, {
    descriptors: {
      f_presented: {
        kind: 'presented', sessionId: 's1', botId: 'b1', seq: 9, index: 2, name: 'stale-name.bin', mime: 'application/octet-stream',
      },
      f_image: {
        kind: 'image', sessionId: 's1', botId: 'b1', attachmentId: 'img_1', name: 'naïve-shot.png', mime: 'image/png',
      },
    },
    downloads: {
      // The endpoint's own metadata wins over the descriptor for presented/attachment kinds.
      '9:2': { bytes: report.toString('base64'), mime: 'text/plain; charset=utf-8', name: '会议纪要-final.txt' },
      img_1: { data: png.toString('base64'), mime: 'image/png' },
    },
  })
  const base = await h.listen()
  const headers = await h.token()

  const presented = await fetch(`${base}/v1/files/f_presented`, { headers })
  assert.equal(presented.status, 200)
  assert.equal(presented.headers.get('content-type'), 'text/plain; charset=utf-8')
  assert.deepEqual(Buffer.from(await presented.arrayBuffer()), report)
  expectDisposition(presented.headers.get('content-disposition'), '会议纪要-final.txt')
  const { star } = parseDisposition(presented.headers.get('content-disposition'))
  assert.equal(star, '会议纪要-final.txt', 'presented kind uses the endpoint-provided name, not the stale descriptor name')

  const image = await fetch(`${base}/v1/files/f_image`, { headers })
  assert.equal(image.status, 200)
  assert.equal(image.headers.get('content-type'), 'image/png')
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), png)
  // Image kind keeps the descriptor name (the endpoint only provides bytes + mime).
  expectDisposition(image.headers.get('content-disposition'), 'naïve-shot.png')
})

test('invalid or non-ASCII mime values fall back to application/octet-stream instead of crashing writeHead', async t => {
  const bytes = Buffer.from('x')
  const h = apiHarness(t, {
    descriptors: {
      f_mime_nonascii: {
        kind: 'attachment', sessionId: 's1', botId: 'b1', attachmentId: 'm1', name: 'a.txt', mime: 'text/plain',
      },
      f_mime_numeric: {
        kind: 'attachment', sessionId: 's1', botId: 'b1', attachmentId: 'm2', name: 'b.txt', mime: 'text/plain',
      },
      f_mime_control: {
        kind: 'attachment', sessionId: 's1', botId: 'b1', attachmentId: 'm3', name: 'c.txt', mime: 'text/plain',
      },
    },
    downloads: {
      m1: { bytes: bytes.toString('base64'), mime: '文本/plain', name: 'a.txt' },
      m2: { bytes: bytes.toString('base64'), mime: 42, name: 'b.txt' },
      m3: { bytes: bytes.toString('base64'), mime: 'text/plain\r\nX-Bad: 1', name: 'c.txt' },
    },
  })
  const base = await h.listen()
  const headers = await h.token()

  for (const ref of ['f_mime_nonascii', 'f_mime_numeric', 'f_mime_control']) {
    const res = await fetch(`${base}/v1/files/${ref}`, { headers })
    assert.equal(res.status, 200, `${ref}: bad mime must not 500`)
    assert.equal(res.headers.get('content-type'), 'application/octet-stream', `${ref}: mime fallback`)
  }
})

test('a non-ASCII filename no longer reaches sendError: regression for the original 500', async t => {
  // Before the fix, writeHead threw ERR_INVALID_CHAR inside handleFileDownload,
  // the gateway catch turned it into a 500, and sendError leaked the raw Node
  // error code. The download must now be a plain 200 with intact bytes.
  const bytes = Buffer.from('important')
  const h = apiHarness(t, {
    descriptors: {
      f_regression: {
        kind: 'attachment', sessionId: 's1', botId: 'b1', attachmentId: 'r1', name: '报告-final-🦊.pdf', mime: 'application/pdf',
      },
    },
    downloads: {
      r1: { bytes: bytes.toString('base64'), mime: 'application/pdf', name: '报告-final-🦊.pdf' },
    },
  })
  const base = await h.listen()
  const headers = await h.token()
  const res = await fetch(`${base}/v1/files/f_regression`, { headers })
  assert.equal(res.status, 200)
  assert.notEqual(res.headers.get('content-type'), 'application/json', 'no error payload')
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), bytes)
})

test('sendError sanitizes unexpected internal Node errors but preserves domain codes over real HTTP', async () => {
  // Drive sendError directly against REAL server responses, so status, headers
  // and body all pass through node:http's genuine machinery.
  const cases = [
    {
      label: 'node ERR_INVALID_CHAR',
      error: Object.assign(new TypeError('Invalid character in header content ["content-disposition"]'), { code: 'ERR_INVALID_CHAR' }),
      status: 500,
      code: 'api/internal-error',
      message: 'Internal server error',
      forbidden: ['ERR_INVALID_CHAR', 'Invalid character in header content'],
    },
    {
      label: 'node ENOENT',
      error: Object.assign(new Error("ENOENT: no such file or directory, open '/srv/x'"), { code: 'ENOENT', details: { path: '/srv/x' } }),
      status: 500,
      code: 'api/internal-error',
      message: 'Internal server error',
      forbidden: ['ENOENT', '/srv/x'],
    },
    {
      label: 'node EACCES',
      error: Object.assign(new Error("EACCES: permission denied, open '/root/x'"), { code: 'EACCES' }),
      status: 500,
      code: 'api/internal-error',
      message: 'Internal server error',
      forbidden: ['EACCES', '/root/x'],
    },
    {
      label: 'plain error without code',
      error: new Error('boom'),
      status: 500,
      code: 'api/internal-error',
      message: 'Internal server error',
      forbidden: ['boom'],
    },
    {
      label: 'httpError domain file/not-found',
      error: httpError(404, 'file/not-found', 'File not found'),
      status: 404,
      code: 'file/not-found',
      message: 'File not found',
    },
    {
      label: 'bot domain error object',
      error: Object.assign(new Error('The Bot refused'), { code: 'bot/forbidden' }),
      status: 403,
      code: 'bot/forbidden',
      message: 'The Bot refused',
    },
    {
      label: 'slash-coded 500 keeps the domain code but sanitizes OS details',
      error: Object.assign(new Error('Memory file /srv/memory/main.jsonl could not be read (EISDIR)'), { code: 'memory/unreadable' }),
      status: 500,
      code: 'memory/unreadable',
      message: 'Internal server error',
      forbidden: ['/srv/memory/main.jsonl', 'EISDIR'],
    },
    {
      label: 'explicit integer status with slashless code is intentional and preserved',
      error: Object.assign(new Error('teapot'), { status: 418, code: 'TEAPOT' }),
      status: 418,
      code: 'TEAPOT',
      message: 'teapot',
    },
  ]

  for (const item of cases) {
    const server = createServer((req, res) => {
      sendError(res, item.error)
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/`)
      assert.equal(res.status, item.status, `${item.label}: status`)
      const body = await res.text()
      const data = JSON.parse(body)
      assert.equal(data.error.code, item.code, `${item.label}: wire code`)
      assert.equal(data.error.message, item.message, `${item.label}: wire message`)
      if (item.status === 500) {
        assert.deepEqual(data.error.details, {}, `${item.label}: internal details stay off the wire`)
      }
      for (const forbidden of item.forbidden ?? []) {
        assert.ok(!body.includes(forbidden), `${item.label}: must not leak ${forbidden}: ${body}`)
      }
      assert.notEqual(data.error.code, 'ERR_INVALID_CHAR', 'raw Node error codes never leak')
    } finally {
      await new Promise((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      })
    }
  }
})

test('an unexpected internal error inside a route reaches the wire as a sanitized generic 500', async t => {
  // End-to-end through the gateway catch path: mobileEndpoint fails with a
  // Node-style filesystem error, handleFileDownload lets it propagate, and
  // sendError must sanitize the code, message, and details for API clients.
  const failures = new Map()
  const h = apiHarness(t, {
    descriptors: {
      f_enoent: {
        kind: 'attachment', sessionId: 's1', botId: 'b1', attachmentId: 'broken_enoent', name: 'a.txt', mime: 'text/plain',
      },
      f_eacces: {
        kind: 'attachment', sessionId: 's1', botId: 'b1', attachmentId: 'broken_eacces', name: 'b.txt', mime: 'text/plain',
      },
    },
    downloads: {},
    mobileEndpointImpl: async (endpoint, body) => {
      const failure = failures.get(body.attachmentId)
      if (failure) throw failure
      throw new Error(`unexpected mobile endpoint ${endpoint}`)
    },
  })

  const missingPath = join(h.home, 'private-files', 'missing-report.bin')
  let enoent
  try {
    await readFile(missingPath)
  } catch (error) {
    enoent = error
  }
  assert.equal(enoent?.code, 'ENOENT')
  assert.ok(enoent.message.includes(missingPath), 'the ENOENT fixture carries the real filesystem path')
  const blockedPath = join(h.home, 'private-files', 'blocked-report.bin')
  const eacces = Object.assign(new Error(`EACCES: permission denied, open '${blockedPath}'`), { code: 'EACCES' })
  failures.set('broken_enoent', enoent)
  failures.set('broken_eacces', eacces)

  const base = await h.listen()
  const headers = await h.token()
  for (const [ref, rawCode, fsPath] of [
    ['f_enoent', 'ENOENT', missingPath],
    ['f_eacces', 'EACCES', blockedPath],
  ]) {
    const res = await fetch(`${base}/v1/files/${ref}`, { headers })
    assert.equal(res.status, 500, rawCode)
    const body = await res.text()
    const data = JSON.parse(body)
    assert.equal(data.error.code, 'api/internal-error')
    assert.equal(data.error.message, 'Internal server error')
    assert.deepEqual(data.error.details, {})
    assert.ok(!body.includes(fsPath), `${rawCode}: filesystem path must not leak: ${body}`)
    assert.ok(!body.includes(rawCode), `${rawCode}: raw OS error code must not leak: ${body}`)
  }
})

test('contentDispositionAttachment unit behavior: ASCII fallback, attr-char encoding, hostile input', () => {
  // Plain ASCII: both parameters present, fallback identical to the name.
  const plain = parseDisposition(contentDispositionAttachment('report.pdf'))
  assert.equal(plain.filename, 'report.pdf')
  assert.equal(plain.star, 'report.pdf')

  // attr-char encoding: !'()* are percent-encoded even though encodeURIComponent leaves them.
  const encoded = contentDispositionAttachment('a(test)\'!*.txt')
  const starRaw = /filename\*=UTF-8''([^;]+)/.exec(encoded)[1]
  assert.ok(starRaw.includes('%28') && starRaw.includes('%27') && starRaw.includes('%21') && starRaw.includes('%2A'), `attr-char encoding: ${starRaw}`)
  assert.equal(decodeURIComponent(starRaw), 'a(test)\'!*.txt')
  // Quotes and backslashes become '_' in the ASCII fallback; parens and other
  // printable ASCII survive untouched; CR/LF were already flattened to '_'.
  const inj = parseDisposition(contentDispositionAttachment('a"b\\c\r\nX-Injected: 1(test)\'!.txt'))
  assert.equal(inj.filename, 'a_b_c__X-Injected: 1(test)\'!.txt')
  assert.ok(!/["\\\r\n]/.test(inj.filename))
  assert.equal(inj.star, 'a"b\\c__X-Injected: 1(test)\'!.txt')

  // Lone surrogate: must never throw URIError; the replacement char round-trips.
  const lone = parseDisposition(contentDispositionAttachment('bad-\uD800-name.txt'))
  assert.equal(lone.star, 'bad-\uFFFD-name.txt')
  assert.match(lone.filename, /^bad-_-name\.txt$/)

  // Empty / whitespace-only / null-ish names fall back to 'file'.
  assert.match(contentDispositionAttachment(''), /filename="file"/)
  assert.match(contentDispositionAttachment('   '), /filename="file"/)
  assert.match(contentDispositionAttachment(null), /filename="file"/)
  assert.match(contentDispositionAttachment(undefined), /filename="file"/)

  // Non-ASCII-only names still produce a non-empty ASCII fallback of underscores.
  const cjk = parseDisposition(contentDispositionAttachment('报告.docx'))
  assert.match(cjk.filename, /^_+\.docx$/)
  assert.equal(cjk.star, '报告.docx')
})
