// Workspace right-panel backend for the desktop app: read-only workspace file tree,
// multi-format file preview (Markdown, code, text, CSV/TSV tables, images, audio/video,
// PDF, HTML, and Office via libreoffice-kit), turn change diffs (`workspace-changes` via
// `ctx.workspaceChanges`), and interactive local terminals (`ctx.subprocess.spawnTerminal`
// with process-group stdio fallback).
// Computer-local only: phone and remote links refuse `workspace-*` and `terminal-*`
// (phone.js, remote.js), and terminal output rides local SSE only (`publishLocalFeed`).
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants as fsConstants, watch as fsWatch } from 'node:fs'
import { access, lstat, mkdtemp, open, readdir, readFile, readlink, realpath, rm, stat, statfs, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, posix as posixPath, relative, resolve, sep, win32 as win32Path } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { expandHome, within } from './folders.js'
import { createWorkspaceSearcher } from './workspace-search.js'
import { isInjectedGitConfigEnvKey } from './git-config-env.js'
import {
  MAX_TAR_DECOMPRESSED_BYTES,
  buildArchiveListing,
  buildHexPreview,
  decodeTextBytes,
  gunzipBounded,
  normalizeArchivePath,
  readTarDirectory,
  readZipDirectory,
  readZipEntryBuffer,
  sniffFileSignature,
} from './preview-archive.js'
import {
  parseDocxBuffer,
  parseEmailBuffer,
  parseEpubBuffer,
  parseNotebookBuffer,
  parseOdpBuffer,
  parseOdsBuffer,
  parseOdtBuffer,
  parsePptxBuffer,
  parseRtfBuffer,
  parseSqliteFile,
} from './preview-formats.js'
import { parseXlsxBuffer } from './xlsx-preview.js'

const MAX_LIST_ENTRIES = 500
const PARALLEL_LIST_INSPECTS = 8
const MAX_TEXT_BYTES = 512 * 1024
const MAX_BINARY_BYTES = 16 * 1024 * 1024
const MAX_STREAM_PREVIEW_BYTES = 128 * 1024 * 1024
const MAX_FONT_INLINE_BYTES = 4 * 1024 * 1024
const MAX_NOTEBOOK_INPUT_BYTES = 16 * 1024 * 1024
const MAX_EMAIL_INPUT_BYTES = 16 * 1024 * 1024
const MAX_ARCHIVE_INPUT_BYTES = 32 * 1024 * 1024
const MAX_SQLITE_INPUT_BYTES = 32 * 1024 * 1024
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
const ODS_EXTS = new Set(['.ods'])
const NATIVE_DOC_EXTS = new Set(['.docx', '.odt', '.rtf'])
const NATIVE_PRES_EXTS = new Set(['.pptx', '.odp'])
const EPUB_EXTS = new Set(['.epub'])
const NOTEBOOK_EXTS = new Set(['.ipynb'])
const EMAIL_EXTS = new Set(['.eml'])
const SQLITE_EXTS = new Set(['.sqlite', '.sqlite3', '.db'])
const ARCHIVE_ZIP_EXTS = new Set(['.zip', '.jar', '.war', '.ear', '.whl', '.vsix', '.apk', '.ipa', '.nupkg', '.xpi', '.crx'])
const ARCHIVE_TAR_EXTS = new Set(['.tar', '.tgz'])
const SENSITIVE_ENV_RE = /KEY|PASSWORD|SECRET|TOKEN/i
const STRIPPED_ENV_RE = /^(DS_BOT_|DSBOT_|DSH_|ELECTRON_RUN_AS_NODE$|ACP_BACKEND$|DEEPSEEK_|ANTIGRAVITY_|AGY_)/i

const IMAGE_MIMES = new Map([
  ['.png', 'image/png'],
  ['.apng', 'image/apng'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.jfif', 'image/jpeg'],
  ['.pjpeg', 'image/jpeg'],
  ['.pjp', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.avif', 'image/avif'],
  ['.gif', 'image/gif'],
  ['.bmp', 'image/bmp'],
  ['.ico', 'image/x-icon'],
  ['.cur', 'image/x-icon'],
  ['.svg', 'image/svg+xml'],
])

const VIDEO_MIMES = new Map([
  ['.mp4', 'video/mp4'],
  ['.m4v', 'video/mp4'],
  ['.mp4v', 'video/mp4'],
  ['.webm', 'video/webm'],
  ['.mov', 'video/quicktime'],
  ['.ogv', 'video/ogg'],
  ['.mkv', 'video/x-matroska'],
  ['.3gp', 'video/3gpp'],
])

const AUDIO_MIMES = new Map([
  ['.mp3', 'audio/mpeg'],
  ['.wav', 'audio/wav'],
  ['.m4a', 'audio/mp4'],
  ['.mp4a', 'audio/mp4'],
  ['.aac', 'audio/aac'],
  ['.ogg', 'audio/ogg'],
  ['.oga', 'audio/ogg'],
  ['.opus', 'audio/opus'],
  ['.flac', 'audio/flac'],
  ['.weba', 'audio/webm'],
  ['.mka', 'audio/x-matroska'],
  ['.aif', 'audio/aiff'],
  ['.aiff', 'audio/aiff'],
  ['.caf', 'audio/x-caf'],
])

const FONT_MIMES = new Map([
  ['.ttf', 'font/ttf'],
  ['.otf', 'font/otf'],
  ['.woff', 'font/woff'],
  ['.woff2', 'font/woff2'],
])

const OFFICE_EXTS = new Set(['.docx', '.doc', '.xlsx', '.xls', '.pptx', '.ppt', '.odt', '.ods', '.odp', '.rtf'])
const MARKDOWN_EXTS = new Set(['.md', '.mdx', '.markdown'])
const HTML_EXTS = new Set(['.html', '.htm'])
const TABLE_DELIMITERS = new Map([['.csv', ','], ['.tsv', '\t']])

const CODE_LANGUAGES = new Map([
  ['.js', 'javascript'], ['.mjs', 'javascript'], ['.cjs', 'javascript'], ['.jsx', 'jsx'],
  ['.ts', 'typescript'], ['.mts', 'typescript'], ['.cts', 'typescript'], ['.tsx', 'tsx'],
  ['.json', 'json'], ['.jsonc', 'json'], ['.json5', 'json'], ['.jsonl', 'json'], ['.ndjson', 'json'],
  ['.geojson', 'json'], ['.topojson', 'json'], ['.har', 'json'], ['.webmanifest', 'json'], ['.arb', 'json'],
  ['.css', 'css'], ['.scss', 'scss'], ['.sass', 'scss'], ['.less', 'less'],
  ['.yml', 'yaml'], ['.yaml', 'yaml'], ['.toml', 'toml'],
  ['.xml', 'xml'], ['.svg', 'xml'], ['.xhtml', 'xml'], ['.vue', 'xml'], ['.svelte', 'xml'], ['.astro', 'xml'],
  ['.plist', 'xml'], ['.xaml', 'xml'], ['.csproj', 'xml'], ['.vbproj', 'xml'], ['.fsproj', 'xml'],
  ['.props', 'xml'], ['.targets', 'xml'], ['.rss', 'xml'], ['.atom', 'xml'], ['.xsd', 'xml'],
  ['.xsl', 'xml'], ['.xslt', 'xml'], ['.wsdl', 'xml'], ['.kml', 'xml'], ['.gpx', 'xml'], ['.pom', 'xml'],
  ['.py', 'python'], ['.pyi', 'python'], ['.pyw', 'python'],
  ['.rb', 'ruby'], ['.rake', 'ruby'], ['.gemspec', 'ruby'],
  ['.go', 'go'], ['.rs', 'rust'], ['.java', 'java'],
  ['.kt', 'kotlin'], ['.kts', 'kotlin'], ['.swift', 'swift'], ['.dart', 'dart'],
  ['.c', 'c'], ['.h', 'c'], ['.cpp', 'cpp'], ['.cc', 'cpp'], ['.cxx', 'cpp'], ['.hpp', 'cpp'], ['.hxx', 'cpp'], ['.hh', 'cpp'],
  ['.m', 'objectivec'], ['.mm', 'objectivec'],
  ['.cs', 'csharp'], ['.php', 'php'], ['.phtml', 'php'],
  ['.sh', 'bash'], ['.zsh', 'bash'], ['.bash', 'bash'], ['.fish', 'bash'], ['.ksh', 'bash'], ['.csh', 'bash'], ['.bat', 'bash'], ['.cmd', 'bash'],
  ['.ps1', 'powershell'], ['.psm1', 'powershell'], ['.psd1', 'powershell'],
  ['.sql', 'sql'], ['.ddl', 'sql'], ['.dml', 'sql'],
  ['.graphql', 'graphql'], ['.gql', 'graphql'],
  ['.lua', 'lua'], ['.r', 'r'], ['.rmd', 'r'], ['.pl', 'perl'], ['.pm', 'perl'],
  ['.scala', 'scala'], ['.sc', 'scala'], ['.sbt', 'scala'],
  ['.ex', 'elixir'], ['.exs', 'elixir'], ['.erl', 'erlang'], ['.hrl', 'erlang'],
  ['.hs', 'haskell'], ['.lhs', 'haskell'],
  ['.clj', 'clojure'], ['.cljs', 'clojure'], ['.cljc', 'clojure'], ['.edn', 'clojure'],
  ['.groovy', 'groovy'], ['.gradle', 'groovy'],
  ['.nix', 'nix'], ['.proto', 'protobuf'],
  ['.tex', 'latex'], ['.sty', 'latex'], ['.cls', 'latex'], ['.bib', 'latex'],
  ['.diff', 'diff'], ['.patch', 'diff'],
  ['.http', 'http'], ['.rest', 'http'],
  ['.nginx', 'nginx'], ['.mk', 'makefile'], ['.mak', 'makefile'],
  ['.dockerfile', 'dockerfile'], ['.env', 'dotenv'],
  ['.ini', 'ini'], ['.conf', 'ini'], ['.cfg', 'ini'], ['.properties', 'ini'], ['.editorconfig', 'ini'], ['.reg', 'ini'], ['.inf', 'ini'],
  ['.tf', 'ini'], ['.tfvars', 'ini'], ['.hcl', 'ini'],
])

const EXACT_FILENAME_LANGUAGES = new Map([
  ['dockerfile', 'dockerfile'],
  ['containerfile', 'dockerfile'],
  ['makefile', 'makefile'],
  ['gnumakefile', 'makefile'],
  ['justfile', 'makefile'],
  ['rakefile', 'ruby'],
  ['gemfile', 'ruby'],
  ['podfile', 'ruby'],
  ['fastfile', 'ruby'],
  ['brewfile', 'ruby'],
  ['vagrantfile', 'ruby'],
  ['jenkinsfile', 'groovy'],
  ['nginx.conf', 'nginx'],
  ['cargo.lock', 'toml'],
  ['uv.lock', 'toml'],
  ['poetry.lock', 'toml'],
  ['yarn.lock', 'yaml'],
  ['pnpm-lock.yaml', 'yaml'],
  ['go.mod', 'go'],
  ['go.sum', 'plaintext'],
  ['cmakelists.txt', 'makefile'],
  ['procfile', 'yaml'],
  ['.gitignore', 'bash'],
  ['.gitattributes', 'ini'],
  ['.gitmodules', 'ini'],
  ['.dockerignore', 'bash'],
  ['.npmignore', 'bash'],
  ['.editorconfig', 'ini'],
  ['.eslintrc', 'json'],
  ['.prettierrc', 'json'],
  ['.babelrc', 'json'],
  ['.bashrc', 'bash'],
  ['.zshrc', 'bash'],
  ['.profile', 'bash'],
  ['.bash_profile', 'bash'],
])

function resolveCodeLanguage(fileName, ext) {
  const byExt = CODE_LANGUAGES.get(ext)
  if (byExt) return byExt
  const lower = String(fileName ?? '').toLowerCase()
  const exact = EXACT_FILENAME_LANGUAGES.get(lower)
  if (exact) return exact
  if (lower.startsWith('.env.') || lower === '.env') return 'dotenv'
  if (lower.startsWith('dockerfile.') || lower.startsWith('containerfile.')) return 'dockerfile'
  if (lower.startsWith('makefile.')) return 'makefile'
  return null
}

function isTarGzFile(fileName) {
  const lower = String(fileName ?? '').toLowerCase()
  return lower.endsWith('.tar.gz') || lower.endsWith('.tgz')
}

function classifyExtractedBuffer(rawBytes, memberName, memberPath, { maxTextBytes = MAX_TEXT_BYTES, streamTruncated = false, extra = {} } = {}) {
  const ext = extname(memberName).toLowerCase()
  if (ext === '.pdf') {
    if (streamTruncated || rawBytes.length > MAX_BINARY_BYTES) {
      return { kind: 'too-large', name: memberName, path: memberPath, size: rawBytes.length, maxBytes: MAX_BINARY_BYTES, ...extra }
    }
    return { kind: 'pdf', name: memberName, path: memberPath, size: rawBytes.length, mime: 'application/pdf', base64: rawBytes.toString('base64'), ...extra }
  }
  if (IMAGE_MIMES.has(ext) && ext !== '.svg') {
    if (streamTruncated || rawBytes.length > MAX_BINARY_BYTES) {
      return { kind: 'too-large', name: memberName, path: memberPath, size: rawBytes.length, maxBytes: MAX_BINARY_BYTES, ...extra }
    }
    return { kind: 'image', name: memberName, path: memberPath, size: rawBytes.length, mime: IMAGE_MIMES.get(ext), base64: rawBytes.toString('base64'), ...extra }
  }
  if (FONT_MIMES.has(ext)) {
    if (streamTruncated || rawBytes.length > MAX_FONT_INLINE_BYTES) {
      return { kind: 'too-large', name: memberName, path: memberPath, size: rawBytes.length, maxBytes: MAX_FONT_INLINE_BYTES, ...extra }
    }
    return { kind: 'font', name: memberName, path: memberPath, ext, size: rawBytes.length, mime: FONT_MIMES.get(ext), base64: rawBytes.toString('base64'), ...extra }
  }
  if (NOTEBOOK_EXTS.has(ext) && !streamTruncated && rawBytes.length <= MAX_NOTEBOOK_INPUT_BYTES) {
    try {
      const nb = parseNotebookBuffer(rawBytes)
      const sourceText = rawBytes.length <= maxTextBytes ? rawBytes.toString('utf8') : undefined
      return { ...nb, name: memberName, path: memberPath, ext, size: rawBytes.length, ...(sourceText !== undefined ? { text: sourceText } : {}), ...extra }
    } catch { /* fall through to text */ }
  }
  const truncated = streamTruncated || rawBytes.length > maxTextBytes
  const slice = rawBytes.length > maxTextBytes ? rawBytes.subarray(0, maxTextBytes) : rawBytes
  const decoded = decodeTextBytes(slice, { offset: 0, truncated })
  if (decoded.isBinary) {
    const sig = sniffFileSignature(rawBytes)
    if (sig?.kind === 'image') {
      if (streamTruncated || rawBytes.length > MAX_BINARY_BYTES) {
        return { kind: 'too-large', name: memberName, path: memberPath, size: rawBytes.length, maxBytes: MAX_BINARY_BYTES, ...extra }
      }
      return { kind: 'image', name: memberName, path: memberPath, size: rawBytes.length, mime: sig.mime, base64: rawBytes.toString('base64'), ...extra }
    }
    if (sig?.kind === 'pdf') {
      if (streamTruncated || rawBytes.length > MAX_BINARY_BYTES) {
        return { kind: 'too-large', name: memberName, path: memberPath, size: rawBytes.length, maxBytes: MAX_BINARY_BYTES, ...extra }
      }
      return { kind: 'pdf', name: memberName, path: memberPath, size: rawBytes.length, mime: 'application/pdf', base64: rawBytes.toString('base64'), ...extra }
    }
    const hexPreview = buildHexPreview(rawBytes)
    return {
      kind: 'binary',
      name: memberName,
      path: memberPath,
      size: rawBytes.length,
      ext,
      ...(sig?.label ? { detectedType: sig.label } : {}),
      ...(hexPreview.rows.length > 0 ? { hexPreview } : {}),
      ...extra,
    }
  }
  const encodingMeta = decoded.encoding && decoded.encoding !== 'utf-8' ? { encoding: decoded.encoding } : {}
  const paging = { offset: 0, nextOffset: decoded.usedBytes, totalBytes: rawBytes.length, hasMore: false }
  if (ext === '.svg') {
    const base64 = !truncated && rawBytes.length <= MAX_BINARY_BYTES ? rawBytes.toString('base64') : null
    return { kind: 'svg', name: memberName, path: memberPath, size: rawBytes.length, text: decoded.text, truncated, ...paging, ...encodingMeta, base64, mime: 'image/svg+xml', ...extra }
  }
  if (MARKDOWN_EXTS.has(ext)) {
    return { kind: 'markdown', name: memberName, path: memberPath, size: rawBytes.length, text: decoded.text, truncated, ...paging, ...encodingMeta, ...extra }
  }
  if (HTML_EXTS.has(ext)) {
    return { kind: 'html', name: memberName, path: memberPath, size: rawBytes.length, text: decoded.text, truncated, ...paging, ...encodingMeta, ...extra }
  }
  if (TABLE_DELIMITERS.has(ext)) {
    return { kind: 'table', name: memberName, path: memberPath, size: rawBytes.length, delimiter: TABLE_DELIMITERS.get(ext), text: decoded.text, truncated, ...paging, ...encodingMeta, ...extra }
  }
  const language = resolveCodeLanguage(memberName, ext)
  return {
    kind: language ? 'code' : 'text',
    language: language ?? 'text',
    name: memberName,
    path: memberPath,
    ext,
    size: rawBytes.length,
    text: decoded.text,
    truncated,
    ...paging,
    ...encodingMeta,
    ...extra,
  }
}

function tryNativeOfficePreviewFromBytes(bytes, ext, fileName, relPath, size) {
  if (!bytes || (!NATIVE_DOC_EXTS.has(ext) && !NATIVE_PRES_EXTS.has(ext))) return null
  try {
    if (ext === '.docx') {
      return { ...parseDocxBuffer(bytes), previewMode: 'native', ext, name: fileName, path: relPath, size }
    }
    if (ext === '.odt') {
      return { ...parseOdtBuffer(bytes), previewMode: 'native', ext, name: fileName, path: relPath, size }
    }
    if (ext === '.rtf') {
      const parsed = parseRtfBuffer(bytes)
      const sourceText = bytes.length <= MAX_TEXT_BYTES ? bytes.toString('utf8') : undefined
      return { ...parsed, previewMode: 'native', ext, name: fileName, path: relPath, size, ...(sourceText !== undefined ? { text: sourceText } : {}) }
    }
    if (ext === '.pptx') {
      return { ...parsePptxBuffer(bytes), previewMode: 'native', ext, name: fileName, path: relPath, size }
    }
    if (ext === '.odp') {
      return { ...parseOdpBuffer(bytes), previewMode: 'native', ext, name: fileName, path: relPath, size }
    }
  } catch {
    return null
  }
  return null
}

const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })
const notFound = message => Object.assign(new Error(message), { code: 'bot/not-found' })
const refused = message => Object.assign(new Error(message), { code: 'bot/refused' })

const withinRoot = (inner, outer) => (process.platform === 'win32'
  ? within(inner.toLowerCase(), outer.toLowerCase())
  : within(inner, outer))

export const isWindowsDeviceNamespace = (value, platform = process.platform) => typeof value === 'string' && (
  /^[\\/]{2,}[?.](?:[\\/]|$)/.test(value)
  || /^\\\?\?(?:[\\/]|$)/.test(value)
  || (platform === 'win32' && /^[\\/]\?\?(?:[\\/]|$)/.test(value))
)
export const isUncPath = (value, platform = process.platform) => platform === 'win32'
  && typeof value === 'string'
  && /^[\\/]{2}/.test(value)
export const isPseudoFilesystemPath = (value, platform = process.platform) => {
  if (typeof value !== 'string' || value === '' || platform === 'win32') return false
  const norm = posixPath.normalize(value.replace(/\\/g, '/'))
  const roots = platform === 'linux' ? ['/proc', '/sys', '/dev'] : ['/dev', '/proc']
  return roots.some(root => norm === root || norm.startsWith(`${root}/`))
}
export const LINUX_PSEUDO_FS_MAGICS = Object.freeze(new Set([
  0x9fa0, // PROC_SUPER_MAGIC
  0x62656572, // SYSFS_MAGIC
  0x1cd1, // DEVPTS_SUPER_MAGIC
  0x64626720, // DEBUGFS_MAGIC
  0x74726163, // TRACEFS_MAGIC
  0x73636673, // SECURITYFS_MAGIC
  0x27e0eb, // CGROUP_SUPER_MAGIC
  0x63677270, // CGROUP2_SUPER_MAGIC
  0x65735543, // FUSECTL_SUPER_MAGIC
  0xde5e81e4, // EFIVARFS_MAGIC
]))
const expandReadPath = (raw, hasExplicitRoot) => (!hasExplicitRoot && /^~[\\/]/.test(raw) ? expandHome(raw) : raw)

const withinWin32 = (inner, outer) => {
  const rel = win32Path.relative(outer.toLowerCase(), inner.toLowerCase())
  return rel === '' || (!rel.startsWith('..') && !win32Path.isAbsolute(rel))
}

const DARWIN_F_GETPATH = 50
const DARWIN_PATH_MAX = 1024
const WIN32_FILE_TYPE_DISK = 1
const WIN32_FINAL_PATH_MAX = 32768
const WIN32_FILE_ATTRIBUTE_DIRECTORY = 0x0010
const WIN32_FILE_ATTRIBUTE_REPARSE_POINT = 0x0400
const WIN32_OBJ_CASE_INSENSITIVE = 0x00000040
const WIN32_OBJ_DONT_REPARSE = 0x00001000
const WIN32_FILE_SHARE_ALL = 0x00000007
const WIN32_OPEN_EXISTING = 3
const WIN32_FILE_FLAG_BACKUP_SEMANTICS = 0x02000000
const WIN32_DIR_ACCESS = 0x001000A0 // FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE
const WIN32_FILE_ACCESS = 0x00100081 // FILE_READ_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE
const WIN32_DIR_OPEN_OPTIONS = 0x00200021 // FILE_OPEN_REPARSE_POINT | FILE_SYNCHRONOUS_IO_NONALERT | FILE_DIRECTORY_FILE
const WIN32_FILE_OPEN_OPTIONS = 0x00200060 // FILE_OPEN_REPARSE_POINT | FILE_SYNCHRONOUS_IO_NONALERT | FILE_NON_DIRECTORY_FILE
const WIN32_ANY_OPEN_OPTIONS = 0x00200020 // FILE_OPEN_REPARSE_POINT | FILE_SYNCHRONOUS_IO_NONALERT
const WIN32_STATUS_REPARSE_POINT_ENCOUNTERED = 0xC000050B
const WIN32_STATUS_OBJECT_NAME_NOT_FOUND = 0xC0000034
const WIN32_STATUS_OBJECT_PATH_NOT_FOUND = 0xC000003A
const WIN32_STATUS_FILE_IS_A_DIRECTORY = 0xC00000BA
const WIN32_STATUS_NOT_A_DIRECTORY = 0xC0000103
const WIN32_DRIVE_UNKNOWN = 0
const WIN32_DRIVE_NO_ROOT_DIR = 1
const WIN32_DRIVE_REMOTE = 4
const WIN32_FILE_BEGIN = 0
const WIN32_FILETIME_EPOCH_DIFF_100NS = 116444736000000000n
const WIN32_FSCTL_GET_REPARSE_POINT = 0x000900A8
const WIN32_IO_REPARSE_TAG_MOUNT_POINT = 0xA0000003
const WIN32_IO_REPARSE_TAG_SYMLINK = 0xA000000C
const WIN32_REPARSE_BUF_BYTES = 16384

const isInvalidWinHandle = h => h === 0 || h === 0n || h === -1 || h === -1n

function normalizeWinFinalPath(raw) {
  if (typeof raw !== 'string' || raw === '') return null
  if (/^\\\\\?\\UNC\\/i.test(raw)) return `\\\\${raw.slice(8)}`
  if (/^\\\\\?\\[A-Za-z]:\\/.test(raw)) return raw.slice(4)
  if (isWindowsDeviceNamespace(raw, 'win32')) return null
  return raw
}

export function parseWindowsMappedDriveTarget(raw) {
  if (typeof raw !== 'string' || raw === '') return null
  const first = raw.split('\0')[0].trim()
  if (first === '') return null
  const uncPrefix = /^\\\?\?\\UNC\\([^\\]+\\[^\\]+(?:\\.*)?)$/i.exec(first)
  if (uncPrefix) return `\\\\${uncPrefix[1]}`
  const redir = /^\\Device\\(?:Mup\\;[^\\]+|LanmanRedirector)\\;[A-Za-z]:[^\\]*\\([^\\]+\\[^\\]+(?:\\.*)?)$/i.exec(first)
  if (redir) return `\\\\${redir[1]}`
  const mup = /^\\Device\\Mup\\([^;\\][^\\]*\\[^\\]+(?:\\.*)?)$/i.exec(first)
  if (mup) return `\\\\${mup[1]}`
  return null
}

export function parseWindowsReparseBuffer(buf, bytesReturned = buf?.length ?? 0) {
  if (!Buffer.isBuffer(buf) || bytesReturned < 16 || bytesReturned > buf.length) return null
  const tag = buf.readUInt32LE(0)
  const subOff = buf.readUInt16LE(8)
  const subLen = buf.readUInt16LE(10)
  let headerSize = 0
  let isRelative = false
  if (tag === WIN32_IO_REPARSE_TAG_SYMLINK) {
    if (bytesReturned < 20) return null
    isRelative = (buf.readUInt32LE(16) & 1) !== 0
    headerSize = 20
  } else if (tag === WIN32_IO_REPARSE_TAG_MOUNT_POINT) {
    headerSize = 16
  } else {
    return null
  }
  const start = headerSize + subOff
  const end = start + subLen
  if (subLen === 0 || end > bytesReturned) return null
  let target = buf.subarray(start, end).toString('utf16le')
  if (/^\\\?\?\\UNC\\/i.test(target)) target = `\\\\${target.slice(8)}`
  else if (/^\\\?\?\\[A-Za-z]:\\/.test(target)) target = target.slice(4)
  return { target, isRelative }
}

// Executes a koffi binding on koffi's libuv worker thread via `.async(...)` when available
// so blocking Win32 file I/O (e.g. authorized SMB reads) never stalls the Node.js event loop.
const callWinAsync = (fn, ...args) => (
  typeof fn.async === 'function'
    ? new Promise((resolveCall, rejectCall) => {
        fn.async(...args, (err, value) => (err ? rejectCall(err) : resolveCall(value)))
      })
    : Promise.resolve().then(() => fn(...args))
)

// Wraps a live Win32 kernel HANDLE directly via kernel32.dll (`GetFileInformationByHandle`,
// `SetFilePointerEx`, `ReadFile`, `CloseHandle`) on worker threads — avoiding CRT
// `_open_osfhandle` (incompatible with Windows Node's static CRT) while serializing handle
// access and deferring `CloseHandle` until any in-flight read/stat finishes.
function wrapWin32KernelHandle(hFile, winOps) {
  let closing = false
  let closed = false
  let tail = Promise.resolve()
  const makeClosedErr = () => {
    const err = new Error('EBADF: bad file descriptor')
    err.code = 'EBADF'
    return err
  }
  const runExclusive = (fn) => {
    if (closing || closed) return Promise.reject(makeClosedErr())
    const job = tail.then(() => {
      if (closing || closed) throw makeClosedErr()
      return fn()
    })
    tail = job.then(() => {}, () => {})
    return job
  }
  return {
    fd: -1,
    stat: (opts = {}) => runExclusive(async () => {
      const infoBuf = new Uint32Array(13)
      const ok = await callWinAsync(winOps.getFileInfoByHandle, hFile, infoBuf)
      if (!ok) {
        const err = new Error('EIO: GetFileInformationByHandle failed')
        err.code = 'EIO'
        throw err
      }
      const attrs = infoBuf[0] >>> 0
      const isDir = (attrs & WIN32_FILE_ATTRIBUTE_DIRECTORY) !== 0
      const ft = (BigInt(infoBuf[6] >>> 0) << 32n) | BigInt(infoBuf[5] >>> 0)
      const mtimeMsBig = ft > WIN32_FILETIME_EPOCH_DIFF_100NS
        ? (ft - WIN32_FILETIME_EPOCH_DIFF_100NS) / 10000n
        : 0n
      const devBig = BigInt(infoBuf[7] >>> 0)
      const sizeBig = (BigInt(infoBuf[8] >>> 0) << 32n) | BigInt(infoBuf[9] >>> 0)
      const inoBig = (BigInt(infoBuf[11] >>> 0) << 32n) | BigInt(infoBuf[12] >>> 0)
      const useBigInt = Boolean(opts?.bigint)
      return {
        isFile: () => !isDir,
        isDirectory: () => isDir,
        dev: useBigInt ? devBig : Number(devBig),
        ino: useBigInt ? inoBig : Number(inoBig),
        size: useBigInt ? sizeBig : Number(sizeBig),
        mtimeMs: useBigInt ? mtimeMsBig : Number(mtimeMsBig),
      }
    }),
    read: (buffer, offset = 0, length = buffer.length - offset, position = null) => runExclusive(async () => {
      if (length <= 0) return { bytesRead: 0, buffer }
      if (position !== null && position !== undefined) {
        const okSeek = await callWinAsync(winOps.setFilePointerEx, hFile, position, null, WIN32_FILE_BEGIN)
        if (!okSeek) {
          const err = new Error('EIO: SetFilePointerEx failed')
          err.code = 'EIO'
          throw err
        }
      }
      const bytesReadBuf = new Uint32Array(1)
      const direct = offset === 0 && length === buffer.length
      const target = direct ? buffer : Buffer.allocUnsafe(length)
      const okRead = await callWinAsync(winOps.readFile, hFile, target, length, bytesReadBuf, null)
      if (!okRead) {
        const err = new Error('EIO: ReadFile failed')
        err.code = 'EIO'
        throw err
      }
      const bytesRead = bytesReadBuf[0] >>> 0
      if (!direct && bytesRead > 0) target.copy(buffer, offset, 0, bytesRead)
      return { bytesRead, buffer }
    }),
    close: () => {
      closing = true
      const finish = tail.then(async () => {
        if (closed) return
        closed = true
        await callWinAsync(winOps.closeHandle, hFile)
      })
      tail = finish.then(() => {}, () => {})
      return finish
    },
  }
}

// Native macOS F_GETPATH probe via koffi (already bundled in desktop app & harness):
// queries the XNU kernel directly for the canonical vnode path of an already-open fd,
// eliminating multi-step path re-walk TOCTOU windows.
export function createDarwinFdPathProbe(koffi) {
  const libc = koffi.load('libSystem.B.dylib')
  const fcntl = libc.func('int fcntl(int fd, int cmd, ...)')
  const OutBuf = koffi.out(koffi.pointer('uint8_t'))
  return (fd) => {
    if (!Number.isInteger(fd) || fd < 0) return null
    const buf = Buffer.alloc(DARWIN_PATH_MAX)
    if (fcntl(fd, DARWIN_F_GETPATH, OutBuf, buf) !== 0) return null
    const nul = buf.indexOf(0)
    const out = buf.subarray(0, nul === -1 ? buf.length : nul).toString('utf8')
    return out.startsWith('/') ? out : null
  }
}

// Native Windows handle-path probe via koffi: verifies the open CRT fd resolves to a
// FILE_TYPE_DISK kernel handle (never a pipe/console/char device) and reads its kernel
// normalized final path via GetFinalPathNameByHandleW.
export function createWinFdPathProbe(koffi) {
  let crt
  try {
    crt = koffi.load('ucrtbase.dll')
  } catch {
    crt = koffi.load('msvcrt.dll')
  }
  const getOsfHandle = crt.func('intptr_t _get_osfhandle(int fd)')
  const kernel32 = koffi.load('kernel32.dll')
  const getFileType = kernel32.func('uint32 __stdcall GetFileType(intptr_t hFile)')
  const getFinalPathNameByHandleW = kernel32.func('uint32 __stdcall GetFinalPathNameByHandleW(intptr_t hFile, _Out_ uint16 * lpszFilePath, uint32 cchFilePath, uint32 dwFlags)')
  return (fd) => {
    if (!Number.isInteger(fd) || fd < 0) return null
    const hFile = getOsfHandle(fd)
    if (isInvalidWinHandle(hFile)) return null
    if (getFileType(hFile) !== WIN32_FILE_TYPE_DISK) return null
    let cap = 1024
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const buf = new Uint16Array(cap)
      const len = getFinalPathNameByHandleW(hFile, buf, cap, 0)
      if (len === 0) return null
      if (len < cap) {
        const raw = Buffer.from(buf.buffer, buf.byteOffset, len * 2).toString('utf16le')
        return normalizeWinFinalPath(raw)
      }
      if (len + 1 > WIN32_FINAL_PATH_MAX) return null
      cap = len + 1
    }
    return null
  }
}

// Atomic Windows segment-by-segment opener via koffi (`CreateFileW` on validated root +
// `NtOpenFile` with `RootDirectory` + `OBJ_DONT_REPARSE` + `FILE_OPEN_REPARSE_POINT` +
// `GetFileInformationByHandle` reparse-attribute check + `GetFileType(FILE_TYPE_DISK)` +
// `GetFinalPathNameByHandleW` + direct kernel32 `ReadFile`/`SetFilePointerEx`/`CloseHandle`).
// Prevents Windows from following ANY unauthorized reparse point or emitting an unauthorized
// SMB request even under concurrent directory swaps, without relying on CRT fd tables.
export function createWinNoReparseOpener(koffi, handleWrap = wrapWin32KernelHandle) {
  const kernel32 = koffi.load('kernel32.dll')
  const ntdll = koffi.load('ntdll.dll')
  const createFileW = kernel32.func('intptr_t __stdcall CreateFileW(str16 lpFileName, uint32 dwDesiredAccess, uint32 dwShareMode, void * lpSecurityAttributes, uint32 dwCreationDisposition, uint32 dwFlagsAndAttributes, intptr_t hTemplateFile)')
  const getDriveTypeW = kernel32.func('uint32 __stdcall GetDriveTypeW(str16 lpRootPathName)')
  const queryDosDeviceW = kernel32.func('uint32 __stdcall QueryDosDeviceW(str16 lpDeviceName, _Out_ uint16 * lpTargetPath, uint32 ucchMax)')
  const closeHandle = kernel32.func('int32 __stdcall CloseHandle(intptr_t hObject)')
  const getFileType = kernel32.func('uint32 __stdcall GetFileType(intptr_t hFile)')
  const getFileInfoByHandle = kernel32.func('int32 __stdcall GetFileInformationByHandle(intptr_t hFile, _Out_ uint32 * lpFileInformation)')
  const getFinalPathNameByHandleW = kernel32.func('uint32 __stdcall GetFinalPathNameByHandleW(intptr_t hFile, _Out_ uint16 * lpszFilePath, uint32 cchFilePath, uint32 dwFlags)')
  const deviceIoControl = kernel32.func('int32 __stdcall DeviceIoControl(intptr_t hDevice, uint32 dwIoControlCode, void * lpInBuffer, uint32 nInBufferSize, _Out_ uint8 * lpOutBuffer, uint32 nOutBufferSize, _Out_ uint32 * lpBytesReturned, void * lpOverlapped)')
  const setFilePointerEx = kernel32.func('int32 __stdcall SetFilePointerEx(intptr_t hFile, int64 liDistanceToMove, void * lpNewFilePointer, uint32 dwMoveMethod)')
  const readFileWin = kernel32.func('int32 __stdcall ReadFile(intptr_t hFile, _Out_ uint8 * lpBuffer, uint32 nNumberOfBytesToRead, _Out_ uint32 * lpNumberOfBytesRead, void * lpOverlapped)')
  const winOps = { getFileInfoByHandle, setFilePointerEx, readFile: readFileWin, closeHandle }
  const UnicodeString = koffi.struct({
    Length: 'uint16',
    MaximumLength: 'uint16',
    Buffer: 'uint16 *',
  })
  const ObjectAttributes = koffi.struct({
    Length: 'uint32',
    RootDirectory: 'intptr_t',
    ObjectName: koffi.pointer(UnicodeString),
    Attributes: 'uint32',
    SecurityDescriptor: 'void *',
    SecurityQualityOfService: 'void *',
  })
  const IoStatusBlock = koffi.struct({
    Status: 'intptr_t',
    Information: 'uintptr_t',
  })
  const oaSize = koffi.sizeof(ObjectAttributes)
  const ntOpenFile = ntdll.func('__stdcall', 'NtOpenFile', 'uint32', [
    koffi.out(koffi.pointer('intptr_t')),
    'uint32',
    koffi.pointer(ObjectAttributes),
    koffi.out(koffi.pointer(IoStatusBlock)),
    'uint32',
    'uint32',
  ])

  const readFinalPath = async (hFile) => {
    let cap = 1024
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const buf = new Uint16Array(cap)
      const len = await callWinAsync(getFinalPathNameByHandleW, hFile, buf, cap, 0)
      if (len === 0) return null
      if (len < cap) {
        return normalizeWinFinalPath(Buffer.from(buf.buffer, buf.byteOffset, len * 2).toString('utf16le'))
      }
      if (len + 1 > WIN32_FINAL_PATH_MAX) return null
      cap = len + 1
    }
    return null
  }

  // Queries local NT Object Manager (\??\Z:) without initiating SMB traffic so mapped
  // network drives can be matched in the same UNC namespace as realpath-canonicalized roots.
  const queryMappedDriveUnc = async (driveRoot) => {
    const devName = driveRoot.replace(/\\+$/, '')
    const buf = new Uint16Array(4096)
    const len = await callWinAsync(queryDosDeviceW, devName, buf, buf.length)
    if (!len || len > buf.length) return null
    const raw = Buffer.from(buf.buffer, buf.byteOffset, len * 2).toString('utf16le')
    return parseWindowsMappedDriveTarget(raw)
  }

  const openRelative = async (targetPath, allowedRoots = [], { allowDir = false, followReparse = false, depth = 0 } = {}) => {
    if (depth > 32) throw refused('Path is outside the active workspace')
    const norm = String(targetPath ?? '').replace(/\//g, '\\')
    if (norm === '' || isWindowsDeviceNamespace(norm, 'win32')) {
      throw refused('Path is outside the active workspace')
    }
    let rootSpec = ''
    let parts = []
    if (isUncPath(norm, 'win32')) {
      const resolvedUnc = win32Path.resolve(norm)
      const allowed = allowedRoots.some(root => withinWin32(resolvedUnc, win32Path.resolve(root)))
      if (!allowed) throw refused('Path is outside the active workspace')
      const uncMatch = /^(\\\\[^\\]+\\[^\\]+)(?:\\(.*))?$/.exec(resolvedUnc)
      if (!uncMatch) throw refused('Path is outside the active workspace')
      rootSpec = `${uncMatch[1]}\\`
      parts = (uncMatch[2] ?? '').split('\\').filter(Boolean)
    } else {
      const resolvedLocal = win32Path.resolve(norm)
      const driveMatch = /^([A-Za-z]:\\)(.*)$/.exec(resolvedLocal)
      if (!driveMatch) throw refused('Path is outside the active workspace')
      const driveType = (await callWinAsync(getDriveTypeW, driveMatch[1])) >>> 0
      if (driveType === WIN32_DRIVE_NO_ROOT_DIR) {
        throw notFound('File or folder not found')
      }
      if (driveType === WIN32_DRIVE_UNKNOWN) {
        throw refused('Path is outside the active workspace')
      }
      rootSpec = driveMatch[1]
      parts = driveMatch[2].split('\\').filter(Boolean)
      if (driveType === WIN32_DRIVE_REMOTE) {
        // Resolve the mapped drive in the local NT Object Manager and authorize ONLY
        // against the resolved UNC target (never the remappable drive-letter spelling),
        // then open the validated UNC share directly.
        const mappedUncBase = await queryMappedDriveUnc(rootSpec)
        if (!mappedUncBase) throw refused('Path is outside the active workspace')
        const mappedUncFull = win32Path.resolve(parts.length > 0 ? win32Path.join(mappedUncBase, ...parts) : mappedUncBase)
        const allowed = allowedRoots.some(root => withinWin32(mappedUncFull, win32Path.resolve(root)))
        if (!allowed) throw refused('Path is outside the active workspace')
        const uncMatch = /^(\\\\[^\\]+\\[^\\]+)(?:\\(.*))?$/.exec(mappedUncFull)
        if (!uncMatch) throw refused('Path is outside the active workspace')
        rootSpec = `${uncMatch[1]}\\`
        parts = (uncMatch[2] ?? '').split('\\').filter(Boolean)
      }
    }
    if (parts.some(part => part === '.' || part === '..' || part.includes('\0'))) {
      throw invalid('Path is not a file')
    }
    if (parts.length === 0) {
      if (!allowDir) throw invalid('Path is not a file')
      const rootH = await callWinAsync(createFileW, rootSpec, WIN32_DIR_ACCESS, WIN32_FILE_SHARE_ALL, null, WIN32_OPEN_EXISTING, WIN32_FILE_FLAG_BACKUP_SEMANTICS, 0)
      if (isInvalidWinHandle(rootH)) throw notFound('File or folder not found')
      try {
        const fdPath = await readFinalPath(rootH)
        if (!fdPath) throw refused('File cannot be verified safely')
        return { handle: null, fdPath, isDirectory: true }
      } finally {
        await callWinAsync(closeHandle, rootH)
      }
    }

    let curHandle = await callWinAsync(createFileW, rootSpec, WIN32_DIR_ACCESS, WIN32_FILE_SHARE_ALL, null, WIN32_OPEN_EXISTING, WIN32_FILE_FLAG_BACKUP_SEMANTICS, 0)
    if (isInvalidWinHandle(curHandle)) {
      throw notFound('File or folder not found')
    }
    let curPath = rootSpec
    try {
      for (let i = 0; i < parts.length; i += 1) {
        const seg = parts[i]
        const isLeaf = i === parts.length - 1
        const nextPath = curPath.endsWith('\\') ? `${curPath}${seg}` : `${curPath}\\${seg}`
        const segBuf = new Uint16Array(seg.length + 1)
        for (let j = 0; j < seg.length; j += 1) segBuf[j] = seg.charCodeAt(j)
        const objName = {
          Length: seg.length * 2,
          MaximumLength: (seg.length + 1) * 2,
          Buffer: segBuf,
        }
        const oa = {
          Length: oaSize,
          RootDirectory: curHandle,
          ObjectName: objName,
          Attributes: followReparse ? WIN32_OBJ_CASE_INSENSITIVE : (WIN32_OBJ_CASE_INSENSITIVE | WIN32_OBJ_DONT_REPARSE),
          SecurityDescriptor: null,
          SecurityQualityOfService: null,
        }
        const iosb = { Status: 0, Information: 0 }
        const outHandle = [0]
        const leafOpenOpts = allowDir ? WIN32_ANY_OPEN_OPTIONS : WIN32_FILE_OPEN_OPTIONS
        const openOpts = isLeaf ? leafOpenOpts : (followReparse ? WIN32_ANY_OPEN_OPTIONS : WIN32_DIR_OPEN_OPTIONS)
        const status = (await callWinAsync(
          ntOpenFile,
          outHandle,
          isLeaf ? WIN32_FILE_ACCESS : WIN32_DIR_ACCESS,
          oa,
          iosb,
          WIN32_FILE_SHARE_ALL,
          openOpts,
        )) >>> 0
        if (status !== 0) {
          if (status === WIN32_STATUS_REPARSE_POINT_ENCOUNTERED) throw refused('Path is outside the active workspace')
          if (status === WIN32_STATUS_OBJECT_NAME_NOT_FOUND || status === WIN32_STATUS_OBJECT_PATH_NOT_FOUND || status === WIN32_STATUS_NOT_A_DIRECTORY) {
            throw notFound('File or folder not found')
          }
          if (status === WIN32_STATUS_FILE_IS_A_DIRECTORY) throw invalid('Path is not a file')
          throw refused('File cannot be verified safely')
        }
        let nextHandle = outHandle[0]
        if (isInvalidWinHandle(nextHandle)) throw refused('File cannot be verified safely')
        try {
          const infoBuf = new Uint32Array(13) // BY_HANDLE_FILE_INFORMATION (52 bytes); [0] = dwFileAttributes
          if (!(await callWinAsync(getFileInfoByHandle, nextHandle, infoBuf))) {
            throw refused('File cannot be verified safely')
          }
          const attrs = infoBuf[0] >>> 0
          if ((attrs & WIN32_FILE_ATTRIBUTE_REPARSE_POINT) !== 0) {
            if (!followReparse) {
              throw refused('Path is outside the active workspace')
            }
            const repBuf = Buffer.alloc(WIN32_REPARSE_BUF_BYTES)
            const bytesRet = new Uint32Array(1)
            const okCtl = await callWinAsync(deviceIoControl, nextHandle, WIN32_FSCTL_GET_REPARSE_POINT, null, 0, repBuf, repBuf.length, bytesRet, null)
            await callWinAsync(closeHandle, nextHandle)
            nextHandle = 0
            if (!okCtl) throw refused('Path is outside the active workspace')
            const parsed = parseWindowsReparseBuffer(repBuf, bytesRet[0] >>> 0)
            if (!parsed || isWindowsDeviceNamespace(parsed.target, 'win32')) {
              throw refused('Path is outside the active workspace')
            }
            if (isUncPath(parsed.target, 'win32')) {
              const resolvedUnc = win32Path.resolve(parsed.target)
              const allowed = allowedRoots.some(root => withinWin32(resolvedUnc, win32Path.resolve(root)))
              if (!allowed) throw refused('Path is outside the active workspace')
            }
            const resolvedTarget = parsed.isRelative || !win32Path.isAbsolute(parsed.target)
              ? win32Path.resolve(curPath, parsed.target)
              : win32Path.resolve(parsed.target)
            const rest = parts.slice(i + 1)
            const nextCandidate = rest.length > 0 ? win32Path.join(resolvedTarget, ...rest) : resolvedTarget
            await callWinAsync(closeHandle, curHandle)
            curHandle = 0
            return await openRelative(nextCandidate, allowedRoots, { allowDir, followReparse, depth: depth + 1 })
          }
          if (isLeaf) {
            const isDirectory = (attrs & WIN32_FILE_ATTRIBUTE_DIRECTORY) !== 0
            if (isDirectory) {
              if (!allowDir) throw invalid('Path is not a file')
              const fdPath = await readFinalPath(nextHandle)
              if (!fdPath) throw refused('File cannot be verified safely')
              return { handle: null, fdPath, isDirectory: true }
            }
            if ((await callWinAsync(getFileType, nextHandle)) !== WIN32_FILE_TYPE_DISK) {
              throw refused('Path is outside the active workspace')
            }
            const fdPath = await readFinalPath(nextHandle)
            if (!fdPath) throw refused('File cannot be verified safely')
            const transferred = nextHandle
            nextHandle = 0
            return { handle: handleWrap(transferred, winOps), fdPath, isDirectory: false }
          }
          if ((attrs & WIN32_FILE_ATTRIBUTE_DIRECTORY) === 0) {
            throw notFound('File or folder not found')
          }
          await callWinAsync(closeHandle, curHandle)
          curHandle = nextHandle
          nextHandle = 0
          curPath = nextPath
        } finally {
          if (!isInvalidWinHandle(nextHandle)) await callWinAsync(closeHandle, nextHandle).catch(() => {})
        }
      }
      throw invalid('Path is not a file')
    } finally {
      if (!isInvalidWinHandle(curHandle)) await callWinAsync(closeHandle, curHandle).catch(() => {})
    }
  }
  return openRelative
}

let cachedKoffi
function loadKoffi() {
  if (cachedKoffi !== undefined) return cachedKoffi
  const candidates = [import.meta.url]
  const harness = process.env.DSH_HARNESS?.trim()
  if (harness) candidates.push(join(harness, 'package.json'))
  candidates.push(resolve(dirname(fileURLToPath(import.meta.url)), '../../dev/harness/package.json'))
  for (const from of candidates) {
    try {
      cachedKoffi = createRequire(from)('koffi')
      return cachedKoffi
    } catch { /* try next candidate */ }
  }
  cachedKoffi = null
  return null
}

let cachedDarwinProbe
let cachedWinProbe
let cachedWinOpener
function nativeFdPathOf(fd, platform = process.platform) {
  if (platform === 'darwin') {
    if (cachedDarwinProbe === undefined) {
      const koffi = loadKoffi()
      try {
        cachedDarwinProbe = koffi ? createDarwinFdPathProbe(koffi) : null
      } catch {
        cachedDarwinProbe = null
      }
    }
    if (!cachedDarwinProbe) return null
    try {
      return cachedDarwinProbe(fd)
    } catch {
      return null
    }
  }
  if (platform === 'win32') {
    if (cachedWinProbe === undefined) {
      const koffi = loadKoffi()
      try {
        cachedWinProbe = koffi ? createWinFdPathProbe(koffi) : null
      } catch {
        cachedWinProbe = null
      }
    }
    if (!cachedWinProbe) return null
    try {
      return cachedWinProbe(fd)
    } catch {
      return null
    }
  }
  return null
}

function getNativeWinNoReparseOpener() {
  if (cachedWinOpener === undefined) {
    const koffi = loadKoffi()
    try {
      cachedWinOpener = koffi ? createWinNoReparseOpener(koffi) : null
    } catch {
      cachedWinOpener = null
    }
  }
  return cachedWinOpener
}

// On Windows, inspect EVERY path segment (including segments under an authorized UNC
// share and recursively followed local symlinks/junctions) before `realpath` or `open`
// so a reparse point chain pointing to a device namespace or an unauthorized UNC share
// never triggers an SMB lookup. Returns the resolved safe local/authorized path.
export async function assertNoUnsafeWindowsReparse(
  candidate,
  allowedRoots = [],
  platform = process.platform,
  fsOps = { lstat, readlink },
  depth = 0,
) {
  if (platform !== 'win32' || typeof candidate !== 'string' || candidate === '') return candidate
  if (depth > 32) throw refused('Path is outside the active workspace')
  const norm = candidate.replace(/\//g, '\\')
  if (isWindowsDeviceNamespace(norm, 'win32')) throw refused('Path is outside the active workspace')
  let prefix = ''
  let parts = []
  if (isUncPath(norm, 'win32')) {
    const resolvedUnc = win32Path.resolve(norm)
    const allowed = allowedRoots.some(root => withinWin32(resolvedUnc, win32Path.resolve(root)))
    if (!allowed) throw refused('Path is outside the active workspace')
    const uncMatch = /^(\\\\[^\\]+\\[^\\]+)(?:\\(.*))?$/.exec(resolvedUnc)
    if (!uncMatch) throw refused('Path is outside the active workspace')
    prefix = `${uncMatch[1]}\\`
    parts = (uncMatch[2] ?? '').split('\\').filter(Boolean)
  } else {
    const resolvedLocal = win32Path.resolve(norm)
    const driveMatch = /^([A-Za-z]:\\)(.*)$/.exec(resolvedLocal)
    if (!driveMatch) return candidate
    prefix = driveMatch[1]
    parts = driveMatch[2].split('\\').filter(Boolean)
  }
  let current = prefix
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]
    current = current.endsWith('\\') ? `${current}${part}` : `${current}\\${part}`
    let info
    try {
      info = await fsOps.lstat(current)
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
        const rest = parts.slice(i + 1)
        return rest.length > 0 ? win32Path.join(current, ...rest) : current
      }
      throw refused('Path is outside the active workspace')
    }
    if (info.isSymbolicLink()) {
      let target = ''
      try {
        target = await fsOps.readlink(current)
      } catch {
        throw refused('Path is outside the active workspace')
      }
      if (isWindowsDeviceNamespace(target, 'win32')) {
        throw refused('Path is outside the active workspace')
      }
      if (isUncPath(target, 'win32')) {
        const resolvedUnc = win32Path.resolve(target)
        const allowed = allowedRoots.some(root => withinWin32(resolvedUnc, win32Path.resolve(root)))
        if (!allowed) throw refused('Path is outside the active workspace')
        const rest = parts.slice(i + 1)
        const nextCandidate = rest.length > 0 ? win32Path.join(resolvedUnc, ...rest) : resolvedUnc
        return await assertNoUnsafeWindowsReparse(nextCandidate, allowedRoots, platform, fsOps, depth + 1)
      }
      const resolvedTarget = win32Path.isAbsolute(target)
        ? win32Path.resolve(target)
        : win32Path.resolve(win32Path.dirname(current), target)
      const rest = parts.slice(i + 1)
      const nextCandidate = rest.length > 0 ? win32Path.join(resolvedTarget, ...rest) : resolvedTarget
      return await assertNoUnsafeWindowsReparse(nextCandidate, allowedRoots, platform, fsOps, depth + 1)
    }
  }
  return current
}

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

function buildContentDisposition(name, type = 'inline') {
  const cleaned = String(name ?? 'media')
    .replaceAll('\0', '_')
    .replace(/[\r\n/\\]+/g, '_')
    .trim() || 'media'
  const ascii = cleaned
    .replace(/[^\x20-\x7E]/g, '_')
    .replace(/["\\;]/g, '_')
    .trim() || 'media'
  const encoded = encodeURIComponent(cleaned)
    .replace(/['()*]/g, ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encoded}`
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

async function readBoundedFromHandle(handle, maxBytes, offset = 0, hintSize = null) {
  let allocLen = maxBytes + 1
  if (Number.isFinite(hintSize) && hintSize >= 0) {
    const remaining = Math.max(0, hintSize - offset)
    allocLen = Math.min(maxBytes + 1, remaining + 1)
  }
  const buf = Buffer.allocUnsafe(allocLen)
  let total = 0
  while (total < buf.length) {
    const { bytesRead } = await handle.read(buf, total, buf.length - total, offset + total)
    if (bytesRead <= 0) break
    total += bytesRead
  }
  if (total === allocLen && allocLen < maxBytes + 1) {
    const full = Buffer.allocUnsafe(maxBytes + 1)
    buf.copy(full, 0, 0, total)
    while (total < full.length) {
      const { bytesRead } = await handle.read(full, total, full.length - total, offset + total)
      if (bytesRead <= 0) break
      total += bytesRead
    }
    const truncated = total > maxBytes
    return { bytes: full.subarray(0, truncated ? maxBytes : total), truncated }
  }
  const truncated = total > maxBytes
  return { bytes: buf.subarray(0, truncated ? maxBytes : total), truncated }
}

async function readBoundedBytes(filePath, maxBytes, offset = 0) {
  const openFlags = process.platform === 'win32'
    ? 'r'
    : (fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0))
  const handle = await open(filePath, openFlags)
  try {
    const info = await handle.stat()
    if (!info.isFile()) throw invalid('Path is not a file')
    return await readBoundedFromHandle(handle, maxBytes, offset, info.size)
  } finally {
    await handle.close()
  }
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

async function convertOfficeToPdf(inputRealPath, ext, signal, stagedInputBytes = null) {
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
    if (Buffer.isBuffer(stagedInputBytes)) {
      if (stagedInputBytes.length > MAX_OFFICE_INPUT_BYTES) {
        return { status: 'too-large', size: stagedInputBytes.length, maxBytes: MAX_OFFICE_INPUT_BYTES }
      }
      await writeFile(stagedInput, stagedInputBytes)
    } else {
      const { bytes: stagedBytes, truncated: stagedTruncated } = await readBoundedBytes(inputRealPath, MAX_OFFICE_INPUT_BYTES)
      if (stagedTruncated) return { status: 'too-large', size: MAX_OFFICE_INPUT_BYTES + 1, maxBytes: MAX_OFFICE_INPUT_BYTES }
      await writeFile(stagedInput, stagedBytes)
    }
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

export function buildOpenOsCommand(target, action, isDirectory, platform = process.platform, { strictReveal = false } = {}) {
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
  // On Linux, outside-workspace reveal must use the dedicated FreeDesktop FileManager1
  // D-Bus interface (ShowItems / ShowFolders) and never fall back to generic `xdg-open`,
  // which re-resolves the path and can execute file MIME handlers.
  if (action === 'reveal' && strictReveal) {
    const uri = (process.platform === 'win32'
      ? `file://${target.split('/').map(seg => encodeURIComponent(seg)).join('/')}`
      : pathToFileURL(target).href
    ).replaceAll("'", '%27')
    return {
      command: 'gdbus',
      args: [
        'call', '--session',
        '--dest', 'org.freedesktop.FileManager1',
        '--object-path', '/org/freedesktop/FileManager1',
        '--method', isDirectory ? 'org.freedesktop.FileManager1.ShowFolders' : 'org.freedesktop.FileManager1.ShowItems',
        `['${uri}']`,
        '',
      ],
      options: { detached: false, stdio: ['ignore', 'ignore', 'pipe'], shell: false, env: scrubbedOpenEnv() },
      waitForExit: true,
      failOnTimeout: true,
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
  const spec = buildOpenOsCommand(target, action, isDirectory, opts.platform ?? process.platform, { strictReveal: opts.strictReveal === true })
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
        if (spec.failOnTimeout) {
          try { child.kill?.() } catch { /* ignore */ }
          child.stderr?.resume?.()
          child.stderr?.destroy?.()
          const trimmedErr = stderrText.trim()
          finishErr(new Error(trimmedErr || `Timed out waiting for ${spec.command}`))
          return
        }
        child.stderr?.resume?.()
        child.stderr?.destroy?.()
        child.unref?.()
        finishOk()
      }, settleMs)
      // Keep the settle/timeout timer referenced until finishOk/finishErr clears it:
      // unref'ing it lets Node 22 drain the event loop before settleMs fires when
      // spawnFn is mocked or the child handle is not keeping the loop alive.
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

export function install(rt, hooks = {}) {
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
    const team = rt.teamFolder()
    const realTeam = team === undefined ? undefined : await rt.real(team)
    const defaultWs = team === undefined ? await rt.real(resolve(rt.defaultTeamFolder())) : undefined
    const isExemptWorkspace = (data) => {
      if (realTeam !== undefined) return withinRoot(target, realTeam) && !sameRootPath(realTeam, data) && withinRoot(realTeam, data)
      if (defaultWs !== undefined) return withinRoot(target, defaultWs) && !sameRootPath(defaultWs, data) && withinRoot(defaultWs, data)
      return false
    }
    if (await rt.inData(target)) {
      if (realTeam !== undefined) return true
      if (defaultWs === undefined || !withinRoot(target, defaultWs)) return true
      for (const root of [rt.dshHome, rt.home, process.env.DS_BOT_USER_DSH_HOME?.trim()].filter(Boolean)) {
        const data = await rt.real(root)
        if (withinRoot(target, data) && !(!sameRootPath(defaultWs, data) && withinRoot(defaultWs, data))) return true
      }
    }
    for (const dir of [process.env.DS_BOT_APP_USER_DATA?.trim(), process.env.DS_BOT_SHELL_DATA?.trim()].filter(Boolean)) {
      const realDir = await (rt.realBeyond ? rt.realBeyond(dir) : rt.real(dir))
      if (withinRoot(target, resolve(dir)) || withinRoot(target, realDir)) return true
    }
    const home = homedir()
    for (const dir of [join(home, '.dsh'), join(home, '.ds-bot')]) {
      const realDir = await (rt.realBeyond ? rt.realBeyond(dir) : rt.real(dir))
      if ((withinRoot(target, resolve(dir)) || withinRoot(target, realDir)) && !isExemptWorkspace(realDir) && !isExemptWorkspace(resolve(dir))) {
        return true
      }
    }
    return false
  }
  const searcher = createWorkspaceSearcher({ withinRoot, isProtectedData })

  const sameRootPath = (a, b) => (process.platform === 'win32'
    ? String(a).toLowerCase() === String(b).toLowerCase()
    : a === b)

  const isLoopbackHost = (raw) => {
    if (typeof raw !== 'string' || raw.trim() === '') return false
    try {
      const host = new URL(`http://${raw.trim()}`).hostname.toLowerCase()
      return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
    } catch {
      return false
    }
  }

  const isLoopbackOrigin = (origin) => {
    if (typeof origin !== 'string' || origin === '') return false
    try {
      const host = new URL(origin).hostname.toLowerCase()
      return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
    } catch {
      return false
    }
  }

  // Outside-workspace preview/media/reveal is a local standalone-desktop capability only
  // (`DS_BOT_APP=1` or `config.ownWindow === true` on loopback, never remote/phone/DSH Web).
  // DSH's `http-bridge` sets synthetic `request.url = http://dsh.internal/...` while keeping
  // the real HTTP authority in the `Host` header, so prefer `requestHost` when present and
  // fail closed on bare `dsh.internal` without a loopback `Host` header.
  const canAccessOutsideWorkspace = (meta = {}) => {
    if (meta?.remote === true) return false
    const standaloneDesktop = rt.config?.ownWindow === true || process.env.DS_BOT_APP === '1'
    if (!standaloneDesktop) return false
    if (meta?.requestHost !== undefined) return isLoopbackHost(meta.requestHost)
    if (meta?.requestOrigin !== undefined) {
      let isSyntheticInternal = false
      try { isSyntheticInternal = new URL(meta.requestOrigin).hostname.toLowerCase() === 'dsh.internal' } catch { /* ignore */ }
      if (isSyntheticInternal) return false
      return isLoopbackOrigin(meta.requestOrigin)
    }
    return true
  }

  // Collect protected data roots for watcher filtering with per-root workspace-subtree
  // exemption (matching `isProtectedData`): a workspace inside an outer data root exempts
  // ONLY that outer root, never an inner protected data root nested inside the workspace.
  const collectProtectedWatchScope = async () => {
    const appShellRoots = []
    const dataRoots = []
    const addUnique = (list, seen, dir) => {
      if (typeof dir !== 'string' || dir === '') return
      const key = rootKeyOf(dir)
      if (seen.has(key)) return
      seen.add(key)
      list.push(dir)
    }
    const appSeen = new Set()
    for (const dir of [process.env.DS_BOT_APP_USER_DATA?.trim(), process.env.DS_BOT_SHELL_DATA?.trim()].filter(Boolean)) {
      const resolved = resolve(dir)
      const realDir = await (rt.realBeyond ? rt.realBeyond(dir) : rt.real(dir))
      addUnique(appShellRoots, appSeen, resolved)
      addUnique(appShellRoots, appSeen, realDir)
    }
    const team = rt.teamFolder()
    const candidateWs = team !== undefined
      ? await rt.real(team)
      : await rt.real(resolve(rt.defaultTeamFolder()))
    const wsAllowedInData = candidateWs !== undefined && !appShellRoots.some(dir => withinRoot(candidateWs, dir))
    const dataSeen = new Set()
    const home = homedir()
    for (const dir of [
      rt.dshHome,
      rt.home,
      process.env.DS_BOT_USER_DSH_HOME?.trim(),
      join(home, '.dsh'),
      join(home, '.ds-bot'),
    ].filter(Boolean)) {
      const resolved = resolve(dir)
      const realDir = await (rt.realBeyond ? rt.realBeyond(dir) : rt.real(dir))
      for (const rootDir of [resolved, realDir]) {
        const key = rootKeyOf(rootDir)
        if (dataSeen.has(key)) continue
        dataSeen.add(key)
        const exemptWorkspace = wsAllowedInData && !sameRootPath(candidateWs, rootDir) && withinRoot(candidateWs, rootDir)
          ? candidateWs
          : null
        dataRoots.push({ dir: rootDir, exemptWorkspace })
      }
    }
    return { appShellRoots, dataRoots }
  }

  // Resolves the Windows handle-relative opener. Tests can pass `openWinNoReparse: null`
  // explicitly to force the unavailable fail-closed branch even on Windows hosts with koffi.
  const resolveWinNoReparseOpener = () => {
    if ('openWinNoReparse' in hooks) {
      return typeof hooks.openWinNoReparse === 'function' ? hooks.openWinNoReparse : null
    }
    return process.platform === 'win32' ? getNativeWinNoReparseOpener() : null
  }

  // Matches a client-supplied `root` / `expectedRoot` against already-authorized roots
  // without issuing absolute-path filesystem calls on Windows (purely lexical direct match,
  // or handle-relative `winOpener` when available; fails closed without `lstat`/`realpath`).
  const matchAuthorizedRoot = async (rawDir, roots, platform = (typeof hooks.platform === 'string' ? hooks.platform : process.platform)) => {
    const wanted = typeof rawDir === 'string' ? rawDir.trim() : ''
    if (wanted === '' || wanted.includes('\0') || isWindowsDeviceNamespace(wanted, platform) || isPseudoFilesystemPath(wanted, platform)) return null
    const direct = roots.find(entry => sameRootPath(entry.path, wanted) || sameRootPath(entry.path, resolve(wanted)))
    if (direct) return direct
    if (isUncPath(wanted, platform)) return null
    if (platform === 'win32') {
      const winOpener = resolveWinNoReparseOpener()
      if (!winOpener) return null
      const allowedPaths = roots.map(entry => entry.path)
      let res
      try {
        res = await winOpener(resolve(wanted), allowedPaths, { allowDir: true, followReparse: true })
      } catch {
        return null
      }
      await res?.handle?.close?.().catch(() => {})
      if (!res?.isDirectory || !res?.fdPath) return null
      return roots.find(entry => sameRootPath(entry.path, res.fdPath)) ?? null
    }
    const realWanted = await rt.real(wanted)
    return roots.find(entry => sameRootPath(entry.path, realWanted)) ?? null
  }

  // Verified caller identity derived solely from session ownership (never from client `botIdHint`),
  // matching mobile.js: group chats have no single Bot owner, so private Bot folders stay closed there.
  const verifiedSelfFor = (sessionId) => {
    const scope = resolveSessionScope(sessionId)
    return scope.roomId !== undefined ? undefined : scope.botId
  }

  const isPrivateOwned = async (paths, { self, base, lexical = false } = {}) => {
    if (typeof rt.privateOwnerOf !== 'function') return false
    for (const candidate of paths) {
      if (typeof candidate !== 'string' || candidate === '') continue
      if ((await rt.privateOwnerOf(candidate, { self, base, lexical })) !== undefined) return true
    }
    return false
  }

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
  // When `allowMissingPrimary` is true, a missing or protected primary folder does not
  // hide surviving extra folders (while remaining excluded from the returned roots).
  const resolveWorkspaceRoots = async (sessionId, { allowMissingPrimary = false, botId = '' } = {}) => {
    let primaryRoot = null
    try {
      primaryRoot = await resolveWorkspaceRoot(sessionId, botId)
    } catch (error) {
      if (!allowMissingPrimary || (error?.code !== 'bot/not-found' && error?.code !== 'bot/refused')) throw error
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
      if (error?.code !== 'bot/not-found' && error?.code !== 'bot/refused') throw error
      primaryError = error
    }
    const seen = new Set(primaryRoot !== null ? [rootKeyOf(primaryRoot)] : [])
    const extraRoots = await resolveExtraWorkspaceRoots(sessionId, seen, botIdHint)
    const roots = primaryRoot !== null
      ? [{ path: primaryRoot, name: basename(primaryRoot) || primaryRoot, primary: true }, ...extraRoots]
      : extraRoots

    const wanted = typeof requestedRoot === 'string' ? requestedRoot.trim() : ''
    if (wanted !== '') {
      const matched = await matchAuthorizedRoot(wanted, roots)
      if (!matched) throw refused('Workspace folder is not allowed for this session')
      return { root: matched.path, roots }
    }
    const rawTarget = typeof targetPath === 'string' ? targetPath : ''
    const expandedTarget = rawTarget !== '' && !rawTarget.includes('\0') ? expandReadPath(rawTarget, false) : rawTarget
    if (
      expandedTarget !== ''
      && !expandedTarget.includes('\0')
      && isAbsolute(expandedTarget)
      && !isWindowsDeviceNamespace(expandedTarget)
      && !isPseudoFilesystemPath(expandedTarget)
    ) {
      const candidate = resolve(expandedTarget)
      // Avoid touching remote UNC shares outside the session's configured roots (prevents Windows SMB leaks).
      if (!isUncPath(expandedTarget) || roots.some(entry => withinRoot(candidate, entry.path))) {
        const plat = typeof hooks.platform === 'string' ? hooks.platform : process.platform
        if (plat === 'win32') {
          // On Windows, match lexically without issuing absolute-path `lstat`/`realpath`
          // calls before the handle-relative `NtOpenFile` traversal in `resolveReadTarget`.
          const byDepth = [...roots].sort((a, b) => b.path.length - a.path.length)
          const containing = byDepth.find(entry => withinRoot(candidate, entry.path))
          if (containing) return { root: containing.path, roots }
        } else {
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
      }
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
    if (isWindowsDeviceNamespace(raw)) throw refused('Path is outside the active workspace')
    const absInput = isAbsolute(raw)
    const candidate = raw === '' ? realRoot : (absInput ? resolve(raw) : resolve(realRoot, raw))
    if (!absInput && !withinRoot(candidate, realRoot)) {
      throw refused('Path is outside the active workspace')
    }
    if (absInput && isUncPath(raw) && !withinAllowedRoots(candidate, allowedRoots)) {
      throw refused('Path is outside the active workspace')
    }
    await assertNoUnsafeWindowsReparse(candidate, allowedRoots)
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
    if (!withinAllowedRoots(realTarget, allowedRoots) || await isProtectedData(realTarget) || isPseudoFilesystemPath(realTarget)) {
      throw refused('Path is outside the active workspace')
    }
    return realTarget
  }

  const deepestAllowedRoot = (target, allowedRoots, preferredRoot = null) => {
    const byDepth = [...allowedRoots].sort((a, b) => b.length - a.length)
    const matched = byDepth.find(root => withinRoot(target, root))
    if (matched) return matched
    if (preferredRoot && withinRoot(target, preferredRoot)) return preferredRoot
    return null
  }

  // Opens a canonical regular file once and proves post-open from the open kernel
  // descriptor itself (`readlink(/proc/self/fd/N)` + `statfs` on Linux, `fcntl(F_GETPATH)`
  // on macOS, `_get_osfhandle` + `GetFileType(FILE_TYPE_DISK)` + `GetFinalPathNameByHandleW`
  // on Windows) that the handle binds to the authorized, non-protected, non-private,
  // non-pseudo-fs object. Fails closed when descriptor location cannot be proven for
  // outside-workspace access (closes multi-phase parent-dir swap TOCTOU; same-UID hard-link
  // aliases remain outside DS Bot's same-UID privacy model).
  const openVerifiedFile = async (targetPath, { anchorRoots = [], outsideWorkspace = false, self, base, preOpened = null } = {}) => {
    const plat = typeof hooks.platform === 'string' ? hooks.platform : process.platform
    const readlinkFn = typeof hooks.readlink === 'function' ? hooks.readlink : readlink
    const statfsFn = typeof hooks.statfs === 'function' ? hooks.statfs : statfs
    let handle = null
    let preResolvedFdPath = null
    if (preOpened?.handle) {
      handle = preOpened.handle
      preResolvedFdPath = preOpened.fdPath ?? null
    } else {
      if (typeof hooks.beforeOpen === 'function') await hooks.beforeOpen(targetPath)
      if (plat === 'win32') {
        // On Windows, open strictly segment-by-segment via NtOpenFile(RootDirectory,
        // OBJ_DONT_REPARSE | FILE_OPEN_REPARSE_POINT); fail closed if unavailable.
        const winOpener = resolveWinNoReparseOpener()
        if (!winOpener) throw refused('File cannot be verified safely')
        const res = await winOpener(targetPath, anchorRoots, { allowDir: false })
        handle = res.handle
        preResolvedFdPath = res.fdPath ?? null
      } else {
        const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0)
        try {
          handle = await open(targetPath, openFlags)
        } catch (error) {
          if (error?.code === 'ELOOP') throw refused('Path is outside the active workspace')
          if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') throw notFound('File or folder not found')
          throw error
        }
      }
    }
    try {
      if (typeof hooks.afterOpen === 'function') await hooks.afterOpen(targetPath, handle)
      const own = await handle.stat({ bigint: true })
      if (!own.isFile()) throw invalid('Path is not a file')
      if (own.ino === 0n) throw refused('File cannot be verified safely')

      let fdObjectPath = preResolvedFdPath
      if (typeof hooks.resolveFdPath === 'function') {
        fdObjectPath = await hooks.resolveFdPath(handle, plat)
      } else if (fdObjectPath === null && plat === 'linux') {
        const fdProcPath = `/proc/self/fd/${handle.fd}`
        try {
          fdObjectPath = await readlinkFn(fdProcPath)
        } catch {
          fdObjectPath = null
        }
        if (fdObjectPath !== null) {
          if (fdObjectPath.endsWith(' (deleted)')) throw refused('File changed while opening')
          try {
            const fsInfo = await statfsFn(fdProcPath)
            if (fsInfo && LINUX_PSEUDO_FS_MAGICS.has(Number(fsInfo.type))) {
              throw refused('Path is inside protected data')
            }
          } catch (err) {
            if (err?.code === 'bot/refused') throw err
          }
        }
      } else if (fdObjectPath === null && (plat === 'darwin' || plat === 'win32')) {
        fdObjectPath = nativeFdPathOf(handle.fd, plat)
      }

      if (fdObjectPath !== null) {
        if (fdObjectPath === '' || isWindowsDeviceNamespace(fdObjectPath, plat)) {
          throw refused('Path is outside the active workspace')
        }
        if (isUncPath(fdObjectPath, plat) && !withinAllowedRoots(fdObjectPath, anchorRoots)) {
          throw refused('Path is outside the active workspace')
        }
        if (isPseudoFilesystemPath(fdObjectPath, plat)) {
          throw refused('Path is inside protected data')
        }
        const fdReal = plat === 'win32'
          ? fdObjectPath
          : await (rt.realBeyond ? rt.realBeyond(fdObjectPath) : rt.real(fdObjectPath)).catch(() => fdObjectPath)
        if (isPseudoFilesystemPath(fdReal, plat)) throw refused('Path is inside protected data')
        if (await isProtectedData(fdObjectPath) || await isProtectedData(fdReal) || await isPrivateOwned([fdObjectPath, fdReal], { self, base, lexical: plat === 'win32' })) {
          throw refused('Path is inside protected data')
        }
        if (outsideWorkspace) {
          if (!sameRootPath(fdReal, targetPath) && !sameRootPath(fdObjectPath, targetPath)) {
            throw refused('File changed while opening')
          }
        } else if (!withinAllowedRoots(fdReal, anchorRoots)) {
          throw refused('Path is outside the active workspace')
        }
        if (plat === 'linux') {
          try {
            const fsInfo = await statfsFn(fdReal)
            if (fsInfo && LINUX_PSEUDO_FS_MAGICS.has(Number(fsInfo.type))) {
              throw refused('Path is inside protected data')
            }
          } catch (err) {
            if (err?.code === 'bot/refused') throw err
          }
        }
      } else {
        // Fail closed for outside-workspace reads whenever the kernel cannot directly
        // prove the open descriptor's location (avoids multi-phase realpath/lstat races).
        if (outsideWorkspace) throw refused('File cannot be verified safely')
        let folded
        try {
          folded = await realpath(targetPath)
        } catch {
          throw refused('File changed while opening')
        }
        if (isPseudoFilesystemPath(folded, plat) || await isProtectedData(folded) || await isPrivateOwned([folded], { self, base })) {
          throw refused('Path is inside protected data')
        }
        if (!withinAllowedRoots(folded, anchorRoots)) {
          throw refused('Path is outside the active workspace')
        }
        let probe
        try {
          probe = await lstat(folded, { bigint: true })
        } catch {
          throw refused('File changed while opening')
        }
        if (!probe.isFile() || probe.ino === 0n || probe.dev !== own.dev || probe.ino !== own.ino) {
          throw refused('File changed while opening')
        }
      }
      return {
        handle,
        size: Number(own.size),
        mtimeMs: Math.round(Number(own.mtimeMs)),
      }
    } catch (error) {
      await handle.close().catch(() => {})
      throw error
    }
  }

  // Guard outside-workspace OS reveal before handing a path to Finder/Explorer/xdg-open:
  // refuse protected/private/pseudo ancestors, symlink-swapped parents, and non-sticky
  // world-writable directories, and verify regular-file targets through `openVerifiedFile`.
  const assertSafeOutsideReveal = async (target, isDirectory, { self, base, preOpened = null } = {}) => {
    const plat = typeof hooks.platform === 'string' ? hooks.platform : process.platform
    const parent = dirname(target)
    if (
      isPseudoFilesystemPath(target, plat)
      || isPseudoFilesystemPath(parent, plat)
      || await isProtectedData(target)
      || await isProtectedData(parent)
      || await isPrivateOwned([target, parent], { self, base, lexical: plat === 'win32' })
    ) {
      throw refused('Path is inside protected data')
    }
    if (process.platform !== 'win32' && !preOpened) {
      let cur = target
      for (;;) {
        let st
        try {
          st = await lstat(cur)
        } catch {
          throw refused('File changed while opening')
        }
        if (st.isSymbolicLink()) throw refused('File changed while opening')
        if (st.isDirectory() && (st.mode & 0o002) !== 0 && (st.mode & 0o1000) === 0) {
          throw refused('Path cannot be safely revealed')
        }
        const next = dirname(cur)
        if (next === cur) break
        cur = next
      }
    }
    if (!isDirectory && !preOpened) {
      const verified = await openVerifiedFile(target, { outsideWorkspace: true, self, base })
      await verified.handle.close().catch(() => {})
    }
  }

  // Read-only / reveal target resolution aligned with DSH's `WorkspaceFiles.read`:
  // relative paths and explicit-`root` requests stay strictly confined to `allowedRoots`,
  // while unrooted explicit absolute paths (and `~/...`) may read or reveal regular files
  // outside the workspace as long as they are not Windows device/UNC escapes, Linux
  // pseudo-filesystems, Private Bot folders, or protected host data.
  const resolveReadTarget = async (realRoot, inputPath = '', allowedRoots = [], { hasExplicitRoot = false, primaryError = null, self, allowOutside = false } = {}) => {
    const plat = typeof hooks.platform === 'string' ? hooks.platform : process.platform
    const raw = typeof inputPath === 'string' ? inputPath : ''
    if (raw.includes('\0')) throw invalid('Invalid file path')
    const expanded = expandReadPath(raw, hasExplicitRoot || !allowOutside)
    if (isWindowsDeviceNamespace(expanded, plat)) throw refused('Path is outside the active workspace')
    const absInput = isAbsolute(expanded)
    const base = realRoot ?? undefined
    const mustBeInWorkspace = !allowOutside || !absInput || hasExplicitRoot

    if (plat === 'win32') {
      // On Windows, resolve and open ALL read/reveal targets (both in-workspace and
      // outside-workspace) purely handle-relative via `CreateFileW(root)` + `NtOpenFile`
      // (`FILE_OPEN_REPARSE_POINT` + `FSCTL_GET_REPARSE_POINT` target validation), with
      // ZERO absolute-path `lstat`/`realpath` calls and purely lexical privacy checks.
      if (mustBeInWorkspace && realRoot === null) {
        throw primaryError ?? notFound('Workspace folder does not exist')
      }
      const candidate = expanded === ''
        ? realRoot
        : (absInput ? resolve(expanded) : resolve(realRoot, expanded))
      if (!absInput && !withinRoot(candidate, realRoot)) {
        throw refused('Path is outside the active workspace')
      }
      if (isUncPath(expanded, 'win32') && !withinAllowedRoots(candidate, allowedRoots)) {
        throw refused('Path is outside the active workspace')
      }
      if (await isProtectedData(candidate) || await isPrivateOwned([expanded, candidate], { self, base, lexical: true })) {
        throw refused('Path is inside protected data')
      }
      const winOpener = resolveWinNoReparseOpener()
      if (!winOpener) throw refused('File cannot be verified safely')
      let preOpened
      try {
        preOpened = await winOpener(candidate, allowedRoots, { allowDir: true, followReparse: true })
      } catch (error) {
        if (error?.code === 'bot/not-found') {
          // Verify whether the nearest existing ancestor (e.g. a Windows 8.3 short alias
          // like `RUNNER~1`) resolves inside protected/private data or outside allowed roots.
          let insideAllowed = withinAllowedRoots(candidate, allowedRoots)
          let cur = dirname(candidate)
          for (let hops = 0; hops < 64 && cur && cur !== dirname(cur); hops += 1) {
            try {
              const probe = await winOpener(cur, allowedRoots, { allowDir: true, followReparse: true })
              const probePath = probe?.fdPath
              await probe?.handle?.close?.().catch(() => {})
              if (probePath) {
                if (await isProtectedData(probePath) || await isPrivateOwned([probePath], { self, base, lexical: true })) {
                  throw refused('Path is inside protected data')
                }
                if (withinAllowedRoots(probePath, allowedRoots)) insideAllowed = true
              }
              break
            } catch (probeErr) {
              if (probeErr?.code === 'bot/refused') throw probeErr
              if (probeErr?.code !== 'bot/not-found') break
              cur = dirname(cur)
            }
          }
          if (mustBeInWorkspace && !insideAllowed) throw refused('Path is outside the active workspace')
        }
        throw error
      }
      try {
        const realTarget = preOpened?.fdPath
        if (!realTarget || isWindowsDeviceNamespace(realTarget, 'win32')) {
          throw refused('Path is outside the active workspace')
        }
        if (isUncPath(realTarget, 'win32') && !withinAllowedRoots(realTarget, allowedRoots)) {
          throw refused('Path is outside the active workspace')
        }
        if (await isProtectedData(realTarget) || await isPrivateOwned([expanded, realTarget], { self, base, lexical: true })) {
          throw refused('Path is inside protected data')
        }
        const keepSelectedRoot = (hasExplicitRoot || !absInput) && realRoot !== null && withinRoot(realTarget, realRoot)
        const targetRoot = keepSelectedRoot ? realRoot : deepestAllowedRoot(realTarget, allowedRoots, realRoot)
        if (mustBeInWorkspace && targetRoot === null) {
          throw refused('Path is outside the active workspace')
        }
        if (targetRoot !== null) {
          return { target: realTarget, targetRoot, outsideWorkspace: false, preOpened }
        }
        return { target: realTarget, targetRoot: null, outsideWorkspace: true, preOpened }
      } catch (error) {
        await preOpened?.handle?.close?.().catch(() => {})
        throw error
      }
    }

    if (mustBeInWorkspace) {
      if (realRoot === null) throw primaryError ?? notFound('Workspace folder does not exist')
      const target = await resolveSafeTarget(realRoot, expanded, allowedRoots)
      if (await isPrivateOwned([expanded, target], { self, base })) {
        throw refused('Path is inside protected data')
      }
      const keepSelectedRoot = (hasExplicitRoot || !absInput) && withinRoot(target, realRoot)
      const targetRoot = keepSelectedRoot ? realRoot : (deepestAllowedRoot(target, allowedRoots, realRoot) ?? realRoot)
      return { target, targetRoot, outsideWorkspace: false, preOpened: null }
    }
    const candidate = resolve(expanded)
    if (isPseudoFilesystemPath(expanded, plat) || isPseudoFilesystemPath(candidate, plat)) {
      throw refused('Path is inside protected data')
    }
    if (await isProtectedData(candidate) || await isPrivateOwned([expanded, candidate], { self, base })) {
      throw refused('Path is inside protected data')
    }
    let realTarget
    try {
      realTarget = await realpath(candidate)
    } catch {
      const beyond = await (rt.realBeyond ? rt.realBeyond(candidate) : rt.real(candidate))
      if (isPseudoFilesystemPath(beyond, plat) || await isProtectedData(beyond) || await isPrivateOwned([beyond], { self, base })) {
        throw refused('Path is inside protected data')
      }
      throw notFound('File or folder not found')
    }
    if (isPseudoFilesystemPath(realTarget, plat) || await isProtectedData(realTarget) || await isPrivateOwned([realTarget], { self, base })) {
      throw refused('Path is inside protected data')
    }
    const targetRoot = deepestAllowedRoot(realTarget, allowedRoots, realRoot)
    if (targetRoot !== null) {
      return { target: realTarget, targetRoot, outsideWorkspace: false, preOpened: null }
    }
    return { target: realTarget, targetRoot: null, outsideWorkspace: true, preOpened: null }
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

    const isWatchedPathProtected = (rootWatch, rel) => {
      const scope = rootWatch.protectedScope
      if (!rel || !scope) return false
      const abs = resolve(rootWatch.root, rel)
      if (scope.appShellRoots.some(dir => withinRoot(abs, dir))) return true
      for (const entry of scope.dataRoots) {
        if (!withinRoot(abs, entry.dir)) continue
        if (entry.exemptWorkspace && withinRoot(abs, entry.exemptWorkspace)) continue
        return true
      }
      return false
    }

    const queueChange = (rootWatch, rel) => {
      if (rootWatch.closed || disposed) return
      if (rel && (isIgnoredWatchRel(rel) || isWatchedPathProtected(rootWatch, rel))) return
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
        if (isWatchedPathProtected(rootWatch, toPosixRel(rootWatch.root, join(dirAbs, entry.name)))) continue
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

    const protectedScope = await collectProtectedWatchScope()
    if (disposed) throw refused('Host is shutting down')
    const rootKey = rootKeyOf(realRoot)

    // Reuse or replace an existing watch session id.
    const existingSession = requestedId ? watchSessions.get(requestedId) : undefined
    if (existingSession && existingSession.rootKey === rootKey && !existingSession.closed) {
      const rootWatch = rootWatches.get(rootKey)
      if (rootWatch && !rootWatch.closed) {
        rootWatch.protectedScope = protectedScope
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
        protectedScope,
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
    } else {
      rootWatch.protectedScope = protectedScope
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

  const mintMediaToken = ({ target, root, outsideWorkspace = false, self, sessionId, botId, mime, kind, name, size, mtimeMs, downloadOnly = false }) => {
    const now = Date.now()
    pruneExpiredMediaTokens(now)
    for (const [existingToken, entry] of mediaTokens.entries()) {
      if (
        entry.target === target
        && entry.root === root
        && entry.outsideWorkspace === outsideWorkspace
        && entry.self === self
        && entry.sessionId === sessionId
        && entry.botId === botId
        && entry.mime === mime
        && entry.size === size
        && entry.mtimeMs === mtimeMs
        && Boolean(entry.downloadOnly) === Boolean(downloadOnly)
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
      outsideWorkspace,
      self,
      sessionId,
      botId,
      mime,
      kind,
      name,
      size,
      mtimeMs,
      downloadOnly: Boolean(downloadOnly),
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
    let forceDownload = false
    try {
      const parsedUrl = new URL(request.url, 'http://localhost')
      token = parsedUrl.searchParams.get('token') ?? ''
      forceDownload = parsedUrl.searchParams.get('download') === '1'
    } catch {
      token = ''
      forceDownload = false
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
    const isOutside = entry.outsideWorkspace === true
    if (isOutside) {
      const requestHost = request?.headers?.get?.('host') ?? undefined
      if (!canAccessOutsideWorkspace({ requestOrigin: request?.url, requestHost })) {
        mediaTokens.delete(token)
        return new Response('Forbidden', { status: 403, headers: { 'cache-control': 'no-store' } })
      }
      try {
        await rt.load()
      } catch {
        mediaTokens.delete(token)
        return new Response('Forbidden', { status: 403, headers: { 'cache-control': 'no-store' } })
      }
      if (disposed) {
        return new Response('Host is shutting down', { status: 503, headers: { 'cache-control': 'no-store' } })
      }
    } else {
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
    }
    let fh = null
    try {
      const opened = await openVerifiedFile(entry.target, {
        anchorRoots: isOutside ? [] : [entry.root],
        outsideWorkspace: isOutside,
        self: entry.self,
        base: isOutside ? undefined : entry.root,
      })
      fh = opened.handle
      if (disposed) {
        await fh.close().catch(() => {})
        return new Response('Host is shutting down', { status: 503, headers: { 'cache-control': 'no-store' } })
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

      const size = opened.size
      const asAttachment = forceDownload || entry.downloadOnly === true
      // For inline preview tokens (PDF/image/font buffered via fetch/img/FontFace), re-check
      // size cap and version on the opened fd so a file swapped with a huge replacement after
      // token issuance cannot bypass MAX_STREAM_PREVIEW_BYTES.
      if (!asAttachment && (entry.kind === 'pdf' || entry.kind === 'image' || entry.kind === 'font')) {
        const previewCap = entry.kind === 'font' ? MAX_BINARY_BYTES : MAX_STREAM_PREVIEW_BYTES
        if (size > previewCap) {
          await fh.close().catch(() => {})
          return new Response('Payload too large', { status: 413, headers: { 'cache-control': 'no-store' } })
        }
        if (opened.mtimeMs !== entry.mtimeMs || size !== entry.size) {
          await fh.close().catch(() => {})
          return new Response('File changed', { status: 409, headers: { 'cache-control': 'no-store' } })
        }
      }
      const baseHeaders = {
        'content-type': entry.downloadOnly ? 'application/octet-stream' : entry.mime,
        'content-disposition': buildContentDisposition(entry.name, asAttachment ? 'attachment' : 'inline'),
        'accept-ranges': 'bytes',
        'cache-control': 'private, no-store',
        'x-content-type-options': 'nosniff',
        'content-security-policy': 'sandbox',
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
    } catch (error) {
      if (fh !== null) await fh.close().catch(() => {})
      if (error?.code === 'bot/refused') {
        mediaTokens.delete(token)
        return new Response('Forbidden', { status: 403, headers: { 'cache-control': 'no-store' } })
      }
      mediaTokens.delete(token)
      return new Response('Not found', { status: 404, headers: { 'cache-control': 'no-store' } })
    }
  }

  async function workspaceEndpoint(name, body = {}, signal, meta = {}) {
    if (name === 'changes') return changesDetail(body, signal)
    if (name === 'unwatch') return unwatchWorkspace(body)
    if (name === 'search' && body.cancel === true) return searcher.cancel(body.searchId)
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
    const botIdHint = typeof body.botId === 'string' ? body.botId.trim() : ''
    const requestedRoot = typeof body.root === 'string' ? body.root.trim() : ''
    const targetHint = (name === 'read' || name === 'open') && typeof body.path === 'string' ? body.path : ''
    const hasExpectedRoot = typeof body.expectedRoot === 'string' && body.expectedRoot !== ''
    const hasExplicitRoot = requestedRoot !== '' || hasExpectedRoot
    const allowOutside = canAccessOutsideWorkspace(meta)
    const allowMissingPrimaryOutside = allowOutside
      && (name === 'read' || (name === 'open' && body.action !== 'open'))
      && !hasExplicitRoot
      && targetHint !== ''
      && !targetHint.includes('\0')
      && isAbsolute(expandReadPath(targetHint, false))
    let realRoot
    let roots
    let primaryError = null
    try {
      ({ root: realRoot, roots } = await resolveSelectedRoot(sessionId, requestedRoot, targetHint, botIdHint))
    } catch (error) {
      if (name === 'list' && (body.path ?? '') === '' && requestedRoot === '' && error?.code === 'bot/not-found') {
        const fallback = rt.teamFolder() ?? resolve(rt.defaultTeamFolder())
        const fallbackName = basename(fallback) || fallback
        const extraRoots = Array.isArray(error.extraRoots) ? error.extraRoots : []
        return { root: fallback, rootName: fallbackName, roots: [{ path: fallback, name: fallbackName, primary: true }, ...extraRoots], path: '', entries: [], truncated: false, missing: true }
      }
      if (allowMissingPrimaryOutside && (error?.code === 'bot/not-found' || error?.code === 'bot/refused')) {
        realRoot = null
        roots = Array.isArray(error.extraRoots) ? error.extraRoots : []
        primaryError = error
      } else {
        throw error
      }
    }

    if (hasExpectedRoot) {
      const matchedExpected = realRoot ? await matchAuthorizedRoot(body.expectedRoot, [{ path: realRoot }]) : null
      if (!matchedExpected) {
        throw Object.assign(new Error('Workspace folder changed'), { code: 'bot/stale' })
      }
    }

    const allowedRoots = roots.map(entry => entry.path)
    const verifiedSelf = verifiedSelfFor(sessionId)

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
      let target
      let targetRoot
      let outsideWorkspace = false
      let preOpened = null
      if (action === 'reveal') {
        ({ target, targetRoot, outsideWorkspace, preOpened } = await resolveReadTarget(
          realRoot,
          body.path ?? '',
          allowedRoots,
          { hasExplicitRoot, primaryError, self: verifiedSelf, allowOutside },
        ))
      } else {
        target = await resolveSafeTarget(realRoot, body.path ?? '', allowedRoots)
        if (await isPrivateOwned([body.path ?? '', target], { self: verifiedSelf, base: realRoot ?? undefined })) {
          throw refused('Path is inside protected data')
        }
        targetRoot = deepestAllowedRoot(target, allowedRoots, realRoot) ?? realRoot
      }
      let isDirectory
      try {
        if (preOpened) {
          isDirectory = preOpened.isDirectory === true
        } else {
          const info = await lstat(target)
          isDirectory = info.isDirectory()
          if (!isDirectory && !info.isFile()) throw invalid('Path is neither a file nor a folder')
        }
        if (outsideWorkspace) {
          await assertSafeOutsideReveal(target, isDirectory, { self: verifiedSelf, base: realRoot ?? undefined, preOpened })
        }
      } finally {
        await preOpened?.handle?.close?.().catch(() => {})
      }
      if (typeof rt.openWorkspacePath === 'function') {
        await rt.openWorkspacePath({ target, root: targetRoot, action, isDirectory, strictReveal: outsideWorkspace })
      } else {
        await openOsPath(target, action, isDirectory, { strictReveal: outsideWorkspace })
      }
      return {
        ok: true,
        action,
        path: outsideWorkspace ? target : toPosixRel(targetRoot, target),
        ...(outsideWorkspace ? { outsideWorkspace: true } : {}),
      }
    }

    if (name === 'read') {
      if (typeof body.path !== 'string' || body.path === '') throw invalid('A file path is required')
      const { target, targetRoot, outsideWorkspace, preOpened } = await resolveReadTarget(
        realRoot,
        body.path,
        allowedRoots,
        { hasExplicitRoot, primaryError, self: verifiedSelf, allowOutside },
      )
      const fileName = basename(target) || (targetRoot ? basename(targetRoot) || targetRoot : target)
      const relPath = outsideWorkspace ? target : toPosixRel(targetRoot, target)
      const withRoot = payload => (outsideWorkspace
        ? { ...payload, root: null, outsideWorkspace: true }
        : { ...payload, root: targetRoot })
      if (preOpened) {
        if (preOpened.isDirectory) {
          await preOpened.handle?.close?.().catch(() => {})
          return withRoot({ kind: 'dir', name: fileName, path: relPath })
        }
      } else {
        const targetInfo = await lstat(target)
        if (targetInfo.isDirectory()) {
          const dirReal = await realpath(target).catch(() => null)
          if (
            dirReal === null
            || !sameRootPath(dirReal, target)
            || isPseudoFilesystemPath(dirReal)
            || await isProtectedData(dirReal)
            || await isPrivateOwned([dirReal], { self: verifiedSelf, base: realRoot ?? undefined })
          ) {
            throw refused('Path is inside protected data')
          }
          return withRoot({ kind: 'dir', name: fileName, path: relPath })
        }
        if (!targetInfo.isFile()) throw invalid('Path is not a file')
      }
      const ext = extname(fileName).toLowerCase()
      const opened = await openVerifiedFile(target, {
        anchorRoots: allowedRoots,
        outsideWorkspace,
        self: verifiedSelf,
        base: realRoot ?? undefined,
        preOpened,
      })
      try {
        const fileSize = opened.size
        const mtimeMs = opened.mtimeMs
        const makeMediaUrl = (mime, kind, { downloadOnly = false } = {}) => {
          const token = mintMediaToken({
            target,
            root: targetRoot,
            outsideWorkspace,
            self: verifiedSelf,
            sessionId,
            botId: botIdHint,
            mime,
            kind,
            name: fileName,
            size: fileSize,
            mtimeMs,
            downloadOnly,
          })
          return downloadOnly
            ? `api/bot/workspace-media?token=${encodeURIComponent(token)}&download=1`
            : `api/bot/workspace-media?token=${encodeURIComponent(token)}`
        }
        const makeDownloadUrl = () => makeMediaUrl('application/octet-stream', 'download', { downloadOnly: true })
        const readVerifiedSqlite = async () => {
          if (fileSize > MAX_SQLITE_INPUT_BYTES) {
            throw Object.assign(new Error('SQLite database exceeds preview size limit'), { code: 'preview/too-large', maxBytes: MAX_SQLITE_INPUT_BYTES })
          }
          const dbRead = await readBoundedFromHandle(opened.handle, MAX_SQLITE_INPUT_BYTES, 0, fileSize)
          if (dbRead.truncated) {
            throw Object.assign(new Error('SQLite database exceeds preview size limit'), { code: 'preview/too-large', maxBytes: MAX_SQLITE_INPUT_BYTES })
          }
          const readSidecar = async (sidecarPath, maxBytes) => {
            let sideOpened = null
            try {
              sideOpened = await openVerifiedFile(sidecarPath, {
                anchorRoots: allowedRoots,
                outsideWorkspace,
                self: verifiedSelf,
                base: realRoot ?? undefined,
              })
              if (sideOpened.size > maxBytes) return { status: 'too-large', size: sideOpened.size }
              const sideRead = await readBoundedFromHandle(sideOpened.handle, maxBytes, 0, sideOpened.size)
              if (sideRead.truncated) return { status: 'too-large', size: sideOpened.size }
              return { status: 'ok', bytes: sideRead.bytes }
            } catch (err) {
              if (err?.code === 'ENOENT' || err?.code === 'bot/not-found') return { status: 'missing' }
              return { status: 'unsafe' }
            } finally {
              await sideOpened?.handle?.close?.().catch(() => {})
            }
          }
          return await parseSqliteFile(target, fileSize, {
            dbBytes: dbRead.bytes,
            readSidecar,
            signal,
          })
        }

        if (ext === '.pdf') {
          if (fileSize <= MAX_BINARY_BYTES) {
            const { bytes, truncated } = await readBoundedFromHandle(opened.handle, MAX_BINARY_BYTES, 0, fileSize)
            if (!truncated) {
              return withRoot({ kind: 'pdf', name: fileName, path: relPath, size: bytes.length, mtimeMs, mime: 'application/pdf', base64: bytes.toString('base64') })
            }
          }
          if (fileSize <= MAX_STREAM_PREVIEW_BYTES) {
            return withRoot({
              kind: 'pdf',
              name: fileName,
              path: relPath,
              size: fileSize,
              mtimeMs,
              mime: 'application/pdf',
              mediaUrl: makeMediaUrl('application/pdf', 'pdf'),
              downloadUrl: makeDownloadUrl(),
            })
          }
          return withRoot({ kind: 'too-large', name: fileName, path: relPath, size: fileSize, maxBytes: MAX_STREAM_PREVIEW_BYTES, downloadUrl: makeDownloadUrl() })
        }

        if (IMAGE_MIMES.has(ext) && ext !== '.svg') {
          const mime = IMAGE_MIMES.get(ext)
          if (fileSize <= MAX_BINARY_BYTES) {
            const { bytes, truncated } = await readBoundedFromHandle(opened.handle, MAX_BINARY_BYTES, 0, fileSize)
            if (!truncated) {
              return withRoot({ kind: 'image', name: fileName, path: relPath, size: bytes.length, mtimeMs, mime, base64: bytes.toString('base64') })
            }
          }
          if (fileSize <= MAX_STREAM_PREVIEW_BYTES) {
            return withRoot({
              kind: 'image',
              name: fileName,
              path: relPath,
              size: fileSize,
              mtimeMs,
              mime,
              mediaUrl: makeMediaUrl(mime, 'image'),
              downloadUrl: makeDownloadUrl(),
            })
          }
          return withRoot({ kind: 'too-large', name: fileName, path: relPath, size: fileSize, maxBytes: MAX_STREAM_PREVIEW_BYTES, downloadUrl: makeDownloadUrl() })
        }

        if (VIDEO_MIMES.has(ext) || AUDIO_MIMES.has(ext)) {
          const isVideo = VIDEO_MIMES.has(ext)
          const mime = isVideo ? VIDEO_MIMES.get(ext) : AUDIO_MIMES.get(ext)
          const kind = isVideo ? 'video' : 'audio'
          return withRoot({
            kind,
            name: fileName,
            path: relPath,
            size: fileSize,
            mtimeMs,
            mime,
            ext,
            mediaUrl: makeMediaUrl(mime, kind),
            downloadUrl: makeDownloadUrl(),
          })
        }

        if (FONT_MIMES.has(ext)) {
          const mime = FONT_MIMES.get(ext)
          if (fileSize <= MAX_FONT_INLINE_BYTES) {
            const { bytes, truncated } = await readBoundedFromHandle(opened.handle, MAX_FONT_INLINE_BYTES, 0, fileSize)
            if (!truncated) {
              return withRoot({ kind: 'font', ext, name: fileName, path: relPath, size: bytes.length, mtimeMs, mime, base64: bytes.toString('base64'), downloadUrl: makeDownloadUrl() })
            }
          }
          if (fileSize <= MAX_BINARY_BYTES) {
            return withRoot({ kind: 'font', ext, name: fileName, path: relPath, size: fileSize, mtimeMs, mime, mediaUrl: makeMediaUrl(mime, 'font'), downloadUrl: makeDownloadUrl() })
          }
          return withRoot({ kind: 'too-large', name: fileName, path: relPath, size: fileSize, maxBytes: MAX_BINARY_BYTES, downloadUrl: makeDownloadUrl() })
        }

        if (ARCHIVE_ZIP_EXTS.has(ext) || ARCHIVE_TAR_EXTS.has(ext) || isTarGzFile(fileName)) {
          if (fileSize > MAX_ARCHIVE_INPUT_BYTES) {
            return withRoot({ kind: 'too-large', name: fileName, path: relPath, size: fileSize, maxBytes: MAX_ARCHIVE_INPUT_BYTES, downloadUrl: makeDownloadUrl() })
          }
          try {
            const { bytes, truncated } = await readBoundedFromHandle(opened.handle, MAX_ARCHIVE_INPUT_BYTES, 0, fileSize)
            if (truncated) {
              return withRoot({ kind: 'too-large', name: fileName, path: relPath, size: fileSize, maxBytes: MAX_ARCHIVE_INPUT_BYTES, downloadUrl: makeDownloadUrl() })
            }
            const isZip = ARCHIVE_ZIP_EXTS.has(ext)
            let tarBytes = null
            let gzTruncated = false
            let entriesMap
            if (isZip) {
              entriesMap = readZipDirectory(bytes, MAX_BINARY_BYTES, { includeDirs: true })
            } else if (isTarGzFile(fileName)) {
              const gz = await gunzipBounded(bytes, MAX_TAR_DECOMPRESSED_BYTES)
              tarBytes = gz.bytes
              gzTruncated = gz.truncated
              entriesMap = readTarDirectory(tarBytes, { allowTruncated: gzTruncated })
            } else {
              tarBytes = bytes
              entriesMap = readTarDirectory(tarBytes)
            }
            const rawArchiveEntry = typeof body.archiveEntry === 'string' ? body.archiveEntry.trim() : ''
            let wantedEntry = ''
            if (rawArchiveEntry !== '') {
              try {
                wantedEntry = normalizeArchivePath(rawArchiveEntry)
              } catch {
                throw invalid('Invalid archive entry path')
              }
              if (wantedEntry === '') throw invalid('Invalid archive entry path')
            }
            if (wantedEntry !== '') {
              const member = entriesMap.get(wantedEntry)
              if (!member || member.isDir || member.isRegular === false) throw notFound('Archive entry not found')
              const memberSize = member.uncompSize ?? member.size ?? 0
              if (member.oversized || memberSize > MAX_BINARY_BYTES) {
                return withRoot({
                  kind: 'too-large',
                  name: posixPath.basename(wantedEntry) || wantedEntry,
                  path: wantedEntry,
                  archivePath: relPath,
                  archiveEntry: wantedEntry,
                  size: memberSize,
                  maxBytes: MAX_BINARY_BYTES,
                })
              }
              const memberBytes = isZip
                ? readZipEntryBuffer(bytes, member)
                : tarBytes.subarray(member.dataStart, member.dataEnd)
              const memberName = posixPath.basename(wantedEntry) || wantedEntry
              return withRoot(classifyExtractedBuffer(memberBytes, memberName, wantedEntry, {
                extra: { archivePath: relPath, archiveEntry: wantedEntry },
              }))
            }
            const fmtLabel = isZip ? ext.slice(1).toUpperCase() : (isTarGzFile(fileName) ? 'TAR.GZ' : 'TAR')
            return withRoot({
              ...buildArchiveListing(entriesMap, {
                format: fmtLabel,
                truncated: gzTruncated || entriesMap.truncated === true,
                maxPreviewBytes: MAX_BINARY_BYTES,
              }),
              ext,
              name: fileName,
              path: relPath,
              size: fileSize,
              mtimeMs,
              downloadUrl: makeDownloadUrl(),
            })
          } catch (error) {
            if (error?.code === 'bot/not-found' || error?.code === 'bot/invalid') throw error
            if (typeof body.archiveEntry === 'string' && body.archiveEntry.trim() !== '') {
              throw refused(error?.message || 'Unable to read archive entry')
            }
            // Fall through to binary inspector for corrupt or non-standard archives.
          }
        }

        if (ext === '.gz' && !isTarGzFile(fileName)) {
          if (fileSize <= MAX_ARCHIVE_INPUT_BYTES) {
            try {
              const { bytes, truncated } = await readBoundedFromHandle(opened.handle, MAX_ARCHIVE_INPUT_BYTES, 0, fileSize)
              if (!truncated) {
                const innerName = fileName.slice(0, -3) || fileName
                const innerExt = extname(innerName).toLowerCase()
                const isBinaryInner = innerExt === '.pdf' || (IMAGE_MIMES.has(innerExt) && innerExt !== '.svg') || FONT_MIMES.has(innerExt) || NOTEBOOK_EXTS.has(innerExt)
                const decompressCap = isBinaryInner ? MAX_BINARY_BYTES : MAX_TEXT_BYTES
                const gz = await gunzipBounded(bytes, decompressCap + 1)
                const gzHitCap = gz.truncated || gz.bytes.length > decompressCap
                const innerBytes = gz.bytes.length > decompressCap ? gz.bytes.subarray(0, decompressCap) : gz.bytes
                const preview = classifyExtractedBuffer(innerBytes, innerName, relPath, {
                  streamTruncated: gzHitCap,
                  extra: {
                    name: fileName,
                    size: fileSize,
                    mtimeMs,
                    decompressedFrom: '.gz',
                    downloadUrl: makeDownloadUrl(),
                  },
                })
                return withRoot(preview)
              }
            } catch { /* fall through to binary inspector */ }
          }
        }

        if (EPUB_EXTS.has(ext)) {
          if (fileSize > MAX_OFFICE_INPUT_BYTES) {
            return withRoot({ kind: 'too-large', name: fileName, path: relPath, size: fileSize, maxBytes: MAX_OFFICE_INPUT_BYTES, downloadUrl: makeDownloadUrl() })
          }
          try {
            const { bytes, truncated } = await readBoundedFromHandle(opened.handle, MAX_OFFICE_INPUT_BYTES, 0, fileSize)
            if (!truncated) {
              return withRoot({
                ...parseEpubBuffer(bytes),
                ext,
                name: fileName,
                path: relPath,
                size: fileSize,
                mtimeMs,
                downloadUrl: makeDownloadUrl(),
              })
            }
          } catch { /* fall through to binary inspector */ }
        }

        if (NOTEBOOK_EXTS.has(ext)) {
          if (fileSize > MAX_NOTEBOOK_INPUT_BYTES) {
            return withRoot({ kind: 'too-large', name: fileName, path: relPath, size: fileSize, maxBytes: MAX_NOTEBOOK_INPUT_BYTES, downloadUrl: makeDownloadUrl() })
          }
          try {
            const { bytes, truncated } = await readBoundedFromHandle(opened.handle, MAX_NOTEBOOK_INPUT_BYTES, 0, fileSize)
            if (!truncated) {
              const nb = parseNotebookBuffer(bytes)
              const sourceText = bytes.length <= MAX_TEXT_BYTES ? bytes.toString('utf8') : undefined
              return withRoot({
                ...nb,
                ext,
                name: fileName,
                path: relPath,
                size: fileSize,
                mtimeMs,
                ...(sourceText !== undefined ? { text: sourceText } : {}),
                downloadUrl: makeDownloadUrl(),
              })
            }
          } catch { /* fall through to JSON/code preview */ }
        }

        if (EMAIL_EXTS.has(ext)) {
          if (fileSize > MAX_EMAIL_INPUT_BYTES) {
            return withRoot({ kind: 'too-large', name: fileName, path: relPath, size: fileSize, maxBytes: MAX_EMAIL_INPUT_BYTES, downloadUrl: makeDownloadUrl() })
          }
          try {
            const { bytes, truncated } = await readBoundedFromHandle(opened.handle, MAX_EMAIL_INPUT_BYTES, 0, fileSize)
            if (!truncated) {
              const email = await parseEmailBuffer(bytes)
              const sourceText = bytes.length <= MAX_TEXT_BYTES ? bytes.toString('utf8') : undefined
              return withRoot({
                ...email,
                ext,
                name: fileName,
                path: relPath,
                size: fileSize,
                mtimeMs,
                ...(sourceText !== undefined ? { text: sourceText } : {}),
                downloadUrl: makeDownloadUrl(),
              })
            }
          } catch { /* fall through to raw text preview */ }
        }

        if (SQLITE_EXTS.has(ext)) {
          if (fileSize > MAX_SQLITE_INPUT_BYTES) {
            return withRoot({ kind: 'too-large', name: fileName, path: relPath, size: fileSize, maxBytes: MAX_SQLITE_INPUT_BYTES, downloadUrl: makeDownloadUrl() })
          }
          try {
            const { bytes: head } = await readBoundedFromHandle(opened.handle, 64, 0, fileSize)
            if (sniffFileSignature(head)?.kind === 'sqlite') {
              const parsed = await readVerifiedSqlite()
              return withRoot({
                kind: 'spreadsheet',
                ext,
                name: fileName,
                path: relPath,
                size: fileSize,
                mtimeMs,
                downloadUrl: makeDownloadUrl(),
                ...parsed,
              })
            }
          } catch (error) {
            if (error?.code === 'bot/aborted') throw error
            if (error?.code === 'preview/too-large') {
              return withRoot({ kind: 'too-large', name: fileName, path: relPath, size: fileSize, maxBytes: error.maxBytes ?? MAX_SQLITE_INPUT_BYTES, downloadUrl: makeDownloadUrl() })
            }
            /* fall through to text/binary detection */
          }
        }

        if (OFFICE_EXTS.has(ext)) {
          if (fileSize > MAX_OFFICE_INPUT_BYTES) {
            return withRoot({ kind: 'too-large', name: fileName, path: relPath, size: fileSize, maxBytes: MAX_OFFICE_INPUT_BYTES, downloadUrl: makeDownloadUrl() })
          }
          let officeBytes = null
          let officeTruncated = false
          const ensureOfficeBytes = async () => {
            if (officeBytes !== null) return { bytes: officeBytes, truncated: officeTruncated }
            const res = await readBoundedFromHandle(opened.handle, MAX_OFFICE_INPUT_BYTES, 0, fileSize)
            officeBytes = res.bytes
            officeTruncated = res.truncated
            return res
          }
          if ((XLSX_EXTS.has(ext) || ODS_EXTS.has(ext)) && body.format !== 'pdf') {
            try {
              const { bytes, truncated } = await ensureOfficeBytes()
              if (truncated) {
                return withRoot({ kind: 'too-large', name: fileName, path: relPath, size: fileSize, maxBytes: MAX_OFFICE_INPUT_BYTES, downloadUrl: makeDownloadUrl() })
              }
              const parsed = XLSX_EXTS.has(ext) ? await parseXlsxBuffer(bytes) : parseOdsBuffer(bytes)
              return withRoot({
                kind: 'spreadsheet',
                ext,
                name: fileName,
                path: relPath,
                size: fileSize,
                mtimeMs,
                downloadUrl: makeDownloadUrl(),
                ...parsed,
              })
            } catch {
              // Fall through to LibreOffice PDF conversion for encrypted or non-standard workbooks.
            }
          }
          if (body.format === 'native') {
            const { bytes, truncated } = await ensureOfficeBytes()
            if (!truncated) {
              const nativeDoc = tryNativeOfficePreviewFromBytes(bytes, ext, fileName, relPath, fileSize)
              if (nativeDoc) return withRoot({ ...nativeDoc, mtimeMs, downloadUrl: makeDownloadUrl() })
            }
          }
          try {
            const { bytes, truncated } = await ensureOfficeBytes()
            if (truncated) {
              return withRoot({ kind: 'too-large', name: fileName, path: relPath, size: fileSize, maxBytes: MAX_OFFICE_INPUT_BYTES, downloadUrl: makeDownloadUrl() })
            }
            const converted = typeof rt.convertOfficeToPdf === 'function'
              ? await rt.convertOfficeToPdf(target, ext, signal, bytes)
              : await convertOfficeToPdf(target, ext, signal, bytes)
            if (converted.status === 'ok') {
              return withRoot({
                kind: 'pdf',
                convertedFrom: ext,
                name: fileName,
                path: relPath,
                size: fileSize,
                mtimeMs,
                mime: 'application/pdf',
                base64: converted.bytes.toString('base64'),
              })
            }
            if (converted.status === 'too-large') {
              const nativeFallback = tryNativeOfficePreviewFromBytes(bytes, ext, fileName, relPath, fileSize)
              if (nativeFallback) return withRoot({ ...nativeFallback, mtimeMs, downloadUrl: makeDownloadUrl() })
              return withRoot({ kind: 'too-large', convertedFrom: ext, name: fileName, path: relPath, size: converted.size, maxBytes: converted.maxBytes, downloadUrl: makeDownloadUrl() })
            }
            const reason = converted.reason ?? classifyOfficeError(converted.error)
            if (reason !== 'encrypted') {
              const nativeFallback = tryNativeOfficePreviewFromBytes(bytes, ext, fileName, relPath, fileSize)
              if (nativeFallback) return withRoot({ ...nativeFallback, mtimeMs, downloadUrl: makeDownloadUrl() })
            }
            return withRoot({ kind: 'office-unavailable', ext, name: fileName, path: relPath, size: fileSize, reason, downloadUrl: makeDownloadUrl(), ...(converted.error ? { error: converted.error } : {}) })
          } catch (error) {
            if (error?.code === 'bot/aborted') throw error
            const reason = classifyOfficeError(error)
            if (reason !== 'encrypted' && officeBytes !== null && !officeTruncated) {
              const nativeFallback = tryNativeOfficePreviewFromBytes(officeBytes, ext, fileName, relPath, fileSize)
              if (nativeFallback) return withRoot({ ...nativeFallback, mtimeMs, downloadUrl: makeDownloadUrl() })
            }
            return withRoot({ kind: 'office-unavailable', ext, name: fileName, path: relPath, size: fileSize, reason, downloadUrl: makeDownloadUrl(), error: error?.message ?? String(error) })
          }
        }

        const rawOffset = body.offset === undefined ? 0 : Number(body.offset)
        if (!Number.isSafeInteger(rawOffset) || rawOffset < 0) throw invalid('offset must be a non-negative integer')
        const rawLimit = body.byteLimit === undefined ? MAX_TEXT_BYTES : Number(body.byteLimit)
        if (!Number.isSafeInteger(rawLimit) || rawLimit < 1) throw invalid('byteLimit must be a positive integer')
        const byteLimit = Math.min(rawLimit, MAX_TEXT_BYTES)
        const encodingHint = typeof body.encoding === 'string' ? body.encoding.trim() : ''

        const { bytes: rawBytes, truncated: rawTruncated } = await readBoundedFromHandle(opened.handle, byteLimit, rawOffset, fileSize)
        const decoded = decodeTextBytes(rawBytes, { offset: rawOffset, truncated: rawTruncated, encodingHint })
        if (rawOffset === 0 && !decoded.isBinary && ext === '') {
          const textSig = sniffFileSignature(rawBytes)
          if (textSig?.kind === 'pdf' && fileSize <= MAX_STREAM_PREVIEW_BYTES) {
            if (fileSize <= MAX_BINARY_BYTES) {
              const full = await readBoundedFromHandle(opened.handle, MAX_BINARY_BYTES, 0, fileSize)
              if (!full.truncated) {
                return withRoot({ kind: 'pdf', name: fileName, path: relPath, size: full.bytes.length, mtimeMs, mime: 'application/pdf', base64: full.bytes.toString('base64') })
              }
            }
            return withRoot({ kind: 'pdf', name: fileName, path: relPath, size: fileSize, mtimeMs, mime: 'application/pdf', mediaUrl: makeMediaUrl('application/pdf', 'pdf'), downloadUrl: makeDownloadUrl() })
          }
        }
        if (rawOffset === 0 && decoded.isBinary) {
          const sig = sniffFileSignature(rawBytes)
          if (sig?.kind === 'image' && fileSize <= MAX_STREAM_PREVIEW_BYTES) {
            if (fileSize <= MAX_BINARY_BYTES) {
              const full = await readBoundedFromHandle(opened.handle, MAX_BINARY_BYTES, 0, fileSize)
              if (!full.truncated) {
                return withRoot({ kind: 'image', name: fileName, path: relPath, size: full.bytes.length, mtimeMs, mime: sig.mime, base64: full.bytes.toString('base64') })
              }
            }
            return withRoot({ kind: 'image', name: fileName, path: relPath, size: fileSize, mtimeMs, mime: sig.mime, mediaUrl: makeMediaUrl(sig.mime, 'image'), downloadUrl: makeDownloadUrl() })
          }
          if (sig?.kind === 'pdf' && fileSize <= MAX_STREAM_PREVIEW_BYTES) {
            if (fileSize <= MAX_BINARY_BYTES) {
              const full = await readBoundedFromHandle(opened.handle, MAX_BINARY_BYTES, 0, fileSize)
              if (!full.truncated) {
                return withRoot({ kind: 'pdf', name: fileName, path: relPath, size: full.bytes.length, mtimeMs, mime: 'application/pdf', base64: full.bytes.toString('base64') })
              }
            }
            return withRoot({ kind: 'pdf', name: fileName, path: relPath, size: fileSize, mtimeMs, mime: 'application/pdf', mediaUrl: makeMediaUrl('application/pdf', 'pdf'), downloadUrl: makeDownloadUrl() })
          }
          if (sig?.kind === 'sqlite') {
            if (fileSize > MAX_SQLITE_INPUT_BYTES) {
              return withRoot({ kind: 'too-large', name: fileName, path: relPath, size: fileSize, maxBytes: MAX_SQLITE_INPUT_BYTES, downloadUrl: makeDownloadUrl() })
            }
            try {
              const parsed = await readVerifiedSqlite()
              return withRoot({ kind: 'spreadsheet', ext, name: fileName, path: relPath, size: fileSize, mtimeMs, downloadUrl: makeDownloadUrl(), ...parsed })
            } catch (error) {
              if (error?.code === 'bot/aborted') throw error
              if (error?.code === 'preview/too-large') {
                return withRoot({ kind: 'too-large', name: fileName, path: relPath, size: fileSize, maxBytes: error.maxBytes ?? MAX_SQLITE_INPUT_BYTES, downloadUrl: makeDownloadUrl() })
              }
              /* fall through to binary inspector */
            }
          }
          if (sig?.kind === 'font' && fileSize <= MAX_BINARY_BYTES) {
            if (fileSize <= MAX_FONT_INLINE_BYTES) {
              const full = await readBoundedFromHandle(opened.handle, MAX_FONT_INLINE_BYTES, 0, fileSize)
              if (!full.truncated) {
                return withRoot({ kind: 'font', ext, name: fileName, path: relPath, size: full.bytes.length, mtimeMs, mime: sig.mime, base64: full.bytes.toString('base64'), downloadUrl: makeDownloadUrl() })
              }
            }
            return withRoot({ kind: 'font', ext, name: fileName, path: relPath, size: fileSize, mtimeMs, mime: sig.mime, mediaUrl: makeMediaUrl(sig.mime, 'font'), downloadUrl: makeDownloadUrl() })
          }
          const hexPreview = buildHexPreview(rawBytes)
          return withRoot({
            kind: 'binary',
            name: fileName,
            path: relPath,
            size: fileSize,
            mtimeMs,
            ext,
            ...(sig?.label ? { detectedType: sig.label } : {}),
            ...(hexPreview.rows.length > 0 ? { hexPreview } : {}),
            downloadUrl: makeDownloadUrl(),
          })
        }
        const nextOffset = rawOffset + decoded.usedBytes
        const hasMore = rawTruncated || nextOffset < fileSize
        const truncated = hasMore
        const paging = { offset: rawOffset, nextOffset, totalBytes: fileSize, hasMore }
        const isNonUtf8 = Boolean(decoded.encoding && decoded.encoding !== 'utf-8')
        const encodingMeta = isNonUtf8 ? { encoding: decoded.encoding, downloadUrl: makeDownloadUrl() } : {}
        const text = decoded.text
        if (ext === '.svg') {
          const base64 = rawOffset === 0 && fileSize <= MAX_BINARY_BYTES && !truncated ? rawBytes.toString('base64') : null
          return withRoot({ kind: 'svg', name: fileName, path: relPath, size: fileSize, mtimeMs, text, truncated, ...paging, ...encodingMeta, base64, mime: 'image/svg+xml' })
        }
        if (MARKDOWN_EXTS.has(ext)) {
          return withRoot({ kind: 'markdown', name: fileName, path: relPath, size: fileSize, mtimeMs, text, truncated, ...paging, ...encodingMeta })
        }
        if (HTML_EXTS.has(ext)) {
          return withRoot({ kind: 'html', name: fileName, path: relPath, size: fileSize, mtimeMs, text, truncated, ...paging, ...encodingMeta })
        }
        if (TABLE_DELIMITERS.has(ext)) {
          return withRoot({ kind: 'table', name: fileName, path: relPath, size: fileSize, mtimeMs, delimiter: TABLE_DELIMITERS.get(ext), text, truncated, ...paging, ...encodingMeta })
        }
        const language = resolveCodeLanguage(fileName, ext)
        return withRoot({
          kind: language ? 'code' : 'text',
          language: language ?? 'text',
          ext,
          name: fileName,
          path: relPath,
          size: fileSize,
          mtimeMs,
          text,
          truncated,
          ...paging,
          ...encodingMeta,
        })
      } finally {
        await opened.handle.close().catch(() => {})
      }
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
      const matched = await matchAuthorizedRoot(body.expectedRoot, roots)
      if (!matched) {
        throw Object.assign(new Error('Workspace folder changed'), { code: 'bot/stale' })
      }
      realRoot = matched.path
    } else {
      ({ root: realRoot, roots } = await resolveSelectedRoot(sessionId, '', rawPath, botIdHint))
    }
    if (typeof body.expectedRoot === 'string' && body.expectedRoot !== '') {
      const matchedExpected = await matchAuthorizedRoot(body.expectedRoot, [{ path: realRoot }])
      if (!matchedExpected) {
        throw Object.assign(new Error('Workspace folder changed'), { code: 'bot/stale' })
      }
    }
    const allowedRoots = roots.map(entry => entry.path)
    const verifiedSelf = verifiedSelfFor(sessionId)
    const target = await resolveSafeTarget(realRoot, rawPath, allowedRoots)
    if (await isPrivateOwned([rawPath, target], { self: verifiedSelf, base: realRoot })) {
      throw refused('Path is inside protected data')
    }
    const info = await stat(target)
    const isDirectory = info.isDirectory()
    if (!isDirectory && !info.isFile()) throw invalid('Path is neither a file nor a folder')
    let dir
    if (typeof body.dirPath === 'string' && body.dirPath !== '') {
      const dirTarget = await resolveSafeTarget(realRoot, body.dirPath, allowedRoots)
      if (await isPrivateOwned([body.dirPath, dirTarget], { self: verifiedSelf, base: realRoot })) {
        throw refused('Path is inside protected data')
      }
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
