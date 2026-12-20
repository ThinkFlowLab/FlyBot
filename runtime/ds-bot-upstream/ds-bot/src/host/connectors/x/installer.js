// Automatic Grok CLI binary downloader and device-code login helper for the
// built-in X connector. Downloads directly from xAI's official release CDN
// without piping shell scripts or modifying user shell rc files, verifies the
// binary via `--version` before swapping it into `~/.grok/bin`, and runs
// `grok login --device-auth` with strict URL origin checks.
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createWriteStream, mkdirSync } from 'node:fs'
import { chmod, copyFile, mkdir, rename, rm, stat, symlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip, createZstdDecompress } from 'node:zlib'
import { cleanEnv, launchOf, probeVersion } from '../../local-agents/discover.js'
import { ensureSecureSocketDir } from '../../local-agents/engines.js'
import { assertGrokSocketIsolation, connectorLeaderSocket } from './runner.js'

export const GROK_CLI_BASES = [
  'https://x.ai/cli',
  'https://storage.googleapis.com/grok-build-public-artifacts/cli',
]

const VERSION_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9._]+)?$/
const ALLOWED_AUTH_HOSTS = new Set(['accounts.x.ai', 'auth.x.ai'])
const AUTH_URL_RE = /https:\/\/(?:accounts|auth)\.x\.ai\/[^\s"'<>]+/i
const DEVICE_CODE_LINE_RE = /^\s*([A-Z0-9]{4,8}-[A-Z0-9]{4,8})\s*$/m
const ANSI_ESCAPE_RE = /\x1B\[[0-9;?]*[ -/]*[@-~]/g

const FETCH_META_TIMEOUT_MS = 15_000
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000
const DOWNLOAD_STALL_TIMEOUT_MS = 30_000
const MAX_REDIRECTS = 5
const MAX_COMPRESSED_BYTES = 300 * 1024 * 1024
const MAX_BINARY_BYTES = 512 * 1024 * 1024
const LOGIN_STARTUP_TIMEOUT_MS = 20_000
const LOGIN_SESSION_TIMEOUT_MS = 10 * 60_000
const MAX_LOGIN_OUTPUT_BYTES = 64 * 1024

function detectRosettaArm64() {
  try {
    return execFileSync('/usr/sbin/sysctl', ['-n', 'hw.optional.arm64'], {
      encoding: 'utf8',
      timeout: 2_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim() === '1'
  } catch {
    return false
  }
}

export function grokPlatformKey(platform = process.platform, arch = process.arch, { isRosettaArm64 } = {}) {
  if (platform === 'darwin') {
    if (arch === 'arm64') return 'macos-aarch64'
    if (arch === 'x64') {
      const arm64 = typeof isRosettaArm64 === 'function' ? isRosettaArm64() : detectRosettaArm64()
      return arm64 ? 'macos-aarch64' : 'macos-x86_64'
    }
    return null
  }
  if (platform === 'linux') {
    if (arch === 'x64') return 'linux-x86_64'
    if (arch === 'arm64') return 'linux-aarch64'
    return null
  }
  if (platform === 'win32') {
    if (arch === 'x64') return 'windows-x86_64'
    if (arch === 'arm64') return 'windows-aarch64'
    return null
  }
  return null
}

export function isAllowedInstallUrl(raw) {
  if (typeof raw !== 'string' || raw.includes('\\')) return false
  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    return false
  }
  if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') return false
  if (parsed.origin === 'https://x.ai' && parsed.pathname.startsWith('/cli/')) return true
  if (parsed.origin === 'https://storage.googleapis.com' && parsed.pathname.startsWith('/grok-build-public-artifacts/cli/')) return true
  return false
}

export function isAllowedAuthUrl(raw) {
  if (typeof raw !== 'string' || raw.includes('\\')) return false
  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    return false
  }
  return parsed.protocol === 'https:' && parsed.username === '' && parsed.password === '' && ALLOWED_AUTH_HOSTS.has(parsed.hostname.toLowerCase())
}

function combinedSignal(signal, timeoutMs) {
  const timer = AbortSignal.timeout(timeoutMs)
  return signal ? AbortSignal.any([signal, timer]) : timer
}

async function fetchPinned(url, { fetchImpl = fetch, signal, timeoutMs = FETCH_META_TIMEOUT_MS, maxRedirects = MAX_REDIRECTS } = {}) {
  let current = url
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    if (!isAllowedInstallUrl(current)) {
      throw new Error(`Refused to fetch Grok CLI from disallowed URL: ${current}`)
    }
    const res = await fetchImpl(current, {
      redirect: 'manual',
      signal: combinedSignal(signal, timeoutMs),
    })
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers?.get?.('location')
      try { await res.body?.cancel?.() } catch {}
      if (!location) throw new Error(`Redirect (${res.status}) missing Location header`)
      current = new URL(location, current).href
      continue
    }
    return res
  }
  throw new Error('Too many redirects while downloading Grok CLI.')
}

async function resolveLatestVersion({ bases = GROK_CLI_BASES, fetchImpl = fetch, signal } = {}) {
  let lastError = null
  for (const base of bases) {
    try {
      const res = await fetchPinned(`${base}/stable`, { fetchImpl, signal, timeoutMs: FETCH_META_TIMEOUT_MS })
      if (!res.ok) {
        try { await res.body?.cancel?.() } catch {}
        lastError = new Error(`HTTP ${res.status} fetching ${base}/stable`)
        continue
      }
      const raw = (await res.text()).replace(/\r/g, '').split('\n')[0]?.trim() ?? ''
      if (raw.length > 0 && raw.length <= 64 && VERSION_RE.test(raw)) {
        return { base, version: raw }
      }
      lastError = new Error(`Invalid Grok CLI version string from ${base}/stable`)
    } catch (error) {
      if (signal?.aborted) throw Object.assign(new Error('Grok CLI installation was canceled.'), { code: 'x/aborted' })
      lastError = error
    }
  }
  throw lastError ?? new Error('Could not reach xAI to look up the latest Grok CLI release.')
}

function createDecompressor(ext) {
  if (ext === '.zst') return typeof createZstdDecompress === 'function' ? createZstdDecompress() : null
  if (ext === '.gz') return createGunzip()
  return null
}

async function streamDownloadToFile(url, outPath, {
  ext = '',
  version,
  fetchImpl = fetch,
  signal,
  onProgress,
  maxCompressedBytes = MAX_COMPRESSED_BYTES,
  maxBinaryBytes = MAX_BINARY_BYTES,
  stallTimeoutMs = DOWNLOAD_STALL_TIMEOUT_MS,
  downloadTimeoutMs = DOWNLOAD_TIMEOUT_MS,
} = {}) {
  const stallController = new AbortController()
  let stallTimer = null
  const resetStall = () => {
    if (stallTimer) clearTimeout(stallTimer)
    stallTimer = setTimeout(() => stallController.abort(new Error('Download stalled while fetching Grok CLI.')), stallTimeoutMs)
    stallTimer.unref?.()
  }
  const reqSignal = signal
    ? AbortSignal.any([signal, stallController.signal, AbortSignal.timeout(downloadTimeoutMs)])
    : AbortSignal.any([stallController.signal, AbortSignal.timeout(downloadTimeoutMs)])

  let res
  try {
    resetStall()
    res = await fetchPinned(url, { fetchImpl, signal: reqSignal, timeoutMs: downloadTimeoutMs })
    if (res.status === 404) {
      try { await res.body?.cancel?.() } catch {}
      return { notFound: true }
    }
    if (!res.ok) {
      try { await res.body?.cancel?.() } catch {}
      throw new Error(`HTTP ${res.status} downloading Grok CLI`)
    }
    if (!res.body) throw new Error('Empty response body while downloading Grok CLI')

    const headerLen = Number(res.headers?.get?.('content-length') ?? 0)
    const totalBytes = Number.isFinite(headerLen) && headerLen > 0 ? headerLen : null
    if (totalBytes !== null && totalBytes > maxCompressedBytes) {
      try { await res.body?.cancel?.() } catch {}
      throw new Error('Grok CLI download exceeded the maximum allowed size.')
    }

    let downloadedBytes = 0
    let decompressedBytes = 0
    let lastEmitAt = 0
    let lastPercent = -1
    const emit = (force = false) => {
      if (typeof onProgress !== 'function') return
      const now = Date.now()
      const percent = totalBytes ? Math.min(99, Math.floor((downloadedBytes / totalBytes) * 100)) : null
      if (!force && now - lastEmitAt < 250 && (percent === null || percent - lastPercent < 2)) return
      lastEmitAt = now
      if (percent !== null) lastPercent = percent
      onProgress({ phase: 'downloading', version, downloadedBytes, totalBytes, percent })
    }
    emit(true)

    const compressedMeter = new Transform({
      transform(chunk, _enc, cb) {
        resetStall()
        downloadedBytes += chunk.length
        if (downloadedBytes > maxCompressedBytes) {
          cb(new Error('Grok CLI download exceeded the maximum allowed size.'))
          return
        }
        emit(false)
        cb(null, chunk)
      },
    })

    const outputMeter = new Transform({
      transform(chunk, _enc, cb) {
        decompressedBytes += chunk.length
        if (decompressedBytes > maxBinaryBytes) {
          cb(new Error('Decompressed Grok CLI binary exceeded the maximum allowed size.'))
          return
        }
        cb(null, chunk)
      },
    })

    const source = typeof res.body.getReader === 'function' ? Readable.fromWeb(res.body) : res.body
    const decompressor = createDecompressor(ext)
    const sink = createWriteStream(outPath, { mode: 0o755 })
    const stages = decompressor
      ? [source, compressedMeter, decompressor, outputMeter, sink]
      : [source, compressedMeter, outputMeter, sink]
    await pipeline(stages, { signal: reqSignal })
    return { notFound: false, downloadedBytes, decompressedBytes }
  } catch (error) {
    if (signal?.aborted) {
      throw Object.assign(new Error('Grok CLI installation was canceled.'), { code: 'x/aborted' })
    }
    throw error
  } finally {
    if (stallTimer) clearTimeout(stallTimer)
  }
}

async function replaceFileWindowsSafe(srcPath, destPath, { copy = false } = {}) {
  const backup = `${destPath}.old`
  await rm(backup, { force: true }).catch(() => {})
  const transfer = () => (copy ? copyFile(srcPath, destPath) : rename(srcPath, destPath))
  try {
    await transfer()
  } catch {
    let backedUp = false
    try {
      await rename(destPath, backup)
      backedUp = true
    } catch { /* dest may not exist */ }
    try {
      await transfer()
    } catch (error) {
      if (backedUp) await rename(backup, destPath).catch(() => {})
      throw error
    }
  }
}

export async function installGrokCli({
  platform = process.platform,
  arch = process.arch,
  home = homedir(),
  env = process.env,
  bases = GROK_CLI_BASES,
  fetchImpl = fetch,
  probeVersionFn = probeVersion,
  onProgress,
  signal,
  isRosettaArm64,
  maxCompressedBytes = MAX_COMPRESSED_BYTES,
  maxBinaryBytes = MAX_BINARY_BYTES,
} = {}) {
  if (signal?.aborted) {
    throw Object.assign(new Error('Grok CLI installation was canceled.'), { code: 'x/aborted' })
  }
  const plat = grokPlatformKey(platform, arch, { isRosettaArm64 })
  if (!plat) {
    throw new Error(`Automatic Grok CLI install is not supported on ${platform}/${arch}.`)
  }
  const isWin = platform === 'win32'
  const exe = isWin ? '.exe' : ''
  const grokRoot = join(home, '.grok')
  const downloadDir = join(grokRoot, 'downloads')
  const binDir = join(grokRoot, 'bin')
  await mkdir(downloadDir, { recursive: true })
  await mkdir(binDir, { recursive: true })

  onProgress?.({ phase: 'downloading', version: null, downloadedBytes: 0, totalBytes: null, percent: 0 })
  const { base: preferredBase, version } = await resolveLatestVersion({ bases, fetchImpl, signal })
  const orderedBases = [preferredBase, ...bases.filter(b => b !== preferredBase)]

  const binaryName = `grok-${plat}${exe}`
  const downloadPath = join(downloadDir, binaryName)
  const binPath = join(binDir, `grok${exe}`)
  const stagedPath = join(downloadDir, `.grok-dsbot-${process.pid}-${randomUUID()}${exe}`)
  const variants = typeof createZstdDecompress === 'function' ? ['.zst', '.gz', ''] : ['.gz', '']

  let downloaded = false
  let lastError = null
  try {
    for (const base of orderedBases) {
      const artifactBase = `${base}/grok-${version}-${plat}${exe}`
      for (const ext of variants) {
        await rm(stagedPath, { force: true }).catch(() => {})
        try {
          const outcome = await streamDownloadToFile(`${artifactBase}${ext}`, stagedPath, {
            ext,
            version,
            fetchImpl,
            signal,
            onProgress,
            maxCompressedBytes,
            maxBinaryBytes,
          })
          if (outcome.notFound) continue
          downloaded = true
          break
        } catch (error) {
          if (error?.code === 'x/aborted' || signal?.aborted) throw error
          lastError = error
        }
      }
      if (downloaded) break
    }
    if (!downloaded) {
      throw lastError ?? new Error(`Failed to download Grok CLI ${version} for ${plat}.`)
    }

    if (!isWin) await chmod(stagedPath, 0o755)
    const info = await stat(stagedPath)
    if (!info.isFile() || info.size === 0) {
      throw new Error('Downloaded Grok CLI binary was empty.')
    }

    onProgress?.({ phase: 'verifying', version, downloadedBytes: info.size, totalBytes: info.size, percent: 100 })
    const childEnv = cleanEnv(env === process.env ? {} : env)
    const verified = await probeVersionFn(stagedPath, ['--version'], childEnv, { signal })
    if (signal?.aborted) {
      throw Object.assign(new Error('Grok CLI installation was canceled.'), { code: 'x/aborted' })
    }
    if (verified && typeof verified === 'object' && verified.ok === false) {
      throw new Error('Downloaded Grok CLI binary failed verification.')
    }

    if (isWin) {
      await replaceFileWindowsSafe(stagedPath, downloadPath, { copy: false })
      const binStaged = join(binDir, `.grok-dsbot-${process.pid}-${randomUUID()}.exe`)
      try {
        await copyFile(downloadPath, binStaged)
        await replaceFileWindowsSafe(binStaged, binPath, { copy: false })
      } finally {
        await rm(binStaged, { force: true }).catch(() => {})
      }
    } else {
      await rename(stagedPath, downloadPath)
      const linkTmp = join(binDir, `.grok-link-${process.pid}-${randomUUID()}`)
      try {
        await symlink(`../downloads/${binaryName}`, linkTmp)
        await rename(linkTmp, binPath)
      } finally {
        await rm(linkTmp, { force: true }).catch(() => {})
      }
    }

    const detectedVersion = typeof verified === 'string'
      ? verified.trim()
      : (typeof verified?.version === 'string' && verified.version.trim() !== '' ? verified.version.trim() : version)
    return { executable: binPath, version: detectedVersion || version }
  } finally {
    await rm(stagedPath, { force: true }).catch(() => {})
  }
}

function killLoginChild(child, platform = process.platform, spawnImpl = spawn) {
  if (!child || child.exitCode != null || child.signalCode != null) return
  const pid = child.pid
  if (platform === 'win32') {
    if (Number.isSafeInteger(pid) && pid > 0) {
      try {
        const killer = spawnImpl('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
        killer?.once?.('error', () => { try { child.kill() } catch {} })
        killer?.unref?.()
        return
      } catch { /* fall through */ }
    }
    try { child.kill() } catch {}
    return
  }
  const send = (sig) => {
    if (child.exitCode != null || child.signalCode != null) return
    if (Number.isSafeInteger(pid) && pid > 1) {
      try { process.kill(-pid, sig); return } catch {}
    }
    try { child.kill(sig) } catch {}
  }
  send('SIGTERM')
  const escalate = setTimeout(() => send('SIGKILL'), 1_000)
  escalate.unref?.()
  child.once?.('close', () => clearTimeout(escalate))
}

export function parseGrokDeviceOutput(rawText) {
  const clean = String(rawText ?? '').replace(ANSI_ESCAPE_RE, '')
  const urlMatch = clean.match(AUTH_URL_RE)
  if (!urlMatch) return null
  const rawUrl = urlMatch[0].replace(/[.,;)]+$/, '')
  if (!isAllowedAuthUrl(rawUrl)) return null
  let parsed
  try {
    parsed = new URL(rawUrl)
  } catch {
    return null
  }
  const paramCode = parsed.searchParams.get('user_code')?.trim() ?? ''
  const lineCode = clean.match(DEVICE_CODE_LINE_RE)?.[1]?.trim() ?? ''
  const userCode = paramCode || lineCode
  if (!userCode) return null
  const baseUri = `${parsed.origin}${parsed.pathname}`
  return {
    verificationUri: baseUri,
    verificationUriComplete: rawUrl,
    userCode,
  }
}

export function startGrokLogin({
  executable,
  version,
  platform = process.platform,
  env = process.env,
  grokHome,
  signal,
  spawnImpl = spawn,
  launch = launchOf,
  startupTimeoutMs = LOGIN_STARTUP_TIMEOUT_MS,
  loginTimeoutMs = LOGIN_SESSION_TIMEOUT_MS,
  secureSocketDir = ensureSecureSocketDir,
} = {}) {
  if (!executable) {
    return Promise.reject(new Error('Grok CLI is not installed.'))
  }
  if (typeof grokHome !== 'string' || grokHome.trim() === '') {
    // Refuse loudly rather than silently sign the personal ~/.grok in.
    return Promise.reject(new Error('The X connector requires its own dedicated GROK_HOME.'))
  }
  if (signal?.aborted) {
    return Promise.reject(Object.assign(new Error('Grok CLI sign-in was canceled.'), { code: 'x/aborted' }))
  }
  // A sign-in written through the shared ~/.grok/leader.sock would interleave
  // with the personal CLI's leader: the connector binds its own isolated
  // socket, and a Grok CLI too old (or of unknown version) to support it is
  // rejected before any child spawns rather than silently sharing.
  let socket
  try {
    assertGrokSocketIsolation(version)
    socket = connectorLeaderSocket(grokHome)
    secureSocketDir(socket.dir)
  } catch (error) {
    return Promise.reject(error)
  }

  return new Promise((resolveReady, rejectReady) => {
    let resolved = false
    let canceled = false
    let settledDone = false
    let buffer = ''
    let child
    let startupTimer = null
    let sessionTimer = null
    let resolveDone

    const done = new Promise((resolve) => { resolveDone = resolve })
    const finishDone = (payload) => {
      if (settledDone) return
      settledDone = true
      if (startupTimer) clearTimeout(startupTimer)
      if (sessionTimer) clearTimeout(sessionTimer)
      signal?.removeEventListener('abort', onAbort)
      resolveDone(payload)
    }

    const cancel = () => {
      if (canceled) return
      canceled = true
      killLoginChild(child, platform, spawnImpl)
      if (!resolved) {
        resolved = true
        rejectReady(Object.assign(new Error('Grok CLI sign-in was canceled.'), { code: 'x/aborted' }))
      }
      finishDone({ ok: false, canceled: true, code: null, stderr: '' })
    }

    const onAbort = () => cancel()
    signal?.addEventListener('abort', onAbort, { once: true })

    let resolvedLaunch
    try {
      resolvedLaunch = launch(executable, ['login', '--device-auth', '--leader-socket', socket.path], { platform })
    } catch (error) {
      signal?.removeEventListener('abort', onAbort)
      rejectReady(error)
      finishDone({ ok: false, canceled: false, code: null, stderr: error?.message ?? String(error) })
      return
    }

    const extraEnv = {}
    if (env && env !== process.env) {
      for (const key of ['GROK_HOME', 'GROK_AUTH_PATH', 'HOME', 'USERPROFILE']) {
        if (typeof env[key] === 'string' && env[key].trim() !== '') extraEnv[key] = env[key]
      }
    }
    // Connector sign-in must write into the connector's own dedicated
    // GROK_HOME only — never into the user's personal ~/.grok. Both the
    // home and the single-file override point inside the same namespace so
    // no resolution order can leak the login to personal CLI credentials.
    mkdirSync(grokHome, { recursive: true, mode: 0o700 })
    extraEnv.GROK_HOME = grokHome
    extraEnv.GROK_AUTH_PATH = join(grokHome, 'auth.json')
    const childEnv = cleanEnv(extraEnv)

    try {
      child = spawnImpl(resolvedLaunch.file, resolvedLaunch.args, {
        ...resolvedLaunch.options,
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: platform !== 'win32',
        windowsHide: true,
      })
    } catch (error) {
      signal?.removeEventListener('abort', onAbort)
      rejectReady(error)
      finishDone({ ok: false, canceled: false, code: null, stderr: error?.message ?? String(error) })
      return
    }

    const inspect = (chunk) => {
      if (buffer.length < MAX_LOGIN_OUTPUT_BYTES) {
        buffer += String(chunk ?? '').slice(0, MAX_LOGIN_OUTPUT_BYTES - buffer.length)
      }
      if (resolved) return
      const parsed = parseGrokDeviceOutput(buffer)
      if (!parsed) return
      resolved = true
      if (startupTimer) { clearTimeout(startupTimer); startupTimer = null }
      resolveReady({ ...parsed, cancel, done })
    }

    child.stdout?.on('data', inspect)
    child.stderr?.on('data', inspect)

    startupTimer = setTimeout(() => {
      if (resolved) return
      resolved = true
      killLoginChild(child, platform, spawnImpl)
      const err = new Error('Timed out waiting for Grok CLI sign-in link.')
      rejectReady(err)
      finishDone({ ok: false, canceled: false, code: null, stderr: buffer.trim() || err.message })
    }, startupTimeoutMs)
    startupTimer.unref?.()

    sessionTimer = setTimeout(() => {
      killLoginChild(child, platform, spawnImpl)
      const err = new Error('Grok CLI sign-in timed out.')
      if (!resolved) {
        resolved = true
        rejectReady(err)
      }
      finishDone({ ok: false, canceled: false, code: null, stderr: err.message })
    }, loginTimeoutMs)
    sessionTimer.unref?.()

    child.once('error', (error) => {
      if (!resolved) {
        resolved = true
        rejectReady(error)
      }
      finishDone({ ok: false, canceled, code: null, stderr: error?.message ?? String(error) })
    })

    child.once('close', (code) => {
      const cleanOut = buffer.replace(ANSI_ESCAPE_RE, '').trim()
      if (!resolved) {
        resolved = true
        if (canceled) {
          rejectReady(Object.assign(new Error('Grok CLI sign-in was canceled.'), { code: 'x/aborted' }))
        } else if (code === 0) {
          // Rare: CLI already had a valid session and exited 0 immediately.
          resolveReady({ alreadySignedIn: true, cancel, done })
        } else {
          rejectReady(new Error(cleanOut || `Grok CLI sign-in failed (exit code ${code ?? 'unknown'}).`))
        }
      }
      finishDone({ ok: code === 0 && !canceled, canceled, code, stderr: cleanOut })
    })
  })
}
