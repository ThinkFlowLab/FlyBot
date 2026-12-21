// Resolves crisp local application icons and website favicons for computer-use
// transcript rows. Everything is cached in a bounded LRU map and deduplicated
// across concurrent callers; website fetches enforce strict public-IP SSRF guards.
import { execFile } from 'node:child_process'
import { lookup as dnsLookup } from 'node:dns/promises'
import { existsSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import { promisify } from 'node:util'

const runFile = promisify(execFile)

const MAX_CACHE = 128
const MAX_CONCURRENT_RESOLVES = 3
const MAX_QUEUED_RESOLVES = 24
const MAX_ICON_BYTES = 64 * 1024
const MAX_HTML_BYTES = 32 * 1024
const NEGATIVE_APP_TTL_MS = 60_000
const NEGATIVE_SITE_TTL_MS = 5 * 60_000
const ICON_FETCH_TIMEOUT_MS = 5000
const APP_EXTRACT_TIMEOUT_MS = 4000
const MAX_REDIRECTS = 3

const ALLOWED_IMAGE_MIMES = new Set([
  'image/png',
  'image/x-icon',
  'image/vnd.microsoft.icon',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/svg+xml',
])

const MAC_ICON_JXA = `
ObjC.import("AppKit");
function findApp(ws, fm, name, knownPath) {
  if (knownPath && fm.fileExistsAtPath(knownPath)) return knownPath;
  let p = ws.fullPathForApplication(name);
  if (p && !p.isNil()) return ObjC.unwrap(p);
  if (/^[a-z0-9-]+(?:\\.[a-z0-9-]+)+$/i.test(name)) {
    const u = ws.URLForApplicationWithBundleIdentifier(name);
    if (u && !u.isNil()) return ObjC.unwrap(u.path);
  }
  const low = name.toLowerCase();
  const home = ObjC.unwrap($.NSHomeDirectory());
  const dirs = [
    "/Applications",
    "/System/Applications",
    "/System/Applications/Utilities",
    "/System/Library/CoreServices",
    home + "/Applications",
  ];
  for (const dir of dirs) {
    const items = fm.contentsOfDirectoryAtPathError(dir, null);
    if (!items || items.isNil()) continue;
    const count = items.count;
    for (let i = 0; i < count; i++) {
      const entry = ObjC.unwrap(items.objectAtIndex(i));
      if (!entry.endsWith(".app")) continue;
      const full = dir + "/" + entry;
      const base = entry.slice(0, -4).toLowerCase();
      if (base === low) return full;
      const disp = ObjC.unwrap(fm.displayNameAtPath(full)).replace(/\\.app$/i, "").toLowerCase();
      if (disp === low) return full;
    }
  }
  return null;
}
function run(argv) {
  const name = argv[0] || "";
  const knownPath = argv[1] || "";
  const ws = $.NSWorkspace.sharedWorkspace;
  const fm = $.NSFileManager.defaultManager;
  const path = findApp(ws, fm, name, knownPath);
  if (!path) return "";
  const src = ws.iconForFile(path);
  if (!src || src.isNil()) return "";
  try {
    const dst = $.NSImage.alloc.initWithSize($.NSMakeSize(24, 24));
    dst.lockFocus;
    src.drawInRectFromRectOperationFraction($.NSMakeRect(0, 0, 24, 24), $.NSZeroRect, $.NSCompositingOperationSourceOver, 1.0);
    dst.unlockFocus;
    const rep = $.NSBitmapImageRep.imageRepWithData(dst.TIFFRepresentation);
    if (rep && !rep.isNil()) {
      const data = rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({}));
      if (data && !data.isNil()) {
        const out = ObjC.unwrap(data.base64EncodedStringWithOptions(0));
        if (out && out.length > 0) return out;
      }
    }
  } catch (e) {}
  // Headless fallback (e.g. launchd/CI without WindowServer): extract smallest 32-128px bitmap rep directly.
  const tiff = src.TIFFRepresentation;
  if (!tiff || tiff.isNil()) return "";
  const reps = $.NSBitmapImageRep.imageRepsWithData(tiff);
  if (!reps || reps.isNil() || reps.count === 0) return "";
  let best = null;
  for (let i = 0; i < reps.count; i++) {
    const r = reps.objectAtIndex(i);
    const w = r.pixelsWide;
    if (w >= 32 && w <= 128 && (!best || w < best.pixelsWide)) best = r;
  }
  if (!best) best = reps.objectAtIndex(reps.count - 1);
  const fallbackData = best.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({}));
  if (!fallbackData || fallbackData.isNil()) return "";
  return ObjC.unwrap(fallbackData.base64EncodedStringWithOptions(0));
}
`

const WIN_ICON_PS = `
Add-Type -AssemblyName System.Drawing
$p = $env:DSB_ICON_PATH
if (-not $p -or -not (Test-Path -LiteralPath $p)) { exit 0 }
$icon = [System.Drawing.Icon]::ExtractAssociatedIcon($p)
if ($null -eq $icon) { exit 0 }
try {
  $bmp = New-Object System.Drawing.Bitmap(32, 32)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.DrawIcon($icon, (New-Object System.Drawing.Rectangle(0, 0, 32, 32)))
  $g.Dispose()
  $ms = New-Object System.IO.MemoryStream
  $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
  [Console]::Write([Convert]::ToBase64String($ms.ToArray()))
  $ms.Dispose()
} finally {
  $icon.Dispose()
}
`

export function normalizeAppName(raw) {
  if (typeof raw !== 'string') return null
  const name = raw.trim()
  if (name === '' || name.length > 120) return null
  if (/[\u0000-\u001f\u007f/\\]/.test(name) || name.includes('..')) return null
  return name
}

function isPublicIpv4(ip) {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false
  const [a, b, c] = parts
  if (a === 0 || a === 10 || a === 127) return false
  if (a === 100 && b >= 64 && b <= 127) return false
  if (a === 169 && b === 254) return false
  if (a === 172 && b >= 16 && b <= 31) return false
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false
  if (a === 192 && b === 168) return false
  if (a === 198 && (b === 18 || b === 19)) return false
  if (a === 198 && b === 51 && c === 100) return false
  if (a === 203 && b === 0 && c === 113) return false
  if (a >= 224) return false
  return true
}

export function isPublicIp(rawIp) {
  const ip = String(rawIp ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0]
  const ver = isIP(ip)
  if (ver === 4) return isPublicIpv4(ip)
  if (ver !== 6) return false
  if (ip === '::' || ip === '::1') return false
  const mappedV4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)
  if (mappedV4) return isPublicIpv4(mappedV4[1])
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(ip)
  if (mappedHex) {
    const hi = parseInt(mappedHex[1], 16)
    const lo = parseInt(mappedHex[2], 16)
    return isPublicIpv4(`${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`)
  }
  const segments = ip.split(':')
  const firstHex = segments[0]
  const first = firstHex === '' ? 0 : parseInt(firstHex, 16)
  if (!Number.isInteger(first)) return false
  // ULA (fc00::/7), link-local (fe80::/10), multicast (ff00::/8), NAT64 (64:ff9b::/96 & 64:ff9b:1::/48), unspecified/loopback/docs
  if ((first & 0xfe00) === 0xfc00) return false
  if ((first & 0xffc0) === 0xfe80) return false
  if ((first & 0xff00) === 0xff00) return false
  if (first === 0x0064 && /^0*ff9b$/i.test(segments[1] ?? '')) return false
  if (ip.startsWith('2001:db8:') || ip.startsWith('2001:0db8:')) return false
  if (ip.startsWith('0:') || ip.startsWith('0000:')) return false
  return true
}

export function parseSiteOrigin(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.length > 2048) return null
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
  let parsed
  try { parsed = new URL(candidate) } catch { return null }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  if (parsed.username !== '' || parsed.password !== '') return null
  const host = parsed.hostname.toLowerCase()
  const bare = host.replace(/^\[|\]$/g, '')
  if (bare === '' || bare === 'localhost' || bare.endsWith('.localhost') || bare.endsWith('.local') || bare.endsWith('.internal')) return null
  if (isIP(bare) !== 0) {
    if (!isPublicIp(bare)) return null
  } else if (!bare.includes('.')) {
    return null
  }
  return { origin: parsed.origin, hostname: host }
}

export async function resolvePublicTarget(rawUrl, lookup = dnsLookup) {
  let parsed
  try { parsed = new URL(rawUrl) } catch { return null }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  if (parsed.username !== '' || parsed.password !== '') return null
  const host = parsed.hostname.toLowerCase()
  const bare = host.replace(/^\[|\]$/g, '')
  if (bare === '' || bare === 'localhost' || bare.endsWith('.localhost') || bare.endsWith('.local') || bare.endsWith('.internal')) return null
  const ipVer = isIP(bare)
  if (ipVer !== 0) {
    return isPublicIp(bare) ? { url: parsed, address: bare, family: ipVer } : null
  }
  if (!bare.includes('.')) return null
  let records
  try {
    records = await lookup(bare, { all: true })
  } catch {
    return null
  }
  if (!Array.isArray(records) || records.length === 0) return null
  for (const rec of records) {
    if (!isPublicIp(rec?.address)) return null
  }
  const first = records[0]
  const family = first.family === 4 || first.family === 6 ? first.family : isIP(first.address)
  if (family !== 4 && family !== 6) return null
  return { url: parsed, address: first.address, family }
}

export async function validatePublicUrl(rawUrl, lookup = dnsLookup) {
  const target = await resolvePublicTarget(rawUrl, lookup)
  return target ? target.url : null
}

function sniffImageMime(buf, headerMime) {
  const cleanHeader = String(headerMime ?? '').split(';')[0].trim().toLowerCase()
  if (buf.length < 4) return null
  // PNG
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png'
  // ICO / CUR
  if (buf[0] === 0x00 && buf[1] === 0x00 && (buf[2] === 0x01 || buf[2] === 0x02) && buf[3] === 0x00) return 'image/x-icon'
  // JPEG
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
  // GIF
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return 'image/gif'
  // WebP (RIFF....WEBP)
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp'
  // SVG
  const head = buf.subarray(0, Math.min(buf.length, 256)).toString('utf8').trimStart()
  if (/^(?:<\?xml[\s\S]*?>\s*)?<svg[\s>]/i.test(head)) return 'image/svg+xml'
  if (ALLOWED_IMAGE_MIMES.has(cleanHeader) && cleanHeader !== 'image/svg+xml' && buf.length >= 16) return cleanHeader
  return null
}

async function readLimitedBytes(res, maxBytes) {
  if (!res.body || typeof res.body.getReader !== 'function') {
    const ab = await res.arrayBuffer()
    if (ab.byteLength > maxBytes) return null
    return Buffer.from(ab)
  }
  const reader = res.body.getReader()
  const chunks = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        return null
      }
      chunks.push(Buffer.from(value))
    }
  } finally {
    reader.releaseLock?.()
  }
  return Buffer.concat(chunks, total)
}

async function readHeadChunk(res, maxBytes) {
  if (!res.body || typeof res.body.getReader !== 'function') {
    const text = await res.text()
    return text.slice(0, maxBytes)
  }
  const reader = res.body.getReader()
  const chunks = []
  let total = 0
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      const remaining = maxBytes - total
      chunks.push(Buffer.from(value.subarray(0, remaining)))
      total += Math.min(value.byteLength, remaining)
      if (total >= maxBytes) {
        await reader.cancel().catch(() => {})
        break
      }
    }
  } finally {
    reader.releaseLock?.()
  }
  return Buffer.concat(chunks, total).toString('utf8')
}

function withDeadline(promise, remainingMs) {
  if (remainingMs <= 0) return Promise.resolve(null)
  let timer = null
  return Promise.race([
    Promise.resolve(promise).catch(() => null),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), remainingMs)
      timer.unref?.()
    }),
  ]).finally(() => {
    if (timer !== null) clearTimeout(timer)
  })
}

function pinnedHttpGet(target, { accept, timeoutMs, maxBytes, truncate = false, requestImpl = null }) {
  if (timeoutMs <= 0) return Promise.resolve(null)
  return new Promise((resolve) => {
    let settled = false
    let deadlineTimer = null
    let req = null
    const finish = (value) => {
      if (settled) return
      settled = true
      if (deadlineTimer !== null) {
        clearTimeout(deadlineTimer)
        deadlineTimer = null
      }
      resolve(value)
    }
    const { url, address, family } = target
    const isHttps = url.protocol === 'https:'
    const doRequest = typeof requestImpl === 'function' ? requestImpl : (isHttps ? httpsRequest : httpRequest)
    const lookupPinned = (_host, opts, cb) => {
      if (typeof opts === 'function') { cb = opts; opts = {} }
      if (opts?.all) cb(null, [{ address, family }])
      else cb(null, address, family)
    }
    deadlineTimer = setTimeout(() => {
      req?.destroy?.()
      finish(null)
    }, timeoutMs)
    deadlineTimer.unref?.()
    req = doRequest({
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port || (isHttps ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      method: 'GET',
      headers: { host: url.host, accept, 'user-agent': 'DS-Bot-Favicon/1.0' },
      lookup: lookupPinned,
      ...(isHttps ? { servername: url.hostname } : {}),
    }, (res) => {
      const status = res.statusCode ?? 0
      const contentType = Array.isArray(res.headers['content-type']) ? res.headers['content-type'][0] : (res.headers['content-type'] ?? '')
      const location = Array.isArray(res.headers.location) ? res.headers.location[0] : (res.headers.location ?? '')
      if (status >= 300 && status < 400) {
        res.destroy()
        finish({ status, contentType, location, body: null })
        return
      }
      if (status < 200 || status >= 300) {
        res.destroy()
        finish(null)
        return
      }
      const chunks = []
      let total = 0
      res.on('data', (chunk) => {
        if (settled) return
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        if (truncate) {
          const remaining = maxBytes - total
          if (remaining > 0) {
            chunks.push(buf.length > remaining ? buf.subarray(0, remaining) : buf)
            total += Math.min(buf.length, remaining)
          }
          if (total >= maxBytes) {
            res.destroy()
            finish({ status, contentType, location: '', body: Buffer.concat(chunks, total) })
          }
          return
        }
        total += buf.length
        if (total > maxBytes) {
          res.destroy()
          finish(null)
          return
        }
        chunks.push(buf)
      })
      res.on('end', () => finish({ status, contentType, location: '', body: Buffer.concat(chunks, total) }))
      res.on('close', () => {
        if (!settled && truncate && total > 0) finish({ status, contentType, location: '', body: Buffer.concat(chunks, total) })
        else finish(null)
      })
      res.on('error', () => finish(null))
    })
    req.setTimeout(timeoutMs, () => {
      req.destroy()
      finish(null)
    })
    req.on('error', () => finish(null))
    req.end()
  })
}

async function fetchPublic(rawUrl, { fetchImpl = null, requestImpl = null, lookup = dnsLookup, timeoutMs = ICON_FETCH_TIMEOUT_MS, deadline = Date.now() + timeoutMs, accept = '*/*', maxBytes = MAX_ICON_BYTES, truncate = false } = {}) {
  let current = rawUrl
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const remainingBeforeDns = deadline - Date.now()
    if (remainingBeforeDns <= 0) return null
    const target = await withDeadline(resolvePublicTarget(current, lookup), remainingBeforeDns)
    if (!target) return null
    const remainingMs = deadline - Date.now()
    if (remainingMs <= 0) return null
    if (typeof fetchImpl === 'function') {
      let res
      try {
        res = await fetchImpl(target.url.href, {
          method: 'GET',
          redirect: 'manual',
          headers: { accept, 'user-agent': 'DS-Bot-Favicon/1.0' },
          signal: AbortSignal.timeout(remainingMs),
        })
      } catch {
        return null
      }
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers?.get?.('location')
        await res.body?.cancel?.().catch(() => {})
        if (!location) return null
        try { current = new URL(location, target.url.href).href } catch { return null }
        continue
      }
      if (!res.ok) {
        await res.body?.cancel?.().catch(() => {})
        return null
      }
      const readMs = deadline - Date.now()
      const body = await withDeadline(
        truncate ? readHeadChunk(res, maxBytes).then(text => Buffer.from(text, 'utf8')) : readLimitedBytes(res, maxBytes),
        readMs,
      )
      if (!body) return null
      return { body, contentType: res.headers?.get?.('content-type') ?? '', finalUrl: target.url.href }
    }
    const res = await pinnedHttpGet(target, { accept, timeoutMs: remainingMs, maxBytes, truncate, requestImpl })
    if (!res) return null
    if (res.status >= 300 && res.status < 400) {
      if (!res.location) return null
      try { current = new URL(res.location, target.url.href).href } catch { return null }
      continue
    }
    if (!res.body) return null
    return { body: res.body, contentType: res.contentType, finalUrl: target.url.href }
  }
  return null
}

const decodeHtmlAttr = value => String(value ?? '').replace(/&amp;/gi, '&').replace(/&#x2f;/gi, '/').trim()

export function extractIconLinksFromHtml(html) {
  const candidates = []
  const linkRe = /<link\b([^>]{1,1024})>/gi
  let match
  while ((match = linkRe.exec(html)) !== null) {
    const attrs = match[1]
    const relMatch = /\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(attrs)
    const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(attrs)
    if (!relMatch || !hrefMatch) continue
    const rel = (relMatch[1] ?? relMatch[2] ?? relMatch[3] ?? '').toLowerCase()
    const href = decodeHtmlAttr(hrefMatch[1] ?? hrefMatch[2] ?? hrefMatch[3] ?? '')
    if (!href || href.startsWith('javascript:')) continue
    const tokens = rel.split(/\s+/).filter(Boolean)
    if (!tokens.includes('icon') && !tokens.includes('apple-touch-icon')) continue
    // Prefer standard icon over apple-touch-icon (typically smaller & matches tab favicon).
    const score = tokens.includes('icon') ? 1 : 2
    candidates.push({ href, score })
  }
  candidates.sort((a, b) => a.score - b.score)
  return candidates.map(c => c.href)
}

async function fetchImageDataUrl(url, deps) {
  const hit = await fetchPublic(url, { ...deps, accept: 'image/*,*/*;q=0.5', maxBytes: MAX_ICON_BYTES, truncate: false })
  if (!hit || !hit.body || hit.body.length === 0) return null
  const mime = sniffImageMime(hit.body, hit.contentType)
  if (!mime) return null
  return `data:${mime};base64,${hit.body.toString('base64')}`
}

export async function resolveSiteIcon(rawUrl, deps = {}) {
  const site = parseSiteOrigin(rawUrl)
  if (!site) return null
  const timeoutMs = deps.timeoutMs ?? ICON_FETCH_TIMEOUT_MS
  const scopedDeps = { ...deps, timeoutMs, deadline: Date.now() + timeoutMs * 2 }
  const direct = await fetchImageDataUrl(`${site.origin}/favicon.ico`, scopedDeps)
  if (direct) return { dataUrl: direct }
  const page = await fetchPublic(`${site.origin}/`, { ...scopedDeps, accept: 'text/html,*/*;q=0.5', maxBytes: MAX_HTML_BYTES, truncate: true })
  if (!page || !page.body) return null
  const html = page.body.toString('utf8')
  const links = extractIconLinksFromHtml(html)
  for (const href of links.slice(0, 3)) {
    if (href.startsWith('data:image/')) {
      if (href.length <= MAX_ICON_BYTES * 2) return { dataUrl: href }
      continue
    }
    let resolved
    try { resolved = new URL(href, page.finalUrl).href } catch { continue }
    const dataUrl = await fetchImageDataUrl(resolved, scopedDeps)
    if (dataUrl) return { dataUrl }
  }
  return null
}

async function extractMacAppIcon(name, knownPath, run = runFile) {
  try {
    const args = ['-l', 'JavaScript', '-e', MAC_ICON_JXA, '--', name]
    if (typeof knownPath === 'string' && knownPath !== '') args.push(knownPath)
    const { stdout } = await run('/usr/bin/osascript', args, { timeout: APP_EXTRACT_TIMEOUT_MS, maxBuffer: 256 * 1024 })
    const b64 = String(stdout ?? '').trim()
    if (!b64 || b64.length > MAX_ICON_BYTES * 2) return null
    const buf = Buffer.from(b64, 'base64')
    if (buf.length < 16 || buf.length > MAX_ICON_BYTES || sniffImageMime(buf, 'image/png') !== 'image/png') return null
    return { dataUrl: `data:image/png;base64,${b64}` }
  } catch {
    return null
  }
}

async function extractWinAppIcon(knownPath, run = runFile) {
  if (typeof knownPath !== 'string' || knownPath === '' || !existsSync(knownPath)) return null
  try {
    const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WIN_ICON_PS], {
      timeout: APP_EXTRACT_TIMEOUT_MS,
      maxBuffer: 256 * 1024,
      env: { ...process.env, DSB_ICON_PATH: knownPath },
    })
    const b64 = String(stdout ?? '').trim()
    if (!b64 || b64.length > MAX_ICON_BYTES * 2) return null
    const buf = Buffer.from(b64, 'base64')
    if (buf.length < 16 || buf.length > MAX_ICON_BYTES || sniffImageMime(buf, 'image/png') !== 'image/png') return null
    return { dataUrl: `data:image/png;base64,${b64}` }
  } catch {
    return null
  }
}

export function createTargetIconResolver({
  platform = process.platform,
  lookupKnownApp = null,
  run = runFile,
  fetchImpl = null,
  requestImpl = null,
  lookup = dnsLookup,
  now = () => Date.now(),
  maxConcurrent = MAX_CONCURRENT_RESOLVES,
  maxQueued = MAX_QUEUED_RESOLVES,
} = {}) {
  /** @type {Map<string, { value: { dataUrl: string } | null, expiresAt: number }>} */
  const cache = new Map()
  /** @type {Map<string, Promise<{ dataUrl: string } | null>>} */
  const inFlight = new Map()
  let activeCount = 0
  /** @type {Array<() => void>} */
  const queue = []

  const runBounded = (work) => new Promise((resolve) => {
    const start = () => {
      activeCount += 1
      Promise.resolve()
        .then(work)
        .catch(() => null)
        .then((value) => { resolve({ dropped: false, value }) })
        .finally(() => {
          activeCount -= 1
          const next = queue.shift()
          if (next) next()
        })
    }
    if (activeCount < maxConcurrent) {
      start()
      return
    }
    if (queue.length >= maxQueued) {
      resolve({ dropped: true, value: null })
      return
    }
    queue.push(start)
  })

  const getCached = (key) => {
    const hit = cache.get(key)
    if (!hit) return undefined
    if (hit.expiresAt !== 0 && now() >= hit.expiresAt) {
      cache.delete(key)
      return undefined
    }
    // LRU touch
    cache.delete(key)
    cache.set(key, hit)
    return hit.value
  }

  const setCached = (key, value, ttlMs) => {
    if (cache.has(key)) cache.delete(key)
    cache.set(key, { value, expiresAt: value === null ? now() + ttlMs : 0 })
    if (cache.size > MAX_CACHE) {
      const oldest = cache.keys().next().value
      if (oldest !== undefined) cache.delete(oldest)
    }
  }

  const runCached = (key, ttlMs, work) => {
    const hit = getCached(key)
    if (hit !== undefined) return Promise.resolve(hit)
    const pending = inFlight.get(key)
    if (pending) return pending
    const promise = runBounded(work)
      .then(({ dropped, value }) => {
        if (dropped) return null
        const clean = value && typeof value.dataUrl === 'string' && value.dataUrl.startsWith('data:image/') ? value : null
        setCached(key, clean, ttlMs)
        return clean
      })
      .finally(() => {
        inFlight.delete(key)
      })
    inFlight.set(key, promise)
    return promise
  }

  return {
    resolve(kind, target) {
      if (kind === 'site') {
        const site = parseSiteOrigin(target)
        if (!site) return Promise.resolve(null)
        return runCached(`site:${site.origin}`, NEGATIVE_SITE_TTL_MS, () => resolveSiteIcon(site.origin, { fetchImpl, requestImpl, lookup }))
      }
      if (kind === 'app') {
        const name = normalizeAppName(target)
        if (!name) return Promise.resolve(null)
        return runCached(`app:${name.toLowerCase()}`, NEGATIVE_APP_TTL_MS, async () => {
          const known = typeof lookupKnownApp === 'function' ? lookupKnownApp(name) : null
          if (typeof known?.icon === 'string' && known.icon.startsWith('data:image/') && known.icon.length <= MAX_ICON_BYTES * 2) {
            return { dataUrl: known.icon }
          }
          const knownPath = typeof known?.path === 'string' && known.path.trim() !== '' ? known.path.trim() : ''
          if (platform === 'darwin') return extractMacAppIcon(name, knownPath, run)
          if (platform === 'win32') return extractWinAppIcon(knownPath, run)
          return null
        })
      }
      return Promise.resolve(null)
    },
  }
}
