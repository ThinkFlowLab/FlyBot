// Workspace right-panel backend for the desktop app: read-only workspace file tree,
// multi-format file preview (Markdown, code, text, CSV/TSV tables, images, audio/video,
// PDF, HTML, and Office via libreoffice-kit), turn change diffs (`workspace-changes` via
// `ctx.workspaceChanges`), and interactive local terminals (`ctx.subprocess.spawnTerminal`
// with process-group stdio fallback).
// Computer-local only: phone and remote links refuse `workspace-*` and `terminal-*`
// (phone.js, remote.js), and terminal output rides local SSE only (`publishLocalFeed`).
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { watch as fsWatch, constants as fsConstants } from 'node:fs'
import { access, copyFile, mkdtemp, open, readdir, readFile, realpath, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, posix as posixPath, relative, resolve, sep, win32 as win32Path } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { pathToFileURL } from 'node:url'
import { within } from './folders.js'
import { createWorkspaceSearcher } from './workspace-search.js'
import { isInjectedGitConfigEnvKey } from './git-config-env.js'
import { parseXlsxBuffer } from './xlsx-preview.js'

const MAX_LIST_ENTRIES = 500
const PARALLEL_LIST_INSPECTS = 8
const MAX_TEXT_BYTES = 512 * 1024
const MAX_BINARY_BYTES = 16 * 1024 * 1024
const MAX_OFFICE_INPUT_BYTES = 32 * 1024 * 1024
const MAX_OFFICE_OUTPUT_BYTES = 24 * 1024 * 1024
const MAX_OFFICE_CONVERSIONS = 2
const MAX_MEDIA_TOKENS = 64
const MEDIA_TOKEN_TTL_MS = 30 * 60_000
const MEDIA_STREAM_CHUNK = 64 * 1024
const MAX_TERMINALS = 8
const MAX_WATCHES = 16
const MAX_WATCH_ROOTS = 8
const MAX_WATCH_DIRS = 32
const MAX_WATCH_PATHS_PER_EVENT = 64
const MAX_POLL_DIR_ENTRIES = MAX_LIST_ENTRIES
const WATCH_DEBOUNCE_MS = 180
const WATCH_MAX_WAIT_MS = 900
const WATCH_POLL_MS = 1_500
const ORPHAN_WATCH_GRACE_MS = 30_000
const OPEN_OS_STDERR_BYTES = 4 * 1024
const OPEN_OS_SETTLE_MS = 1_500
const OPEN_OS_EXIT_TIMEOUT_MS = 10_000
const TERMINAL_SCROLLBACK_CHARS = 64 * 1024
const TERMINAL_SCROLLBACK_PART_CHARS = 4096
const TERMINAL_BATCH_MS = 16
const TERMINAL_GRACE_MS = 3000
const DIFF_TIMEOUT_MS = 30_000

const DEFAULT_IGNORED_NAMES = new Set(['.git', 'node_modules', '.DS_Store', 'Thumbs.db'])
const XLSX_EXTS = new Set(['.xlsx', '.xlsm'])
const SENSITIVE_ENV_RE = /KEY|PASSWORD|SECRET|TOKEN/i
const STRIPPED_ENV_RE = /^(DS_BOT_|DSBOT_|DSH_|ELECTRON_RUN_AS_NODE$|ACP_BACKEND$|DEEPSEEK_|ANTIGRAVITY_|AGY_)/i

const IMAGE_MIMES = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
  ['.bmp', 'image/bmp'],
  ['.ico', 'image/x-icon'],
  ['.svg', 'image/svg+xml'],
])

const VIDEO_MIMES = new Map([
  ['.mp4', 'video/mp4'],
  ['.m4v', 'video/mp4'],
  ['.webm', 'video/webm'],
  ['.mov', 'video/quicktime'],
  ['.ogv', 'video/ogg'],
])

const AUDIO_MIMES = new Map([
  ['.mp3', 'audio/mpeg'],
  ['.wav', 'audio/wav'],
  ['.m4a', 'audio/mp4'],
  ['.aac', 'audio/aac'],
  ['.ogg', 'audio/ogg'],
  ['.opus', 'audio/opus'],
  ['.flac', 'audio/flac'],
  ['.weba', 'audio/webm'],
])

const OFFICE_EXTS = new Set(['.docx', '.doc', '.xlsx', '.xls', '.pptx', '.ppt', '.odt', '.ods', '.odp', '.rtf'])
const MARKDOWN_EXTS = new Set(['.md', '.mdx', '.markdown'])
const HTML_EXTS = new Set(['.html', '.htm'])
const TABLE_DELIMITERS = new Map([['.csv', ','], ['.tsv', '\t']])

const CODE_LANGUAGES = new Map([
  ['.js', 'javascript'], ['.mjs', 'javascript'], ['.cjs', 'javascript'], ['.jsx', 'jsx'],
  ['.ts', 'typescript'], ['.mts', 'typescript'], ['.cts', 'typescript'], ['.tsx', 'tsx'],
  ['.json', 'json'], ['.jsonc', 'json'], ['.jsonl', 'json'],
  ['.css', 'css'], ['.scss', 'scss'], ['.less', 'less'],
  ['.yml', 'yaml'], ['.yaml', 'yaml'], ['.toml', 'toml'], ['.xml', 'xml'], ['.svg', 'xml'],
  ['.py', 'python'], ['.rb', 'ruby'], ['.go', 'go'], ['.rs', 'rust'], ['.java', 'java'],
  ['.kt', 'kotlin'], ['.swift', 'swift'], ['.c', 'c'], ['.h', 'c'], ['.cpp', 'cpp'], ['.hpp', 'cpp'],
  ['.cs', 'csharp'], ['.php', 'php'], ['.sh', 'bash'], ['.zsh', 'bash'], ['.bash', 'bash'],
  ['.ps1', 'powershell'], ['.sql', 'sql'], ['.graphql', 'graphql'], ['.gql', 'graphql'],
  ['.dockerfile', 'dockerfile'], ['.env', 'dotenv'], ['.ini', 'ini'], ['.conf', 'ini'],
])

const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })
const notFound = message => Object.assign(new Error(message), { code: 'bot/not-found' })
const refused = message => Object.assign(new Error(message), { code: 'bot/refused' })

const withinRoot = (inner, outer) => (process.platform === 'win32'
  ? within(inner.toLowerCase(), outer.toLowerCase())
  : within(inner, outer))

const toPosixRel = (root, target) => {
  const rel = relative(root, target)
  if (!rel || rel === '.') return ''
  return sep === '/' ? rel : rel.split(sep).join('/')
}

/**
 * Parses a single RFC 9110 `Range: bytes=...` header against a known file size.
 * Returns `null` when the header should be ignored (serve full 200), `{ unsatisfiable: true }`
 * for a valid byte range outside `[0, size - 1]` (serve 416), or `{ start, end }` (serve 206).
 */
export function parseByteRange(header, size) {
  if (typeof header !== 'string' || !Number.isSafeInteger(size) || size < 0) return null
  const trimmed = header.trim()
  if (!/^bytes=/i.test(trimmed)) return null
  const spec = trimmed.slice(6).trim()
  if (spec === '' || spec.includes(',')) return null
  const match = /^(\d*)-(\d*)$/.exec(spec)
  if (!match) return null
  const [, startStr, endStr] = match
  if (startStr === '' && endStr === '') return null
  if (size === 0) return { unsatisfiable: true }
  const bigSize = BigInt(size)
  if (startStr === '') {
    const suffix = BigInt(endStr)
    if (suffix <= 0n) return { unsatisfiable: true }
    const start = suffix >= bigSize ? 0 : Number(bigSize - suffix)
    return { start, end: size - 1 }
  }
  const startBig = BigInt(startStr)
  if (startBig >= bigSize) return { unsatisfiable: true }
  const start = Number(startBig)
  if (endStr === '') return { start, end: size - 1 }
  const endBig = BigInt(endStr)
  if (endBig < startBig) return { unsatisfiable: true }
  const end = endBig >= bigSize ? size - 1 : Number(endBig)
  return { start, end }
}

function buildInlineContentDisposition(name) {
  const cleaned = String(name ?? 'media')
    .replace(/[\r\n\0/\\]+/g, '_')
    .trim() || 'media'
  const ascii = cleaned
    .replace(/[^\x20-\x7E]/g, '_')
    .replace(/["\\;]/g, '_')
    .trim() || 'media'
  const encoded = encodeURIComponent(cleaned)
    .replace(/['()*]/g, ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)
  return `inline; filename="${ascii}"; filename*=UTF-8''${encoded}`
}

function createFileBodyStream(fh, { start = 0, end } = {}, signal) {
  let pos = start
  const limit = end !== undefined ? end + 1 : Number.POSITIVE_INFINITY
  let closed = false
  let aborted = Boolean(signal?.aborted)
  let reading = false
  const finishClose = () => {
    if (closed || reading) return
    closed = true
    signal?.removeEventListener?.('abort', onAbort)
    void fh.close().catch(() => {})
  }
  const onAbort = () => {
    aborted = true
    finishClose()
  }
  if (aborted) {
    finishClose()
  } else if (signal) {
    signal.addEventListener('abort', onAbort, { once: true })
  }
  return new ReadableStream({
    async pull(controller) {
      if (aborted || closed || pos >= limit) {
        finishClose()
        controller.close()
        return
      }
      const remaining = Number.isFinite(limit) ? limit - pos : MEDIA_STREAM_CHUNK
      const toRead = Math.min(MEDIA_STREAM_CHUNK, remaining)
      if (toRead <= 0) {
        finishClose()
        controller.close()
        return
      }
      const buf = Buffer.allocUnsafe(toRead)
      reading = true
      let bytesRead = 0
      try {
        ({ bytesRead } = await fh.read(buf, 0, toRead, pos))
      } catch (err) {
        reading = false
        finishClose()
        if (aborted) {
          controller.close()
        } else {
          controller.error(err)
        }
        return
      }
      reading = false
      if (aborted) {
        finishClose()
        controller.close()
        return
      }
      if (bytesRead <= 0) {
        finishClose()
        controller.close()
        return
      }
      pos += bytesRead
      controller.enqueue(bytesRead === toRead ? buf : buf.subarray(0, bytesRead))
      if (pos >= limit) {
        finishClose()
        controller.close()
      }
    },
    cancel() {
      aborted = true
      finishClose()
    },
  })
}

async function readBoundedBytes(filePath, maxBytes, offset = 0) {
  const handle = await open(filePath, 'r')
  try {
    const buf = Buffer.allocUnsafe(maxBytes + 1)
    let total = 0
    while (total < buf.length) {
      const { bytesRead } = await handle.read(buf, total, buf.length - total, offset + total)
      if (bytesRead <= 0) break
      total += bytesRead
    }
    const truncated = total > maxBytes
    return { bytes: buf.subarray(0, truncated ? maxBytes : total), truncated }
  } finally {
    await handle.close()
  }
}

// Trim an incomplete trailing multi-byte UTF-8 sequence when slicing a file mid-stream
// so chunked reads decode cleanly without replacement characters (U+FFFD) across boundaries.
function trimIncompleteUtf8Tail(bytes) {
  const len = bytes.length
  if (len === 0) return bytes
  let back = 0
  while (back < 3 && back < len && (bytes[len - 1 - back] & 0xc0) === 0x80) {
    back += 1
  }
  if (back >= len) return bytes
  const leadIndex = len - 1 - back
  const lead = bytes[leadIndex]
  let expected = 1
  if ((lead & 0x80) === 0x00) expected = 1
  else if ((lead & 0xe0) === 0xc0) expected = 2
  else if ((lead & 0xf0) === 0xe0) expected = 3
  else if ((lead & 0xf8) === 0xf0) expected = 4
  else return bytes
  const actual = back + 1
  return actual < expected && leadIndex > 0 ? bytes.subarray(0, leadIndex) : bytes
}

function hasNullByte(bytes) {
  const probe = bytes.subarray(0, Math.min(bytes.length, 8192))
  return probe.includes(0)
}

const POSIX_LOGIN_SHELLS = new Set(['zsh', 'bash', 'fish', 'ksh', 'tcsh', 'csh'])
const TERMINAL_TITLE_MAX_CHARS = 64

function defaultShell(platform = process.platform, env = process.env) {
  if (platform === 'win32') {
    const comspec = (env.ComSpec || env.COMSPEC || '').trim()
    return [comspec || 'powershell.exe']
  }
  const sh = env.SHELL?.trim()
  if (sh && isAbsolute(sh)) return [sh, '-l']
  return ['/bin/sh']
}

function posixShellName(shellPath) {
  const base = basename(shellPath).toLowerCase()
  if (base === 'pwsh') return 'PowerShell'
  return basename(shellPath) || shellPath
}

function posixShellArgv(shellPath) {
  const base = basename(shellPath).toLowerCase()
  return POSIX_LOGIN_SHELLS.has(base) ? [shellPath, '-l'] : [shellPath]
}

/**
 * Lists locally available shells on macOS, Linux, and Windows without spawning subprocesses.
 * Always marks the system default shell (`isDefault: true`) and orders it first.
 */
export async function detectAvailableShells({
  platform = process.platform,
  env = process.env,
  accessFn = access,
  statFn = null,
  readFileFn = readFile,
} = {}) {
  const effectiveStatFn = typeof statFn === 'function'
    ? statFn
    : (accessFn === access ? stat : async () => ({ isFile: () => true }))
  const defArgv = defaultShell(platform, env)
  const defPath = defArgv[0]

  if (platform === 'win32') {
    const sysRoot = env.SystemRoot?.trim() || env.windir?.trim() || 'C:\\Windows'
    const pf = env.ProgramFiles?.trim() || 'C:\\Program Files'
    const pf86 = env['ProgramFiles(x86)']?.trim() || 'C:\\Program Files (x86)'
    const localApp = env.LOCALAPPDATA?.trim() || ''
    const comspec = (env.ComSpec || env.COMSPEC || '').trim() || `${sysRoot}\\System32\\cmd.exe`
    const candidates = [
      { id: 'pwsh', name: 'PowerShell 7', paths: [`${pf}\\PowerShell\\7\\pwsh.exe`, `${pf86}\\PowerShell\\7\\pwsh.exe`], argv: p => [p] },
      { id: 'powershell', name: 'Windows PowerShell', paths: [`${sysRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`], argv: p => [p] },
      { id: 'cmd', name: 'Command Prompt', paths: [comspec, `${sysRoot}\\System32\\cmd.exe`], argv: p => [p] },
      {
        id: 'git-bash',
        name: 'Git Bash',
        paths: [
          `${pf}\\Git\\bin\\bash.exe`,
          `${pf86}\\Git\\bin\\bash.exe`,
          ...(localApp ? [`${localApp}\\Programs\\Git\\bin\\bash.exe`] : []),
        ],
        argv: p => [p, '--login', '-i'],
      },
      // Omit wsl.exe: stock Windows ships the launcher even with no Linux distro installed,
      // and shell detection stays subprocess-free so it cannot verify a launchable default distro.
    ]
    const seenPaths = new Set()
    const shells = []
    for (const group of candidates) {
      for (const candidate of group.paths) {
        if (!candidate) continue
        const key = candidate.toLowerCase()
        if (seenPaths.has(key)) continue
        try {
          await accessFn(candidate, fsConstants.F_OK)
          const info = await effectiveStatFn(candidate)
          if (!info?.isFile?.()) continue
          seenPaths.add(key)
          shells.push({
            id: group.id,
            name: group.name,
            path: candidate,
            argv: group.argv(candidate),
            isDefault: key === defPath.toLowerCase() || (defPath.toLowerCase() === 'powershell.exe' && group.id === 'powershell'),
          })
          break
        } catch { /* not installed */ }
      }
    }
    if (shells.length === 0) {
      shells.push({ id: 'default', name: basename(defPath) || 'Shell', path: defPath, argv: defArgv, isDefault: true })
    } else if (!shells.some(s => s.isDefault)) {
      shells[0].isDefault = true
    }
    shells.sort((a, b) => (a.isDefault === b.isDefault ? 0 : a.isDefault ? -1 : 1))
    return { defaultId: shells.find(s => s.isDefault)?.id ?? shells[0].id, shells }
  }

  const candidatePaths = []
  const seen = new Set()
  const addPath = (raw) => {
    const p = typeof raw === 'string' ? raw.trim() : ''
    if (!p || !p.startsWith('/') || seen.has(p)) return
    seen.add(p)
    candidatePaths.push(p)
  }

  if (env.SHELL) addPath(env.SHELL)
  try {
    const etcShells = await readFileFn('/etc/shells', 'utf8')
    for (const line of String(etcShells).split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      addPath(trimmed)
    }
  } catch { /* /etc/shells may be unreadable in minimal containers */ }
  for (const fallback of [
    '/bin/zsh', '/usr/bin/zsh', '/opt/homebrew/bin/zsh', '/usr/local/bin/zsh',
    '/bin/bash', '/usr/bin/bash', '/opt/homebrew/bin/bash', '/usr/local/bin/bash',
    '/opt/homebrew/bin/fish', '/usr/local/bin/fish', '/usr/bin/fish',
    '/opt/homebrew/bin/pwsh', '/usr/local/bin/pwsh', '/usr/bin/pwsh',
    '/bin/sh',
  ]) {
    addPath(fallback)
  }

  const checks = await Promise.all(candidatePaths.map(async (p) => {
    try {
      await accessFn(p, fsConstants.X_OK)
      const info = await effectiveStatFn(p)
      if (!info?.isFile?.()) return null
      return p
    } catch {
      return null
    }
  }))
  const found = checks.filter(Boolean)
  const nameCounts = new Map()
  for (const p of found) {
    const base = posixShellName(p)
    nameCounts.set(base, (nameCounts.get(base) ?? 0) + 1)
  }
  const shells = found.map((p) => {
    const base = posixShellName(p)
    const isDefault = p === defPath
    return {
      id: p,
      name: (nameCounts.get(base) ?? 0) > 1 ? `${base} (${dirname(p)})` : base,
      path: p,
      argv: isDefault ? defArgv : posixShellArgv(p),
      isDefault,
    }
  })
  if (shells.length === 0) {
    shells.push({ id: defPath, name: posixShellName(defPath), path: defPath, argv: defArgv, isDefault: true })
  } else if (!shells.some(s => s.isDefault)) {
    shells[0].isDefault = true
  }
  shells.sort((a, b) => (a.isDefault === b.isDefault ? 0 : a.isDefault ? -1 : 1))
  return { defaultId: shells.find(s => s.isDefault)?.id ?? shells[0].id, shells }
}

// Explicit env layer for `ctx.subprocess.spawnTerminal`: lets DSH's `scrubbedParentEnv()`
// strip credentials and forward proxy settings, then adds `undefined` tombstones for
// DS Bot / Electron / agent harness prefixes that `scrubbedParentEnv()` does not strip.
function ptyEnvOverrides() {
  const overrides = { COLORTERM: 'truecolor' }
  for (const key of Object.keys(process.env)) {
    if (STRIPPED_ENV_RE.test(key) || isInjectedGitConfigEnvKey(key)) overrides[key] = undefined
  }
  return overrides
}

// Full scrubbed env for the `child_process.spawn` fallback when `ctx.subprocess` is absent.
function fallbackTerminalEnv() {
  const out = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value !== 'string') continue
    if (SENSITIVE_ENV_RE.test(key) || STRIPPED_ENV_RE.test(key) || isInjectedGitConfigEnvKey(key)) continue
    out[key] = value
  }
  out.TERM = 'xterm-256color'
  out.COLORTERM = 'truecolor'
  return out
}

function clampDim(value, fallback, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.round(n)))
}

let activeOfficeConversions = 0

/**
 * Classifies LibreOffice / Office-to-PDF conversion failures into actionable categories.
 * @returns {'busy' | 'timeout' | 'encrypted' | 'missing-font' | 'unavailable'}
 */
export function classifyOfficeError(error) {
  const code = String(error?.code ?? '').toLowerCase()
  const msg = String(error?.message ?? error ?? '').toLowerCase()
  if (code === 'office/busy' || /\bbusy\b|too many concurrent|queue full/.test(msg)) return 'busy'
  if (code === 'etimedout' || code === 'timeout' || code === 'office/timeout' || /timed?\s*out|deadline exceeded/.test(msg)) return 'timeout'
  if (code === 'office/encrypted' || /password|encrypt|drm|decrypt/.test(msg)) return 'encrypted'
  if (code === 'office/missing-font' || /missing font|fontconfig|no font|font.*not found|typeface/.test(msg)) return 'missing-font'
  return 'unavailable'
}

async function convertOfficeToPdf(inputRealPath, ext, signal) {
  if (signal?.aborted) throw Object.assign(new Error('Conversion cancelled'), { code: 'bot/aborted' })
  if (activeOfficeConversions >= MAX_OFFICE_CONVERSIONS) {
    return { status: 'unavailable', reason: 'busy', error: 'Office preview is busy' }
  }
  let kit
  try {
    kit = await import('@deepseek-ai/libreoffice-kit')
  } catch {
    return { status: 'unavailable', reason: 'unavailable' }
  }
  if (typeof kit?.createConverter !== 'function') return { status: 'unavailable', reason: 'unavailable' }
  activeOfficeConversions += 1
  let workDir = null
  let converter = null
  try {
    if (signal?.aborted) throw Object.assign(new Error('Conversion cancelled'), { code: 'bot/aborted' })
    workDir = await mkdtemp(join(tmpdir(), 'dsb-office-'))
    const stagedInput = join(workDir, `source${ext}`)
    const outputPdf = join(workDir, 'preview.pdf')
    await copyFile(inputRealPath, stagedInput)
    if (signal?.aborted) throw Object.assign(new Error('Conversion cancelled'), { code: 'bot/aborted' })
    converter = await kit.createConverter({
      timeoutMs: 45_000,
      maxInputBytes: MAX_OFFICE_INPUT_BYTES,
      maxOutputBytes: MAX_OFFICE_OUTPUT_BYTES,
    })
    await converter.render({ inputPath: stagedInput, outputPath: outputPdf }, signal)
    const info = await stat(outputPdf)
    if (info.size > MAX_OFFICE_OUTPUT_BYTES) {
      return { status: 'too-large', size: info.size, maxBytes: MAX_OFFICE_OUTPUT_BYTES }
    }
    const { bytes, truncated } = await readBoundedBytes(outputPdf, MAX_OFFICE_OUTPUT_BYTES)
    if (truncated) return { status: 'too-large', size: info.size, maxBytes: MAX_OFFICE_OUTPUT_BYTES }
    return { status: 'ok', bytes }
  } finally {
    activeOfficeConversions = Math.max(0, activeOfficeConversions - 1)
    await converter?.dispose?.().catch(() => {})
    if (workDir !== null) await rm(workDir, { recursive: true, force: true }).catch(() => {})
  }
}

function scrubbedOpenEnv(extra = {}) {
  const out = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value !== 'string') continue
    if (SENSITIVE_ENV_RE.test(key) || STRIPPED_ENV_RE.test(key) || isInjectedGitConfigEnvKey(key)) continue
    out[key] = value
  }
  for (const [key, value] of Object.entries(extra)) {
    if (typeof value !== 'string') continue
    const lower = key.toLowerCase()
    for (const existing of Object.keys(out)) {
      if (existing !== key && existing.toLowerCase() === lower) delete out[existing]
    }
    out[key] = value
  }
  return out
}

// Keep double quotes out of `-Command` so `powershell.exe` command-line parsing never strips them.
// Explicitly check existence, trap `Invoke-Item` errors, write a single readable line to Win32 stderr,
// and `exit 1` so Windows PowerShell 5.1 never silently exits 0 on open failures.
const WIN_OPEN_COMMAND = [
  "$ErrorActionPreference = 'Stop'",
  '$p = $env:DSB_OPEN_TARGET',
  "try { if ([string]::IsNullOrEmpty($p) -or -not (Test-Path -LiteralPath $p)) { [Console]::Error.WriteLine('Cannot find path: ' + $p); exit 1 }; Invoke-Item -LiteralPath $p -ErrorAction Stop; if (-not $?) { [Console]::Error.WriteLine('Failed to open path: ' + $p); exit 1 } } catch { $m = $null; if ($_.Exception -and $_.Exception.ErrorRecord -and $_.Exception.ErrorRecord.Exception) { $m = $_.Exception.ErrorRecord.Exception.Message } elseif ($_.Exception) { $m = $_.Exception.Message }; if ([string]::IsNullOrWhiteSpace($m)) { $m = $_.ToString() }; if ([string]::IsNullOrWhiteSpace($m)) { $m = 'Failed to open path: ' + $p }; [Console]::Error.WriteLine($m); exit 1 }",
].join('; ')

// Encode a Windows path as a file URI Explorer accepts verbatim: keep non-ASCII characters
// literal (Explorer rejects percent-encoded non-ASCII in file URIs) and escape `,` and `=`,
// which Explorer otherwise splits on its own command line.
function windowsExplorerFileUri(windowsPath) {
  const href = pathToFileURL(windowsPath, { windows: true }).href
  return href
    .replace(/(?:%[89A-F][0-9A-F])+/gi, escaped => decodeURIComponent(escaped))
    .replaceAll(',', '%2C')
    .replaceAll('=', '%3D')
}

export function buildOpenOsCommand(target, action, isDirectory, platform = process.platform) {
  const validAbsolute = typeof target === 'string' && target.trim() !== ''
    && (platform === 'win32' ? win32Path.isAbsolute(target) : posixPath.isAbsolute(target))
  if (!validAbsolute) {
    throw Object.assign(new Error('Target path must be absolute'), { code: 'bot/invalid' })
  }
  if (platform === 'darwin') {
    return {
      command: 'open',
      args: action === 'reveal' ? ['-R', target] : action === 'edit' ? ['-t', target] : [target],
      options: { detached: true, stdio: ['ignore', 'ignore', 'pipe'], shell: false, env: scrubbedOpenEnv() },
      waitForExit: true,
    }
  }
  if (platform === 'win32') {
    if (action === 'edit') {
      // Hand an encoded file URI to Explorer so Windows uses shell default-application
      // resolution and displays the "Open with" chooser when `.yml` has no association.
      return {
        command: 'explorer.exe',
        args: [windowsExplorerFileUri(target)],
        options: { detached: true, stdio: ['ignore', 'ignore', 'pipe'], shell: false, env: scrubbedOpenEnv() },
        allowExit1: true,
      }
    }
    if (action === 'reveal') {
      if (isDirectory) {
        return {
          command: 'explorer.exe',
          args: [target],
          options: { detached: true, stdio: ['ignore', 'ignore', 'pipe'], shell: false, env: scrubbedOpenEnv() },
          allowExit1: true,
        }
      }
      // Explorer expects `/select,"C:\path\with spaces,commas"` verbatim on its command line.
      const safe = target.replace(/"/g, '')
      return {
        command: 'explorer.exe',
        args: [`/select,"${safe}"`],
        options: { detached: true, stdio: ['ignore', 'ignore', 'pipe'], shell: false, windowsVerbatimArguments: true, env: scrubbedOpenEnv() },
        allowExit1: true,
      }
    }
    // Pass path through an env var + `Invoke-Item -LiteralPath` so `%`, `#`, `[`, `]`,
    // commas, and spaces stay literal (`Start-Process` has no `-LiteralPath` parameter).
    // Omit `detached: true` here so libuv applies `CREATE_NO_WINDOW` with `windowsHide: true`
    // and reliably delivers stderr + exit status (`Invoke-Item` already hands off to the shell).
    return {
      command: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-Command', WIN_OPEN_COMMAND],
      options: {
        stdio: ['ignore', 'ignore', 'pipe'],
        shell: false,
        windowsHide: true,
        env: scrubbedOpenEnv({ DSB_OPEN_TARGET: target }),
      },
      waitForExit: true,
    }
  }
  return {
    command: 'xdg-open',
    args: [action === 'reveal' && !isDirectory ? dirname(target) : target],
    options: { detached: true, stdio: ['ignore', 'ignore', 'pipe'], shell: false, env: scrubbedOpenEnv() },
    waitForExit: false,
  }
}

export function openOsPath(target, action, isDirectory, opts = {}) {
  const spec = buildOpenOsCommand(target, action, isDirectory, opts.platform ?? process.platform)
  const spawnFn = typeof opts.spawnFn === 'function' ? opts.spawnFn : spawn
  const settleMs = Number.isFinite(opts.settleMs) && opts.settleMs >= 0
    ? opts.settleMs
    : (spec.waitForExit ? OPEN_OS_EXIT_TIMEOUT_MS : OPEN_OS_SETTLE_MS)

  return new Promise((resolveOpen, rejectOpen) => {
    let settled = false
    let timer = null
    let stderrText = ''
    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
    }
    const finishOk = () => {
      if (settled) return
      settled = true
      cleanup()
      resolveOpen(true)
    }
    const finishErr = (error) => {
      if (settled) return
      settled = true
      cleanup()
      rejectOpen(error)
    }

    let child
    try {
      child = spawnFn(spec.command, spec.args, spec.options)
    } catch (error) {
      finishErr(error)
      return
    }

    child.stderr?.on?.('data', (chunk) => {
      if (stderrText.length >= OPEN_OS_STDERR_BYTES) return
      const piece = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
      stderrText += piece.slice(0, OPEN_OS_STDERR_BYTES - stderrText.length)
    })

    child.once('error', (error) => {
      finishErr(error)
    })

    child.once('close', (code, signal) => {
      if (settled) return
      const trimmedErr = stderrText.trim()
      if (code === 0 || (spec.allowExit1 && code === 1 && trimmedErr === '')) {
        finishOk()
        return
      }
      const reason = code !== null && code !== undefined
        ? `exited with code ${code}`
        : (signal ? `terminated by ${signal}` : 'exited with code unknown')
      finishErr(new Error(trimmedErr || `Failed to open path (${spec.command} ${reason})`))
    })

    child.once('spawn', () => {
      if (settled) return
      timer = setTimeout(() => {
        timer = null
        if (settled) return
        child.stderr?.resume?.()
        child.stderr?.destroy?.()
        child.unref?.()
        finishOk()
      }, settleMs)
      timer.unref?.()
    })
  })
}

const isWatchLimitError = error => error?.code === 'ENOSPC' || error?.code === 'EMFILE' || error?.code === 'ENOSYS'

function isIgnoredWatchRel(rel) {
  if (!rel) return false
  const parts = rel.replace(/\\/g, '/').split('/')
  for (const part of parts) {
    if (DEFAULT_IGNORED_NAMES.has(part)) return true
  }
  return false
}

export function install(rt) {
  const { ctx } = rt
  /** @type {Map<string, { id: string, cwd: string, title: string, pty: boolean, exited: boolean, closed: boolean, exitCode: number | null, buffer: string, parts: { seq: number, text: string }[], startSeq: number, endSeq: number, write: (data: string) => Promise<void>, resize: (cols: number, rows: number) => Promise<void>, terminate: () => Promise<void> }>} */
  const terminals = new Map()
  const rootWatches = new Map()
  const watchSessions = new Map()
  const mediaTokens = new Map()
  const inFlightWatchOps = new Set()
  /** @type {Set<Promise<void>>} */
  const inFlightSpawns = new Set()
  let reservedSlots = 0
  let disposed = false
  let orphanWatchTimer = null

  const rootKeyOf = (root) => {
    const plat = typeof rt.watchPlatform === 'string' ? rt.watchPlatform : process.platform
    return plat === 'win32' ? root.toLowerCase() : root
  }

  const closeRootWatch = (rootWatch) => {
    if (!rootWatch || rootWatch.closed) return
    rootWatch.closed = true
    if (rootWatch.debounceTimer !== null) {
      clearTimeout(rootWatch.debounceTimer)
      rootWatch.debounceTimer = null
    }
    if (rootWatch.maxWaitTimer !== null) {
      clearTimeout(rootWatch.maxWaitTimer)
      rootWatch.maxWaitTimer = null
    }
    if (rootWatch.pollTimer !== null) {
      clearInterval(rootWatch.pollTimer)
      rootWatch.pollTimer = null
    }
    rootWatch.dirtyPaths.clear()
    rootWatch.pollSnapshot.clear()
    for (const watcher of rootWatch.watchers.values()) {
      try { watcher.close() } catch { /* ignore close errors */ }
    }
    rootWatch.watchers.clear()
    for (const session of [...rootWatch.sessions]) {
      session.closed = true
      watchSessions.delete(session.id)
    }
    rootWatch.sessions.clear()
    if (rootWatches.get(rootWatch.key) === rootWatch) rootWatches.delete(rootWatch.key)
  }

  const trackWatchOp = (promise) => {
    const tracked = Promise.resolve(promise).catch(() => {}).finally(() => {
      inFlightWatchOps.delete(tracked)
    })
    inFlightWatchOps.add(tracked)
    return tracked
  }

  const closeAllWatches = async () => {
    if (orphanWatchTimer !== null) {
      clearTimeout(orphanWatchTimer)
      orphanWatchTimer = null
    }
    for (const rootWatch of [...rootWatches.values()]) closeRootWatch(rootWatch)
    watchSessions.clear()
    if (inFlightWatchOps.size > 0) {
      await Promise.allSettled([...inFlightWatchOps])
    }
    for (const rootWatch of [...rootWatches.values()]) closeRootWatch(rootWatch)
    watchSessions.clear()
  }

  const offLocalClients = typeof rt.onLocalFeedClients === 'function'
    ? rt.onLocalFeedClients((count) => {
      if (count > 0) {
        if (orphanWatchTimer !== null) {
          clearTimeout(orphanWatchTimer)
          orphanWatchTimer = null
        }
        return
      }
      if (rootWatches.size === 0 || orphanWatchTimer !== null) return
      const graceMs = Number.isFinite(rt.workspaceWatchOrphanGraceMs) && rt.workspaceWatchOrphanGraceMs >= 0
        ? rt.workspaceWatchOrphanGraceMs
        : ORPHAN_WATCH_GRACE_MS
      orphanWatchTimer = setTimeout(() => {
        orphanWatchTimer = null
        if (typeof rt.localFeedClientCount === 'function' && rt.localFeedClientCount() > 0) return
        if (rootWatches.size > 0) rt.invalidateFeedReplay?.()
        void closeAllWatches()
      }, graceMs)
      orphanWatchTimer.unref?.()
    })
    : null

  const emitLocal = (event, data) => {
    if (typeof rt.publishLocalFeed === 'function') rt.publishLocalFeed(event, data)
  }

  // Mirror folders.js's team-workspace exception strictly when `defaultTeamFolder()` is used
  // before `ensureWorkspace()` registers `state.workspaceId`: only a default workspace lying
  // strictly inside a data root is exempted; an ancestor containing a data root never opens it up.
  const isProtectedData = async (target) => {
    if (!(await rt.inData(target))) return false
    if (rt.teamFolder() !== undefined) return true
    const defaultWs = await rt.real(resolve(rt.defaultTeamFolder()))
    if (!withinRoot(target, defaultWs)) return true
    for (const root of [rt.dshHome, rt.home, process.env.DS_BOT_USER_DSH_HOME?.trim()].filter(Boolean)) {
      const data = await rt.real(root)
      if (withinRoot(target, data) && !(defaultWs !== data && withinRoot(defaultWs, data))) return true
    }
    return false
  }
  const searcher = createWorkspaceSearcher({ withinRoot, isProtectedData })

  const sameRootPath = (a, b) => (process.platform === 'win32'
    ? String(a).toLowerCase() === String(b).toLowerCase()
    : a === b)

  const resolveSessionScope = (sessionId, botIdHint = '') => {
    if (typeof sessionId !== 'string' || sessionId === '') return { botId: undefined, roomId: undefined, isGroupRelay: false }
    const cleanBotHint = typeof botIdHint === 'string' && botIdHint.trim() !== '' ? botIdHint.trim() : ''
    const room = rt.roomOf(sessionId)
    if (room !== undefined) {
      const memberBotId = cleanBotHint !== '' && Array.isArray(room.members) && room.members.includes(cleanBotHint)
        ? cleanBotHint
        : undefined
      return { botId: memberBotId, roomId: room.id, isGroupRelay: true }
    }
    // Check room-scoped owners before `selfOf` so non-live group/task sessions keep `roomId`.
    const owner = rt.groupOwners?.get(sessionId) ?? rt.taskOwners?.get(sessionId) ?? rt.pastOwners?.get(sessionId)
    if (owner?.roomId !== undefined || owner?.botId !== undefined) {
      const resolvedBotId = owner.botId ?? rt.selfOf?.(sessionId)
      if (resolvedBotId === undefined && owner.roomId !== undefined) {
        const pastRoom = rt.roomOf(owner.roomId)
        const memberBotId = cleanBotHint !== '' && Array.isArray(pastRoom?.members) && pastRoom.members.includes(cleanBotHint)
          ? cleanBotHint
          : undefined
        return { botId: memberBotId, roomId: owner.roomId, isGroupRelay: true }
      }
      return { botId: resolvedBotId, roomId: owner.roomId, isGroupRelay: false }
    }
    const selfBotId = rt.selfOf?.(sessionId)
    if (selfBotId !== undefined) return { botId: selfBotId, roomId: undefined, isGroupRelay: false }
    const bot = rt.botOf(sessionId)
    if (bot !== undefined) return { botId: bot.id, roomId: undefined, isGroupRelay: false }
    return { botId: undefined, roomId: undefined, isGroupRelay: false }
  }

  const resolveWorkspaceRoot = async (sessionId, botIdHint = '') => {
    await rt.load()
    let raw
    if (typeof sessionId === 'string' && sessionId !== '') {
      const scope = resolveSessionScope(sessionId, botIdHint)
      const taskEntry = rt.taskBySession?.(sessionId)?.task
      const hasConfiguredScope = scope.roomId !== undefined || scope.botId !== undefined || taskEntry?.workDir !== undefined
      const fallbackConfigured = rt.teamFolder() ?? resolve(rt.defaultTeamFolder())
      const configuredRaw = taskEntry?.workDir !== undefined
        ? (taskEntry.workDir ?? fallbackConfigured)
        : hasConfiguredScope
          ? (rt.workDirOf({ roomId: scope.roomId, botId: scope.botId }) ?? fallbackConfigured)
          : undefined
      if (scope.isGroupRelay) {
        // A group's own relay session never runs `working_directory` tools; always honor
        // the configured group/member folder instead of a stale creation-time `header.cwd`.
        raw = configuredRaw
      } else {
        // Prefer a live session's active working directory when it is unowned/classic, or
        // when it moved within the configured workspace or extra folders via `working_directory`.
        const live = ctx.sessions?.get?.(sessionId)
        const liveRaw = live !== undefined ? rt.sessionFolder?.(live) : undefined
        if (liveRaw !== undefined) {
          if (!hasConfiguredScope) {
            raw = liveRaw
          } else {
            const realLive = await rt.real(liveRaw)
            if (await isProtectedData(realLive)) throw refused('Workspace folder is inside protected data')
            const realConfigured = configuredRaw !== undefined ? await rt.real(configuredRaw) : null
            let withinScope = realConfigured !== null && withinRoot(realLive, realConfigured)
            if (!withinScope && typeof rt.extraDirsOf === 'function' && (scope.botId !== undefined || scope.roomId !== undefined)) {
              for (const dir of rt.extraDirsOf({ botId: scope.botId, roomId: scope.roomId })) {
                if (typeof dir !== 'string' || dir.trim() === '') continue
                const realExtra = await rt.real(dir)
                if (withinRoot(realLive, realExtra)) {
                  withinScope = true
                  break
                }
              }
            }
            raw = withinScope ? liveRaw : configuredRaw
          }
        } else if (hasConfiguredScope) {
          raw = configuredRaw
        }
      }
    }
    const base = raw ?? rt.teamFolder() ?? resolve(rt.defaultTeamFolder())
    const realRoot = await rt.real(base)
    if (await isProtectedData(realRoot)) throw refused('Workspace folder is inside protected data')
    if (!(await rt.isFolder(realRoot))) throw notFound('Workspace folder does not exist')
    return realRoot
  }

  const resolveExtraWorkspaceRoots = async (sessionId, seen = new Set(), botIdHint = '') => {
    await rt.load()
    const extras = []
    const { botId, roomId } = resolveSessionScope(sessionId, botIdHint)
    const rawExtras = typeof rt.extraDirsOf === 'function' && (botId !== undefined || roomId !== undefined)
      ? rt.extraDirsOf({ botId, roomId })
      : []
    for (const dir of rawExtras) {
      if (typeof dir !== 'string' || dir.trim() === '') continue
      const realDir = await rt.real(dir)
      const key = rootKeyOf(realDir)
      if (seen.has(key)) continue
      if (await isProtectedData(realDir)) continue
      if (!(await rt.isFolder(realDir))) continue
      seen.add(key)
      extras.push({ path: realDir, name: basename(realDir) || realDir, primary: false })
    }
    return extras
  }

  // All valid workspace roots for a session: primary working folder first, followed by
  // each existing, non-protected extra folder configured on the Bot or group.
  // When `allowMissingPrimary` is true, a moved/deleted primary folder does not hide
  // surviving extra folders.
  const resolveWorkspaceRoots = async (sessionId, { allowMissingPrimary = false, botId = '' } = {}) => {
    let primaryRoot = null
    try {
      primaryRoot = await resolveWorkspaceRoot(sessionId, botId)
    } catch (error) {
      if (!allowMissingPrimary || error?.code !== 'bot/not-found') throw error
    }
    const roots = primaryRoot !== null
      ? [{ path: primaryRoot, name: basename(primaryRoot) || primaryRoot, primary: true }]
      : []
    const seen = new Set(primaryRoot !== null ? [rootKeyOf(primaryRoot)] : [])
    const extras = await resolveExtraWorkspaceRoots(sessionId, seen, botId)
    return [...roots, ...extras]
  }

  // Resolves the active root for a workspace request: honors an explicit `requestedRoot`
  // only when it belongs to this session's allowed roots, and falls back to the deepest
  // matching root when `targetPath` is an absolute path inside an extra folder.
  // Surviving extra folders remain reachable by explicit root or absolute path even if
  // the primary folder was moved or deleted, while unqualified relative requests stay
  // tied to the primary folder.
  const resolveSelectedRoot = async (sessionId, requestedRoot = '', targetPath = '', botIdHint = '') => {
    let primaryRoot = null
    let primaryError = null
    try {
      primaryRoot = await resolveWorkspaceRoot(sessionId, botIdHint)
    } catch (error) {
      if (error?.code !== 'bot/not-found') throw error
      primaryError = error
    }
    const seen = new Set(primaryRoot !== null ? [rootKeyOf(primaryRoot)] : [])
    const extraRoots = await resolveExtraWorkspaceRoots(sessionId, seen, botIdHint)
    const roots = primaryRoot !== null
      ? [{ path: primaryRoot, name: basename(primaryRoot) || primaryRoot, primary: true }, ...extraRoots]
      : extraRoots

    const wanted = typeof requestedRoot === 'string' ? requestedRoot.trim() : ''
    if (wanted !== '') {
      const realWanted = await rt.real(wanted)
      const matched = roots.find(entry => sameRootPath(entry.path, realWanted))
      if (!matched) throw refused('Workspace folder is not allowed for this session')
      return { root: matched.path, roots }
    }
    const rawTarget = typeof targetPath === 'string' ? targetPath : ''
    if (rawTarget !== '' && !rawTarget.includes('\0') && isAbsolute(rawTarget)) {
      const candidate = resolve(rawTarget)
      let realTarget
      try {
        realTarget = await realpath(candidate)
      } catch {
        realTarget = await (rt.realBeyond ? rt.realBeyond(candidate) : rt.real(candidate))
      }
      const byDepth = [...roots].sort((a, b) => b.path.length - a.path.length)
      const containing = byDepth.find(entry => withinRoot(realTarget, entry.path))
      if (containing) return { root: containing.path, roots }
    }
    if (primaryRoot === null) {
      primaryError.extraRoots = extraRoots
      throw primaryError
    }
    return { root: primaryRoot, roots }
  }

  const withinAllowedRoots = (target, allowedRoots) => allowedRoots.some(root => withinRoot(target, root))

  const resolveSafeTarget = async (realRoot, inputPath = '', allowedRoots = [realRoot]) => {
    const raw = typeof inputPath === 'string' ? inputPath : ''
    if (raw.includes('\0')) throw invalid('Invalid file path')
    const absInput = isAbsolute(raw)
    const candidate = raw === '' ? realRoot : (absInput ? resolve(raw) : resolve(realRoot, raw))
    if (!absInput && !withinRoot(candidate, realRoot)) {
      throw refused('Path is outside the active workspace')
    }
    let realTarget
    try {
      realTarget = await realpath(candidate)
    } catch {
      const beyond = await (rt.realBeyond ? rt.realBeyond(candidate) : rt.real(candidate))
      if (!withinAllowedRoots(beyond, allowedRoots) || await isProtectedData(beyond)) {
        throw refused('Path is outside the active workspace')
      }
      throw notFound('File or folder not found')
    }
    if (!withinAllowedRoots(realTarget, allowedRoots) || await isProtectedData(realTarget)) {
      throw refused('Path is outside the active workspace')
    }
    return realTarget
  }

  // One listing row for a folder entry, or undefined when the entry is gone, escapes all
  // allowed workspace roots, is protected data, is neither a file nor a folder, or is a
  // folder symlink.
  const listEntry = async (realRoot, dirPath, entry, allowedRoots = [realRoot]) => {
    const full = join(dirPath, entry.name)
    let realEntry
    try {
      realEntry = await realpath(full)
    } catch {
      return undefined
    }
    if (!withinAllowedRoots(realEntry, allowedRoots) || await isProtectedData(realEntry)) return undefined
    let info
    try {
      info = await stat(realEntry)
    } catch {
      return undefined
    }
    const kind = info.isDirectory() ? 'dir' : info.isFile() ? 'file' : null
    if (kind === null) return undefined
    // Skip directory symlinks to prevent cyclic trees and duplicate branch identities.
    if (entry.isSymbolicLink() && kind === 'dir') return undefined
    return {
      name: entry.name,
      path: toPosixRel(realRoot, full),
      kind,
      size: kind === 'file' ? info.size : 0,
      mtimeMs: Math.round(info.mtimeMs),
      ext: kind === 'file' ? extname(entry.name).toLowerCase() : '',
    }
  }

  async function watchWorkspace(realRoot, body = {}) {
    if (disposed) throw refused('Host is shutting down')
    const requestedId = typeof body.watchId === 'string' && body.watchId.trim() !== '' ? body.watchId.trim() : null
    const extraDirs = Array.isArray(body.dirs)
      ? body.dirs.filter(d => typeof d === 'string' && d !== '' && !isIgnoredWatchRel(d)).slice(0, MAX_WATCH_DIRS)
      : []
    const watchFn = typeof rt.watchWorkspaceDir === 'function' ? rt.watchWorkspaceDir : fsWatch
    const platform = typeof rt.watchPlatform === 'string' ? rt.watchPlatform : process.platform
    const allowRecursive = platform === 'darwin' || platform === 'win32'
    const debounceMs = Number.isFinite(rt.workspaceWatchDebounceMs) && rt.workspaceWatchDebounceMs >= 0
      ? rt.workspaceWatchDebounceMs
      : WATCH_DEBOUNCE_MS
    const maxWaitMs = Number.isFinite(rt.workspaceWatchMaxWaitMs) && rt.workspaceWatchMaxWaitMs >= debounceMs
      ? rt.workspaceWatchMaxWaitMs
      : Math.max(debounceMs * 4, WATCH_MAX_WAIT_MS)
    const pollMs = Number.isFinite(rt.workspaceWatchPollMs) && rt.workspaceWatchPollMs >= 20
      ? rt.workspaceWatchPollMs
      : WATCH_POLL_MS

    const flushRoot = (rootWatch) => {
      if (rootWatch.debounceTimer !== null) {
        clearTimeout(rootWatch.debounceTimer)
        rootWatch.debounceTimer = null
      }
      if (rootWatch.maxWaitTimer !== null) {
        clearTimeout(rootWatch.maxWaitTimer)
        rootWatch.maxWaitTimer = null
      }
      if (rootWatch.closed || disposed || rootWatch.sessions.size === 0) {
        rootWatch.dirtyPaths.clear()
        rootWatch.overflow = false
        return
      }
      const paths = [...rootWatch.dirtyPaths]
      const overflow = rootWatch.overflow
      rootWatch.dirtyPaths.clear()
      rootWatch.overflow = false
      const watchIds = [...rootWatch.sessions].map(s => s.id)
      emitLocal('workspace-changed', {
        watchId: watchIds[0] ?? null,
        watchIds,
        root: rootWatch.root,
        paths,
        overflow,
      })
    }

    const queueChange = (rootWatch, rel) => {
      if (rootWatch.closed || disposed) return
      if (rel && isIgnoredWatchRel(rel)) return
      if (rel) {
        if (rootWatch.dirtyPaths.size < MAX_WATCH_PATHS_PER_EVENT) rootWatch.dirtyPaths.add(rel)
        else rootWatch.overflow = true
      }
      if (rootWatch.debounceTimer !== null) clearTimeout(rootWatch.debounceTimer)
      rootWatch.debounceTimer = setTimeout(() => { flushRoot(rootWatch) }, debounceMs)
      rootWatch.debounceTimer.unref?.()
      if (rootWatch.maxWaitTimer === null) {
        rootWatch.maxWaitTimer = setTimeout(() => { flushRoot(rootWatch) }, maxWaitMs)
        rootWatch.maxWaitTimer.unref?.()
      }
    }

    const unionDirsOf = (rootWatch) => {
      const merged = new Set()
      for (const session of rootWatch.sessions) {
        for (const d of session.dirs) {
          if (merged.size >= MAX_WATCH_DIRS) break
          merged.add(d)
        }
      }
      return [...merged]
    }

    const maxPollEntries = Number.isInteger(rt.workspaceWatchPollMaxEntries) && rt.workspaceWatchPollMaxEntries > 0
      ? rt.workspaceWatchPollMaxEntries
      : MAX_POLL_DIR_ENTRIES

    const dirFingerprint = async (dirAbs, rootWatch) => {
      const dirInfo = await stat(dirAbs)
      const entries = await readdir(dirAbs, { withFileTypes: true })
      const visibleNames = []
      for (const entry of entries) {
        if (DEFAULT_IGNORED_NAMES.has(entry.name)) continue
        visibleNames.push(entry.name)
      }
      visibleNames.sort()
      const overflow = visibleNames.length > maxPollEntries
      const bounded = overflow ? visibleNames.slice(0, maxPollEntries) : visibleNames
      const parts = Array.from({ length: bounded.length })
      let next = 0
      const inspect = async () => {
        while (next < bounded.length && !rootWatch.closed && !disposed) {
          const at = next++
          const name = bounded[at]
          try {
            const info = await stat(join(dirAbs, name))
            parts[at] = `${name}:${info.isDirectory() ? 'd' : 'f'}:${info.size}:${Math.round(info.mtimeMs)}`
          } catch { /* entry vanished mid-poll */ }
        }
      }
      await Promise.all(Array.from({ length: Math.min(PARALLEL_LIST_INSPECTS, bounded.length) }, inspect))
      const header = `${Math.round(dirInfo.mtimeMs)}:${visibleNames.length}`
      return {
        fingerprint: `${header}|${parts.filter(Boolean).join('|')}`,
        overflow,
      }
    }

    const switchToPoll = (rootWatch) => {
      if (rootWatch.closed || disposed) return
      for (const watcher of rootWatch.watchers.values()) {
        try { watcher.close() } catch { /* ignore */ }
      }
      rootWatch.watchers.clear()
      rootWatch.mode = 'poll'
      if (rootWatch.pollTimer !== null) return
      let polling = false
      const pollOnce = async () => {
        if (polling || rootWatch.closed || disposed) return
        polling = true
        try {
          const targets = [rootWatch.root]
          for (const relDir of unionDirsOf(rootWatch)) {
            if (rootWatch.closed || disposed) return
            try {
              const resolved = await resolveSafeTarget(rootWatch.root, relDir)
              if (rootWatch.closed || disposed) return
              const info = await stat(resolved)
              if (info.isDirectory()) targets.push(resolved)
            } catch { /* skip missing dir */ }
          }
          const keep = new Set(targets)
          for (const key of [...rootWatch.pollSnapshot.keys()]) {
            if (!keep.has(key)) rootWatch.pollSnapshot.delete(key)
          }
          for (const dirAbs of targets) {
            if (rootWatch.closed || disposed) return
            try {
              const { fingerprint: fp, overflow } = await dirFingerprint(dirAbs, rootWatch)
              if (rootWatch.closed || disposed) return
              const prev = rootWatch.pollSnapshot.get(dirAbs)
              rootWatch.pollSnapshot.set(dirAbs, fp)
              if (prev !== undefined && prev !== fp) {
                if (overflow) rootWatch.overflow = true
                queueChange(rootWatch, toPosixRel(rootWatch.root, dirAbs))
              }
            } catch { /* dir removed */ }
          }
        } finally {
          polling = false
        }
      }
      const initialPoll = trackWatchOp(pollOnce())
      // The baseline scan must settle before `watchWorkspace` resolves: a file written by
      // a client right after `watch` returns must land AFTER the baseline snapshot, or the
      // first interval poll would treat it as pre-existing and never emit a change for it.
      rootWatch.pollBaseline = initialPoll
      rootWatch.pollTimer = setInterval(() => {
        void trackWatchOp(pollOnce())
      }, pollMs)
      rootWatch.pollTimer.unref?.()
      return initialPoll
    }

    const attachDirWatcher = (rootWatch, dirAbs, relPrefix, recursive) => {
      if (rootWatch.closed || disposed) return false
      if (rootWatch.watchers.has(dirAbs)) return true
      const onChange = (_eventType, filename) => {
        if (rootWatch.closed || disposed) return
        const name = typeof filename === 'string' ? filename : (filename ? String(filename) : '')
        const normalized = name.replace(/\\/g, '/').replace(/^\/+/, '')
        const rel = relPrefix ? (normalized ? `${relPrefix}/${normalized}` : relPrefix) : normalized
        queueChange(rootWatch, rel)
      }
      const watcher = watchFn(dirAbs, { recursive, persistent: false }, onChange)
      if (rootWatch.closed || disposed) {
        try { watcher.close() } catch { /* ignore */ }
        return false
      }
      watcher.on?.('error', (error) => {
        try { watcher.close() } catch { /* ignore */ }
        rootWatch.watchers.delete(dirAbs)
        if (!rootWatch.closed && !disposed && isWatchLimitError(error)) {
          switchToPoll(rootWatch)
        }
      })
      rootWatch.watchers.set(dirAbs, watcher)
      return true
    }

    const syncDirsForRoot = async (rootWatch) => {
      if (rootWatch.closed || disposed || rootWatch.mode !== 'dirs') return
      const wanted = new Set([rootWatch.root])
      for (const relDir of unionDirsOf(rootWatch)) {
        if (rootWatch.closed || disposed || rootWatch.mode !== 'dirs') return
        if (wanted.size >= MAX_WATCH_DIRS + 1) break
        try {
          const resolved = await resolveSafeTarget(rootWatch.root, relDir)
          if (rootWatch.closed || disposed || rootWatch.mode !== 'dirs') return
          const info = await stat(resolved)
          if (rootWatch.closed || disposed || rootWatch.mode !== 'dirs') return
          if (!info.isDirectory()) continue
          wanted.add(resolved)
          try {
            attachDirWatcher(rootWatch, resolved, toPosixRel(rootWatch.root, resolved), false)
          } catch (error) {
            if (isWatchLimitError(error)) {
              switchToPoll(rootWatch)
              return
            }
            /* skip transient per-dir errors (e.g. ENOENT / EACCES) without downgrading healthy dirs */
          }
        } catch { /* skip missing/invalid dir */ }
      }
      if (rootWatch.closed || disposed || rootWatch.mode !== 'dirs') return
      for (const [watchedAbs, watcher] of [...rootWatch.watchers.entries()]) {
        if (!wanted.has(watchedAbs)) {
          try { watcher.close() } catch { /* ignore */ }
          rootWatch.watchers.delete(watchedAbs)
        }
      }
    }

    const rootKey = rootKeyOf(realRoot)

    // Reuse or replace an existing watch session id.
    const existingSession = requestedId ? watchSessions.get(requestedId) : undefined
    if (existingSession && existingSession.rootKey === rootKey && !existingSession.closed) {
      const rootWatch = rootWatches.get(rootKey)
      if (rootWatch && !rootWatch.closed) {
        existingSession.dirs = new Set(extraDirs)
        existingSession.lastActiveAt = Date.now()
        if (rootWatch.mode === 'dirs') {
          await trackWatchOp(syncDirsForRoot(rootWatch))
        }
        // Same baseline guarantee as the fresh-session path: a mid-setup downgrade to
        // polling (subdir watch limit, async ENOSPC) must finish its baseline scan before
        // this watch resolves, or client writes land inside the snapshot and are lost.
        if (!rootWatch.closed && !existingSession.closed && !disposed && rootWatch.mode === 'poll' && rootWatch.pollBaseline !== null) {
          await rootWatch.pollBaseline
        }
        if (disposed || rootWatch.closed || existingSession.closed) {
          if (rootWatch.sessions.size === 0) closeRootWatch(rootWatch)
          return { watchId: null, root: realRoot, recursive: false, mode: 'closed' }
        }
        return {
          watchId: existingSession.id,
          root: rootWatch.root,
          recursive: rootWatch.mode === 'recursive',
          mode: rootWatch.mode,
        }
      }
    }
    if (existingSession) unwatchWorkspace({ watchId: existingSession.id })

    // Bound total watch sessions by evicting the oldest session.
    while (watchSessions.size >= MAX_WATCHES) {
      const oldest = watchSessions.values().next().value
      if (!oldest) break
      unwatchWorkspace({ watchId: oldest.id })
    }

    let rootWatch = rootWatches.get(rootKey)
    const createdRoot = !rootWatch || rootWatch.closed
    if (createdRoot) {
      while (rootWatches.size >= MAX_WATCH_ROOTS) {
        const oldestRoot = rootWatches.values().next().value
        if (!oldestRoot) break
        closeRootWatch(oldestRoot)
      }
      rootWatch = {
        key: rootKey,
        root: realRoot,
        mode: 'dirs',
        watchers: new Map(),
        pollTimer: null,
        pollSnapshot: new Map(),
        pollBaseline: null,
        sessions: new Set(),
        dirtyPaths: new Set(),
        overflow: false,
        debounceTimer: null,
        maxWaitTimer: null,
        closed: false,
      }
      rootWatches.set(rootKey, rootWatch)
    }

    const id = requestedId ?? `watch-${randomUUID().slice(0, 8)}`
    const session = {
      id,
      rootKey,
      root: realRoot,
      dirs: new Set(extraDirs),
      closed: false,
      lastActiveAt: Date.now(),
    }
    watchSessions.set(id, session)
    rootWatch.sessions.add(session)

    if (createdRoot) {
      let attached = false
      if (allowRecursive) {
        try {
          attached = attachDirWatcher(rootWatch, realRoot, '', true)
          if (attached) rootWatch.mode = 'recursive'
        } catch {
          attached = false
        }
      }
      if (!attached && !rootWatch.closed && !disposed) {
        try {
          attached = attachDirWatcher(rootWatch, realRoot, '', false)
          if (attached) rootWatch.mode = 'dirs'
        } catch {
          switchToPoll(rootWatch)
        }
      }
    }

    if (!rootWatch.closed && !session.closed && !disposed && rootWatch.mode === 'dirs') {
      // A subdir hitting the watch limit, or an async ENOSPC delivered through the
      // watcher's 'error' event while this await is in flight, downgrades the root to
      // polling mid-setup; the baseline await below covers those paths too.
      await trackWatchOp(syncDirsForRoot(rootWatch))
    }
    // Whatever way polling was entered (sync throw, async 'error', mid-sync downgrade),
    // resolve only once the initial baseline scan finished capturing the folder.
    if (!rootWatch.closed && !session.closed && !disposed && rootWatch.mode === 'poll' && rootWatch.pollBaseline !== null) {
      await rootWatch.pollBaseline
    }

    if (disposed || rootWatch.closed || session.closed) {
      if (rootWatch.sessions.size === 0) closeRootWatch(rootWatch)
      return { watchId: null, root: realRoot, recursive: false, mode: 'closed' }
    }

    return {
      watchId: id,
      root: rootWatch.root,
      recursive: rootWatch.mode === 'recursive',
      mode: rootWatch.mode,
    }
  }

  function unwatchWorkspace(body = {}) {
    const watchId = typeof body.watchId === 'string' ? body.watchId.trim() : ''
    if (watchId === '') return { ok: true, removed: false }
    const session = watchSessions.get(watchId)
    if (!session) return { ok: true, removed: false }
    session.closed = true
    watchSessions.delete(watchId)
    const rootWatch = rootWatches.get(session.rootKey)
    if (rootWatch) {
      rootWatch.sessions.delete(session)
      if (rootWatch.sessions.size === 0) {
        closeRootWatch(rootWatch)
      } else if (rootWatch.mode === 'dirs' && !rootWatch.closed && !disposed) {
        // Drop OS dir watches that were only held by the departing session.
        const wanted = new Set([rootWatch.root])
        for (const other of rootWatch.sessions) {
          for (const relDir of other.dirs) {
            wanted.add(resolve(rootWatch.root, relDir))
          }
        }
        for (const [watchedAbs, watcher] of [...rootWatch.watchers.entries()]) {
          if (!wanted.has(watchedAbs)) {
            try { watcher.close() } catch { /* ignore */ }
            rootWatch.watchers.delete(watchedAbs)
          }
        }
      }
    }
    return { ok: true, removed: true }
  }

  const pruneExpiredMediaTokens = (now = Date.now()) => {
    for (const [token, entry] of mediaTokens.entries()) {
      if (entry.expiresAt <= now) mediaTokens.delete(token)
    }
  }

  const mintMediaToken = ({ target, root, sessionId, botId, mime, kind, name, size, mtimeMs }) => {
    const now = Date.now()
    pruneExpiredMediaTokens(now)
    for (const [existingToken, entry] of mediaTokens.entries()) {
      if (
        entry.target === target
        && entry.root === root
        && entry.sessionId === sessionId
        && entry.botId === botId
        && entry.mime === mime
        && entry.size === size
        && entry.mtimeMs === mtimeMs
      ) {
        mediaTokens.delete(existingToken)
        entry.expiresAt = now + MEDIA_TOKEN_TTL_MS
        mediaTokens.set(existingToken, entry)
        return existingToken
      }
    }
    while (mediaTokens.size >= MAX_MEDIA_TOKENS) {
      const oldest = mediaTokens.keys().next().value
      if (oldest === undefined) break
      mediaTokens.delete(oldest)
    }
    const token = randomUUID()
    mediaTokens.set(token, {
      target,
      root,
      sessionId,
      botId,
      mime,
      kind,
      name,
      size,
      mtimeMs,
      expiresAt: now + MEDIA_TOKEN_TTL_MS,
    })
    return token
  }

  async function handleWorkspaceMedia(request) {
    if (disposed) return new Response('Host is shutting down', { status: 503, headers: { 'cache-control': 'no-store' } })
    const method = String(request?.method ?? 'GET').toUpperCase()
    if (method !== 'GET' && method !== 'HEAD') {
      return new Response('Method not allowed', { status: 405, headers: { allow: 'GET, HEAD', 'cache-control': 'no-store' } })
    }
    let token = ''
    try {
      token = new URL(request.url, 'http://localhost').searchParams.get('token') ?? ''
    } catch {
      token = ''
    }
    if (token === '') {
      return new Response('Not found', { status: 404, headers: { 'cache-control': 'no-store' } })
    }
    const now = Date.now()
    const entry = mediaTokens.get(token)
    if (!entry || entry.expiresAt <= now) {
      if (entry) mediaTokens.delete(token)
      return new Response('Not found', { status: 404, headers: { 'cache-control': 'no-store' } })
    }
    if (request?.signal?.aborted) {
      return new Response(null, { status: 499, headers: { 'cache-control': 'no-store' } })
    }
    let currentRoots
    try {
      currentRoots = await resolveWorkspaceRoots(entry.sessionId, { allowMissingPrimary: true, botId: entry.botId })
    } catch {
      mediaTokens.delete(token)
      return new Response('Forbidden', { status: 403, headers: { 'cache-control': 'no-store' } })
    }
    if (disposed) {
      return new Response('Host is shutting down', { status: 503, headers: { 'cache-control': 'no-store' } })
    }
    if (!currentRoots.some(r => sameRootPath(r.path, entry.root))) {
      mediaTokens.delete(token)
      return new Response('Forbidden', { status: 403, headers: { 'cache-control': 'no-store' } })
    }
    let realTarget
    try {
      realTarget = await realpath(entry.target)
    } catch {
      mediaTokens.delete(token)
      return new Response('Not found', { status: 404, headers: { 'cache-control': 'no-store' } })
    }
    if (disposed) {
      return new Response('Host is shutting down', { status: 503, headers: { 'cache-control': 'no-store' } })
    }
    if (!withinRoot(realTarget, entry.root) || await isProtectedData(realTarget)) {
      mediaTokens.delete(token)
      return new Response('Forbidden', { status: 403, headers: { 'cache-control': 'no-store' } })
    }
    let fh = null
    try {
      const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0)
      fh = await open(realTarget, openFlags)
      const info = await fh.stat()
      if (disposed) {
        await fh.close().catch(() => {})
        return new Response('Host is shutting down', { status: 503, headers: { 'cache-control': 'no-store' } })
      }
      if (!info.isFile()) {
        await fh.close().catch(() => {})
        return new Response('Not found', { status: 404, headers: { 'cache-control': 'no-store' } })
      }
      if (request?.signal?.aborted) {
        await fh.close().catch(() => {})
        return new Response(null, { status: 499, headers: { 'cache-control': 'no-store' } })
      }
      // Refresh sliding TTL and LRU position only if the token has not been revoked or cleared.
      if (mediaTokens.get(token) === entry) {
        mediaTokens.delete(token)
        entry.expiresAt = now + MEDIA_TOKEN_TTL_MS
        mediaTokens.set(token, entry)
      }

      const size = info.size
      const baseHeaders = {
        'content-type': entry.mime,
        'content-disposition': buildInlineContentDisposition(entry.name),
        'accept-ranges': 'bytes',
        'cache-control': 'private, no-store',
        'x-content-type-options': 'nosniff',
      }
      const rangeHeader = request?.headers?.get?.('range') ?? null
      const range = rangeHeader ? parseByteRange(rangeHeader, size) : null
      if (range?.unsatisfiable) {
        await fh.close().catch(() => {})
        return new Response(null, {
          status: 416,
          headers: {
            'content-range': `bytes */${size}`,
            'cache-control': 'private, no-store',
          },
        })
      }
      if (range) {
        const length = range.end - range.start + 1
        const headers = {
          ...baseHeaders,
          'content-range': `bytes ${range.start}-${range.end}/${size}`,
          'content-length': String(length),
        }
        if (method === 'HEAD') {
          await fh.close().catch(() => {})
          return new Response(null, { status: 206, headers })
        }
        const body = createFileBodyStream(fh, { start: range.start, end: range.end }, request?.signal)
        fh = null
        return new Response(body, { status: 206, headers })
      }
      const headers = {
        ...baseHeaders,
        'content-length': String(size),
      }
      if (method === 'HEAD' || size === 0) {
        await fh.close().catch(() => {})
        return new Response(null, { status: 200, headers })
      }
      const body = createFileBodyStream(fh, { start: 0, end: size - 1 }, request?.signal)
      fh = null
      return new Response(body, { status: 200, headers })
    } catch {
      if (fh !== null) await fh.close().catch(() => {})
      return new Response('Not found', { status: 404, headers: { 'cache-control': 'no-store' } })
    }
  }

  async function workspaceEndpoint(name, body = {}, signal) {
    if (name === 'changes') return changesDetail(body, signal)
    if (name === 'unwatch') return unwatchWorkspace(body)
    if (name === 'search' && body.cancel === true) return searcher.cancel(body.searchId)
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
    const botIdHint = typeof body.botId === 'string' ? body.botId.trim() : ''
    const requestedRoot = typeof body.root === 'string' ? body.root.trim() : ''
    const targetHint = (name === 'read' || name === 'open') && typeof body.path === 'string' ? body.path : ''
    let realRoot
    let roots
    try {
      ({ root: realRoot, roots } = await resolveSelectedRoot(sessionId, requestedRoot, targetHint, botIdHint))
    } catch (error) {
      if (name === 'list' && (body.path ?? '') === '' && requestedRoot === '' && error?.code === 'bot/not-found') {
        const fallback = rt.teamFolder() ?? resolve(rt.defaultTeamFolder())
        const fallbackName = basename(fallback) || fallback
        const extraRoots = Array.isArray(error.extraRoots) ? error.extraRoots : []
        return { root: fallback, rootName: fallbackName, roots: [{ path: fallback, name: fallbackName, primary: true }, ...extraRoots], path: '', entries: [], truncated: false, missing: true }
      }
      throw error
    }

    if (typeof body.expectedRoot === 'string' && body.expectedRoot !== '') {
      const expected = await rt.real(body.expectedRoot)
      if (!sameRootPath(expected, realRoot)) {
        throw Object.assign(new Error('Workspace folder changed'), { code: 'bot/stale' })
      }
    }

    const allowedRoots = roots.map(entry => entry.path)

    if (name === 'list') {
      const dirPath = await resolveSafeTarget(realRoot, body.path ?? '', [realRoot])
      const dirInfo = await stat(dirPath)
      if (!dirInfo.isDirectory()) throw invalid('Path is not a folder')
      const includeHidden = body.includeHidden === true
      const rawOffset = body.offset === undefined ? 0 : Number(body.offset)
      if (!Number.isInteger(rawOffset) || rawOffset < 0) throw invalid('offset must be a non-negative integer')
      const rawLimit = body.limit === undefined ? MAX_LIST_ENTRIES : Number(body.limit)
      if (!Number.isInteger(rawLimit) || rawLimit < 1) throw invalid('limit must be a positive integer')
      const pageLimit = Math.min(rawLimit, MAX_LIST_ENTRIES)
      const rawEntries = await readdir(dirPath, { withFileTypes: true })
      const visible = includeHidden
        ? rawEntries
        : rawEntries.filter(entry => !entry.name.startsWith('.') && !DEFAULT_IGNORED_NAMES.has(entry.name))
      // Inspected in parallel but kept in readdir order, so the stable sort breaks name ties as before.
      const inspected = Array.from({ length: visible.length })
      let next = 0
      const inspector = async () => {
        while (next < visible.length) {
          const at = next++
          inspected[at] = await listEntry(realRoot, dirPath, visible[at], allowedRoots)
        }
      }
      await Promise.all(Array.from({ length: Math.min(PARALLEL_LIST_INSPECTS, visible.length) }, inspector))
      const items = inspected.filter(item => item !== undefined)
      items.sort((a, b) => {
        if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1
        return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
      })
      const total = items.length
      const page = items.slice(rawOffset, rawOffset + pageLimit)
      const truncated = rawOffset + page.length < total
      return {
        root: realRoot,
        rootName: basename(realRoot) || realRoot,
        roots,
        path: toPosixRel(realRoot, dirPath),
        entries: page,
        offset: rawOffset,
        total,
        truncated,
      }
    }

    if (name === 'search') {
      return await searcher.search({
        realRoot,
        query: typeof body.query === 'string' ? body.query : '',
        includeHidden: body.includeHidden === true,
        respectGitignore: body.respectGitignore !== false,
        searchId: typeof body.searchId === 'string' ? body.searchId : '',
        batchMs: body.batchMs,
        maxDepth: body.maxDepth,
        signal,
      })
    }

    if (name === 'watch') {
      return await watchWorkspace(realRoot, body)
    }

    if (name === 'open') {
      if (body.action !== undefined && body.action !== 'open' && body.action !== 'reveal') {
        throw invalid(`Unsupported workspace open action: ${String(body.action)}`)
      }
      const action = body.action === 'open' ? 'open' : 'reveal'
      const target = await resolveSafeTarget(realRoot, body.path ?? '', allowedRoots)
      const targetRoot = withinRoot(target, realRoot)
        ? realRoot
        : (allowedRoots.find(r => withinRoot(target, r)) ?? realRoot)
      const info = await stat(target)
      const isDirectory = info.isDirectory()
      if (!isDirectory && !info.isFile()) throw invalid('Path is neither a file nor a folder')
      if (typeof rt.openWorkspacePath === 'function') {
        await rt.openWorkspacePath({ target, root: targetRoot, action, isDirectory })
      } else {
        await openOsPath(target, action, isDirectory)
      }
      return { ok: true, action, path: toPosixRel(targetRoot, target) }
    }

    if (name === 'read') {
      if (typeof body.path !== 'string' || body.path === '') throw invalid('A file path is required')
      const target = await resolveSafeTarget(realRoot, body.path, allowedRoots)
      const targetRoot = withinRoot(target, realRoot)
        ? realRoot
        : (allowedRoots.find(r => withinRoot(target, r)) ?? realRoot)
      const info = await stat(target)
      const fileName = basename(target) || basename(targetRoot) || targetRoot
      const relPath = toPosixRel(targetRoot, target)
      const withRoot = payload => ({ ...payload, root: targetRoot })
      if (info.isDirectory()) return withRoot({ kind: 'dir', name: fileName, path: relPath })
      if (!info.isFile()) throw invalid('Path is not a file')
      const ext = extname(fileName).toLowerCase()

      if (ext === '.pdf') {
        if (info.size > MAX_BINARY_BYTES) {
          return withRoot({ kind: 'too-large', name: fileName, path: relPath, size: info.size, maxBytes: MAX_BINARY_BYTES })
        }
        const { bytes, truncated } = await readBoundedBytes(target, MAX_BINARY_BYTES)
        if (truncated) return withRoot({ kind: 'too-large', name: fileName, path: relPath, size: info.size, maxBytes: MAX_BINARY_BYTES })
        return withRoot({ kind: 'pdf', name: fileName, path: relPath, size: bytes.length, mime: 'application/pdf', base64: bytes.toString('base64') })
      }

      if (IMAGE_MIMES.has(ext) && ext !== '.svg') {
        if (info.size > MAX_BINARY_BYTES) {
          return withRoot({ kind: 'too-large', name: fileName, path: relPath, size: info.size, maxBytes: MAX_BINARY_BYTES })
        }
        const { bytes, truncated } = await readBoundedBytes(target, MAX_BINARY_BYTES)
        if (truncated) return withRoot({ kind: 'too-large', name: fileName, path: relPath, size: info.size, maxBytes: MAX_BINARY_BYTES })
        return withRoot({ kind: 'image', name: fileName, path: relPath, size: bytes.length, mime: IMAGE_MIMES.get(ext), base64: bytes.toString('base64') })
      }

      if (VIDEO_MIMES.has(ext) || AUDIO_MIMES.has(ext)) {
        const isVideo = VIDEO_MIMES.has(ext)
        const mime = isVideo ? VIDEO_MIMES.get(ext) : AUDIO_MIMES.get(ext)
        const kind = isVideo ? 'video' : 'audio'
        const mtimeMs = Math.round(info.mtimeMs)
        const token = mintMediaToken({ target, root: targetRoot, sessionId, botId: botIdHint, mime, kind, name: fileName, size: info.size, mtimeMs })
        return withRoot({
          kind,
          name: fileName,
          path: relPath,
          size: info.size,
          mtimeMs,
          mime,
          ext,
          mediaUrl: `api/bot/workspace-media?token=${encodeURIComponent(token)}`,
        })
      }

      if (OFFICE_EXTS.has(ext)) {
        if (info.size > MAX_OFFICE_INPUT_BYTES) {
          return withRoot({ kind: 'too-large', name: fileName, path: relPath, size: info.size, maxBytes: MAX_OFFICE_INPUT_BYTES })
        }
        if (XLSX_EXTS.has(ext) && body.format !== 'pdf') {
          try {
            const { bytes, truncated } = await readBoundedBytes(target, MAX_OFFICE_INPUT_BYTES)
            if (!truncated) {
              const parsed = await parseXlsxBuffer(bytes)
              return withRoot({
                kind: 'spreadsheet',
                ext,
                name: fileName,
                path: relPath,
                size: info.size,
                ...parsed,
              })
            }
          } catch {
            // Fall through to LibreOffice PDF conversion for encrypted or non-standard workbooks.
          }
        }
        try {
          const convertFn = typeof rt.convertOfficeToPdf === 'function' ? rt.convertOfficeToPdf : convertOfficeToPdf
          const converted = await convertFn(target, ext, signal)
          if (converted.status === 'ok') {
            return withRoot({
              kind: 'pdf',
              convertedFrom: ext,
              name: fileName,
              path: relPath,
              size: info.size,
              mime: 'application/pdf',
              base64: converted.bytes.toString('base64'),
            })
          }
          if (converted.status === 'too-large') {
            return withRoot({ kind: 'too-large', convertedFrom: ext, name: fileName, path: relPath, size: converted.size, maxBytes: converted.maxBytes })
          }
          const reason = converted.reason ?? classifyOfficeError(converted.error)
          return withRoot({ kind: 'office-unavailable', ext, name: fileName, path: relPath, size: info.size, reason, ...(converted.error ? { error: converted.error } : {}) })
        } catch (error) {
          if (error?.code === 'bot/aborted') throw error
          const reason = classifyOfficeError(error)
          return withRoot({ kind: 'office-unavailable', ext, name: fileName, path: relPath, size: info.size, reason, error: error?.message ?? String(error) })
        }
      }

      const rawOffset = body.offset === undefined ? 0 : Number(body.offset)
      if (!Number.isSafeInteger(rawOffset) || rawOffset < 0) throw invalid('offset must be a non-negative integer')
      const rawLimit = body.byteLimit === undefined ? MAX_TEXT_BYTES : Number(body.byteLimit)
      if (!Number.isSafeInteger(rawLimit) || rawLimit < 1) throw invalid('byteLimit must be a positive integer')
      const byteLimit = Math.min(rawLimit, MAX_TEXT_BYTES)

      const { bytes: rawBytes, truncated: rawTruncated } = await readBoundedBytes(target, byteLimit, rawOffset)
      if (rawOffset === 0 && hasNullByte(rawBytes)) {
        return withRoot({ kind: 'binary', name: fileName, path: relPath, size: info.size, ext })
      }
      const bytes = rawTruncated ? trimIncompleteUtf8Tail(rawBytes) : rawBytes
      const nextOffset = rawOffset + bytes.length
      const hasMore = rawTruncated || nextOffset < info.size
      const truncated = hasMore
      const paging = { offset: rawOffset, nextOffset, totalBytes: info.size, hasMore }
      const text = bytes.toString('utf8')
      if (ext === '.svg') {
        const base64 = rawOffset === 0 && info.size <= MAX_BINARY_BYTES && !truncated ? bytes.toString('base64') : null
        return withRoot({ kind: 'svg', name: fileName, path: relPath, size: info.size, text, truncated, ...paging, base64, mime: 'image/svg+xml' })
      }
      if (MARKDOWN_EXTS.has(ext)) {
        return withRoot({ kind: 'markdown', name: fileName, path: relPath, size: info.size, text, truncated, ...paging })
      }
      if (HTML_EXTS.has(ext)) {
        return withRoot({ kind: 'html', name: fileName, path: relPath, size: info.size, text, truncated, ...paging })
      }
      if (TABLE_DELIMITERS.has(ext)) {
        return withRoot({ kind: 'table', name: fileName, path: relPath, size: info.size, delimiter: TABLE_DELIMITERS.get(ext), text, truncated, ...paging })
      }
      const language = CODE_LANGUAGES.get(ext) ?? (fileName.toLowerCase() === 'dockerfile' ? 'dockerfile' : fileName.toLowerCase() === 'makefile' ? 'makefile' : null)
      return withRoot({
        kind: language ? 'code' : 'text',
        language: language ?? 'text',
        name: fileName,
        path: relPath,
        size: info.size,
        text,
        truncated,
        ...paging,
      })
    }

    throw notFound(`Unknown endpoint workspace-${name}`)
  }

  // Main-process-only canonical path resolver for desktop "Open in app" and native drag-out.
  // Reuses `resolveWorkspaceRoots` (`sessionFolder` / `working_directory` moves / task & group dirs
  // / extra folders) + `resolveSafeTarget` + `isProtectedData` so the Host remains the single
  // source of truth. Never registered on `/api/bot` (`channel.js`), phone links, remote relays,
  // or HTTP API tokens.
  async function resolveWorkspaceTarget(body = {}) {
    if (disposed) throw refused('Host is shutting down')
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
    const botIdHint = typeof body.botId === 'string' ? body.botId.trim() : ''
    const rawPath = typeof body.path === 'string' ? body.path : ''
    const requestedRoot = typeof body.root === 'string' ? body.root.trim() : ''
    let realRoot
    let roots
    if (requestedRoot !== '') {
      ({ root: realRoot, roots } = await resolveSelectedRoot(sessionId, requestedRoot, rawPath, botIdHint))
    } else if (typeof body.expectedRoot === 'string' && body.expectedRoot.trim() !== '') {
      roots = await resolveWorkspaceRoots(sessionId, { allowMissingPrimary: true, botId: botIdHint })
      const expected = await rt.real(body.expectedRoot)
      const matched = roots.find(entry => sameRootPath(entry.path, expected))
      if (!matched) {
        throw Object.assign(new Error('Workspace folder changed'), { code: 'bot/stale' })
      }
      realRoot = matched.path
    } else {
      ({ root: realRoot, roots } = await resolveSelectedRoot(sessionId, '', rawPath, botIdHint))
    }
    if (typeof body.expectedRoot === 'string' && body.expectedRoot !== '') {
      const expected = await rt.real(body.expectedRoot)
      if (!sameRootPath(expected, realRoot)) {
        throw Object.assign(new Error('Workspace folder changed'), { code: 'bot/stale' })
      }
    }
    const allowedRoots = roots.map(entry => entry.path)
    const target = await resolveSafeTarget(realRoot, rawPath, allowedRoots)
    const info = await stat(target)
    const isDirectory = info.isDirectory()
    if (!isDirectory && !info.isFile()) throw invalid('Path is neither a file nor a folder')
    let dir
    if (typeof body.dirPath === 'string' && body.dirPath !== '') {
      const dirTarget = await resolveSafeTarget(realRoot, body.dirPath, allowedRoots)
      const dirInfo = await stat(dirTarget)
      if (!dirInfo.isDirectory()) throw invalid('Directory path is not a folder')
      dir = dirTarget
    } else {
      dir = isDirectory ? target : dirname(target)
    }
    return { root: realRoot, target, dir, isDirectory }
  }

  // Private Electron main <-> Host parent-child Node IPC channel (`DS_BOT_APP=1`).
  // Unreachable from renderer pages, `/api/bot`, phone links, remote relays, or API tokens.
  const hostIpc = rt.hostIpc ?? (process.env.DS_BOT_APP === '1' && typeof process.send === 'function' ? process : null)
  const onHostIpc = (message) => {
    if (message?.type !== 'ds-bot:workspace-resolve-target' || typeof message.id !== 'string' || message.id === '') return
    const reply = (payload) => {
      try { hostIpc?.send?.({ type: 'ds-bot:workspace-resolve-target-response', id: message.id, ...payload }) } catch { /* IPC closed */ }
    }
    void resolveWorkspaceTarget(message).then(
      result => reply({ result }),
      error => reply({ error: { message: error?.message ?? String(error), code: error?.code ?? 'bot/refused' } }),
    )
  }
  hostIpc?.on?.('message', onHostIpc)

  async function changesDetail(body = {}, signal) {
    const service = ctx.get?.('workspaceChanges')
    if (service === undefined) throw notFound('Change review is not available on this host')
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
    const seq = Number(body.seq)
    if (sessionId === '' || !Number.isInteger(seq)) throw invalid('Valid sessionId and seq are required')
    const summary = service.summary(sessionId, seq)
    if (summary === undefined) throw Object.assign(new Error('These changes are no longer available'), { code: 'bot/stale' })
    if (body.index === undefined) {
      return {
        sessionId,
        seq,
        turn: summary.turn,
        cwd: summary.cwd,
        total: summary.total,
        added: summary.added,
        deleted: summary.deleted,
        files: (summary.files ?? []).map((file, index) => ({
          index,
          path: file.path,
          display: file.display ?? file.path,
          added: file.added ?? 0,
          deleted: file.deleted ?? 0,
          ...(file.binary === true ? { binary: true } : {}),
          ...(file.oversized === true ? { oversized: true } : {}),
        })),
      }
    }
    const index = Number(body.index)
    if (!Number.isInteger(index) || index < 0) throw invalid('Valid file index is required')
    const diff = await service.diff(sessionId, seq, index, signal ?? AbortSignal.timeout(DIFF_TIMEOUT_MS))
    if (diff === undefined) throw Object.assign(new Error('This file diff is no longer available'), { code: 'bot/stale' })
    return diff
  }

  // Output positions count scrollback parts, not bytes: a client that holds part N asks
  // for N + 1, and trimming drops whole parts so the position never lands inside one.
  const appendScrollback = (term, chunk) => {
    if (!chunk) return
    let at = 0
    while (at < chunk.length) {
      let end = Math.min(at + TERMINAL_SCROLLBACK_PART_CHARS, chunk.length)
      const code = chunk.charCodeAt(end - 1)
      if (end < chunk.length && end > at + 1 && code >= 0xd800 && code <= 0xdbff) end -= 1
      const text = chunk.slice(at, end)
      term.endSeq += 1
      term.parts.push({ seq: term.endSeq, text })
      term.buffer += text
      at = end
    }
  }

  // Trim only between batches: output already collected for the next event keeps its
  // part metadata until that event has been emitted, so positions never rewrite a batch.
  const trimScrollback = (term) => {
    while (term.buffer.length > TERMINAL_SCROLLBACK_CHARS && term.parts.length > 1) {
      const first = term.parts.shift()
      term.buffer = term.buffer.slice(first.text.length)
    }
    term.startSeq = term.parts[0]?.seq ?? term.endSeq + 1
  }

  const readScrollback = (term, after = 0) => {
    if (!Number.isSafeInteger(after) || after < 0) throw invalid('after must be a non-negative whole number')
    const effectiveAfter = Math.max(after, term.clearedAt ?? 0)
    const truncated = effectiveAfter + 1 < term.startSeq
    const from = Math.max(effectiveAfter, term.startSeq - 1)
    const parts = term.parts.filter(part => part.seq > from).map(part => ({ seq: part.seq, text: part.text }))
    return {
      id: term.id,
      start: term.startSeq,
      end: term.endSeq,
      clearedAt: term.clearedAt ?? 0,
      truncated,
      parts,
      chunk: parts.map(part => part.text).join(''),
      exited: term.exited,
      exitCode: term.exitCode,
    }
  }

  const terminalListEntry = (term, positions) => {
    const base = {
      id: term.id,
      ...(term.sessionId ? { sessionId: term.sessionId } : {}),
      cwd: term.cwd,
      title: term.title,
      customTitle: term.customTitle === true,
      ...(term.shell ? { shell: term.shell } : {}),
      pty: term.pty,
      exited: term.exited,
      exitCode: term.exitCode,
      start: term.startSeq,
      end: term.endSeq,
      clearedAt: term.clearedAt ?? 0,
    }
    if (positions === undefined) return { ...base, snapshot: term.buffer }
    const after = Object.hasOwn(positions, term.id) ? positions[term.id] : undefined
    const { chunk, ...catchup } = readScrollback(term, after ?? 0)
    return { ...base, ...catchup, ...(term.sessionId ? { sessionId: term.sessionId } : {}), cwd: term.cwd, title: term.title, customTitle: term.customTitle === true, ...(term.shell ? { shell: term.shell } : {}), pty: term.pty }
  }

  async function openTerminal(body = {}, signal) {
    if (disposed) throw refused('Host is shutting down')
    if (signal?.aborted) throw Object.assign(new Error('Terminal launch cancelled'), { code: 'bot/aborted' })
    if (terminals.size + reservedSlots >= MAX_TERMINALS) {
      throw refused(`Too many open terminals (max ${MAX_TERMINALS})`)
    }
    reservedSlots += 1
    let releaseSpawn
    const spawnDone = new Promise((done) => { releaseSpawn = done })
    inFlightSpawns.add(spawnDone)
    try {
      const termSessionId = typeof body.sessionId === 'string' && body.sessionId.trim() !== '' ? body.sessionId.trim() : null
      const requestedRoot = typeof body.root === 'string' ? body.root.trim() : ''
      const { root: cwd } = await resolveSelectedRoot(body.sessionId, requestedRoot)
      if (disposed) throw refused('Host is shutting down')
      if (signal?.aborted) throw Object.assign(new Error('Terminal launch cancelled'), { code: 'bot/aborted' })
      const cols = clampDim(body.cols, 80, 20, 400)
      const rows = clampDim(body.rows, 24, 6, 120)
      let argv = defaultShell()
      let shellName
      if (typeof body.shell === 'string' && body.shell.trim() !== '') {
        const wanted = body.shell.trim()
        const detected = await detectAvailableShells(rt.shellDetectOptions)
        if (disposed) throw refused('Host is shutting down')
        if (signal?.aborted) throw Object.assign(new Error('Terminal launch cancelled'), { code: 'bot/aborted' })
        const matched = detected.shells.find(s => s.id === wanted || s.path === wanted)
        if (!matched) throw invalid(`Unknown or unavailable shell: ${wanted}`)
        argv = matched.argv
        shellName = matched.name
      }
      const id = `term-${randomUUID().slice(0, 8)}`
      const title = basename(cwd) || cwd

      const subprocess = ctx.get?.('subprocess')
      let record
      let pendingOut = ''
      let pendingStart = 0
      let flushTimer = null
      const clearBatch = () => {
        if (flushTimer !== null) {
          clearTimeout(flushTimer)
          flushTimer = null
        }
        pendingOut = ''
        pendingStart = 0
      }
      const flush = () => {
        flushTimer = null
        if (record?.closed || pendingOut === '') {
          pendingOut = ''
          return
        }
        const chunk = pendingOut
        const start = pendingStart
        const end = record.endSeq
        const parts = record.parts.filter(part => part.seq >= start && part.seq <= end).map(part => ({ seq: part.seq, text: part.text }))
        pendingOut = ''
        pendingStart = 0
        emitLocal('terminal', { id, chunk, start, end, parts })
        trimScrollback(record)
      }
      const enqueueChunk = (text) => {
        if (!text || !record || record.closed) return
        const before = record.endSeq
        appendScrollback(record, text)
        if (pendingOut === '') pendingStart = before + 1
        pendingOut += text
        if (flushTimer === null) {
          flushTimer = setTimeout(flush, TERMINAL_BATCH_MS)
          flushTimer.unref?.()
        }
      }
      const onExit = (code) => {
        if (!record || record.exited) return
        record.exited = true
        record.exitCode = typeof code === 'number' ? code : null
        if (record.closed) {
          clearBatch()
          return
        }
        if (flushTimer !== null) { clearTimeout(flushTimer); flush() }
        emitLocal('terminal-exit', { id, code: record.exitCode, end: record.endSeq })
      }

      if (typeof subprocess?.spawnTerminal === 'function') {
        const handle = await subprocess.spawnTerminal({
          argv,
          cwd,
          env: ptyEnvOverrides(),
          rows,
          cols,
          terminalType: 'xterm-256color',
          graceMs: TERMINAL_GRACE_MS,
          signal,
        })
        if (disposed || signal?.aborted) {
          await handle.terminate().catch(() => {})
          throw disposed ? refused('Host is shutting down') : Object.assign(new Error('Terminal launch cancelled'), { code: 'bot/aborted' })
        }
        const decoder = new StringDecoder('utf8')
        record = {
          id,
          sessionId: termSessionId,
          cwd,
          title,
          customTitle: false,
          shell: shellName,
          pty: true,
          exited: false,
          closed: false,
          exitCode: null,
          buffer: '',
          parts: [],
          startSeq: 1,
          endSeq: 0,
          clearedAt: 0,
          clearScrollback: () => {
            clearBatch()
            record.buffer = ''
            record.parts = []
            record.startSeq = record.endSeq + 1
            record.clearedAt = record.endSeq
          },
          write: data => handle.write(data),
          resize: (c, r) => handle.resize(c, r),
          terminate: async () => {
            record.closed = true
            clearBatch()
            await handle.terminate().catch(() => {})
          },
        }
        terminals.set(id, record)
        handle.output.on('data', (chunk) => {
          enqueueChunk(typeof chunk === 'string' ? chunk : decoder.write(Buffer.from(chunk)))
        })
        handle.output.on('end', () => {
          const tail = decoder.end()
          if (tail) enqueueChunk(tail)
        })
        handle.output.on('error', () => {
          onExit(null)
        })
        void handle.done.then(outcome => onExit(outcome?.exitCode ?? null), () => onExit(null))
      } else {
        const useProcessGroup = process.platform !== 'win32'
        const child = spawn(argv[0], argv.slice(1), {
          cwd,
          env: fallbackTerminalEnv(),
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: useProcessGroup,
        })
        const outDecoder = new StringDecoder('utf8')
        const errDecoder = new StringDecoder('utf8')
        let resolveClose
        const closedPromise = new Promise((done) => { resolveClose = done })
        const signalGroup = (sig) => {
          if (useProcessGroup && Number.isInteger(child.pid) && child.pid > 0) {
            try { process.kill(-child.pid, sig); return true } catch { /* fall back to direct child */ }
          }
          try { child.kill(sig); return true } catch { return false }
        }
        record = {
          id,
          sessionId: termSessionId,
          cwd,
          title,
          customTitle: false,
          shell: shellName,
          pty: false,
          exited: false,
          closed: false,
          exitCode: null,
          buffer: '',
          parts: [],
          startSeq: 1,
          endSeq: 0,
          clearedAt: 0,
          clearScrollback: () => {
            clearBatch()
            record.buffer = ''
            record.parts = []
            record.startSeq = record.endSeq + 1
            record.clearedAt = record.endSeq
          },
          write: async (data) => {
            if (record.exited || record.closed) return
            // Non-PTY fallback has no foreground job group, so Ctrl+C cannot interrupt a
            // command without killing the shell itself (UI disables Ctrl+C for non-PTY).
            if (data === '\x03') return
            if (data === '\x04') {
              try { child.stdin?.end() } catch { /* already closed */ }
              return
            }
            if (child.stdin?.destroyed || !child.stdin?.writable) return
            try { child.stdin.write(data) } catch { /* pipe closed */ }
          },
          resize: async () => {},
          terminate: async () => {
            record.closed = true
            clearBatch()
            if (record.exited) return
            signalGroup('SIGTERM')
            let killTimer
            await Promise.race([
              closedPromise,
              new Promise((done) => {
                killTimer = setTimeout(() => {
                  if (!record.exited) signalGroup('SIGKILL')
                  done()
                }, TERMINAL_GRACE_MS)
                killTimer.unref?.()
              }),
            ])
            if (killTimer) clearTimeout(killTimer)
          },
        }
        terminals.set(id, record)
        child.stdin?.on('error', () => { /* suppress EPIPE when child exits mid-write */ })
        child.stdout?.on('data', chunk => enqueueChunk(outDecoder.write(Buffer.from(chunk))))
        child.stderr?.on('data', chunk => enqueueChunk(errDecoder.write(Buffer.from(chunk))))
        child.on('close', (code) => {
          const outTail = outDecoder.end()
          const errTail = errDecoder.end()
          if (outTail) enqueueChunk(outTail)
          if (errTail) enqueueChunk(errTail)
          resolveClose()
          onExit(code)
        })
        child.on('error', (error) => {
          enqueueChunk(`\r\n[terminal error: ${error?.message ?? String(error)}]\r\n`)
          resolveClose()
          onExit(1)
        })
      }

      return { id, ...(termSessionId ? { sessionId: termSessionId } : {}), cwd, title, customTitle: false, ...(shellName ? { shell: shellName } : {}), cols, rows, pty: record.pty }
    } finally {
      reservedSlots = Math.max(0, reservedSlots - 1)
      inFlightSpawns.delete(spawnDone)
      releaseSpawn()
    }
  }

  async function terminalEndpoint(name, body = {}, signal) {
    if (name === 'shells') {
      return detectAvailableShells(rt.shellDetectOptions)
    }
    if (name === 'list') {
      const positions = body.positions !== null && typeof body.positions === 'object' && !Array.isArray(body.positions) ? body.positions : undefined
      if (positions !== undefined) {
        for (const value of Object.values(positions)) {
          if (!Number.isSafeInteger(value) || value < 0) throw invalid('Terminal positions must be non-negative whole numbers')
        }
      }
      const filterSessionId = typeof body.sessionId === 'string' && body.sessionId.trim() !== '' ? body.sessionId.trim() : null
      return [...terminals.values()]
        .filter(term => filterSessionId === null || !term.sessionId || term.sessionId === filterSessionId)
        .map(term => terminalListEntry(term, positions))
    }
    if (name === 'open') return openTerminal(body, signal)
    const id = typeof body.id === 'string' ? body.id : ''
    const term = terminals.get(id)
    if (term === undefined) throw notFound('Unknown terminal')
    if (name === 'read') {
      return readScrollback(term, body.after ?? 0)
    }
    if (name === 'clear') {
      term.clearScrollback()
      return { ok: true, id: term.id, start: term.startSeq, end: term.endSeq, clearedAt: term.clearedAt }
    }
    if (name === 'rename') {
      if (typeof body.title !== 'string') throw invalid('Terminal title must be a string')
      // eslint-disable-next-line no-control-regex
      const clean = body.title.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, TERMINAL_TITLE_MAX_CHARS)
      if (clean === '') throw invalid('Terminal title cannot be empty')
      term.title = clean
      term.customTitle = true
      return { ok: true, id: term.id, title: term.title, customTitle: true }
    }
    if (name === 'input') {
      if (typeof body.data !== 'string') throw invalid('Input data must be a string')
      if (body.data.length > 64 * 1024) throw invalid('Input chunk is too large')
      await term.write(body.data)
      return true
    }
    if (name === 'resize') {
      await term.resize(clampDim(body.cols, 80, 20, 400), clampDim(body.rows, 24, 6, 120))
      return true
    }
    if (name === 'close') {
      terminals.delete(id)
      await term.terminate()
      return true
    }
    throw notFound(`Unknown endpoint terminal-${name}`)
  }

  async function terminalDispose() {
    disposed = true
    mediaTokens.clear()
    searcher.dispose()
    hostIpc?.off?.('message', onHostIpc)
    offLocalClients?.()
    await closeAllWatches()
    const pending = [...inFlightSpawns]
    const active = [...terminals.values()]
    terminals.clear()
    await Promise.all([
      ...active.map(term => term.terminate().catch(() => {})),
      ...pending.map(p => p.catch(() => {})),
    ])
    // Terminate anything that raced into `terminals` just before `disposed` took effect.
    const stragglers = [...terminals.values()]
    terminals.clear()
    if (stragglers.length > 0) {
      await Promise.all(stragglers.map(term => term.terminate().catch(() => {})))
    }
  }

  rt.workspaceEndpoint = workspaceEndpoint
  rt.workspaceMediaRequest = handleWorkspaceMedia
  rt.resolveWorkspaceTarget = resolveWorkspaceTarget
  rt.terminalEndpoint = terminalEndpoint
  rt.terminalDispose = terminalDispose
  rt.resolveWorkspaceRoot = resolveWorkspaceRoot
  rt.resolveWorkspaceRoots = resolveWorkspaceRoots
  rt.isProtectedData = isProtectedData
}
