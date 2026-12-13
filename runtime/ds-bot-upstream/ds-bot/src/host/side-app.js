// Side Apps: the host half of the Canvas and Reader workbench (design:
// docs/plans/2026-11-25-side-app-workbench.md). The `open_canvas` and `open_reader`
// team tools validate a workspace file and leave a reopenable card; the `/api/bot`
// endpoints authorize every open/read/diff/preview again against the Session's own
// working root; and a ticketed web-server route serves a Canvas entry document and
// its same-directory assets to the sandboxed preview iframe.
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { lstat, open, readdir, readlink, stat } from 'node:fs/promises'
import { basename, dirname, extname, relative, resolve, sep } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { output } from './tools.js'
import { within } from './folders.js'
import { threadCurrentOfPart, threadOfPart } from './threads.js'

const SIDE_APP_ENDPOINTS = ['side-app-open', 'side-app-read', 'side-app-diff', 'side-app-preview', 'side-app-opened', 'side-app-bytes']

export function sideAppRoutes(rt) {
  return Object.fromEntries(SIDE_APP_ENDPOINTS.map(endpoint => [endpoint, {
    readOnly: true,
    handler: async ({ body }) => {
      await rt.load()
      return await rt.sideAppEndpoint(endpoint, body)
    },
  }]))
}

export const CANVAS_EXTENSIONS = new Set(['.html', '.htm'])
export const READER_EXTENSIONS = new Set(['.md', '.markdown', '.mdx'])
export const TEXT_LIMIT = 4 * 1024 * 1024
export const HTML_LIMIT = 8 * 1024 * 1024
const ASSET_LIMIT = 16 * 1024 * 1024
// A ticket lives only in this process's memory. The client renews it while its
// Render tab is on screen; nobody else may ever learn it.
const TICKET_TTL_MS = 10 * 60_000
// The manifest walks the asset tree with bounds: past them it keeps serving but the
// revision only follows the entry document. Only small text assets within the per-scan
// byte budget are hashed by bytes so polling large workspace roots never churns disk I/O.
const MANIFEST_FILES_MAX = 400
const MANIFEST_ENTRIES_MAX = 2000
const MANIFEST_DEPTH_MAX = 4
const MANIFEST_TEXT_FILE_MAX = 64 * 1024
const MANIFEST_TOTAL_BYTES_MAX = 512 * 1024
const MANIFEST_TEXT_EXTS = new Set(['.html', '.htm', '.css', '.js', '.mjs', '.json', '.svg', '.txt', '.xml'])
// Diff bases keep whole copies of file text; cap both so a busy turn cannot exhaust the host.
const DIFF_FILES_MAX = 32
const DIFF_TEXT_MAX = 2 * 1024 * 1024
const DIFF_KEEP_MS = 60 * 60_000
// A foreground window learns of a fresh open within moments; older entries mean no
// window consumed them and stay only as cards in the transcript.
const OPEN_KEEP_MS = 30 * 60_000
const WRITE_TOOLS = new Set(['write', 'edit', 'str_replace_editor', 'apply_patch'])

const invalid = (message) => Object.assign(new Error(message), { code: 'bot/invalid' })
const notFound = (message) => Object.assign(new Error(message), { code: 'bot/not-found' })
const forbidden = (message) => Object.assign(new Error(message), { code: 'bot/forbidden' })
const tooLarge = (message) => Object.assign(new Error(message), { code: 'bot/too-large' })
const workspaceChanged = (message) => Object.assign(new Error(message), { code: 'bot/workspace-changed' })

const sha = bytes => createHash('sha256').update(bytes).digest('hex').slice(0, 24)
const foldKey = path => (process.platform === 'linux' ? path : path.toLowerCase())

// Resource types a Canvas document may pull in. Everything else is refused, so the
// served tree cannot become a general file read.
const ASSET_MIMES = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.htm', 'text/html; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.map', 'application/json; charset=utf-8'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.svg', 'image/svg+xml'],
  ['.ico', 'image/x-icon'],
  ['.avif', 'image/avif'],
  ['.woff', 'font/woff'],
  ['.woff2', 'font/woff2'],
  ['.ttf', 'font/ttf'],
  ['.otf', 'font/otf'],
  ['.mp3', 'audio/mpeg'],
  ['.wav', 'audio/wav'],
  ['.mp4', 'video/mp4'],
  ['.webm', 'video/webm'],
  ['.txt', 'text/plain; charset=utf-8'],
  ['.xml', 'application/xml; charset=utf-8'],
  ['.pdf', 'application/pdf'],
])
// A draft's files are untrusted but local; names that commonly hold credentials or
// machine state never leave the host, whatever their extension.
const SENSITIVE_NAME = /(?:^|[\\/])(?:\.env(?:\.\w+)?|\.git(?:[\\/].*)?|\.ssh(?:[\\/].*)?|\.gnupg(?:[\\/].*)?|\.aws(?:[\\/].*)?|\.npmrc|\.netrc|\.pypirc|\.htpasswd|id_rsa|id_dsa|id_ecdsa|id_ed25519|known_hosts|secrets?\.(?:json|ya?ml|toml|env)|credentials?(?:\.(?:json|ya?ml|toml|env))?|(?:server|private|client)[-.]key\.(?:pem|key)|[^\s\\/]+\.(?:pem|key|p12|pfx|keystore|jks|kdbx))$/i
// Dot segments count by the real path, not by the spelling the request used: a plain-looking
// link into a hidden directory is still hidden. Sensitive names carry their own proof.
const hiddenOrSensitive = (root, real) => relative(root, real).split(/[\\/]+/).some(part => part.startsWith('.')) || SENSITIVE_NAME.test(real)

// Scripts run because a draft is meant to be interactive; everything that would let
// them reach the network, the host, or another frame is off. The CSP sandbox mirrors
// the iframe's sandbox attribute so a document opened outside it (shared link, a new
// tab) keeps an opaque origin instead of inheriting the host page's.
const CSP = [
  'sandbox allow-scripts',
  "default-src 'none'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "media-src 'self' data: blob:",
  "connect-src 'none'",
  "frame-src 'none'",
  "worker-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ')

const esc = text => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

const errorPage = (status, message) => new Response(
  `<!doctype html><meta charset="utf-8"><title>${status}</title><body style="font:13px/1.5 system-ui;padding:24px;color:#666">${esc(message)}</body>`,
  { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'" } },
)

// Strict UTF-8 validation: the state machine rejects any byte sequence that is not
// scalar-valued text, so a binary or Latin-1 file never shows as mojibake.
function isUtf8(bytes) {
  let at = 0
  while (at < bytes.length) {
    const byte = bytes[at]
    if (byte < 0x80) {
      at += 1
      continue
    }
    let need
    let min
    let code
    if ((byte & 0xe0) === 0xc0) {
      need = 1
      min = 0x80
      code = byte & 0x1f
    } else if ((byte & 0xf0) === 0xe0) {
      need = 2
      min = 0x800
      code = byte & 0x0f
    } else if ((byte & 0xf8) === 0xf0) {
      need = 3
      min = 0x10000
      code = byte & 0x07
    } else {
      return false
    }
    if (at + need >= bytes.length) return false
    for (let index = 1; index <= need; index += 1) {
      const next = bytes[at + index]
      if ((next & 0xc0) !== 0x80) return false
      code = (code << 6) | (next & 0x3f)
    }
    if (code < min || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return false
    at += need + 1
  }
  return true
}

export function install(rt) {
  const { ctx } = rt

  // ---- the working root ------------------------------------------------------

  // Normalize one folder path to its real canonical path for containment checks.
  async function canonicalDir(folder) {
    if (typeof folder !== 'string' || folder === '') return undefined
    return (await rt.realBeyond?.(folder).catch(() => undefined)) ?? (await rt.real?.(folder).catch(() => undefined)) ?? resolve(folder)
  }

  // The Session's primary working root.
  async function workRootOf(session) {
    // A Session's own immutable cwd is authoritative and needs no registry; the
    // session folder may have moved since (working_directory), so it wins when
    // the runtime can read it — which can throw where services are missing.
    let folder
    try {
      folder = rt.sessionFolder?.(session)
    } catch {
      folder = undefined
    }
    if (typeof folder !== 'string' || folder === '') folder = session?.header?.cwd
    return canonicalDir(folder)
  }

  // Every folder this conversation is currently allowed to open Side Apps from:
  // its primary working root first, followed by any authorized extra project folders.
  async function allowedRootsOf(session, sessionId) {
    const roots = []
    const seen = new Set()
    const add = async (rawDir) => {
      const dir = await canonicalDir(rawDir)
      if (dir === undefined) return
      const key = foldKey(dir)
      if (seen.has(key)) return
      seen.add(key)
      roots.push(dir)
    }
    const primary = await workRootOf(session)
    if (primary !== undefined) {
      seen.add(foldKey(primary))
      roots.push(primary)
    }
    const extras = typeof sessionId === 'string' && sessionId !== '' ? (rt.extraDirsOfSession?.(sessionId) ?? []) : []
    for (const dir of extras) await add(dir)
    return roots
  }

  // Reads stat and bytes through one open handle: what the checks approved is what
  // the caller gets, even if the path is swapped in between. Size and kind come from
  // the handle's own fstat, never from a separate look at the path. The read itself
  // is bounded: at most ceiling+1 bytes are ever buffered — one extra byte proves
  // overflow, and a file growing after fstat never lands whole in memory.
  const READ_HARD_CAP = 16 * 1024 * 1024
  async function readBounded(handle, ceiling) {
    const chunks = []
    let total = 0
    const scratch = Buffer.allocUnsafe(Math.min(64 * 1024, ceiling + 1))
    for (;;) {
      const room = ceiling + 1 - total
      if (room <= 0) break
      const { bytesRead } = await handle.read(scratch, 0, Math.min(scratch.length, room), null)
      if (bytesRead === 0) break
      // The scratch is reused by the next read, so every chunk copies out of it:
      // a shared view would see the bytes of a later read instead of its own.
      chunks.push(Buffer.from(scratch.subarray(0, bytesRead)))
      total += bytesRead
    }
    return Buffer.concat(chunks, total)
  }

  // ---- verified open: binding authorization to the object that is read -----------
  //
  // The threat is a path swap between the path-level authorization (realpath
  // folding, containment, inData) and the open syscall that actually chooses the
  // object. Neither Node nor the documented DSH APIs expose openat2(RESOLVE_BENEATH)
  // or dirfd-relative opens, so the binding is proven after opening instead:
  //
  // 1. Linux with /proc: `readlink /proc/self/fd/<n>` names the opened object itself,
  //    independent of any path manipulation in progress. That object path is folded
  //    and re-proved against the anchor and the data roots — the strong proof.
  // 2. Everywhere: the opened object's (dev, ino) must equal those of the path the
  //    authorization describes, where that path is re-folded and re-proved at the
  //    moment of opening. A swap between the fold and the probe changes the identity
  //    the probe sees, so the comparison fails closed; a swap before both either
  //    keeps the authorized object (no escape) or fails the containment/inData proof.
  //    The residual is a double race hitting the nanosecond gaps around the fold —
  //    documented in the plan, not claimed closed.
  //
  // bigint stats are mandatory: Windows NTFS file indices exceed Number.MAX_SAFE_INTEGER,
  // and a precision-collapsed comparison is no comparison at all. On filesystems that
  // report no usable identity (ino 0 — some FAT/SMB shares) verification refuses
  // closed: the Canvas never silently falls back to path-only trust.
  const identityOf = info => (info !== undefined && info.ino !== 0n ? { dev: info.dev, ino: info.ino } : undefined)

  async function verifyOpened(handle, realPath, { anchor } = {}) {
    const own = await handle.stat({ bigint: true })
    if (!own.isFile()) throw invalid('That path is not a file')
    const ownIdentity = identityOf(own)
    if (ownIdentity === undefined) {
      throw forbidden('This filesystem gives no reliable file identity, so the file cannot be bound to its authorization')
    }

    // The strong proof: where /proc names objects, the opened object itself is
    // containment- and data-root-proven, whatever state the original path is in.
    // A deleted or unresolvable object path fails this branch only — the identity
    // comparison below still carries the binding on its own.
    if (process.platform === 'linux') {
      try {
        const objectPath = await readlink(`/proc/self/fd/${handle.fd}`)
        const objectReal = (await rt.realBeyond?.(objectPath).catch(() => undefined)) ?? (await rt.real?.(objectPath).catch(() => undefined)) ?? objectPath
        if (!within(objectReal, anchor)) throw forbidden('That path leaves the working folder')
        if (await rt.inData?.(objectReal)) throw forbidden('That path is inside DeepSeek Harness or team data, which cannot be opened here')
      } catch (error) {
        if (error?.code === 'bot/forbidden') throw error
        // No /proc (unusual mounts, sandboxed runtimes): the identity comparison below carries alone.
      }
    }

    // The portable proof, always required: the object that was opened must be the
    // object the authorized path names right now, and that naming must still prove
    // the containment and data-root rules. A path swapped out from under the open
    // can satisfy at most one side of the pair.
    const folded = (await rt.realBeyond?.(realPath).catch(() => undefined)) ?? (await rt.real?.(realPath).catch(() => undefined)) ?? undefined
    if (folded === undefined || !within(folded, anchor)) throw forbidden('That path leaves the working folder')
    if (await rt.inData?.(folded)) throw forbidden('That path is inside DeepSeek Harness or team data, which cannot be opened here')
    const probe = await lstat(folded, { bigint: true }).catch(() => undefined)
    const probeIdentity = probe !== undefined && probe.isFile() ? identityOf(probe) : undefined
    if (probeIdentity === undefined || probeIdentity.dev !== ownIdentity.dev || probeIdentity.ino !== ownIdentity.ino) {
      // The path no longer names the object the open captured: nothing proves this
      // read reads what the authorization approved.
      throw forbidden('The file changed while it was being opened; read it again')
    }
    return own
  }

  // The one read path of the whole module: every byte the host serves or scans comes
  // through here. `anchor` is the containment boundary the read must prove at read
  // time — the session's working root, or the ticket's entry directory for the
  // preview route and scan — never merely a promise made before the path could change.
  async function readVerified(realPath, { anchor, limit, oversized } = {}) {
    if (anchor === undefined) throw invalid('A verified read needs its containment anchor')
    let handle
    const openFlags = process.platform === 'win32'
      ? 'r'
      : (fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0) | (fsConstants.O_NOFOLLOW ?? 0))
    try {
      handle = await open(realPath, openFlags)
    } catch (error) {
      if (error?.code === 'ELOOP') throw forbidden('Links cannot leave this folder')
      throw notFound('The file is no longer there')
    }
    try {
      const info = await verifyOpened(handle, realPath, { anchor })
      const ceiling = limit !== undefined ? Math.min(limit, READ_HARD_CAP) : READ_HARD_CAP
      if (info.size > ceiling) throw tooLarge(oversized ?? 'The file is too large')
      const bytes = await readBounded(handle, ceiling)
      if (bytes.length > ceiling) throw tooLarge(oversized ?? 'The file is too large')
      return { bytes, size: Number(info.size) }
    } finally {
      await handle.close().catch(() => {})
    }
  }

  const rootTag = root => sha(Buffer.from(foldKey(root), 'utf8'))

  // Resolve `raw` inside `root` and prove the real target stays inside it.
  async function resolveInRoot(root, raw) {
    const input = String(raw ?? '').trim()
    if (input === '') throw invalid('No file named')
    if (/^[a-z][a-z0-9+.-]*:/i.test(input) && !/^[a-z]:[\\/]/i.test(input)) throw invalid('Give a workspace file path, not a URL')
    const candidate = resolve(root, input)
    const real = (await rt.realBeyond?.(candidate).catch(() => undefined)) ?? (await rt.real?.(candidate).catch(() => undefined)) ?? candidate
    if (!within(real, root)) throw forbidden('That path leaves the working folder')
    if (await rt.inData?.(real)) throw forbidden('That path is inside DeepSeek Harness or team data, which cannot be opened here')
    const rootPrefix = root.endsWith(sep) ? root : root + sep
    const displayPath = (real === root ? basename(real) : real.startsWith(rootPrefix) ? real.slice(rootPrefix.length) : basename(real)).split(sep).join('/')
    return { realPath: real, displayPath, root }
  }

  // A descriptor claims a file beside its own document; the subtree proof binds the
  // bytes to that document instead of the whole working root. The document itself is
  // validated as the kind its app reads, so a card cannot re-anchor to an unrelated file.
  async function resolveSiblingOf(root, documentPath, target) {
    const document = await resolveInRoot(root, documentPath)
    if (!within(target.realPath, dirname(document.realPath))) throw forbidden('That file is not inside the document folder')
    if (await rt.inData?.(target.realPath)) throw forbidden('That path is inside DeepSeek Harness or team data, which cannot be opened here')
    return document
  }

  async function statTarget(realPath) {
    const info = await stat(realPath).catch(() => undefined)
    if (info === undefined) throw notFound('The file is no longer there')
    if (!info.isFile()) throw invalid('That path is not a file')
    return info
  }

  const fileKind = (app, realPath, root) => {
    const ext = extname(realPath).toLowerCase()
    if (app === 'canvas') {
      // Dot segments anywhere below the working root count, not only the file's own
      // name: an entry inside `.hidden/` would otherwise make that directory the
      // ticket root, where the asset scan can no longer see the dot.
      if (root !== undefined ? hiddenOrSensitive(root, realPath) : basename(realPath).startsWith('.') || SENSITIVE_NAME.test(realPath)) throw forbidden('Canvas does not open hidden or credential files')
      if (!CANVAS_EXTENSIONS.has(ext)) throw invalid(`Canvas opens HTML files (.html/.htm), not ${ext || 'this file'}`)
    } else if (!READER_EXTENSIONS.has(ext)) throw invalid(`Reader opens Markdown files (.md/.markdown/.mdx), not ${ext || 'this file'}`)
    return ext
  }

  // ---- diff bases -------------------------------------------------------------
  // The before/after text a `ctx.fs` write hands its caller, captured as the write's
  // tool result passes. Bases are keyed by session and file: one conversation's
  // write chain never merges with another's view of the same path. Per file the
  // first before and the last after of a turn form one base, and only a chain
  // whose versions actually connect may merge — shell redirection and outside
  // editors never produce one, which the plan accepts as the client-snapshot case.
  /** @type {Map<string, {realPath:string, before:string, after:string, baseRevision:string, afterRevision:string, turn?:number, sessionId:string, at:number}>} */
  const diffBases = new Map()
  const diffKey = (sessionId, realPath) => `${sessionId}\0${foldKey(realPath)}`

  const sweepDiffs = (now = Date.now()) => {
    for (const [key, entry] of diffBases) if (now - entry.at > DIFF_KEEP_MS) diffBases.delete(key)
    while (diffBases.size > DIFF_FILES_MAX) diffBases.delete(diffBases.keys().next().value)
  }

  // The tool result of a write: probe every plausible carrier of the before/after
  // pair. DSH's fs contract hands `before`/`after` to the mutation caller; where the
  // tool result keeps them (value, meta, or the top level) differs by version, so
  // all three are tried and the unit tests pin the shape down.
  const writePair = (result) => {
    for (const candidate of [result?.value, result?.meta, result]) {
      if (candidate === null || typeof candidate !== 'object') continue
      const source = Object.hasOwn(candidate, 'before') || Object.hasOwn(candidate, 'after')
        ? candidate
        : (candidate.details !== null && typeof candidate.details === 'object' ? candidate.details : undefined)
      if (source === undefined || !Object.hasOwn(source, 'before') || typeof source.after !== 'string') continue
      if (typeof source.before === 'string') return { before: source.before, after: source.after, created: false }
      if (source.before === null) return { before: '', after: source.after, created: true }
    }
    return undefined
  }

  // Every before/after pair a write's result carries: single-file tools have theirs
  // at the top of the result value; apply_patch lists one change per operation. A
  // deletion (after: null) leaves no base — there is no text to compare against.
  const writePairs = (result) => {
    const pairs = []
    const single = writePair(result)
    if (single !== undefined) pairs.push(single)
    const changes = result?.value?.operations
    if (Array.isArray(changes)) {
      for (const operation of changes) {
        for (const change of operation?.changes ?? []) {
          if (typeof change?.path === 'string' && typeof change.after === 'string' && (typeof change.before === 'string' || change.before === null)) {
            pairs.push({ before: change.before ?? '', after: change.after, created: change.before === null, path: change.path })
          }
        }
      }
    }
    return pairs
  }

  const resolveInAllowedRoots = async (roots, raw) => {
    let firstError
    for (const root of roots) {
      try {
        return await resolveInRoot(root, raw)
      } catch (error) {
        if (firstError === undefined) firstError = error
      }
    }
    throw firstError ?? forbidden('That path leaves the working folder')
  }

  const rememberDiffBase = async (session, agentId, raw, pair) => {
    if (pair.before.length > DIFF_TEXT_MAX || pair.after.length > DIFF_TEXT_MAX) return
    const sessionId = agentId ?? session.id
    const roots = await allowedRootsOf(session, sessionId)
    if (roots.length === 0) return
    let target
    try {
      target = await resolveInAllowedRoots(roots, raw)
    } catch {
      return
    }
    const key = diffKey(sessionId, target.realPath)
    const turn = rt.live?.get(agentId)?.turn
    const entry = {
      realPath: target.realPath,
      before: pair.before,
      after: pair.after,
      baseRevision: sha(Buffer.from(pair.before, 'utf8')),
      afterRevision: sha(Buffer.from(pair.after, 'utf8')),
      ...(Number.isInteger(turn) ? { turn } : {}),
      sessionId,
      at: Date.now(),
    }
    const earlier = diffBases.get(key)
    if (
      earlier !== undefined
      && earlier.turn !== undefined && earlier.turn === entry.turn
      && earlier.sessionId === entry.sessionId
      && Date.now() - earlier.at <= DIFF_KEEP_MS
      && sha(Buffer.from(pair.before, 'utf8')) === earlier.afterRevision
    ) {
      // Several writes in one turn diff from the first before to the last after —
      // but only while the chain of versions actually connects and the turn is known.
      entry.before = earlier.before
      entry.baseRevision = earlier.baseRevision
    }
    diffBases.delete(key)
    diffBases.set(key, entry)
  }

  ctx.on('tools/execute', async (exec, next) => {
    const result = await next()
    try {
      if (!WRITE_TOOLS.has(exec.name) || result?.isError === true) return result
      const session = exec.agent?.session
      if (session === undefined) return result
      const pairs = writePairs(result)
      if (pairs.length === 0) return result
      const args = exec.arguments ?? {}
      const fallbackPath = args.file_path ?? args.path
      for (const pair of pairs) {
        const raw = pair.path ?? fallbackPath
        if (typeof raw === 'string' && raw !== '') await rememberDiffBase(session, exec.agent?.id, raw, pair)
      }
      sweepDiffs()
    } catch { /* a diff base is a bonus; a capture failure never breaks the write */ }
    return result
  })

  // ---- preview tickets --------------------------------------------------------
  /** @type {Map<string, {id:string, entryReal:string, entryName:string, root:string, displayPath:string, sessionId:string, ownerBot?:string, createdAt:number, expiresAt:number}>} */
  const tickets = new Map()

  const sweepTickets = (now = Date.now()) => {
    for (const [id, ticket] of tickets) if (ticket.expiresAt <= now) tickets.delete(id)
  }

  function issueTicket({ entryReal, displayPath, sessionId, ownerBot }) {
    sweepTickets()
    const id = randomBytes(24).toString('base64url')
    const now = Date.now()
    // The resource root is the entry document's own directory: nothing outside it
    // can ever be served, however the document spells its links.
    tickets.set(id, {
      id,
      entryReal,
      entryName: basename(entryReal),
      root: dirname(entryReal),
      displayPath,
      sessionId,
      ...(ownerBot !== undefined ? { ownerBot } : {}),
      createdAt: now,
      expiresAt: now + TICKET_TTL_MS,
    })
    return tickets.get(id)
  }

  function renewTicket(id, sessionId) {
    const ticket = tickets.get(id)
    if (ticket === undefined || (sessionId !== undefined && ticket.sessionId !== sessionId)) return undefined
    if (ticket.expiresAt <= Date.now()) {
      tickets.delete(id)
      return undefined
    }
    ticket.expiresAt = Date.now() + TICKET_TTL_MS
    return ticket
  }

  // The manifest: the entry bytes in full, plus the asset tree's metadata and the
  // bytes of small assets, so a change anywhere the document can reach refreshes
  // the preview. Metadata-only for large assets: a size/mtime change is enough,
  // and both change on write through the host's own tools.
  async function previewRevision(ticket) {
    const hash = createHash('sha256')
    let counted = 0
    let visited = 0
    let hashedBytes = 0
    let truncated = false
    const privacyMemo = new Map()
    // The entry is part of the scan's own authorization: gone, mutated into a
    // non-file, sitting inside harness or team data, or grown past the serving
    // limit makes the scan fail, never a hash of oversized bytes read wholesale.
    if (await rt.inData?.(ticket.entryReal)) throw forbidden('That path is inside DeepSeek Harness or team data, which cannot be opened here')
    const entryRead = await readVerified(ticket.entryReal, { anchor: ticket.root, limit: HTML_LIMIT, oversized: 'The HTML file is larger than 8 MiB' }).catch(error => error)
    if (entryRead instanceof Error) throw entryRead
    hash.update(entryRead.bytes)
    const walk = async (dir, depth) => {
      if (truncated) return
      if (depth > MANIFEST_DEPTH_MAX) {
        truncated = true
        return
      }
      let entries
      try {
        entries = await readdir(dir, { withFileTypes: true })
      } catch {
        return
      }
      // Stable order prevents spurious refreshes when directory iteration order varies.
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      for (const entry of entries) {
        if (truncated) return
        if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
        visited += 1
        if (visited > MANIFEST_ENTRIES_MAX) {
          truncated = true
          return
        }
        const isDir = entry.isDirectory()
        const ext = isDir ? '' : extname(entry.name).toLowerCase()
        if (!isDir && (!entry.isFile() || !ASSET_MIMES.has(ext))) continue
        const full = resolve(dir, entry.name)
        const real = (await rt.realBeyond?.(full).catch(() => undefined)) ?? (await rt.real?.(full).catch(() => undefined)) ?? full
        if (!within(real, ticket.root)) continue
        if (hiddenOrSensitive(ticket.root, real)) continue
        if ((await rt.privateOwnerOf?.(real, { self: ticket.ownerBot, memo: privacyMemo })) !== undefined) continue
        if (isDir) {
          await walk(real, depth + 1)
          continue
        }
        if (real === ticket.entryReal || SENSITIVE_NAME.test(real)) continue
        if (await rt.inData?.(real)) continue
        const info = await stat(real).catch(() => undefined)
        if (info === undefined || !info.isFile() || info.size > ASSET_LIMIT) continue
        counted += 1
        if (counted > MANIFEST_FILES_MAX) {
          truncated = true
          return
        }
        hash.update('\0file\0')
        hash.update(real.slice(ticket.root.length))
        hash.update('\0')
        hash.update(String(info.size))
        hash.update('\0')
        hash.update(String(info.mtimeMs))
        hash.update('\0')
        hash.update(String(info.ctimeMs))
        if (
          MANIFEST_TEXT_EXTS.has(ext)
          && info.size <= MANIFEST_TEXT_FILE_MAX
          && hashedBytes + info.size <= MANIFEST_TOTAL_BYTES_MAX
        ) {
          const read = await readVerified(real, { anchor: ticket.root, limit: MANIFEST_TEXT_FILE_MAX }).catch(() => ({ bytes: Buffer.alloc(0) }))
          hashedBytes += read.bytes.length
          hash.update(read.bytes)
        }
      }
    }
    await walk(ticket.root, 0)
    if (truncated) hash.update('\0truncated\0')
    return { revision: hash.digest('hex').slice(0, 24), truncated }
  }

  // ---- the canvas web route ---------------------------------------------------
  // One prefix, two layers: `/api/bot-canvas/<ticketId>/<path>` is the host-generated
  // sandbox wrapper of an HTML document, `/api/bot-canvas/doc/<ticketId>/<path>` the raw
  // untrusted asset itself. The split keeps relative links inside the untrusted document
  // (`<a href="page2.html">`, `style.css`, `img.png`) resolving inside the `/doc/` route —
  // under the old `?__canvas_doc=1` marker the browser dropped the query on every relative
  // navigation, so each click re-wrapped the page in one more iframe without bound.
  // The literal segment `doc` can never be mistaken for a ticket: real ticket ids are
  // 16–64 characters of base64url (`randomBytes(24)`), never three characters long.
  const CANVAS_ROUTE = '/api/bot-canvas'

  // The single parser every consumer of the route shares (the registered handler here,
  // the asset server, and tests that stand up the same contract): given the pathname of a
  // `/api/bot-canvas/...` request, return `{ layer: 'wrapper'|'doc', ticketId, assetRest }`
  // or undefined when the path is not a ticketed canvas asset. `assetRest` keeps the raw,
  // still-encoded remainder exactly as the URL carried it (interior `//` included), and
  // is always non-empty — a trailing slash or bare ticket is not a servable asset.
  const parseCanvasRoute = (pathname) => {
    if (typeof pathname !== 'string' || !pathname.startsWith(`${CANVAS_ROUTE}/`)) return undefined
    const segments = pathname.slice(CANVAS_ROUTE.length + 1).split('/')
    let ticketId
    let assetSegments
    if (segments[0] === 'doc') {
      ticketId = segments[1] ?? ''
      assetSegments = segments.slice(2)
    } else {
      ticketId = segments[0] ?? ''
      assetSegments = segments.slice(1)
    }
    if (ticketId === '' || assetSegments.length === 0) return undefined
    const assetRest = assetSegments.join('/')
    if (assetRest === '' || assetRest.endsWith('/') || /%2f|%5c/i.test(assetRest)) return undefined
    return { layer: segments[0] === 'doc' ? 'doc' : 'wrapper', ticketId, assetRest }
  }

  // The raw bytes of one asset inside the ticket's own directory, or the refusal page:
  // untrusted content, served with the sandboxing CSP, never wrapped.
  const serveAssetPath = async (ticket, rest) => {
    if (typeof rest !== 'string' || rest === '' || rest.endsWith('/') || /%2f|%5c/i.test(rest)) {
      return errorPage(404, 'Not found')
    }
    let rel
    try {
      rel = decodeURIComponent(rest)
    } catch {
      return errorPage(400, 'Bad path')
    }
    if (rel === '' || rel.endsWith('/')) return errorPage(404, 'Not found')
    const candidate = resolve(ticket.root, rel)
    const real = (await rt.realBeyond?.(candidate).catch(() => undefined)) ?? (await rt.real?.(candidate).catch(() => undefined)) ?? candidate
    if (await rt.inData?.(real)) return errorPage(404, 'Not found')
    if (!within(real, ticket.root)) return errorPage(404, 'Not found')
    if (rel.split('/').some(part => part === '..' || part === '.' || part.startsWith('.'))) return errorPage(404, 'Not found')
    if (hiddenOrSensitive(ticket.root, real)) return errorPage(404, 'Not found')
    if ((await rt.privateOwnerOf?.(real, { self: ticket.ownerBot })) !== undefined) return errorPage(404, 'Not found')
    const ext = extname(real).toLowerCase()
    const mime = ASSET_MIMES.get(ext)
    if (mime === undefined) return errorPage(404, 'Not found')
    const limit = ext === '.html' || ext === '.htm' ? HTML_LIMIT : ASSET_LIMIT
    // Checks and bytes go through one open handle: the file the path checks approved
    // is the file that is served, even if the path is swapped in between.
    let bytes
    try {
      bytes = (await readVerified(real, { anchor: ticket.root, limit, oversized: 'too large' })).bytes
    } catch (error) {
      return errorPage(error?.code === 'bot/too-large' ? 413 : 404, error?.code === 'bot/too-large' ? 'Too large' : 'Not found')
    }
    return new Response(bytes, {
      status: 200,
      headers: {
        'content-type': mime,
        'content-length': String(bytes.length),
        'cache-control': 'no-store',
        'content-security-policy': CSP,
        'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff',
      },
    })
  }

  const serveAsset = async (ticket, pathname) => {
    const prefix = `${CANVAS_ROUTE}/${ticket.id}/`
    return serveAssetPath(ticket, pathname.slice(prefix.length))
  }

  const requestOrigin = (req) => {
    const rawHost = typeof req?.headers?.host === 'string' ? req.headers.host.trim() : ''
    if (rawHost !== '' && /^[a-z0-9.:\-[\]]+$/i.test(rawHost)) {
      const proto = req?.socket?.encrypted === true || String(req?.headers?.['x-forwarded-proto'] ?? '').toLowerCase() === 'https'
        ? 'https'
        : 'http'
      try {
        return new URL(`${proto}://${rawHost}`).origin
      } catch { /* fall through */ }
    }
    const server = ctx.get?.('webServer')
    try {
      const origin = typeof server?.getOrigin === 'function' ? server.getOrigin() : ''
      if (origin) return new URL(origin).origin
    } catch { /* ignore */ }
    return ''
  }

  // Host-controlled sandbox wrapper for every HTML document served under a Canvas ticket:
  // confines every navigation of the nested untrusted Canvas iframe (including self-navigation
  // via `location.href` or `<meta http-equiv="refresh">`, whether opened in the Canvas pane or
  // directly in a new tab as an entry or sibling HTML) to this ticket's prefix, even when the
  // top-level page (e.g. DSH Web) carries no parent CSP.
  const serveRequest = async (ticket, url, req) => {
    const route = parseCanvasRoute(url.pathname)
    if (route === undefined || route.ticketId !== ticket.id) {
      return errorPage(404, 'Not found')
    }
    // The inner document route answers the raw asset, HTML included — never a fresh
    // wrapper, or every relative navigation would nest the shell one layer deeper.
    if (route.layer === 'doc') {
      return serveAssetPath(ticket, route.assetRest)
    }
    const asset = await serveAssetPath(ticket, route.assetRest)
    if (asset.status !== 200) {
      return asset
    }
    const contentType = asset.headers.get('content-type') ?? ''
    if (!contentType.toLowerCase().startsWith('text/html')) {
      return asset
    }
    const origin = requestOrigin(req)
    const assetPath = url.pathname.slice(`${CANVAS_ROUTE}/${ticket.id}/`.length)
    const innerPath = `${CANVAS_ROUTE}/doc/${ticket.id}/${assetPath}${url.search}`
    const innerSrc = origin ? `${origin}${innerPath}` : innerPath
    const frameAllow = origin ? `${origin}${CANVAS_ROUTE}/doc/${ticket.id}/` : "'none'"
    const wrapperCsp = [
      'sandbox allow-scripts',
      "default-src 'none'",
      "script-src 'none'",
      "style-src 'unsafe-inline'",
      `frame-src ${frameAllow}`,
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'none'",
    ].join('; ')
    const html = `<!doctype html><meta charset="utf-8"><style>html,body,iframe{margin:0;padding:0;width:100%;height:100%;border:0;display:block;overflow:hidden}</style><iframe src="${esc(innerSrc)}" sandbox="allow-scripts" referrerpolicy="no-referrer"></iframe>`
    const body = Buffer.from(html, 'utf8')
    return new Response(body, {
      status: 200,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'content-length': String(body.length),
        'cache-control': 'no-store',
        'content-security-policy': wrapperCsp,
        'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff',
      },
    })
  }

  const canvasRouteHandler = async (req, res) => {
    const method = String(req.method ?? 'GET').toUpperCase()
    const write = async (response) => {
      res.writeHead(response.status, Object.fromEntries(response.headers.entries()))
      if (method === 'HEAD') {
        res.end()
        return
      }
      res.end(Buffer.from(await response.arrayBuffer()))
    }
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { allow: 'GET, HEAD', 'content-type': 'text/plain; charset=utf-8' })
      res.end('Method not allowed')
      return
    }
    try {
      const url = new URL(req.url ?? '/', 'http://canvas.invalid')
      const route = parseCanvasRoute(url.pathname)
      const ticket = route === undefined ? undefined : tickets.get(route.ticketId)
      if (ticket === undefined || ticket.expiresAt <= Date.now()) {
        await write(errorPage(404, 'This preview is no longer available; refresh it from the Canvas tab.'))
        return
      }
      // The ticket itself is the authorization: this route answers any browser
      // that presents it, never a cookie, and it only ever serves files inside
      // the entry document's own directory.
      await write(await serveRequest(ticket, url, req))
    } catch (error) {
      rt.warn('ds-bot: canvas route failed: %s', error?.message ?? error)
      await write(errorPage(500, 'The preview could not be served.'))
    }
  }

  /** @type {Map<string, {openId:string, app:string, sessionId:string, descriptor:object, at:number, claimedBy?:string}>} */
  const pendingOpens = new Map()
  const sweepOpens = (now = Date.now()) => {
    for (const [id, open] of pendingOpens) if (now - open.at > OPEN_KEEP_MS) pendingOpens.delete(id)
  }

  // The webServer service can load after ds-bot (Web composition ordering), and an
  // in-place reload retires one instance for a fresh one. A one-shot `ctx.get` at
  // install time would then leave the Canvas route unregistered — every preview
  // 404s — or registered on a dead instance. `ctx.inject` instead owns one fiber
  // per availability epoch: the effect registers the route whenever an instance is
  // active, and the disposer removes it the moment the instance unloads.
  const attach = (sub) => {
    const webServer = sub.webServer ?? sub.get?.('webServer')
    if (typeof webServer?.register !== 'function') return
    sub.effect(() => webServer.register({
      kind: 'prefix',
      path: CANVAS_ROUTE,
      handler: canvasRouteHandler,
    }), 'ds-bot: canvas route')
  }
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], attach)
  } else if (ctx.get?.('webServer') !== undefined) {
    attach({ webServer: ctx.get('webServer'), effect: (execute, label) => ctx.effect(execute, label) })
  }

  const frameUrl = (ticket) => {
    const server = ctx.get?.('webServer')
    let origin = ''
    try {
      origin = typeof server?.getOrigin === 'function' ? server.getOrigin() : ''
    } catch {
      origin = ''
    }
    return `${origin}${CANVAS_ROUTE}/${ticket.id}/${encodeURIComponent(ticket.entryName)}`
  }

  // ---- shared authorization ---------------------------------------------------
  // Every endpoint re-proves the session is a team Bot conversation and resolves its
  // currently allowed working roots. Card-backed calls additionally bind to the card's
  // original workspaceTag; direct workspace opens validate the requested root/path.
  async function authorizeSession(rawSessionId) {
    const sessionId = String(rawSessionId ?? '')
    const past = rt.pastOwners.get(sessionId)
    const ownerBot = rt.chatOwners.get(sessionId) ?? past?.botId
    if (
      rt.roomOf(sessionId) !== undefined || rt.groupOwners.has(sessionId) || past?.roomId !== undefined
      || rt.taskOwners?.has(sessionId) || ownerBot === undefined
    ) throw notFound('Unknown session')
    // An earlier part of the Bot's own chat reopens through the part that thread has
    // now; the archived part itself may be gone and its cwd may be stale. Task parts
    // never widen into the foreground chat.
    let authorizingSession = sessionId
    if (past !== undefined) {
      const bot = rt.botOf?.(past.botId)
      if (threadOfPart(bot, sessionId)?.thread === 'task') throw notFound('Unknown session')
      authorizingSession = threadCurrentOfPart(bot, sessionId) ?? rt.chatOf?.(past.botId)
    }
    if (authorizingSession === undefined) throw notFound('The conversation that wrote this card is no longer here; open the file again from the current chat')
    const agent = await rt.resolveAgent(authorizingSession).catch(() => undefined)
    if (agent?.session === undefined) throw notFound('The conversation that wrote this card is no longer here; open the file again from the current chat')
    const roots = await allowedRootsOf(agent.session, authorizingSession)
    if (roots.length === 0) throw invalid('This conversation has no working folder here')
    return { sessionId, authorizingSession, agent, roots, ownerBot }
  }

  async function authorizeFile(body, { app } = {}) {
    const file = body?.file
    if (file === null || typeof file !== 'object') throw invalid('No file named')
    const { sessionId, authorizingSession, agent, roots, ownerBot } = await authorizeSession(body.sessionId ?? file.sessionId)
    const root = typeof file.workspaceTag === 'string' ? roots.find(candidate => rootTag(candidate) === file.workspaceTag) : undefined
    if (root === undefined) {
      throw workspaceChanged('The working folder changed since this card was written; open the file again')
    }
    if (app !== undefined && file.app !== app) throw invalid('That card belongs to another app')
    if (typeof file.displayPath !== 'string' || file.displayPath === '') throw invalid('No file named')
    const target = await resolveInRoot(root, file.displayPath)
    if ((await rt.privateOwnerOf?.(target.realPath, { self: ownerBot })) !== undefined) {
      throw forbidden('That file belongs to a private Bot and cannot be opened here')
    }
    return { sessionId, authorizingSession, target, root, agent, app: file.app, ownerBot }
  }

  async function authorizePath(body, { app }) {
    const rawPath = typeof body?.path === 'string' ? body.path.trim() : ''
    if (rawPath === '') throw invalid('No file named')
    const { sessionId, agent, roots, ownerBot } = await authorizeSession(body?.sessionId)
    let target
    if (typeof body?.root === 'string' && body.root.trim() !== '') {
      const requested = await canonicalDir(body.root.trim())
      const matched = requested !== undefined ? roots.find(candidate => foldKey(candidate) === foldKey(requested)) : undefined
      if (matched === undefined) throw forbidden('That folder is not part of this working folder')
      target = await resolveInRoot(matched, rawPath)
    } else {
      target = await resolveInAllowedRoots(roots, rawPath)
    }
    if ((await rt.privateOwnerOf?.(target.realPath, { self: ownerBot })) !== undefined) {
      throw forbidden('That file belongs to a private Bot and cannot be opened here')
    }
    return { sessionId, target, root: target.root, agent, app, ownerBot }
  }

  // ---- endpoints ---------------------------------------------------------------

  async function sideAppOpen(body) {
    const app = body?.app === 'canvas' || body?.app === 'reader' ? body.app : undefined
    if (app === undefined) throw invalid('app must be canvas or reader')
    const { target } = body?.file !== undefined && body?.file !== null
      ? await authorizeFile(body, { app })
      : await authorizePath(body, { app })
    const ext = fileKind(app, target.realPath, target.root)
    const limits = app === 'canvas' ? { limit: HTML_LIMIT, oversized: 'The HTML file is larger than 8 MiB' } : {}
    const { bytes, size } = await readVerified(target.realPath, { anchor: target.root, ...limits })
    const revision = sha(bytes)
    return {
      file: { app, displayPath: target.displayPath, workspaceTag: rootTag(target.root) },
      revision,
      size,
      previewAvailable: app === 'canvas' && size <= HTML_LIMIT,
      textLimited: size > TEXT_LIMIT,
      extension: ext,
    }
  }

  async function sideAppRead(body) {
    const { target, app } = await authorizeFile(body)
    // The card's app binds what may be read: a canvas card never reads Markdown and a
    // reader card never reads HTML, however the caller rewrites displayPath.
    fileKind(app, target.realPath, target.root)
    // Text reads cap at the text line even for HTML: the 8 MiB allowance is for the
    // rendered preview bytes, never for text a client shows.
    const { bytes } = await readVerified(target.realPath, { anchor: target.root, limit: TEXT_LIMIT, oversized: 'The file is larger than 4 MiB of text' })
    if (!isUtf8(bytes)) throw invalid('The file is not valid UTF-8 text')
    const revision = sha(bytes)
    if (typeof body.knownRevision === 'string' && body.knownRevision === revision) return { kind: 'unchanged', revision }
    return { kind: 'text', revision, text: bytes.toString('utf8'), size: bytes.length }
  }

  // Images a Markdown document may embed. Documents stay text-only; bytes go only
  // to types a browser renders as inert images, never HTML or scripts.
  const IMAGE_MIMES = new Map([
    ['.png', 'image/png'],
    ['.jpg', 'image/jpeg'],
    ['.jpeg', 'image/jpeg'],
    ['.gif', 'image/gif'],
    ['.webp', 'image/webp'],
    ['.avif', 'image/avif'],
  ])
  const IMAGE_LIMIT = 4 * 1024 * 1024

  // Raw bytes of one workspace image for the reader. Beyond the root and tag the card
  // authorizes, the caller names the article it renders (`file.article`): the image
  // must sit inside that article's own directory, so the endpoint never widens into a
  // general workspace image read.
  async function sideAppBytes(body) {
    const { target, root, app } = await authorizeFile(body)
    if (app !== 'reader') throw invalid('Only the Reader reads image bytes here')
    const article = body?.file?.article
    if (typeof article !== 'string' || article === '') throw invalid('Name the article this image belongs to')
    const document = await resolveSiblingOf(root, article, target)
    const documentExt = extname(document.realPath).toLowerCase()
    if (!READER_EXTENSIONS.has(documentExt)) throw invalid('The article is not a Markdown document')
    // The article the image binds to must be a real regular file, not a path that
    // merely names one: a symlinked directory or a missing file never anchors bytes.
    await statTarget(document.realPath)
    const ext = extname(target.realPath).toLowerCase()
    const mime = IMAGE_MIMES.get(ext)
    if (mime === undefined) throw invalid(`Only image files can be read here (png, jpg, gif, webp, avif), not ${ext || 'this file'}`)
    // The read-time anchor matches the granularity resolveSiblingOf authorized: the
    // article's own folder, not the whole working root.
    const { bytes } = await readVerified(target.realPath, { anchor: dirname(document.realPath), limit: IMAGE_LIMIT, oversized: 'The image is larger than 4 MiB' })
    const revision = sha(bytes)
    if (typeof body.knownRevision === 'string' && body.knownRevision === revision) return { kind: 'unchanged', revision }
    return { kind: 'bytes', revision, mime, size: bytes.length, data: bytes.toString('base64') }
  }

  async function sideAppDiff(body) {
    const { sessionId, authorizingSession, target } = await authorizeFile(body)
    const revision = typeof body.revision === 'string' ? body.revision : ''
    const candidates = authorizingSession && authorizingSession !== sessionId
      ? [authorizingSession, sessionId]
      : [sessionId]
    const entry = candidates
      .map(id => diffBases.get(diffKey(id, target.realPath)))
      .find(item => item !== undefined && item.afterRevision === revision && candidates.includes(item.sessionId))
    // A base answers only the conversation whose writes produced it, while it is young:
    // another session editing the same file or an hour-old write is the client-snapshot case.
    if (entry === undefined || revision === '' || Date.now() - entry.at > DIFF_KEEP_MS) return { kind: 'unavailable' }
    return {
      kind: 'host',
      before: entry.before,
      after: entry.after,
      baseRevision: entry.baseRevision,
      revision: entry.afterRevision,
      ...(entry.turn !== undefined ? { turn: entry.turn } : {}),
    }
  }

  async function sideAppPreview(body) {
    const { sessionId, target, ownerBot } = await authorizeFile(body, { app: 'canvas' })
    // The preview entry revalidates as a real, regular HTML file every time: a card
    // cannot outlive its target turning into a directory, a symlink or another type.
    fileKind('canvas', target.realPath, target.root)
    const info = await statTarget(target.realPath)
    if (info.size > HTML_LIMIT) return { kind: 'preview-unavailable', reason: 'The HTML file is larger than 8 MiB' }
    // One live ticket per file and session: a repeat call refreshes it instead of
    // multiplying routes, and a renamed entry gets a fresh one.
    let ticket = [...tickets.values()].find(item => item.entryReal === target.realPath && item.sessionId === sessionId)
    if (ticket !== undefined) ticket = renewTicket(ticket.id, sessionId)
    // A ticket that lapsed while the client polled is dead: reissue rather than renew,
    // so the answer always carries a live frameUrl, never an unchanged dead address.
    const fresh = ticket === undefined
    if (ticket === undefined) ticket = issueTicket({ entryReal: target.realPath, displayPath: target.displayPath, sessionId, ownerBot })
    const scanned = await previewRevision(ticket).catch(error => error)
    if (scanned instanceof Error) return { kind: 'preview-unavailable', reason: 'The file could not be read; open it again when it is back' }
    const { revision, truncated } = scanned
    // A fresh ticket never answers `unchanged`: its frame URL differs from the one the
    // client holds, and unchanged bytes on a dead address would leave the preview dark.
    if (!fresh && typeof body.knownPreviewRevision === 'string' && body.knownPreviewRevision === revision) {
      return { kind: 'unchanged', previewRevision: revision, frameUrl: frameUrl(ticket), expiresAt: ticket.expiresAt }
    }
    return { kind: 'preview', frameUrl: frameUrl(ticket), expiresAt: ticket.expiresAt, previewRevision: revision, ...(truncated ? { manifestTruncated: true } : {}) }
  }

  // ---- the open tools -----------------------------------------------------------
  async function sideAppOpened(body) {
    sweepOpens()
    const openId = String(body?.openId ?? '')
    const claimant = typeof body?.claimant === 'string' && body.claimant !== '' ? body.claimant : undefined
    const open = pendingOpens.get(openId)
    if (open === undefined) return { consumed: false }
    if (open.claimedBy !== undefined) {
      // Idempotent confirmation when the winning window retries after a dropped response,
      // while competing windows still see consumed: false.
      return { consumed: claimant !== undefined && open.claimedBy === claimant }
    }
    if (claimant !== undefined) open.claimedBy = claimant
    else pendingOpens.delete(openId)
    return { consumed: true }
  }

  const cleanTab = (value) => {
    const tab = typeof value === 'string' ? value : ''
    if (tab === '') return undefined
    if (!['preview', 'source', 'diff'].includes(tab)) throw invalid('tab must be preview, source or diff')
    return tab
  }

  async function openTool(app, args, exec) {
    await rt.load()
    const id = exec.agent?.id
    const label = app === 'canvas' ? 'canvas' : 'reader'
    if (rt.taskOwners?.has(id)) return `Background tasks cannot open a ${label} panel. Open it from your own chat instead.`
    const owner = rt.groupOwners.get(id)
    if (owner !== undefined) return `A ${label} panel only opens from your own chat with the user. In a group, tell the user the path instead.`
    if (owner === undefined && !rt.chatOwners.has(id)) return `Only Bots on the team can open a ${label} panel.`
    const session = exec.agent?.session
    const roots = await allowedRootsOf(session, id)
    if (roots.length === 0) return 'This conversation has no working folder yet, so no file can be opened. Send a normal message first.'
    const raw = typeof args.path === 'string' ? args.path.trim() : ''
    if (raw === '') return 'Give the path of the file to open.'
    let tab
    try {
      tab = cleanTab(args.tab)
    } catch (error) {
      return error.message
    }
    let target
    try {
      target = await resolveInAllowedRoots(roots, raw)
      if ((await rt.privateOwnerOf?.(target.realPath, { self: rt.chatOwners.get(id) })) !== undefined) {
        throw forbidden('That file belongs to a private Bot and cannot be opened here')
      }
      fileKind(app, target.realPath, target.root)
      const info = await statTarget(target.realPath)
      if (app === 'canvas' && info.size > HTML_LIMIT) return `That HTML file is ${(info.size / (1024 * 1024)).toFixed(1)} MiB, larger than the 8 MiB Canvas limit. Open it in an editor instead.`
    } catch (error) {
      return `Could not open the file: ${error.message}`
    }
    const descriptor = {
      v: 1,
      app,
      sessionId: id,
      workspaceTag: rootTag(target.root),
      displayPath: target.displayPath,
      ...(tab !== undefined ? { tab } : {}),
    }
    sweepOpens()
    const openId = randomUUID()
    pendingOpens.set(openId, { openId, app, sessionId: id, descriptor, at: Date.now() })
    const name = app === 'canvas' ? 'Canvas' : 'Reader'
    return [
      JSON.stringify(descriptor),
      `${name} opened for ${target.displayPath}. The card in this chat reopens it; the view refreshes by itself when the file changes.`,
    ].join('\n')
  }

  rt.teamTools.push(defineTool({
    name: 'open_canvas',
    description: 'Open a workspace HTML file (.html/.htm) in the sandboxed Canvas panel beside your own chat (live preview, source, diff).',
    parameters: {
      path: { type: 'string', required: true, description: 'Workspace HTML path' },
      tab: { type: 'string', enum: ['preview', 'source', 'diff'], description: 'Initial view (default preview)' },
    },
    output,
    execute: (args, exec) => openTool('canvas', args, exec),
  }))

  rt.teamTools.push(defineTool({
    name: 'open_reader',
    description: 'Open a workspace Markdown file (.md/.markdown/.mdx) in the Reader panel beside your own chat (outline, source, diff, passage revision).',
    parameters: {
      path: { type: 'string', required: true, description: 'Workspace Markdown path' },
      tab: { type: 'string', enum: ['preview', 'source', 'diff'], description: 'Initial view (default preview)' },
    },
    output,
    execute: (args, exec) => openTool('reader', args, exec),
  }))

  // What the state answer carries for a window: the earliest unconsumed open per
  // Session (FIFO), so rapid consecutive tool calls are claimed in order instead of
  // overwriting each other. The window claims each one with `side-app-opened`.
  const sideAppOpensView = () => {
    sweepOpens()
    const view = {}
    for (const open of pendingOpens.values()) {
      if (open.claimedBy === undefined && view[open.sessionId] === undefined) {
        view[open.sessionId] = { openId: open.openId, ...open.descriptor }
      }
    }
    return view
  }

  async function sideAppEndpoint(endpoint, body) {
    switch (endpoint) {
      case 'side-app-open': return sideAppOpen(body)
      case 'side-app-read': return sideAppRead(body)
      case 'side-app-diff': return sideAppDiff(body)
      case 'side-app-preview': return sideAppPreview(body)
      case 'side-app-opened': return sideAppOpened(body)
      case 'side-app-bytes': return sideAppBytes(body)
      default: throw Object.assign(new Error(`Unknown endpoint ${endpoint}`), { code: 'bot/not-found' })
    }
  }

  ctx.effect(() => () => {
    tickets.clear()
    pendingOpens.clear()
    diffBases.clear()
  }, 'ds-bot: side apps')

  Object.assign(rt, { sideAppEndpoint, sideAppOpensView })
  // Internals the tests probe without going through a window.
  Object.assign(rt, {
    sideAppInternals: {
      workRootOf,
      resolveInRoot,
      rootTag,
      issueTicket,
      renewTicket,
      previewRevision,
      serveAsset,
      serveRequest,
      parseCanvasRoute,
      frameUrl,
      isUtf8,
      diffBases,
      tickets,
      pendingOpens,
      writePair,
      verifyOpened,
      readVerified,
      TEXT_LIMIT,
      HTML_LIMIT,
      CANVAS_ROUTE,
    },
  })
}
