import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  createTargetIconResolver,
  extractIconLinksFromHtml,
  isPublicIp,
  normalizeAppName,
  parseSiteOrigin,
  resolveSiteIcon,
  validatePublicUrl,
} from '../src/host/computer/target-icons.js'

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==',
  'base64',
)

test('normalizeAppName rejects path traversal, slashes, control chars, and oversized names', () => {
  assert.equal(normalizeAppName('Google Chrome'), 'Google Chrome')
  assert.equal(normalizeAppName('  System Settings  '), 'System Settings')
  assert.equal(normalizeAppName(''), null)
  assert.equal(normalizeAppName('../etc/passwd'), null)
  assert.equal(normalizeAppName('/Applications/Safari.app'), null)
  assert.equal(normalizeAppName('C:\\Windows\\notepad.exe'), null)
  assert.equal(normalizeAppName('bad\x00name'), null)
  assert.equal(normalizeAppName('a'.repeat(121)), null)
})

test('isPublicIp and validatePublicUrl block loopback, private, link-local, CGNAT, and local domains', async () => {
  for (const blocked of ['127.0.0.1', '10.0.0.1', '172.16.0.5', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '198.18.0.20', '::1', 'fe80::1', 'fc00::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '64:ff9b::7f00:1', '64:ff9b:1::1']) {
    assert.equal(isPublicIp(blocked), false, `${blocked} must be blocked`)
  }
  assert.equal(isPublicIp('93.184.216.34'), true)
  assert.equal(isPublicIp('2606:2800:220:1:248:1893:25c8:1946'), true)

  const pubLookup = async () => [{ address: '93.184.216.34', family: 4 }]
  const privLookup = async () => [{ address: '10.0.0.5', family: 4 }]
  const mixedLookup = async () => [{ address: '93.184.216.34', family: 4 }, { address: '127.0.0.1', family: 4 }]

  assert.equal(await validatePublicUrl('http://localhost/favicon.ico', pubLookup), null)
  assert.equal(await validatePublicUrl('http://printer.local/favicon.ico', pubLookup), null)
  assert.equal(await validatePublicUrl('http://intranet/favicon.ico', pubLookup), null)
  assert.equal(await validatePublicUrl('file:///etc/passwd', pubLookup), null)
  assert.equal(await validatePublicUrl('https://user:pass@example.com/', pubLookup), null)
  assert.equal(await validatePublicUrl('https://rebind.example.com/', privLookup), null)
  assert.equal(await validatePublicUrl('https://mixed.example.com/', mixedLookup), null)
  // RFC 2544 reserved 198.18.0.0/15 and NAT64 64:ff9b::/96 are blocked identically for literals and DNS results.
  assert.equal(await validatePublicUrl('http://198.18.0.20/favicon.ico', pubLookup), null)
  assert.equal(await validatePublicUrl('http://[64:ff9b::7f00:1]/favicon.ico', pubLookup), null)
  const rfc2544Lookup = async () => [{ address: '198.18.0.20', family: 4 }]
  assert.equal(await validatePublicUrl('https://benchmark.example.com/favicon.ico', rfc2544Lookup), null)
  const nat64Lookup = async () => [{ address: '64:ff9b::7f00:1', family: 6 }]
  assert.equal(await validatePublicUrl('https://nat64.example.com/favicon.ico', nat64Lookup), null)
  const ok = await validatePublicUrl('https://example.com/favicon.ico', pubLookup)
  assert.equal(ok?.href, 'https://example.com/favicon.ico')
})

test('parseSiteOrigin strips paths/queries so private tokens never leak', () => {
  assert.deepEqual(parseSiteOrigin('https://docs.google.com/forms/d/secret-token/viewform?foo=bar'), {
    origin: 'https://docs.google.com',
    hostname: 'docs.google.com',
  })
  assert.equal(parseSiteOrigin('http://127.0.0.1:8080/x'), null)
  assert.equal(parseSiteOrigin('http://localhost:3000'), null)
  assert.equal(parseSiteOrigin('javascript:alert(1)'), null)
})

test('extractIconLinksFromHtml finds icon and apple-touch-icon links and prioritizes standard icons', () => {
  const html = `
    <html><head>
      <link rel="apple-touch-icon" href="/apple.png">
      <link rel="stylesheet" href="/app.css">
      <link rel="shortcut icon" href="/static/fav.png?a=1&amp;b=2">
    </head></html>
  `
  assert.deepEqual(extractIconLinksFromHtml(html), ['/static/fav.png?a=1&b=2', '/apple.png'])
})

test('resolveSiteIcon falls back from 404 /favicon.ico to HTML <link rel="icon"> and blocks redirects to private IPs', async () => {
  const pubLookup = async (host) => (host === 'evil.internal.test'
    ? [{ address: '127.0.0.1', family: 4 }]
    : [{ address: '93.184.216.34', family: 4 }])

  const fetched = []
  const fetchImpl = async (url) => {
    fetched.push(url)
    if (url === 'https://docs.example.com/favicon.ico') return new Response('', { status: 404 })
    if (url === 'https://docs.example.com/') {
      return new Response('<head><link rel="icon" href="/icons/docs.png"></head>', { status: 200, headers: { 'content-type': 'text/html' } })
    }
    if (url === 'https://docs.example.com/icons/docs.png') {
      return new Response(TINY_PNG, { status: 200, headers: { 'content-type': 'image/png' } })
    }
    if (url === 'https://redirect.example.com/favicon.ico') {
      return new Response('', { status: 302, headers: { location: 'http://127.0.0.1/secret.png' } })
    }
    return new Response('', { status: 404 })
  }

  const hit = await resolveSiteIcon('https://docs.example.com/forms/private/id', { fetchImpl, lookup: pubLookup })
  assert.ok(hit?.dataUrl?.startsWith('data:image/png;base64,'))
  // Only origin was ever requested; private path was never sent.
  assert.ok(fetched.every(url => !url.includes('/forms/private')))

  const blockedRedirect = await resolveSiteIcon('https://redirect.example.com/', { fetchImpl, lookup: pubLookup })
  assert.equal(blockedRedirect, null)
})

test('resolveSiteIcon pins the validated IP address on the HTTP request to prevent DNS rebinding', async () => {
  let dnsCalls = 0
  const rebindingLookup = async () => {
    dnsCalls += 1
    // Simulate DNS rebinding: 1st query returns public IP, any 2nd query would return loopback!
    return dnsCalls === 1
      ? [{ address: '93.184.216.34', family: 4 }]
      : [{ address: '127.0.0.1', family: 4 }]
  }
  const seenLookups = []
  const fakeRequest = (options, cb) => {
    // Call the transport's custom lookup callback twice to confirm it ALWAYS returns the pinned IP without re-querying DNS.
    options.lookup(options.hostname, { all: false }, (_err, addr, fam) => seenLookups.push([addr, fam]))
    options.lookup(options.hostname, { all: true }, (_err, list) => seenLookups.push(list))
    assert.equal(options.servername, 'rebind-safe.example.com')
    const handlers = {}
    const req = {
      setTimeout() {},
      on(ev, fn) { handlers[ev] = fn },
      destroy() {},
      end() {
        const resHandlers = {}
        const res = {
          statusCode: 200,
          headers: { 'content-type': 'image/png' },
          on(ev, fn) { resHandlers[ev] = fn },
          destroy() {},
        }
        cb(res)
        resHandlers.data?.(TINY_PNG)
        resHandlers.end?.()
      },
    }
    return req
  }

  const hit = await resolveSiteIcon('https://rebind-safe.example.com/', { requestImpl: fakeRequest, lookup: rebindingLookup })
  assert.ok(hit?.dataUrl?.startsWith('data:image/png;base64,'))
  assert.equal(dnsCalls, 1, 'DNS must be queried only once per hop')
  assert.deepEqual(seenLookups[0], ['93.184.216.34', 4])
  assert.deepEqual(seenLookups[1], [{ address: '93.184.216.34', family: 4 }])
})

test('resolveSiteIcon aborts slow-drip responses via absolute deadline so inFlight never hangs', async (t) => {
  const pubLookup = async () => [{ address: '93.184.216.34', family: 4 }]
  let destroyed = 0
  let interval = null
  t.after(() => {
    if (interval) { clearInterval(interval); interval = null }
  })
  const slowDripRequest = (_options, cb) => {
    const req = {
      setTimeout() {},
      on() {},
      destroy() {
        destroyed += 1
        if (interval) { clearInterval(interval); interval = null }
      },
      end() {
        const resHandlers = {}
        const res = {
          statusCode: 200,
          headers: { 'content-type': 'image/png' },
          on(ev, fn) { resHandlers[ev] = fn },
          destroy() {
            destroyed += 1
            if (interval) { clearInterval(interval); interval = null }
          },
        }
        cb(res)
        // Drip 1 byte every 15ms forever (never hits idle timeout, never finishes).
        // Keep the drip interval ref'd to match a real open socket so Node 22's
        // test runner does not drain the event loop before the unref'd deadline fires.
        interval = setInterval(() => resHandlers.data?.(Buffer.from([0x89])), 15)
      },
    }
    return req
  }
  const t0 = Date.now()
  const hit = await resolveSiteIcon('https://slow.example.com/', { requestImpl: slowDripRequest, lookup: pubLookup, timeoutMs: 80 })
  const elapsed = Date.now() - t0
  if (interval) clearInterval(interval)
  assert.equal(hit, null)
  assert.ok(destroyed > 0, 'slow-drip request must be destroyed on absolute deadline')
  assert.ok(elapsed < 1000, `expected bounded deadline exit, got ${elapsed}ms`)
})

test('createTargetIconResolver caches hits, deduplicates concurrent calls, and uses live knownApp icons', async () => {
  let execCalls = 0
  const resolver = createTargetIconResolver({
    platform: 'darwin',
    lookupKnownApp: (name) => (name === 'LiveApp' ? { icon: `data:image/png;base64,${TINY_PNG.toString('base64')}` } : null),
    run: async () => {
      execCalls += 1
      await new Promise(resolve => setTimeout(resolve, 15))
      return { stdout: TINY_PNG.toString('base64') }
    },
  })

  const live = await resolver.resolve('app', 'LiveApp')
  assert.ok(live?.dataUrl?.startsWith('data:image/png;base64,'))
  assert.equal(execCalls, 0)

  const [a, b] = await Promise.all([resolver.resolve('app', 'Safari'), resolver.resolve('app', 'safari')])
  assert.equal(execCalls, 1, 'concurrent calls share a single in-flight extraction')
  assert.equal(a?.dataUrl, b?.dataUrl)

  const cached = await resolver.resolve('app', 'Safari')
  assert.equal(execCalls, 1, 'cached hit does not re-run osascript')
  assert.equal(cached?.dataUrl, a?.dataUrl)

  // Path traversal is rejected without executing anything.
  assert.equal(await resolver.resolve('app', '../Safari'), null)
  assert.equal(execCalls, 1)
})

test('createTargetIconResolver bounds concurrent extractions and drops queue overflow without poisoning cache', async () => {
  let active = 0
  let peakActive = 0
  let started = 0
  const resolver = createTargetIconResolver({
    platform: 'darwin',
    maxConcurrent: 2,
    maxQueued: 2,
    run: async () => {
      active += 1
      started += 1
      if (active > peakActive) peakActive = active
      await new Promise(resolve => setTimeout(resolve, 25))
      active -= 1
      return { stdout: TINY_PNG.toString('base64') }
    },
  })

  // 6 distinct apps simultaneously with maxConcurrent=2 + maxQueued=2 -> 4 run (2 active + 2 queued), 2 drop cleanly.
  const results = await Promise.all(['App1', 'App2', 'App3', 'App4', 'App5', 'App6'].map(name => resolver.resolve('app', name)))
  assert.equal(peakActive, 2, 'active concurrency must never exceed maxConcurrent')
  assert.equal(started, 4, 'only active + maxQueued requests should start')
  assert.equal(results.filter(r => r !== null).length, 4)
  assert.equal(results.filter(r => r === null).length, 2)

  // Dropped apps were NOT negatively cached and succeed once capacity frees up.
  const retry = await resolver.resolve('app', 'App6')
  assert.ok(retry?.dataUrl?.startsWith('data:image/png;base64,'), 'overflow-dropped target retries cleanly')
})

test('real macOS app icon extraction returns a crisp PNG data URL for Finder', { skip: process.platform !== 'darwin' }, async () => {
  const resolver = createTargetIconResolver()
  const hit = await resolver.resolve('app', 'Finder')
  assert.ok(hit?.dataUrl?.startsWith('data:image/png;base64,'), 'Finder icon resolved on macOS')
  const missing = await resolver.resolve('app', 'DefinitelyNotAnInstalledApp99999')
  assert.equal(missing, null)
})
