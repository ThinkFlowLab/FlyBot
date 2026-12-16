// Reading a Bot's own chat: Session history pages, the SQLite FTS5 index, and the
// multi-mode archive queries (overview, search, browse, around, tool search/recall)
// behind read_own_chat.
//
// Chat index. read_own_chat indexes every part of a Bot's authorized history (own chat,
// own background tasks, and own parts in joined groups) into SQLite FTS5 tables ranked
// by BM25. The trigram tokenizer matches any run of three or more characters, so Chinese
// needs no word splitting; shorter words fall back to LIKE.
// The index is derived from the Session logs: a part catches up when it is read, an
// ended part is sealed once it is complete, and deleting the file only costs a rebuild.
// Without SQLite, read_own_chat falls back to scanning the logs directly.
import { statSync } from 'node:fs'
import { mkdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { ANCHOR_LINE_MAX, HISTORY_PAGE, HISTORY_PAGES_MAX, HISTORY_SCAN_PAGES, HISTORY_TIMEOUT_MS, OWN_CHAT_BRIEF, OWN_CHAT_LINE_MAX, OWN_CHAT_READ, OWN_CHAT_SEARCH, VAULT_SHELL_TOOL } from './constants.js'
import { formatOwnChatBrief, isReplacementToolResult } from './context-pack.js'
import { imChannelNameOfSource } from './context-messages.js'
import { excerpt, textOf } from './text.js'
import { isMissingSessionError } from './threads.js'

const INDEX_VERSION = 8
const VIA_SCANS_MAX = 100
const ARCHIVE_LOOKUP_TOOL = 'read_own_chat'
const vaultTool = name => name === VAULT_SHELL_TOOL || name === 'request_secret'
const TOOL_OUTPUT_RECALL_MAX = 16_000
const TOOL_SNIPPET_MAX = 240
const TOOL_ARGS_MAX = 400
const TOOL_FILES_MAX = 1_000
const AROUND_LINES = 6
const BROWSE_DEFAULT_LIMIT = 20
const BROWSE_MAX_LIMIT = 50
const SEARCH_TERMS_MAX = 6
const ANY_TERM_HITS = 50
const INDEX_TIMEOUT_MS = 120_000
// A part still gets a few events (a title, a late reply) just after it ends.
const SEAL_AFTER_MS = 60_000
const WAL_BUSY_TIMEOUT_MS = 5000
const WAL_AUTOCHECKPOINT_PAGES = 250
const WAL_TRUNCATE_PAGES = 250
const WAL_JOURNAL_SIZE_LIMIT = WAL_TRUNCATE_PAGES * 4096
const WAL_CHECKPOINT_INTERVAL_MS = 10 * 60_000
const WAL_CHECKPOINT_COMMITS = 20

function checkpointWal(db, { truncate = false, closing = false, truncateAtPages = WAL_TRUNCATE_PAGES, walPath } = {}) {
  if (db === undefined || db === null) return undefined
  try {
    if (closing) {
      try { db.exec('PRAGMA busy_timeout = 0') } catch {}
      try {
        const res = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()
        if (res?.busy === 0) return res
      } catch {}
      try {
        return db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get()
      } catch {
        return undefined
      }
    }
    const passive = db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get()
    const walOversized = () => {
      if (typeof walPath !== 'string' || walPath === '') return false
      try {
        return statSync(walPath).size >= truncateAtPages * 4096
      } catch {
        return false
      }
    }
    const shouldTruncate = truncate || (passive?.busy === 0 && (Number(passive?.log ?? 0) >= truncateAtPages || walOversized()))
    if (!shouldTruncate) return passive
    try {
      db.exec('PRAGMA busy_timeout = 0')
      return db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() ?? passive
    } catch {
      return passive
    } finally {
      try { db.exec(`PRAGMA busy_timeout = ${WAL_BUSY_TIMEOUT_MS}`) } catch {}
    }
  } catch {
    return undefined
  }
}

const FILE_ARG_KEYS = [
  'path', 'file_path', 'file', 'files', 'target', 'target_path',
  'source', 'src', 'dest', 'destination', 'dir', 'cwd', 'workdir',
  'work_dir', 'extra_dirs', 'notebook_path', 'document', 'output',
]
const SUMMARY_ARG_KEYS = [
  'path', 'file_path', 'file', 'target', 'command', 'cmd', 'query',
  'pattern', 'url', 'to', 'task', 'topic', 'dir', 'cwd', 'title', 'group',
]

const likeOf = term => `%${term.replace(/[\\%_]/g, char => `\\${char}`)}%`
const cleanTerms = terms => terms.map(term => String(term ?? '').replaceAll('\0', '')).filter(Boolean)
const clampLimit = (value, fallback) => Math.max(1, Math.min(BROWSE_MAX_LIMIT, Number.isInteger(value) ? value : fallback))
const HAN_RUN = /\p{Script=Han}{4,}/u
const SUB_TERMS_MAX = 16
const CJK_STOP_SPLIT_RE = /[的了着过吗呢吧啊哦嗯之]|我们|你们|他们|这个|那个|一个|什么|怎么|如何|关于|问题|方案|以后|时候|可以|需要|使用|应该|必须|没有|不是|就是|都是|还有|已经|正在|进行|相关|一下|帮我|请问|是什么|为什么|怎么做|有没有/gu

function sampleEvenly(arr, cap) {
  if (arr.length <= cap) return arr
  const out = []
  for (let k = 0; k < cap; k += 1) {
    const idx = Math.floor((k * (arr.length - 1)) / Math.max(cap - 1, 1))
    out.push(arr[idx])
  }
  return out
}

// Fallback sub-terms when an exact multi-term or unsegmented CJK/identifier query
// finds zero Tier-1 hits:
// - Split Han runs on common discourse/function words and particles BEFORE generating
//   n-grams, so tail keywords survive and phantom cross-boundary grams are eliminated.
// - Emit 3-char Han trigrams first (served across all historical parts by FTS5 `trigram`
//   indexes without recent-only LIKE saturation), then evenly sampled 2-grams.
// - Split hyphen/underscore/camelCase Latin identifiers (e.g. auth-token -> auth, token).
function fallbackSubTerms(term) {
  const out = []
  const seen = new Set()
  const add = (piece) => {
    if (piece === '' || seen.has(piece) || out.length >= SUB_TERMS_MAX) return
    seen.add(piece)
    out.push(piece)
  }
  const hasLongHan = HAN_RUN.test(term)
  const hasCodeSep = /[a-z0-9][-_][a-z0-9]/i.test(term) || /[a-z][A-Z]|[A-Z]{2,}[a-z]/.test(term)
  if (!hasLongHan && !hasCodeSep) return []
  const triAll = []
  const biAll = []
  for (const match of term.matchAll(/\p{Script=Han}+|[^\p{Script=Han}]+/gu)) {
    const chunk = match[0]
    if (/^\p{Script=Han}+$/u.test(chunk)) {
      const segs = chunk.split(CJK_STOP_SPLIT_RE).filter(Boolean)
      const activeSegs = segs.some(s => [...s].length >= 2) ? segs : [chunk]
      for (const seg of activeSegs) {
        const chars = [...seg]
        if (chars.length === 2) {
          biAll.push(seg)
        } else if (chars.length >= 3) {
          for (let i = 0; i <= chars.length - 3; i += 1) triAll.push(chars.slice(i, i + 3).join(''))
          for (let i = 0; i <= chars.length - 2; i += 1) biAll.push(chars[i] + chars[i + 1])
        }
      }
    } else {
      const parts = chunk
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
        .split(/[^a-z0-9]+/i)
        .map(p => p.toLowerCase())
        .filter(p => p.length >= 2)
      for (const p of parts) add(p)
    }
  }
  for (const g of sampleEvenly([...new Set(triAll)], 10)) add(g)
  for (const g of sampleEvenly([...new Set(biAll)], SUB_TERMS_MAX)) add(g)
  return out
}

const normalizeSingleLine = (value, max, redact) => {
  const clean = redact(String(value ?? '')).replace(/\s+/g, ' ').trim()
  return clean.length <= max ? clean : `${clean.slice(0, max)}…`
}

// Extracts redacted argument summary and normalized file paths from a tool/call payload.
export function extractToolCallMeta(rawArgs, redact = value => String(value ?? '')) {
  let parsed = rawArgs
  if (typeof parsed === 'string') {
    const trimmed = parsed.trim()
    if (trimmed === '') return { args: '', files: '' }
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      return { args: normalizeSingleLine(trimmed, TOOL_ARGS_MAX, redact), files: '' }
    }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { args: parsed == null ? '' : normalizeSingleLine(String(parsed), TOOL_ARGS_MAX, redact), files: '' }
  }
  const files = []
  const seenFiles = new Set()
  const pushFile = (value) => {
    if (typeof value !== 'string') return
    const clean = redact(value).replace(/\\/g, '/').replace(/\s+/g, ' ').trim()
    if (clean === '' || seenFiles.has(clean)) return
    seenFiles.add(clean)
    files.push(clean)
  }
  for (const key of FILE_ARG_KEYS) {
    const value = parsed[key]
    if (typeof value === 'string') pushFile(value)
    else if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === 'string') pushFile(item)
        else if (item && typeof item === 'object' && typeof item.path === 'string') pushFile(item.path)
      }
    }
  }
  const summaryParts = []
  for (const key of SUMMARY_ARG_KEYS) {
    if (summaryParts.length >= 3) break
    const value = parsed[key]
    if (typeof value === 'string' && value.trim() !== '') {
      summaryParts.push({ key, value: normalizeSingleLine(value, 160, redact) })
    } else if (Array.isArray(value) && value.length > 0) {
      const items = value.filter(item => typeof item === 'string' && item.trim() !== '').slice(0, 3)
      if (items.length > 0) summaryParts.push({ key, value: normalizeSingleLine(items.join(', '), 160, redact) })
    }
  }
  if (summaryParts.length === 0) {
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'string' && value.trim() !== '') {
        summaryParts.push({ key, value: normalizeSingleLine(value, 160, redact) })
        break
      }
      if (typeof value === 'number' || typeof value === 'boolean') {
        summaryParts.push({ key, value: String(value) })
        break
      }
    }
  }
  const rawSummary = summaryParts.length === 0 ? ''
    : summaryParts.length === 1 ? summaryParts[0].value
      : summaryParts.map(item => `${item.key}=${item.value}`).join('; ')
  const args = rawSummary.length <= TOOL_ARGS_MAX ? rawSummary : `${rawSummary.slice(0, TOOL_ARGS_MAX)}…`
  const joinedFiles = files.join('\n')
  return {
    args,
    files: joinedFiles.length <= TOOL_FILES_MAX ? joinedFiles : joinedFiles.slice(0, TOOL_FILES_MAX),
  }
}

// Each term is a quoted FTS5 phrase when trigrams can match it, else a LIKE filter.
// Queries with only short (<3 code-point) terms read directly from the indexed
// `messages` table instead of scanning the FTS5 virtual table across all Bots.
export function termQuery(terms, sessions, limit, hidden, bounds) {
  const safeTerms = cleanTerms(terms)
  const long = safeTerms.filter(term => [...term].length >= 3)
  const short = safeTerms.filter(term => [...term].length < 3)
  const where = sessions.length === 1 ? ['session = ?'] : ['session IN (SELECT value FROM json_each(?))']
  const args = sessions.length === 1 ? [sessions[0]] : [JSON.stringify(sessions)]
  if (hidden !== undefined) {
    where.push('NOT (session = ? AND seq >= ?)')
    args.push(hidden.session, hidden.from)
  }
  if (Array.isArray(bounds)) {
    for (const bound of bounds) {
      if (typeof bound?.session !== 'string' || !Number.isInteger(bound?.throughSeq)) continue
      where.push('NOT (session = ? AND seq > ?)')
      args.push(bound.session, bound.throughSeq)
    }
  }
  if (long.length > 0) {
    where.unshift('lines MATCH ?')
    args.unshift(long.map(term => `"${term.replace(/"/g, '""')}"`).join(' '))
  }
  for (const term of short) {
    where.push("(text LIKE ? ESCAPE '\\' OR via LIKE ? ESCAPE '\\')")
    args.push(likeOf(term), likeOf(term))
  }
  const table = long.length > 0 ? 'lines' : 'messages'
  const idColumn = long.length > 0 ? 'rowid AS id' : 'id'
  const safeLimit = Math.max(1, Number.isInteger(limit) ? limit : OWN_CHAT_SEARCH)
  return { sql: `SELECT ${idColumn}, text, session, seq, time, who, via FROM ${table} WHERE ${where.join(' AND ')} ORDER BY ${long.length > 0 ? 'rank' : 'time DESC'} LIMIT ${safeLimit}`, args }
}

// Structured query over `tool_outputs` / `tool_lines` FTS5, supporting combined
// keyword search, tool name filter, file path filter, error-only filter, and throughSeq bounds.
export function toolTermQuery(terms, sessions, { limit = OWN_CHAT_SEARCH, bounds, tool = '', file = '', onlyErrors = false } = {}) {
  const safeTerms = cleanTerms(terms)
  const long = safeTerms.filter(term => [...term].length >= 3)
  const short = safeTerms.filter(term => [...term].length < 3)
  const where = sessions.length === 1 ? ['session = ?'] : ['session IN (SELECT value FROM json_each(?))']
  const args = sessions.length === 1 ? [sessions[0]] : [JSON.stringify(sessions)]
  if (Array.isArray(bounds)) {
    for (const bound of bounds) {
      if (typeof bound?.session !== 'string' || !Number.isInteger(bound?.throughSeq)) continue
      where.push('NOT (session = ? AND seq > ?)')
      args.push(bound.session, bound.throughSeq)
    }
  }
  if (onlyErrors) where.push('ok = 0')
  const toolFilter = String(tool ?? '').replaceAll('\0', '').trim().toLowerCase()
  if (toolFilter !== '') {
    where.push("LOWER(name) LIKE ? ESCAPE '\\'")
    args.push(likeOf(toolFilter))
  }
  if (toolFilter !== ARCHIVE_LOOKUP_TOOL) {
    where.push(`name != '${ARCHIVE_LOOKUP_TOOL}'`)
  }
  const fileFilter = String(file ?? '').replaceAll('\0', '').trim().replace(/\\/g, '/').toLowerCase()
  if (fileFilter !== '') {
    const pattern = likeOf(fileFilter)
    where.push("(LOWER(REPLACE(files, '\\', '/')) LIKE ? ESCAPE '\\' OR LOWER(REPLACE(args, '\\', '/')) LIKE ? ESCAPE '\\')")
    args.push(pattern, pattern)
  }
  if (long.length > 0) {
    where.unshift('tool_lines MATCH ?')
    args.unshift(long.map(term => `"${term.replace(/"/g, '""')}"`).join(' '))
  }
  for (const term of short) {
    const pattern = likeOf(term)
    where.push("(name LIKE ? ESCAPE '\\' OR args LIKE ? ESCAPE '\\' OR files LIKE ? ESCAPE '\\' OR text LIKE ? ESCAPE '\\')")
    args.push(pattern, pattern, pattern, pattern)
  }
  const table = long.length > 0 ? 'tool_lines' : 'tool_outputs'
  args.push(Math.max(1, Number.isInteger(limit) ? limit : OWN_CHAT_SEARCH))
  return {
    sql: `SELECT call_id, session, seq, time, name, ok, args, files, text FROM ${table} WHERE ${where.join(' AND ')} ORDER BY ${long.length > 0 ? 'rank' : 'time DESC, seq DESC'} LIMIT ?`,
    args,
  }
}

export function install(rt) {
  const { ctx, home } = rt

  const indexPath = join(home, 'chat-index.sqlite')
  let chatIndex
  let indexOpening

  // A Session's events from newest to oldest, also for an archived part.
  // Uses non-hydrating live lookup or DSH's cold sessionController.page so archived
  // parts never wake live ReactLoopAgents and stay readable if their workDir is gone.
  async function* eventsBackwards(sessionId, signal, maxPages = HISTORY_PAGES_MAX, read, maxSeq) {
    if (read !== undefined) Object.assign(read, { complete: false, capped: false })
    const liveSession = ctx.get?.('agents')?.get(sessionId)?.session ?? ctx.get?.('sessions')?.get(sessionId)
    const liveSeq = liveSession?.seq
    const liveThroughSeq = typeof liveSeq === 'number' && Number.isInteger(liveSeq) && liveSeq >= 0
      ? liveSeq - 1
      : undefined
    const boundThroughSeq = Number.isInteger(maxSeq)
      ? maxSeq
      : (Number.isInteger(read?.throughSeq) ? read.throughSeq : undefined)
    let throughSeq = liveThroughSeq !== undefined && boundThroughSeq !== undefined
      ? Math.min(liveThroughSeq, boundThroughSeq)
      : (boundThroughSeq ?? liveThroughSeq)
    let beforeSeq
    if (throughSeq !== undefined && throughSeq < 0) {
      if (read !== undefined) read.complete = true
      return
    }
    for (let pages = 0; ; pages += 1) {
      if (pages >= maxPages) {
        if (read !== undefined) read.capped = true
        if (!read?.continue?.()) return
      }
      let page
      try {
        page = await ctx.sessionController.page({
          address: { kind: 'session', sessionId },
          ...(throughSeq === undefined ? {} : { throughSeq }),
          ...(beforeSeq === undefined ? {} : { beforeSeq }),
          maxMessages: HISTORY_PAGE,
        }, signal)
      } catch (error) {
        if (beforeSeq === undefined && (isMissingSessionError(error) || error?.name === 'SessionPersistenceNotFoundError')) {
          if (read !== undefined) read.complete = true
          return
        }
        throw error
      }
      const events = Array.isArray(page?.records)
        ? page.records.map(record => record.event)
        : (Array.isArray(page?.events) ? page.events : [])
      if (throughSeq === undefined) {
        const pinned = Number.isInteger(page.cursor) ? page.cursor : events.at(-1)?.seq
        if (pinned !== undefined) throughSeq = pinned
      }
      for (let index = events.length - 1; index >= 0; index -= 1) {
        const event = events[index]
        if (boundThroughSeq !== undefined && Number.isInteger(event?.seq) && event.seq > boundThroughSeq) continue
        yield event
      }
      if (!page.hasMore) {
        if (read !== undefined) read.complete = true
        return
      }
      if (events.length === 0) return
      beforeSeq = events[0].seq
    }
  }

  let disposed = false
  function openIndex() {
    if (disposed) return Promise.resolve(null)
    if (chatIndex !== undefined) return Promise.resolve(chatIndex)
    const opening = indexOpening ??= (async () => {
      let DatabaseSync
      try {
        ({ DatabaseSync } = await import('node:sqlite'))
        if (disposed) return null
        await mkdir(home, { recursive: true })
        if (disposed) return null
      } catch (error) {
        rt.warn('ds-bot: no chat index, read_own_chat scans the logs: %s', error)
        return null
      }
      // Only proven damage warrants a rebuild: Desktop and Web share this file,
      // and a busy lock must never read as corruption, or the other writer's
      // index would be deleted under it.
      const damaged = error => /malformed|not a database|corrupt|SQLITE_CORRUPT|SQLITE_NOTADB/i.test(String(error?.message ?? error))
      for (const fresh of [false, true]) {
        if (disposed) return null
        try {
          if (fresh) {
            await Promise.all([indexPath, `${indexPath}-wal`, `${indexPath}-shm`].map(file => unlink(file).catch(() => {})))
            if (disposed) return null
          }
          return createIndex(new DatabaseSync(indexPath))
        } catch (error) {
          if (fresh || !damaged(error)) {
            rt.warn('ds-bot: no chat index, read_own_chat scans the logs: %s', error)
            return null
          }
        }
      }
      return null
    })().then((index) => {
      // The plugin may have been disposed while the file opened.
      if (disposed || indexOpening !== opening) {
        closeIndex(index)
        return null
      }
      return chatIndex = index
    })
    return opening
  }

  let commitsSinceCheckpoint = 0
  let lastCheckpointAt = 0
  function closeIndex(index) {
    if (index === undefined || index === null) return
    checkpointWal(index.db, { closing: true })
    try { index.db.close() } catch {}
  }
  function maybeCheckpoint(index, { force = false, truncate = false } = {}) {
    if (disposed || index === undefined || index === null || index !== chatIndex) return undefined
    const now = Date.now()
    if (!force && commitsSinceCheckpoint < WAL_CHECKPOINT_COMMITS && now - lastCheckpointAt < WAL_CHECKPOINT_INTERVAL_MS) return undefined
    commitsSinceCheckpoint = 0
    lastCheckpointAt = now
    return checkpointWal(index.db, { truncate, walPath: `${indexPath}-wal` })
  }

  function createIndex(db) {
    try {
      db.exec(`PRAGMA busy_timeout = ${WAL_BUSY_TIMEOUT_MS}`)
      db.exec('PRAGMA journal_mode = WAL')
      // Intentional WAL power-loss durability tradeoff: skips per-commit fsync because
      // chat-index.sqlite is a rebuildable FTS5 index derived from Session logs.
      db.exec('PRAGMA synchronous = NORMAL')
      db.exec(`PRAGMA wal_autocheckpoint = ${WAL_AUTOCHECKPOINT_PAGES}`)
      db.exec(`PRAGMA journal_size_limit = ${WAL_JOURNAL_SIZE_LIMIT}`)
      if (db.prepare('PRAGMA user_version').get().user_version !== INDEX_VERSION) {
        // Acquire a write lock before checking/migrating schema so Desktop and Web
        // sharing the same chat-index.sqlite cannot race on DROP/CREATE DDL.
        db.exec('BEGIN IMMEDIATE')
        try {
          const currentVersion = db.prepare('PRAGMA user_version').get().user_version
          if (currentVersion === 5 || currentVersion === 6 || currentVersion === 7) {
            // Preserve message rows in place. v8 adds `via` to messages and rebuilds only
            // the FTS shadow table; v5/v6 additionally rebuild the tool index tables.
            const messageColumns = db.prepare('PRAGMA table_info(messages)').all().map(column => column.name)
            if (!messageColumns.includes('via')) db.exec('ALTER TABLE messages ADD COLUMN via TEXT')
            db.exec(`
              CREATE INDEX IF NOT EXISTS messages_session_time ON messages (session, time DESC);
              DROP TABLE IF EXISTS lines;
              CREATE VIRTUAL TABLE lines USING fts5(text, via, session UNINDEXED, seq UNINDEXED, time UNINDEXED, who UNINDEXED, content = 'messages', content_rowid = 'id', tokenize = 'trigram');
              INSERT INTO lines (rowid, text, via, session, seq, time, who)
                SELECT id, text, COALESCE(via, ''), session, seq, time, who FROM messages;`)
            if (currentVersion === 5 || currentVersion === 6) {
              db.exec(`
                DROP TABLE IF EXISTS tool_lines;
                DROP TABLE IF EXISTS tool_calls;
                DROP TABLE IF EXISTS tool_outputs;
                DROP TABLE IF EXISTS tool_marks;
                CREATE TABLE tool_calls (session TEXT NOT NULL, call_id TEXT NOT NULL, name TEXT NOT NULL, args TEXT NOT NULL DEFAULT '', files TEXT NOT NULL DEFAULT '', PRIMARY KEY (session, call_id));
                CREATE TABLE tool_outputs (id INTEGER PRIMARY KEY, session TEXT NOT NULL, seq INTEGER NOT NULL, call_id TEXT NOT NULL, time INTEGER NOT NULL, name TEXT NOT NULL, ok INTEGER NOT NULL, args TEXT NOT NULL DEFAULT '', files TEXT NOT NULL DEFAULT '', text TEXT NOT NULL, UNIQUE (session, seq));
                CREATE INDEX tool_outputs_call_lookup ON tool_outputs (call_id, session, seq DESC);
                CREATE INDEX tool_outputs_session_seq ON tool_outputs (session, seq);
                CREATE INDEX tool_outputs_session_ok ON tool_outputs (session, ok, seq DESC);
                CREATE VIRTUAL TABLE tool_lines USING fts5(name, args, files, text, session UNINDEXED, seq UNINDEXED, call_id UNINDEXED, time UNINDEXED, ok UNINDEXED, content = 'tool_outputs', content_rowid = 'id', tokenize = 'trigram');
                CREATE TABLE tool_marks (session TEXT PRIMARY KEY, through INTEGER NOT NULL, sealed INTEGER NOT NULL);`)
            }
            db.exec(`PRAGMA user_version = ${INDEX_VERSION};`)
          } else if (currentVersion !== INDEX_VERSION) {
            db.exec(`
              DROP TABLE IF EXISTS tool_lines;
              DROP TABLE IF EXISTS tool_calls;
              DROP TABLE IF EXISTS tool_outputs;
              DROP TABLE IF EXISTS tool_marks;
              DROP TABLE IF EXISTS lines;
              DROP TABLE IF EXISTS messages;
              DROP TABLE IF EXISTS marks;
              CREATE TABLE messages (id INTEGER PRIMARY KEY, text, session, seq, time, who, via);
              CREATE INDEX messages_session_seq ON messages (session, seq);
              CREATE INDEX messages_session_time ON messages (session, time DESC);
              CREATE VIRTUAL TABLE lines USING fts5(text, via, session UNINDEXED, seq UNINDEXED, time UNINDEXED, who UNINDEXED, content = 'messages', content_rowid = 'id', tokenize = 'trigram');
              CREATE TABLE tool_calls (session TEXT NOT NULL, call_id TEXT NOT NULL, name TEXT NOT NULL, args TEXT NOT NULL DEFAULT '', files TEXT NOT NULL DEFAULT '', PRIMARY KEY (session, call_id));
              CREATE TABLE tool_outputs (id INTEGER PRIMARY KEY, session TEXT NOT NULL, seq INTEGER NOT NULL, call_id TEXT NOT NULL, time INTEGER NOT NULL, name TEXT NOT NULL, ok INTEGER NOT NULL, args TEXT NOT NULL DEFAULT '', files TEXT NOT NULL DEFAULT '', text TEXT NOT NULL, UNIQUE (session, seq));
              CREATE INDEX tool_outputs_call_lookup ON tool_outputs (call_id, session, seq DESC);
              CREATE INDEX tool_outputs_session_seq ON tool_outputs (session, seq);
              CREATE INDEX tool_outputs_session_ok ON tool_outputs (session, ok, seq DESC);
              CREATE VIRTUAL TABLE tool_lines USING fts5(name, args, files, text, session UNINDEXED, seq UNINDEXED, call_id UNINDEXED, time UNINDEXED, ok UNINDEXED, content = 'tool_outputs', content_rowid = 'id', tokenize = 'trigram');
              CREATE TABLE tool_marks (session TEXT PRIMARY KEY, through INTEGER NOT NULL, sealed INTEGER NOT NULL);
              CREATE TABLE marks (session TEXT PRIMARY KEY, through INTEGER NOT NULL, keep INTEGER NOT NULL, sealed INTEGER NOT NULL, turn INTEGER NOT NULL);
              PRAGMA user_version = ${INDEX_VERSION};`)
          }
          db.exec('COMMIT')
        } catch (error) {
          try { db.exec('ROLLBACK') } catch {}
          throw error
        }
      }
      const insertMessage = db.prepare('INSERT INTO messages (text, session, seq, time, who, via) VALUES (?, ?, ?, ?, ?, ?)')
      const insertLine = db.prepare('INSERT INTO lines (rowid, text, via, session, seq, time, who) VALUES (?, ?, ?, ?, ?, ?, ?)')
      const deleteLine = db.prepare("INSERT INTO lines (lines, rowid, text, via, session, seq, time, who) VALUES ('delete', ?, ?, ?, ?, ?, ?, ?)")
      const upsertToolCall = db.prepare('INSERT OR REPLACE INTO tool_calls (session, call_id, name, args, files) VALUES (?, ?, ?, ?, ?)')
      const getToolCall = db.prepare('SELECT name, args, files FROM tool_calls WHERE session = ? AND call_id = ?')
      // Keyed by (session, seq): pruned surfaceOp replacements are skipped before insert,
      // while short call_ids reused across later turns (e.g. `call_0`) keep every turn's output.
      const insertToolOutput = db.prepare('INSERT OR IGNORE INTO tool_outputs (call_id, session, seq, time, name, ok, args, files, text) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      const insertToolLine = db.prepare('INSERT INTO tool_lines (rowid, name, args, files, text, session, seq, call_id, time, ok) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      const deleteSessionToolLines = db.prepare("INSERT INTO tool_lines (tool_lines, rowid, name, args, files, text, session, seq, call_id, time, ok) SELECT 'delete', id, name, args, files, text, session, seq, call_id, time, ok FROM tool_outputs WHERE session = ?")
      checkpointWal(db, { walPath: `${indexPath}-wal` })
      lastCheckpointAt = Date.now()
      return {
        db,
        mark: db.prepare('SELECT through, keep, sealed, turn FROM marks WHERE session = ?'),
        setMark: db.prepare('INSERT OR REPLACE INTO marks (session, through, keep, sealed, turn) VALUES (?, ?, ?, ?, ?)'),
        toolMark: db.prepare('SELECT through, sealed FROM tool_marks WHERE session = ?'),
        setToolMark: db.prepare('INSERT OR REPLACE INTO tool_marks (session, through, sealed) VALUES (?, ?, ?)'),
        insert: (text, session, seq, time, who, via = '') => {
          const { lastInsertRowid } = insertMessage.run(text, session, seq, time, who, via)
          insertLine.run(lastInsertRowid, text, via, session, seq, time, who)
        },
        setVia: db.prepare('UPDATE messages SET via = ? WHERE id = ? AND via IS NULL'),
        getVia: db.prepare('SELECT via FROM messages WHERE id = ?'),
        missingViaForSession: db.prepare("SELECT id, text, session, seq, time, who FROM messages WHERE session = ? AND who = 'user' AND via IS NULL"),
        deleteLine,
        insertLine,
        upsertToolCall: (...values) => upsertToolCall.run(...values),
        getToolCall: (session, callId) => getToolCall.get(session, callId),
        insertToolOutput: (callId, session, seq, time, name, ok, args, files, text) => {
          const res = insertToolOutput.run(callId, session, seq, time, name, ok, args, files, text)
          if (res.changes > 0) insertToolLine.run(res.lastInsertRowid, name, args, files, text, session, seq, callId, time, ok)
        },
        deleteSessionToolLines,
        deleteToolCalls: db.prepare('DELETE FROM tool_calls WHERE session = ?'),
        deleteToolOutputs: db.prepare('DELETE FROM tool_outputs WHERE session = ?'),
        deleteToolMarks: db.prepare('DELETE FROM tool_marks WHERE session = ?'),
        before: db.prepare('SELECT id, text, session, seq, time, who, via FROM messages WHERE session = ? AND seq < ? ORDER BY seq DESC LIMIT ?'),
        from: db.prepare('SELECT id, text, session, seq, time, who, via FROM messages WHERE session = ? AND seq >= ? ORDER BY seq LIMIT ?'),
        between: db.prepare('SELECT id, text, session, seq, time, who, via FROM messages WHERE session = ? AND seq >= ? AND seq <= ? ORDER BY seq LIMIT ?'),
        after: db.prepare('SELECT id, text, session, seq, time, who, via FROM messages WHERE session = ? AND seq > ? ORDER BY seq LIMIT ?'),
        afterBounded: db.prepare('SELECT id, text, session, seq, time, who, via FROM messages WHERE session = ? AND seq > ? AND seq <= ? ORDER BY seq LIMIT ?'),
        exact: db.prepare('SELECT id, text, session, seq, time, who, via FROM messages WHERE session = ? AND seq = ? LIMIT 1'),
        toolsBefore: db.prepare(`SELECT call_id, session, seq, time, name, ok, args, files, text FROM tool_outputs WHERE session = ? AND seq < ? AND name != '${ARCHIVE_LOOKUP_TOOL}' ORDER BY seq DESC LIMIT ?`),
        toolsAfter: db.prepare(`SELECT call_id, session, seq, time, name, ok, args, files, text FROM tool_outputs WHERE session = ? AND seq > ? AND name != '${ARCHIVE_LOOKUP_TOOL}' ORDER BY seq LIMIT ?`),
        toolsAfterBounded: db.prepare(`SELECT call_id, session, seq, time, name, ok, args, files, text FROM tool_outputs WHERE session = ? AND seq > ? AND seq <= ? AND name != '${ARCHIVE_LOOKUP_TOOL}' ORDER BY seq LIMIT ?`),
        countMessages: db.prepare('SELECT count(*) AS n FROM messages WHERE session = ? AND seq <= ?'),
        countTools: db.prepare(`SELECT count(*) AS total, SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END) AS errors FROM tool_outputs WHERE session = ? AND seq <= ? AND name != '${ARCHIVE_LOOKUP_TOOL}'`),
      }
    } catch (error) {
      db.close()
      throw error
    }
  }
  ctx.effect(() => {
    const timer = setInterval(() => {
      if (!disposed && chatIndex !== undefined && chatIndex !== null) maybeCheckpoint(chatIndex, { force: true, truncate: true })
    }, WAL_CHECKPOINT_INTERVAL_MS)
    timer.unref?.()
    return () => {
      clearInterval(timer)
      disposed = true
      const pending = indexOpening
      indexOpening = undefined
      closeIndex(chatIndex)
      chatIndex = undefined
      return pending?.then(() => {
        closeIndex(chatIndex)
        chatIndex = undefined
      }, () => {})
    }
  }, 'ds-bot: chat index')

  const redactText = text => (typeof rt.redactSecrets === 'function' ? rt.redactSecrets(String(text ?? '')) : String(text ?? ''))
  const stringifyPayload = (value) => {
    if (typeof value === 'string') return value
    try { return JSON.stringify(value) ?? '' } catch { return String(value ?? '') }
  }

  // Unified decoder for direct (`tool/call` + `tool/result`) and programmatic `run_code`
  // (`tool/ptc-dispatch-start` + `tool/ptc-dispatch`, keyed by `subCallId`) tool events.
  const redactForSession = sessionId => rt.groupVaultMask?.(sessionId) ?? redactText

  function decodeToolStart(event, sessionId) {
    if (event.type === 'tool/call' || event.type === 'tool/ptc-dispatch-start') {
      const callId = event.type === 'tool/ptc-dispatch-start'
        ? (event.data?.subCallId ?? event.data?.callId)
        : event.data?.callId
      const name = event.data?.name
      if (typeof callId !== 'string' || callId === '' || typeof name !== 'string' || name === '') return undefined
      const meta = vaultTool(name) ? { args: '', files: '' } : extractToolCallMeta(event.data.arguments, redactForSession(sessionId))
      return {
        callId,
        name,
        args: meta.args,
        // Never treat archive lookup filters (`read_own_chat({ file })`) as file operations.
        files: name === ARCHIVE_LOOKUP_TOOL ? '' : meta.files,
      }
    }
    return undefined
  }

  function decodeToolEnd(event, sessionId) {
    const redact = redactForSession(sessionId)
    if (event.type === 'tool/result' && !isReplacementToolResult(event)) {
      const msg = event.data?.message
      const callId = msg?.toolCallId
      if (typeof callId !== 'string' || callId === '') return undefined
      return {
        callId,
        fallbackName: msg?.toolName ?? msg?.name,
        ok: msg?.ok === false || msg?.isError === true ? 0 : 1,
        body: redact(textOf(msg?.content)),
      }
    }
    if (event.type === 'tool/ptc-dispatch') {
      const data = event.data
      const callId = data?.subCallId ?? data?.callId
      if (typeof callId !== 'string' || callId === '') return undefined
      const fallbackName = data?.name ?? data?.toolName
      const ok = data?.isError === true || data?.ok === false || data?.error != null ? 0 : 1
      let rawBody = ''
      if (data?.content != null) rawBody = typeof data.content === 'string' ? data.content : textOf(data.content)
      if (rawBody === '' && data?.output != null) rawBody = stringifyPayload(data.output)
      if (rawBody === '' && data?.result != null) rawBody = stringifyPayload(data.result)
      if (rawBody === '' && data?.error != null) {
        rawBody = typeof data.error === 'string' ? data.error : String(data.error?.message ?? stringifyPayload(data.error))
      }
      const fallbackMeta = !vaultTool(fallbackName) && data?.arguments != null ? extractToolCallMeta(data.arguments, redact) : undefined
      return {
        callId,
        fallbackName,
        fallbackArgs: fallbackMeta?.args ?? '',
        fallbackFiles: fallbackName === ARCHIVE_LOOKUP_TOOL ? '' : (fallbackMeta?.files ?? ''),
        ok,
        body: redact(rawBody),
      }
    }
    return undefined
  }

  function indexToolEvent(index, sessionId, event, callMeta) {
    const started = decodeToolStart(event, sessionId)
    if (started !== undefined) {
      const entry = { name: started.name, args: started.args, files: started.files }
      callMeta.set(started.callId, entry)
      index.upsertToolCall(sessionId, started.callId, entry.name, entry.args, entry.files)
      return
    }
    const ended = decodeToolEnd(event, sessionId)
    if (ended !== undefined) {
      const meta = callMeta.get(ended.callId) ?? index.getToolCall(sessionId, ended.callId)
      const name = String(meta?.name ?? ended.fallbackName ?? 'tool')
      const args = String(meta?.args || ended.fallbackArgs || '')
      const files = name === ARCHIVE_LOOKUP_TOOL ? '' : String(meta?.files || ended.fallbackFiles || '')
      index.insertToolOutput(ended.callId, sessionId, event.seq, event.time ?? 0, name, ended.ok, args, files, ended.body)
    }
  }

  // Serializes message and tool indexing per sessionId and tracks forget generations so
  // concurrent catchUp / catchUpToolOutputs / forgetChatIndexSession never interleave
  // or persist degraded tool rows / stale tool marks.
  const sessionOps = new Map()
  const forgetGen = new Map()
  function withSessionLock(sessionId, run) {
    const prev = sessionOps.get(sessionId) ?? Promise.resolve()
    const next = prev.then(run, run)
    const settled = next.catch(() => {})
    sessionOps.set(sessionId, settled)
    settled.finally(() => {
      if (sessionOps.get(sessionId) === settled) sessionOps.delete(sessionId)
    })
    return next
  }

  // Adds what a part said since its mark. Reads of one part wait for each other, so no
  // line is added twice.
  const catchingUp = new Map()
  function catchUp(index, part, { group = false } = {}) {
    if (disposed || index !== chatIndex) return Promise.resolve()
    const running = catchingUp.get(part.sessionId)
    if (running) return running
    const job = withSessionLock(part.sessionId, async () => {
      if (disposed || index !== chatIndex) return
      const mark = index.mark.get(part.sessionId)
      if (mark?.sealed) return
      const gen = forgetGen.get(part.sessionId) ?? 0
      const through = mark?.through ?? -1
      const events = []
      for await (const event of eventsBackwards(part.sessionId, AbortSignal.timeout(INDEX_TIMEOUT_MS), Infinity)) {
        if (disposed || index !== chatIndex) return
        if (event.seq <= through) break
        events.push(event)
      }
      if (disposed || index !== chatIndex) return
      if (events.length > 0 && events.at(-1).seq !== through + 1) throw new Error(`the history of ${part.sessionId} came back with a gap`)
      events.reverse()
      if (disposed || index !== chatIndex) return
      let keep = mark ? mark.keep === 1 : false
      let turn = mark?.turn ?? -1
      const seal = part.endedAt !== undefined
        && !Number.isInteger(part.throughSeq)
        && rt.isBotSession?.(part.sessionId) !== true
        && Date.now() - part.endedAt > SEAL_AFTER_MS
        && rt.isRetiring?.(part.sessionId) !== true
      const callMeta = new Map()
      index.db.exec('BEGIN IMMEDIATE')
      try {
        const liveMark = index.mark.get(part.sessionId)
        if ((liveMark?.through ?? -1) !== through) {
          index.db.exec('ROLLBACK')
          return
        }
        const liveToolMark = index.toolMark.get(part.sessionId)
        // Only write tool rows during message catchUp when tool_marks is in sync with marks
        // and no forgetChatIndexSession ran mid-read; otherwise catchUpToolOutputs rebuilds cleanly.
        const syncTools = (forgetGen.get(part.sessionId) ?? 0) === gen && (liveToolMark?.through ?? -1) === through
        let last = through
        for (const event of events) {
          last = event.seq
          if (event.type === 'turn/start') turn = event.seq
          if (syncTools) indexToolEvent(index, part.sessionId, event, callMeta)
          const entry = rt.historyEntry(event, group)
          if (entry === undefined) continue
          if (entry.answer) {
            if (keep) index.insert(entry.text, part.sessionId, event.seq, event.time ?? 0, 'you')
            continue
          }
          keep = entry.keepAnswers
          const via = entry.who === 'user' ? entry.via ?? imChannelNameOfSource(event.data?.source) ?? '' : ''
          if (entry.text !== '') index.insert(entry.text, part.sessionId, event.seq, event.time ?? 0, entry.who, via)
        }
        index.setMark.run(part.sessionId, last, keep ? 1 : 0, seal ? 1 : 0, turn)
        if (syncTools) index.setToolMark.run(part.sessionId, last, seal ? 1 : 0)
        index.db.exec('COMMIT')
        commitsSinceCheckpoint += 1
        maybeCheckpoint(index)
      } catch (error) {
        try { index.db.exec('ROLLBACK') } catch {}
        throw error
      }
    }).finally(() => catchingUp.delete(part.sessionId))
    catchingUp.set(part.sessionId, job)
    return job
  }

  // Independent backfill for `tool_outputs` / `tool_lines` so parts whose tool rows
  // were cleared on archive (forgetChatIndexSession) or upgraded from v5 rebuild cleanly on demand.
  const catchingUpTools = new Map()
  function catchUpToolOutputs(index, part) {
    if (disposed || index !== chatIndex) return Promise.resolve()
    const running = catchingUpTools.get(part.sessionId)
    if (running) return running
    const job = withSessionLock(part.sessionId, async () => {
      if (disposed || index !== chatIndex) return
      const mark = index.toolMark.get(part.sessionId)
      if (mark?.sealed) return
      const gen = forgetGen.get(part.sessionId) ?? 0
      const through = mark?.through ?? -1
      const events = []
      for await (const event of eventsBackwards(part.sessionId, AbortSignal.timeout(INDEX_TIMEOUT_MS), Infinity)) {
        if (disposed || index !== chatIndex) return
        if (event.seq <= through) break
        events.push(event)
      }
      if (disposed || index !== chatIndex) return
      if (events.length > 0 && events.at(-1).seq !== through + 1) throw new Error(`the history of ${part.sessionId} came back with a gap`)
      events.reverse()
      if (disposed || index !== chatIndex) return
      const seal = part.endedAt !== undefined
        && !Number.isInteger(part.throughSeq)
        && rt.isBotSession?.(part.sessionId) !== true
        && Date.now() - part.endedAt > SEAL_AFTER_MS
        && rt.isRetiring?.(part.sessionId) !== true
      const callMeta = new Map()
      index.db.exec('BEGIN IMMEDIATE')
      try {
        const liveMark = index.toolMark.get(part.sessionId)
        if ((forgetGen.get(part.sessionId) ?? 0) !== gen || (liveMark?.through ?? -1) !== through) {
          index.db.exec('ROLLBACK')
          return
        }
        let last = through
        for (const event of events) {
          last = event.seq
          indexToolEvent(index, part.sessionId, event, callMeta)
        }
        index.setToolMark.run(part.sessionId, last, seal ? 1 : 0)
        index.db.exec('COMMIT')
        commitsSinceCheckpoint += 1
        maybeCheckpoint(index)
      } catch (error) {
        try { index.db.exec('ROLLBACK') } catch {}
        throw error
      }
    }).finally(() => catchingUpTools.delete(part.sessionId))
    catchingUpTools.set(part.sessionId, job)
    return job
  }

  // A message's anchor: its part (once there are several) and its seq in that part.
  const anchorOf = (parts, row) => {
    const part = parts.find(item => item.sessionId === row.session)
    return `${parts.length > 1 ? `part ${part?.number ?? '?'} ` : ''}#${row.seq}`
  }
  // Older v7 rows carry no `via` column value. Scan their Session events once per
  // part and fill both the content table and FTS shadow row, so history that already
  // had source.rpcId gains its privacy-safe platform label without a destructive rebuild.
  const viaScans = new Map()
  const scanImChannels = (sessionId) => {
    const cached = viaScans.get(sessionId)
    if (cached !== undefined) return cached
    const scan = (async () => {
      const channels = new Map()
      for await (const event of eventsBackwards(sessionId, AbortSignal.timeout(INDEX_TIMEOUT_MS), Infinity)) {
        if (disposed) break
        if (event.type !== 'user/message' || !Number.isInteger(event.seq)) continue
        const via = imChannelNameOfSource(event.data?.source)
        if (via !== undefined) channels.set(event.seq, via)
      }
      return channels
    })()
    viaScans.set(sessionId, scan)
    while (viaScans.size > VIA_SCANS_MAX) viaScans.delete(viaScans.keys().next().value)
    scan.catch(() => {
      if (viaScans.get(sessionId) === scan) viaScans.delete(sessionId)
    })
    return scan
  }

  const backfillSessionsImVia = async (index, sessionIds) => {
    const resolved = new Map()
    const unique = [...new Set(sessionIds.filter(s => typeof s === 'string' && s !== ''))]
    for (const sessionId of unique) {
      if (disposed || index !== chatIndex) return resolved
      const missing = index.missingViaForSession.all(sessionId)
      if (missing.length === 0) continue
      let channels
      try {
        channels = await scanImChannels(sessionId)
      } catch (error) {
        rt.warn('ds-bot: chat index could not scan IM channels for %s: %s', sessionId, error?.message ?? error)
        continue
      }
      if (disposed || index !== chatIndex) return resolved
      const updates = missing.map(row => ({
        row,
        via: channels.get(row.seq) ?? '',
      }))
      try {
        index.db.exec('BEGIN IMMEDIATE')
        for (const { row, via } of updates) {
          const updated = index.setVia.run(via, row.id)
          if (updated.changes === 0) continue
          if (via !== '') {
            index.deleteLine.run(row.id, row.text, '', row.session, row.seq, row.time, row.who)
            index.insertLine.run(row.id, row.text, via, row.session, row.seq, row.time, row.who)
          }
        }
        index.db.exec('COMMIT')
        commitsSinceCheckpoint += 1
        maybeCheckpoint(index)
        for (const { row, via } of updates) resolved.set(row.id, via)
      } catch (error) {
        try { index.db.exec('ROLLBACK') } catch {}
        rt.warn('ds-bot: chat index could not backfill IM channels for %s: %s', sessionId, error?.message ?? error)
      }
    }
    return resolved
  }

  const backfillImVia = async (index, rows) => {
    const missing = rows.filter(row => row?.who === 'user' && row.via == null && Number.isInteger(row.id))
    if (missing.length === 0) return
    const resolved = await backfillSessionsImVia(index, missing.map(row => row.session))
    for (const row of missing) {
      if (resolved.has(row.id)) {
        row.via = resolved.get(row.id)
      } else if (!disposed && index === chatIndex) {
        const persisted = index.getVia.get(row.id)?.via
        if (typeof persisted === 'string') row.via = persisted
      }
    }
  }

  const formatMessageBody = row => {
    const text = redactForSession(row.session)(row.text)
    const via = typeof row.via === 'string' && row.via !== '' ? ` (via ${row.via})` : ''
    return row.who === 'user' ? `User${via}: ${text}` : row.who === 'you' ? `You: ${text}` : text
  }
  const rowLine = (parts, row, terms = [], max = OWN_CHAT_LINE_MAX) => {
    const lower = row.text.toLowerCase()
    const wanted = terms.find(term => lower.includes(term)) ?? ''
    return `[${anchorOf(parts, row)} · ${rt.clock(row.time)}] ${excerpt(formatMessageBody(row), wanted, max)}`
  }
  const toolLine = (parts, row, terms = [], { inline = false } = {}) => {
    const args = vaultTool(row.name) ? '' : redactForSession(row.session)(row.args ?? '')
    const head = args ? `${row.name}(${args})` : row.name
    const status = row.ok === 1 || row.ok === true ? 'ok' : 'error'
    const header = `[${anchorOf(parts, row)} · ${rt.clock(row.time)}] ${inline ? 'Tool: ' : ''}${head} -> ${status} [call_id: ${row.call_id}]`
    if (inline) return header
    const body = redactForSession(row.session)(String(row.text ?? '')).trim()
    if (body === '') return header
    const lower = body.toLowerCase()
    const wanted = terms.find(term => lower.includes(term)) ?? ''
    const snippet = excerpt(body.replace(/\s+/g, ' ').trim(), wanted, TOOL_SNIPPET_MAX)
    return snippet === '' ? header : `${header}\n  ${snippet}`
  }

  const scopeHintSuffix = ({ roomId, taskId } = {}) => [
    roomId !== undefined ? `, group: ${JSON.stringify(roomId)}` : '',
    taskId !== undefined ? `, task: ${JSON.stringify(taskId)}` : '',
  ].join('')

  const isGroupScope = (botId, roomId, taskId) => roomId !== undefined
    || (taskId !== undefined && rt.botOf?.(botId)?.tasks?.find(item => item?.id === taskId)?.roomId !== undefined)

  // Fallback task part resolver when `parts.js` is not installed (unit tests): mirrors
  // `parts.js` `partsOfTaskRecord` including hydrated `inheritedSegments` and `throughSeq`.
  function fallbackPartsOfTask(botId, taskId) {
    const bot = rt.botOf?.(botId)
    if (bot === undefined || typeof taskId !== 'string' || taskId === '') return []
    const task = (bot.tasks ?? []).find(item => item?.id === taskId)
    if (task === undefined) return []
    const bySession = new Map((bot.segments ?? []).filter(seg => seg?.sessionId).map(seg => [seg.sessionId, seg]))
    const currentId = typeof task.sessionId === 'string' && task.sessionId !== '' ? task.sessionId : undefined
    const seen = new Set(currentId ? [currentId] : [])
    const inherited = []
    for (const seg of Array.isArray(task.inheritedSegments) ? task.inheritedSegments : []) {
      const sid = typeof seg?.sessionId === 'string' && seg.sessionId !== '' ? seg.sessionId : undefined
      if (sid === undefined || seen.has(sid)) continue
      seen.add(sid)
      if (!bySession.has(sid)) {
        inherited.push(seg)
        continue
      }
      const base = bySession.get(sid)
      if (Number.isInteger(seg.throughSeq)) {
        inherited.push({
          ...seg,
          ...(seg.endedAt === undefined && base.endedAt !== undefined ? { endedAt: base.endedAt } : {}),
          throughSeq: seg.throughSeq,
        })
      } else {
        inherited.push({ ...base, ...seg })
      }
    }
    const ownSegments = []
    for (const seg of Array.isArray(task.segments) ? task.segments : []) {
      const sid = typeof seg?.sessionId === 'string' && seg.sessionId !== '' ? seg.sessionId : undefined
      if (sid === undefined || seen.has(sid)) continue
      seen.add(sid)
      ownSegments.push(seg)
    }
    const segments = [...inherited, ...ownSegments]
    const baseStart = task.startedAt ?? bot.createdAt
    const parts = segments.map((segment, index) => ({
      ...segment,
      number: index + 1,
      startedAt: segments[index - 1]?.endedAt ?? bot.createdAt ?? baseStart,
    }))
    if (currentId !== undefined) {
      const tailSeg = segments.at(-1)
      const startedAt = (task.startedAt !== undefined && (tailSeg === undefined || tailSeg.endedAt === undefined || (ownSegments.length === 0 && Number.isInteger(tailSeg.throughSeq))))
        ? task.startedAt
        : (tailSeg?.endedAt ?? baseStart)
      parts.push({
        sessionId: currentId,
        number: parts.length + 1,
        startedAt,
        ...(task.endedAt !== undefined ? { endedAt: task.endedAt } : {}),
      })
    }
    return parts
  }

  const partsOfTask = (botId, taskId) => (typeof rt.partsOfTask === 'function' ? rt.partsOfTask(botId, taskId) : fallbackPartsOfTask(botId, taskId))

  const resolveParts = (botId, askingId, { roomId, taskId } = {}) => {
    if (taskId !== undefined) return partsOfTask(botId, taskId)
    if (roomId !== undefined) return rt.partsOf(botId, roomId)
    return askingId === undefined ? rt.partsOf(botId) : rt.partsOfThread(botId, askingId)
  }

  // Every authorized part, caught up. Asked from the current part, the turn that asks
  // is left out (`hidden`): it is in context, and its own question would match.
  // Parts that fail to index are recorded in `failedParts` so callers can surface a warning.
  async function indexedParts(botId, askingId, { roomId, taskId, includeTools = false, partNumber } = {}) {
    const index = await openIndex()
    if (index === null || disposed || index !== chatIndex) return { index: null, failedParts: [] }
    const parts = resolveParts(botId, askingId, { roomId, taskId })
    const group = isGroupScope(botId, roomId, taskId)
    const targetParts = Number.isInteger(partNumber)
      ? parts.filter(part => part.number === partNumber)
      : parts
    const failedParts = []
    for (const part of targetParts) {
      if (disposed || index !== chatIndex) return { index: null, failedParts: [] }
      let failed = false
      await catchUp(index, part, { group }).catch((error) => {
        failed = true
        rt.warn('ds-bot: indexing %s failed: %s', part.sessionId, error)
      })
      // `tool_marks.through <= marks.through` holds for current indexes, so if `catchUp` failed
      // to scan this part's event range, `catchUpToolOutputs` would scan a superset and fail identically.
      if (includeTools && !failed && !disposed && index === chatIndex) {
        await catchUpToolOutputs(index, part).catch((error) => {
          failed = true
          rt.warn('ds-bot: indexing tool outputs for %s failed: %s', part.sessionId, error)
        })
      }
      if (failed) failedParts.push(part.number)
    }
    if (disposed || index !== chatIndex) return { index: null, failedParts: [] }
    const turn = askingId !== undefined && askingId === parts.at(-1)?.sessionId ? index.mark.get(askingId)?.turn : undefined
    return { index, parts, hidden: turn === undefined || turn < 0 ? undefined : { session: askingId, from: turn }, failedParts }
  }

  const maxVisibleSeqOf = (part, hidden) => {
    let cap = Number.MAX_SAFE_INTEGER
    if (hidden?.session === part.sessionId) cap = Math.min(cap, hidden.from - 1)
    if (Number.isInteger(part.throughSeq)) cap = Math.min(cap, part.throughSeq)
    return cap
  }

  const notePreviewOf = (part) => {
    const raw = rt.noteText?.(part)
    if (typeof raw !== 'string' || raw.trim() === '') return undefined
    for (const line of raw.split('\n')) {
      const trimmed = line.replace(/^[-*#>\s]+/, '').trim()
      if (trimmed === '' || trimmed.startsWith('(') || /^goals$|^progress$|^decisions$|^constraints/i.test(trimmed)) continue
      return trimmed.length <= 120 ? trimmed : `${trimmed.slice(0, 120)}…`
    }
    return undefined
  }

  // Structured archive overview: every part with message/tool/error counts and handoff note
  // status, plus the Bot's own background tasks and joined groups when inspecting own chat.
  async function overviewOwnChat(botId, { askingId, roomId, taskId } = {}) {
    const { index, parts: indexed, hidden, failedParts } = await indexedParts(botId, askingId, { roomId, taskId, includeTools: true })
    const parts = indexed ?? resolveParts(botId, askingId, { roomId, taskId })
    const failedSet = new Set(failedParts)
    const partSummaries = parts.map((part) => {
      const msgCap = maxVisibleSeqOf(part, hidden)
      const toolCap = Number.isInteger(part.throughSeq) ? part.throughSeq : Number.MAX_SAFE_INTEGER
      let messages = null
      let tools = null
      let errors = null
      if (index !== null && !disposed && index === chatIndex) {
        messages = msgCap < 0 ? 0 : (index.countMessages.get(part.sessionId, msgCap)?.n ?? 0)
        if (toolCap < 0) {
          tools = 0
          errors = 0
        } else {
          const counts = index.countTools.get(part.sessionId, toolCap)
          tools = counts?.total ?? 0
          errors = counts?.errors ?? 0
        }
      }
      const notePreview = part.endedAt !== undefined ? notePreviewOf(part) : undefined
      return {
        number: part.number,
        sessionId: part.sessionId,
        startedAt: part.startedAt,
        endedAt: part.endedAt,
        messages,
        tools,
        errors,
        hasNote: notePreview !== undefined,
        notePreview,
        unreadable: failedSet.has(part.number),
      }
    })
    let tasks = []
    let groups = []
    if (roomId === undefined && taskId === undefined) {
      const bot = rt.botOf?.(botId)
      if (bot !== undefined) {
        tasks = (bot.tasks ?? [])
          .filter(task => task && typeof task.id === 'string' && (task.roomId === undefined || rt.roomOf?.(task.roomId)?.members?.includes(botId)))
          .map(task => ({
            id: task.id,
            title: task.title || task.brief?.slice(0, 80) || task.id,
            status: task.status ?? 'unknown',
            startedAt: task.startedAt,
            endedAt: task.endedAt,
            roomId: task.roomId,
            parts: partsOfTask(botId, task.id).length,
          }))
      }
      groups = Object.values(rt.state?.rooms ?? {})
        .filter(room => room && Array.isArray(room.members) && room.members.includes(botId))
        .map(room => ({
          id: room.id,
          name: room.name,
          parts: rt.partsOf(botId, room.id).length,
        }))
    }
    return { parts: partSummaries, tasks, groups, failedParts }
  }

  // Sequential pagination through a single part (or task/group part), oldest first.
  async function browseOwnChat(botId, { askingId, roomId, taskId, partNumber, beforeSeq, afterSeq, limit = BROWSE_DEFAULT_LIMIT, includeTools = false } = {}) {
    const cappedLimit = clampLimit(limit, BROWSE_DEFAULT_LIMIT)
    const parts = resolveParts(botId, askingId, { roomId, taskId })
    if (parts.length === 0) return { part: undefined, totalParts: 0, lines: [], hasEarlier: false, hasLater: false, failedParts: [] }
    const targetNumber = Number.isInteger(partNumber) ? partNumber : parts.length
    const part = parts[targetNumber - 1]
    if (part === undefined) {
      return { error: `${taskId !== undefined ? `Background task "${taskId}"` : roomId !== undefined ? 'Your history in that group' : 'Your own chat'} has no part ${targetNumber}.`, failedParts: [] }
    }
    const { index, hidden, failedParts } = await indexedParts(botId, askingId, { roomId, taskId, includeTools, partNumber: targetNumber })
    const maxSeq = maxVisibleSeqOf(part, hidden)
    if (maxSeq < 0) return { part, totalParts: parts.length, lines: [], hasEarlier: false, hasLater: false, failedParts }

    const effectiveMaxSeq = Number.isInteger(beforeSeq) ? Math.min(maxSeq, beforeSeq - 1) : maxSeq
    if (index === null || disposed || index !== chatIndex) {
      const scanned = await scanBrowsePart(part, parts, {
        group: isGroupScope(botId, roomId, taskId),
        maxSeq,
        beforeSeq,
        afterSeq,
        limit: cappedLimit,
        includeTools,
      })
      const mergedFailed = scanned.failed && !failedParts.includes(part.number) ? [...failedParts, part.number] : failedParts
      return { ...scanned, totalParts: parts.length, failedParts: mergedFailed }
    }

    const entries = []
    if (Number.isInteger(afterSeq)) {
      if (effectiveMaxSeq > afterSeq) {
        const fetchedMsgs = effectiveMaxSeq === Number.MAX_SAFE_INTEGER
          ? index.after.all(part.sessionId, afterSeq, cappedLimit + 1)
          : index.afterBounded.all(part.sessionId, afterSeq, effectiveMaxSeq, cappedLimit + 1)
        for (const row of fetchedMsgs) entries.push({ seq: row.seq, kind: 'message', row })
        if (includeTools) {
          const fetchedTools = effectiveMaxSeq === Number.MAX_SAFE_INTEGER
            ? index.toolsAfter.all(part.sessionId, afterSeq, cappedLimit + 1)
            : index.toolsAfterBounded.all(part.sessionId, afterSeq, effectiveMaxSeq, cappedLimit + 1)
          for (const toolRow of fetchedTools) entries.push({ seq: toolRow.seq, kind: 'tool', row: toolRow })
        }
        entries.sort((a, b) => a.seq - b.seq)
      }
    } else {
      const ceiling = effectiveMaxSeq === Number.MAX_SAFE_INTEGER ? Number.MAX_SAFE_INTEGER : effectiveMaxSeq + 1
      if (ceiling > 0) {
        const fetchedMsgs = index.before.all(part.sessionId, ceiling, cappedLimit + 1)
        for (const row of fetchedMsgs) entries.push({ seq: row.seq, kind: 'message', row })
        if (includeTools) {
          const fetchedTools = index.toolsBefore.all(part.sessionId, ceiling, cappedLimit + 1)
          for (const toolRow of fetchedTools) entries.push({ seq: toolRow.seq, kind: 'tool', row: toolRow })
        }
        entries.sort((a, b) => a.seq - b.seq)
      }
    }

    await backfillImVia(index, entries.filter(item => item.kind === 'message').map(item => item.row))
    if (disposed || index !== chatIndex) {
      return {
        part,
        totalParts: parts.length,
        lines: [],
        firstSeq: undefined,
        lastSeq: undefined,
        hasEarlier: false,
        hasLater: false,
        failedParts,
      }
    }
    const page = Number.isInteger(afterSeq) ? entries.slice(0, cappedLimit) : entries.slice(-cappedLimit)
    const firstSeq = page[0]?.seq
    const lastSeq = page.at(-1)?.seq
    const anyBefore = (seq) => seq > 0 && (
      index.before.all(part.sessionId, seq, 1).length > 0
      || (includeTools && index.toolsBefore.all(part.sessionId, seq, 1).length > 0)
    )
    const anyAfter = (seq) => seq < maxSeq && (
      (maxSeq === Number.MAX_SAFE_INTEGER
        ? index.after.all(part.sessionId, seq, 1).length > 0
        : index.afterBounded.all(part.sessionId, seq, maxSeq, 1).length > 0)
      || (includeTools && (maxSeq === Number.MAX_SAFE_INTEGER
        ? index.toolsAfter.all(part.sessionId, seq, 1).length > 0
        : index.toolsAfterBounded.all(part.sessionId, seq, maxSeq, 1).length > 0))
    )
    const hasEarlier = firstSeq !== undefined
      ? anyBefore(firstSeq)
      : Number.isInteger(afterSeq)
        ? anyBefore(Math.min(afterSeq + 1, maxSeq + 1))
        : false
    const hasLater = lastSeq !== undefined
      ? anyAfter(lastSeq)
      : Number.isInteger(beforeSeq)
        ? anyAfter(beforeSeq - 1)
        : false
    return {
      part,
      totalParts: parts.length,
      lines: page.map(item => item.kind === 'message' ? rowLine(parts, item.row) : toolLine(parts, item.row, [], { inline: true })),
      firstSeq,
      lastSeq,
      hasEarlier,
      hasLater,
      failedParts,
    }
  }

  async function scanBrowsePart(part, parts, { group, maxSeq, beforeSeq, afterSeq, limit, includeTools }) {
    const signal = AbortSignal.timeout(HISTORY_TIMEOUT_MS)
    const allEntries = []
    let failed = false
    const knownThroughSeq = maxSeq === Number.MAX_SAFE_INTEGER ? part.throughSeq : maxSeq
    let scanThroughSeq = knownThroughSeq
    let realCursor
    // Never pass an unverified user-supplied `beforeSeq` directly as DSH `throughSeq`
    // (DSH rejects `throughSeq > observation.cursor` with gateway/bad-request). Pin the
    // real tail cursor first, then clamp `beforeSeq` to `<= realCursor`.
    if (Number.isInteger(beforeSeq)) {
      if (beforeSeq <= 0) {
        let hasLater = false
        try {
          const probe = await ctx.sessionController.page({
            address: { kind: 'session', sessionId: part.sessionId },
            ...(knownThroughSeq === undefined ? {} : { throughSeq: knownThroughSeq }),
            maxMessages: 1,
          }, signal)
          hasLater = probe.records.length > 0 || probe.hasMore === true
        } catch (error) {
          if (error?.code !== 'session/not-found' && error?.code !== 'SESSION_QUERY_SESSION_NOT_FOUND') {
            failed = true
            rt.warn('ds-bot: probing %s without index failed: %s', part.sessionId, error)
          }
        }
        return { part, lines: [], firstSeq: undefined, lastSeq: undefined, hasEarlier: false, hasLater, capped: false, failed }
      }
      try {
        const probe = await ctx.sessionController.page({
          address: { kind: 'session', sessionId: part.sessionId },
          ...(knownThroughSeq === undefined ? {} : { throughSeq: knownThroughSeq }),
          maxMessages: 1,
        }, signal)
        const probed = Number.isInteger(probe.cursor) ? probe.cursor : probe.records.at(-1)?.event?.seq
        if (Number.isInteger(probed)) {
          realCursor = knownThroughSeq === undefined ? probed : Math.min(knownThroughSeq, probed)
          scanThroughSeq = Math.min(realCursor, beforeSeq)
        }
      } catch (error) {
        if (error?.code === 'session/not-found' || error?.code === 'SESSION_QUERY_SESSION_NOT_FOUND') {
          return { part, lines: [], firstSeq: undefined, lastSeq: undefined, hasEarlier: false, hasLater: false, capped: false, failed: false }
        }
        failed = true
        rt.warn('ds-bot: probing %s without index failed: %s', part.sessionId, error)
      }
    }
    const msgRead = {}
    const toolRead = {}
    if (!failed) {
      try {
        for await (const line of rt.partLines(part.sessionId, signal, { group, pages: HISTORY_SCAN_PAGES, read: msgRead, throughSeq: scanThroughSeq })) {
          allEntries.push({ seq: line.seq, line: `[${parts.length > 1 ? `part ${part.number} ` : ''}#${line.seq} · ${rt.clock(line.time)}] ${excerpt(line.text, '', OWN_CHAT_LINE_MAX)}` })
        }
      } catch (error) {
        failed = true
        rt.warn('ds-bot: browsing %s without index failed: %s', part.sessionId, error)
      }
    }
    if (includeTools && !failed) {
      const events = []
      try {
        for await (const event of eventsBackwards(part.sessionId, signal, HISTORY_SCAN_PAGES, toolRead, scanThroughSeq)) {
          events.push(event)
        }
        events.reverse()
        const callMeta = new Map()
        for (const event of events) {
          const started = decodeToolStart(event, part.sessionId)
          if (started !== undefined) {
            callMeta.set(started.callId, { name: started.name, args: started.args })
            continue
          }
          const ended = decodeToolEnd(event, part.sessionId)
          if (ended !== undefined) {
            const meta = callMeta.get(ended.callId)
            const name = String(meta?.name ?? ended.fallbackName ?? 'tool')
            if (name === ARCHIVE_LOOKUP_TOOL) continue
            allEntries.push({
              seq: event.seq,
              line: toolLine(parts, {
                call_id: ended.callId,
                session: part.sessionId,
                seq: event.seq,
                time: event.time ?? 0,
                name,
                args: String(meta?.args || ended.fallbackArgs || ''),
                ok: ended.ok,
              }, [], { inline: true }),
            })
          }
        }
      } catch (error) {
        failed = true
        rt.warn('ds-bot: scanning tool activity for %s failed: %s', part.sessionId, error)
      }
    }
    allEntries.sort((a, b) => a.seq - b.seq)
    const inRange = allEntries.filter(item =>
      (!Number.isInteger(beforeSeq) || item.seq < beforeSeq)
      && (!Number.isInteger(afterSeq) || item.seq > afterSeq))
    const page = Number.isInteger(afterSeq) ? inRange.slice(0, limit) : inRange.slice(-limit)
    const firstSeq = page[0]?.seq
    const lastSeq = page.at(-1)?.seq
    const capped = (msgRead.capped === true && msgRead.complete !== true)
      || (includeTools && toolRead.capped === true && toolRead.complete !== true)
    const hasEarlier = capped || (firstSeq !== undefined
      ? allEntries.some(item => item.seq < firstSeq)
      : allEntries.some(item => Number.isInteger(afterSeq) && item.seq <= afterSeq))
    const clippedBelowTail = Number.isInteger(beforeSeq) && realCursor !== undefined && beforeSeq < realCursor
    const hasLater = lastSeq !== undefined
      ? (allEntries.some(item => item.seq > lastSeq && item.seq <= maxSeq) || clippedBelowTail)
      : (allEntries.some(item => Number.isInteger(beforeSeq) && item.seq >= beforeSeq && item.seq <= maxSeq) || clippedBelowTail)
    return {
      part,
      lines: page.map(item => item.line),
      firstSeq,
      lastSeq,
      hasEarlier,
      hasLater,
      capped,
      failed,
    }
  }

  // Messages with all the words, best first; with none of them having all, those with
  // the most of them. Shown oldest first.
  async function searchOwnChat(botId, query, { askingId, limit = OWN_CHAT_SEARCH, roomId, taskId, partNumber } = {}) {
    const cappedLimit = clampLimit(limit, OWN_CHAT_SEARCH)
    const rawTerms = cleanTerms([...new Set(String(query ?? '').split(/\s+/).filter(Boolean))]).slice(0, SEARCH_TERMS_MAX)
    const terms = [...new Set(rawTerms.map(t => t.toLowerCase()))]
    if (terms.length === 0) return { lines: [], every: true, failedParts: [] }
    const { index, parts, hidden, failedParts } = await indexedParts(botId, askingId, { roomId, taskId, partNumber })
    if (index === null || disposed || index !== chatIndex) {
      const scanned = await scanOwnChat(botId, query, cappedLimit, askingId, { roomId, taskId, partNumber })
      return { lines: scanned.lines, every: true, failedParts: [...new Set([...failedParts, ...scanned.failedParts])] }
    }
    if (parts.length === 0) return { lines: [], every: true, failedParts }
    const scopedParts = Number.isInteger(partNumber) ? parts.filter(part => part.number === partNumber) : parts
    if (scopedParts.length === 0) return { lines: [], every: true, error: `No part ${partNumber}.`, failedParts }
    const sessions = scopedParts.map(part => part.sessionId)
    await backfillSessionsImVia(index, sessions)
    if (disposed || index !== chatIndex) {
      const scanned = await scanOwnChat(botId, query, cappedLimit, askingId, { roomId, taskId, partNumber })
      return { lines: scanned.lines, every: true, failedParts: [...new Set([...failedParts, ...scanned.failedParts])] }
    }
    const bounds = scopedParts
      .filter(part => Number.isInteger(part.throughSeq))
      .map(part => ({ session: part.sessionId, throughSeq: part.throughSeq }))
    const run = (wanted, max) => {
      const { sql, args } = termQuery(wanted, sessions, max, hidden, bounds)
      return index.db.prepare(sql).all(...args)
    }
    const byTime = (a, b) => (a.time - b.time) || (sessions.indexOf(a.session) - sessions.indexOf(b.session)) || (a.seq - b.seq)
    const anyOf = (wanted) => {
      const found = new Map()
      for (const term of wanted) {
        const matched = run([term], ANY_TERM_HITS)
        if (matched.length === 0) continue
        // IDF-like rarity weight: rare FTS5 trigrams / unique terms outweigh generic
        // 2-gram LIKE hits that saturate ANY_TERM_HITS on recent filler messages.
        const lenBonus = [...term].length >= 3 ? 1.5 : 1.0
        const rarity = lenBonus / Math.log2(matched.length + 1.5)
        for (const row of matched) {
          const key = `${row.session}#${row.seq}`
          const hit = found.get(key) ?? { row, count: 0, score: 0 }
          hit.count += 1
          hit.score += rarity
          found.set(key, hit)
        }
      }
      return [...found.values()]
        .sort((a, b) => (b.score - a.score) || (b.count - a.count) || (b.row.time - a.row.time))
        .slice(0, cappedLimit)
        .map(hit => hit.row)
    }
    let rows = run(terms, cappedLimit)
    let every = true
    let highlightTerms = terms
    if (rows.length === 0 && terms.length > 1) {
      every = false
      rows = anyOf(terms)
    }
    if (rows.length === 0) {
      const subTerms = []
      const seen = new Set()
      for (const term of rawTerms) {
        for (const piece of fallbackSubTerms(term)) {
          if (seen.has(piece) || subTerms.length >= SUB_TERMS_MAX) continue
          seen.add(piece)
          subTerms.push(piece)
        }
      }
      if (subTerms.length > 0 && subTerms.some(piece => !terms.includes(piece))) {
        every = false
        highlightTerms = subTerms
        rows = anyOf(subTerms)
      }
    }
    await backfillImVia(index, rows)
    return { lines: rows.sort(byTime).map(row => rowLine(parts, row, highlightTerms)), every, failedParts }
  }

  // Searches or filters historical tool calls and outputs across authorized parts,
  // supporting full-text query, tool name filter, file path history, and error-only filter.
  async function searchToolsOwnChat(botId, { query = '', tool = '', file = '', onlyErrors = false, partNumber, askingId, limit = OWN_CHAT_SEARCH, roomId, taskId } = {}) {
    const cappedLimit = clampLimit(limit, OWN_CHAT_SEARCH)
    const rawTerms = cleanTerms([...new Set(String(query ?? '').split(/\s+/).filter(Boolean))]).slice(0, SEARCH_TERMS_MAX)
    const terms = [...new Set(rawTerms.map(t => t.toLowerCase()))]
    const { index, parts, failedParts } = await indexedParts(botId, askingId, { roomId, taskId, includeTools: true, partNumber })
    if (index === null || disposed || index !== chatIndex) {
      const scanned = await scanToolCalls(botId, { query, tool, file, onlyErrors, partNumber, askingId, limit: cappedLimit, roomId, taskId })
      return { lines: scanned.lines, every: scanned.every, failedParts: [...new Set([...failedParts, ...scanned.failedParts])] }
    }
    if (parts.length === 0) return { lines: [], every: true, failedParts }
    const scopedParts = Number.isInteger(partNumber) ? parts.filter(part => part.number === partNumber) : parts
    if (scopedParts.length === 0) return { lines: [], every: true, error: `No part ${partNumber}.`, failedParts }
    const sessions = scopedParts.map(part => part.sessionId)
    const bounds = scopedParts
      .filter(part => Number.isInteger(part.throughSeq))
      .map(part => ({ session: part.sessionId, throughSeq: part.throughSeq }))
    const filterOpts = { bounds, tool, file, onlyErrors }
    const run = (wanted, max) => {
      const { sql, args } = toolTermQuery(wanted, sessions, { ...filterOpts, limit: max })
      return index.db.prepare(sql).all(...args)
    }
    const byTime = (a, b) => (a.time - b.time) || (sessions.indexOf(a.session) - sessions.indexOf(b.session)) || (a.seq - b.seq)
    const anyOf = (wanted) => {
      const found = new Map()
      for (const term of wanted) {
        const matched = run([term], ANY_TERM_HITS)
        if (matched.length === 0) continue
        const lenBonus = [...term].length >= 3 ? 1.5 : 1.0
        const rarity = lenBonus / Math.log2(matched.length + 1.5)
        for (const row of matched) {
          const key = `${row.session}#${row.seq}`
          const hit = found.get(key) ?? { row, count: 0, score: 0 }
          hit.count += 1
          hit.score += rarity
          found.set(key, hit)
        }
      }
      return [...found.values()]
        .sort((a, b) => (b.score - a.score) || (b.count - a.count) || (b.row.time - a.row.time))
        .slice(0, cappedLimit)
        .map(hit => hit.row)
    }
    let rows = run(terms, cappedLimit)
    let every = true
    let highlightTerms = terms
    if (rows.length === 0 && terms.length > 1) {
      every = false
      rows = anyOf(terms)
    }
    if (rows.length === 0 && terms.length > 0) {
      const subTerms = []
      const seen = new Set()
      for (const term of rawTerms) {
        for (const piece of fallbackSubTerms(term)) {
          if (seen.has(piece) || subTerms.length >= SUB_TERMS_MAX) continue
          seen.add(piece)
          subTerms.push(piece)
        }
      }
      if (subTerms.length > 0 && subTerms.some(piece => !terms.includes(piece))) {
        every = false
        highlightTerms = subTerms
        rows = anyOf(subTerms)
      }
    }
    const highlight = [...highlightTerms, ...(file ? [file.replace(/\\/g, '/').toLowerCase()] : [])]
    return { lines: rows.sort(byTime).map(row => toolLine(parts, row, highlight)), every, failedParts }
  }

  async function scanToolCalls(botId, { query = '', tool = '', file = '', onlyErrors = false, partNumber, askingId, limit = OWN_CHAT_SEARCH, roomId, taskId } = {}) {
    const parts = resolveParts(botId, askingId, { roomId, taskId })
    const scoped = Number.isInteger(partNumber) ? parts.filter(part => part.number === partNumber) : parts
    const rawTerms = cleanTerms([...new Set(String(query ?? '').split(/\s+/).filter(Boolean))]).slice(0, SEARCH_TERMS_MAX)
    const terms = [...new Set(rawTerms.map(t => t.toLowerCase()))]
    const toolNeedle = String(tool ?? '').replaceAll('\0', '').trim().toLowerCase()
    const fileNeedle = String(file ?? '').replaceAll('\0', '').trim().replace(/\\/g, '/').toLowerCase()
    const allowArchiveTool = toolNeedle === ARCHIVE_LOOKUP_TOOL
    const signal = AbortSignal.timeout(HISTORY_TIMEOUT_MS)
    const candidates = []
    const failedParts = []
    const sessions = scoped.map(part => part.sessionId)
    for (const part of [...scoped].reverse()) {
      const events = []
      try {
        for await (const event of eventsBackwards(part.sessionId, signal, HISTORY_SCAN_PAGES, undefined, part.throughSeq)) {
          events.push(event)
        }
      } catch (error) {
        rt.warn('ds-bot: scanning tool calls for %s failed: %s', part.sessionId, error)
        failedParts.push(part.number)
        continue
      }
      events.reverse()
      const callMeta = new Map()
      for (const event of events) {
        const started = decodeToolStart(event, part.sessionId)
        if (started !== undefined) {
          callMeta.set(started.callId, { name: started.name, args: started.args, files: started.files })
          continue
        }
        const ended = decodeToolEnd(event, part.sessionId)
        if (ended !== undefined) {
          const meta = callMeta.get(ended.callId)
          const name = String(meta?.name ?? ended.fallbackName ?? 'tool')
          if (!allowArchiveTool && name === ARCHIVE_LOOKUP_TOOL) continue
          const args = String(meta?.args || ended.fallbackArgs || '')
          const files = name === ARCHIVE_LOOKUP_TOOL ? '' : String(meta?.files || ended.fallbackFiles || '')
          if (onlyErrors && ended.ok !== 0) continue
          if (toolNeedle !== '' && !name.toLowerCase().includes(toolNeedle)) continue
          if (fileNeedle !== '' && !files.replace(/\\/g, '/').toLowerCase().includes(fileNeedle) && !args.replace(/\\/g, '/').toLowerCase().includes(fileNeedle)) continue
          const text = ended.body
          const haystack = `${name}\n${args}\n${files}\n${text}`.toLowerCase()
          candidates.push({ call_id: ended.callId, session: part.sessionId, seq: event.seq, time: event.time ?? 0, name, ok: ended.ok, args, files, text, haystack })
        }
      }
    }
    const byTime = (a, b) => (a.time - b.time) || (sessions.indexOf(a.session) - sessions.indexOf(b.session)) || (a.seq - b.seq)
    const byNewest = (a, b) => (b.time - a.time) || (sessions.indexOf(b.session) - sessions.indexOf(a.session)) || (b.seq - a.seq)
    const rankPartial = (wanted) => {
      const scored = []
      for (const row of candidates) {
        let count = 0
        for (const term of wanted) {
          if (row.haystack.includes(term)) count += 1
        }
        if (count > 0) scored.push({ row, count })
      }
      return scored.sort((a, b) => (b.count - a.count) || byNewest(a.row, b.row)).slice(0, limit).map(hit => hit.row)
    }
    let rows
    let every = true
    let highlightTerms = terms
    if (terms.length === 0) {
      rows = [...candidates].sort(byNewest).slice(0, limit)
    } else {
      rows = candidates.filter(row => terms.every(term => row.haystack.includes(term))).sort(byNewest).slice(0, limit)
      if (rows.length === 0 && terms.length > 1) {
        every = false
        rows = rankPartial(terms)
      }
      if (rows.length === 0) {
        const subTerms = []
        const seen = new Set()
        for (const term of rawTerms) {
          for (const piece of fallbackSubTerms(term)) {
            if (seen.has(piece) || subTerms.length >= SUB_TERMS_MAX) continue
            seen.add(piece)
            subTerms.push(piece)
          }
        }
        if (subTerms.length > 0 && subTerms.some(piece => !terms.includes(piece))) {
          every = false
          highlightTerms = subTerms
          rows = rankPartial(subTerms)
        }
      }
    }
    const highlight = [...highlightTerms, ...(fileNeedle ? [fileNeedle] : [])]
    return { lines: rows.sort(byTime).map(row => toolLine(parts, row, highlight)), every, failedParts }
  }

  // The latest messages across all parts, oldest first.
  async function latestOwnChat(botId, { askingId, limit = OWN_CHAT_READ, roomId, taskId, failedParts: outFailed } = {}) {
    const { index, parts, hidden, failedParts } = await indexedParts(botId, askingId, { roomId, taskId })
    if (index === null || disposed || index !== chatIndex) {
      const scanned = await scanOwnChat(botId, '', limit, askingId, { roomId, taskId })
      if (Array.isArray(outFailed)) {
        for (const n of new Set([...failedParts, ...scanned.failedParts])) {
          if (!outFailed.includes(n)) outFailed.push(n)
        }
      }
      return scanned.lines
    }
    if (Array.isArray(outFailed)) {
      for (const n of failedParts) {
        if (!outFailed.includes(n)) outFailed.push(n)
      }
    }
    const rows = []
    for (const part of [...parts].reverse()) {
      let below = hidden?.session === part.sessionId ? hidden.from : Number.MAX_SAFE_INTEGER
      if (Number.isInteger(part.throughSeq)) below = Math.min(below, part.throughSeq + 1)
      if (below <= 0) continue
      rows.push(...index.before.all(part.sessionId, below, limit - rows.length))
      if (rows.length >= limit) break
    }
    await backfillImVia(index, rows)
    return rows.reverse().map(row => rowLine(parts, row))
  }

  // The messages around an anchor, in its part. Supports character `offset` pagination
  // so arbitrarily long messages can be read in full past ANCHOR_LINE_MAX.
  async function aroundOwnChat(botId, anchor, askingId, { roomId, taskId, offset = 0 } = {}) {
    const found = /(?:part\s*)?(\d+)?\s*#\s*(\d+)/i.exec(anchor)
    const partsPreview = resolveParts(botId, askingId, { roomId, taskId })
    const targetNumber = found !== null
      ? (found[1] === undefined ? partsPreview.length : Number(found[1]))
      : undefined
    const { index, parts, failedParts } = await indexedParts(botId, askingId, { roomId, taskId, partNumber: targetNumber })
    if (index === null || disposed || index !== chatIndex) return { error: 'Anchors need the chat index, which is unavailable here. Search with words instead.', failedParts }
    if (found === null) return { error: `"${anchor}" is not an anchor. Anchors look like "part 2 #1234", or "#1234" in the current part.`, failedParts }
    const number = found[1] === undefined ? parts.length : Number(found[1])
    const part = parts[number - 1]
    if (part === undefined) {
      return { error: `${taskId !== undefined ? `Background task "${taskId}"` : roomId !== undefined ? 'Your history in that group' : 'Your own chat'} has no part ${number}.`, failedParts }
    }
    const seq = Number(found[2])
    const maxSeq = Number.isInteger(part.throughSeq) ? part.throughSeq : undefined
    if (maxSeq !== undefined && maxSeq < 0) return { part, exact: false, lines: [], failedParts }
    const start = Number.isInteger(offset) && offset > 0 ? offset : 0
    const hintSuffix = scopeHintSuffix({ roomId, taskId })
    const exactAnchor = `${parts.length > 1 ? `part ${part.number} ` : ''}#${seq}`

    // Paginated continuation of a single long anchored message.
    if (start > 0) {
      if (maxSeq !== undefined && seq > maxSeq) return { part, exact: false, lines: [], failedParts }
      const row = index.exact.get(part.sessionId, seq)
      if (row === undefined) return { part, exact: false, lines: [], failedParts }
      await backfillImVia(index, [row])
      const full = formatMessageBody(row)
      const header = `[${anchorOf(parts, row)} · ${rt.clock(row.time)}]`
      if (start >= full.length) {
        return {
          part,
          exact: true,
          continued: true,
          lines: [`${header} (offset ${start} is past the end of this message; ${full.length} characters in all)`],
          failedParts,
        }
      }
      const slice = full.slice(start, start + ANCHOR_LINE_MAX)
      const end = start + slice.length
      const footer = end < full.length
        ? `\n… (showing characters ${start}–${end} of ${full.length}; pass around: ${JSON.stringify(exactAnchor)}, offset: ${end}${hintSuffix} to read more)`
        : `\n… (showing characters ${start}–${end} of ${full.length})`
      return { part, exact: true, continued: true, lines: [`${header} ${slice}${footer}`], failedParts }
    }

    const beforeLimit = maxSeq === undefined ? seq : Math.min(seq, maxSeq + 1)
    const beforeRows = beforeLimit <= 0 ? [] : index.before.all(part.sessionId, beforeLimit, AROUND_LINES).reverse()
    const fromRows = maxSeq === undefined
      ? index.from.all(part.sessionId, seq, AROUND_LINES + 1)
      : seq > maxSeq
        ? []
        : index.between.all(part.sessionId, seq, maxSeq, AROUND_LINES + 1)
    const rows = [...beforeRows, ...fromRows]
    await backfillImVia(index, rows)
    const formatRow = (row) => {
      if (row.seq !== seq) return rowLine(parts, row, [], OWN_CHAT_LINE_MAX)
      const full = formatMessageBody(row)
      if (full.length <= ANCHOR_LINE_MAX) return `[${anchorOf(parts, row)} · ${rt.clock(row.time)}] ${full}`
      const slice = full.slice(0, ANCHOR_LINE_MAX)
      return `[${anchorOf(parts, row)} · ${rt.clock(row.time)}] ${slice}\n… (showing characters 0–${ANCHOR_LINE_MAX} of ${full.length}; pass around: ${JSON.stringify(exactAnchor)}, offset: ${ANCHOR_LINE_MAX}${hintSuffix} to read more)`
    }
    return { part, exact: rows.some(row => row.seq === seq), lines: rows.map(formatRow), failedParts }
  }

  // Recalls the full saved output of an earlier tool call by callId across the
  // Bot's authorized parts (own chat thread, background task, or a specified group's parts),
  // falling back to log scanning when SQLite is unavailable or indexing failed.
  // Supports optional character `offset` pagination and an optional `around` anchor
  // (`part N #seq` or `#seq`) to pin multi-page reads to the exact event even if a
  // later turn reuses the same short call_id.
  async function recallToolOutput(botId, callId, { askingId, roomId, taskId, around = '', offset = 0, maxChars = TOOL_OUTPUT_RECALL_MAX } = {}) {
    const id = String(callId ?? '').trim()
    if (id === '') return { found: false }
    const start = Number.isInteger(offset) && offset > 0 ? offset : 0
    const hintSuffix = scopeHintSuffix({ roomId, taskId })
    const formatHit = (parts, row) => {
      const part = parts.find(item => item.sessionId === row.session)
      const partNumber = part?.number ?? 1
      const anchor = `part ${partNumber} #${row.seq}`
      const redact = redactForSession(row.session)
      const raw = redact(String(row.text ?? ''))
      const args = vaultTool(row.name) ? '' : redact(row.args ?? '')
      if (start >= raw.length && raw.length > 0) {
        return {
          found: true,
          callId: row.call_id,
          session: row.session,
          partNumber,
          seq: row.seq,
          time: row.time,
          name: row.name,
          args,
          ok: row.ok === 1 || row.ok === true,
          text: `(offset ${start} is past the end of the tool output; ${raw.length} characters in all)`,
          totalChars: raw.length,
          offset: start,
          truncated: false,
        }
      }
      const slice = raw.slice(start, start + maxChars)
      const end = start + slice.length
      const hasMore = end < raw.length
      const text = hasMore
        ? `${slice}\n… (showing characters ${start}–${end} of ${raw.length}; pass call_id: ${JSON.stringify(row.call_id)}, around: ${JSON.stringify(anchor)}, offset: ${end}${hintSuffix} to read more)`
        : start > 0
          ? `${slice}\n… (showing characters ${start}–${end} of ${raw.length})`
          : slice
      return {
        found: true,
        callId: row.call_id,
        session: row.session,
        partNumber,
        seq: row.seq,
        time: row.time,
        name: row.name,
        args,
        ok: row.ok === 1 || row.ok === true,
        text,
        totalChars: raw.length,
        offset: start,
        truncated: hasMore,
      }
    }
    const previewParts = resolveParts(botId, askingId, { roomId, taskId })
    if (previewParts.length === 0) return { found: false, failedParts: [] }
    let pinnedNumber
    let pinnedSeq
    const anchorText = String(around ?? '').trim()
    if (anchorText !== '') {
      const match = /(?:part\s*)?(\d+)?\s*#\s*(\d+)/i.exec(anchorText)
      if (match === null) return { found: false, failedParts: [] }
      pinnedNumber = match[1] === undefined ? previewParts.length : Number(match[1])
      pinnedSeq = Number(match[2])
      const previewPinned = previewParts[pinnedNumber - 1]
      if (previewPinned === undefined) return { found: false, failedParts: [] }
      if (Number.isInteger(previewPinned.throughSeq) && pinnedSeq > previewPinned.throughSeq) return { found: false, failedParts: [] }
    }
    const { index, parts: indexed, failedParts } = await indexedParts(botId, askingId, {
      roomId,
      taskId,
      includeTools: true,
      ...(pinnedNumber !== undefined ? { partNumber: pinnedNumber } : {}),
    })
    const parts = indexed ?? previewParts
    const pinnedPart = pinnedNumber !== undefined ? parts[pinnedNumber - 1] : undefined
    if (index !== null && !disposed && index === chatIndex) {
      let row
      if (pinnedPart !== undefined) {
        row = index.db.prepare(
          'SELECT call_id, session, seq, time, name, ok, args, text FROM tool_outputs WHERE call_id = ? AND session = ? AND seq = ? LIMIT 1'
        ).get(id, pinnedPart.sessionId, pinnedSeq)
      } else {
        const sessions = parts.map(part => part.sessionId)
        const where = ['call_id = ?', sessions.length === 1 ? 'session = ?' : 'session IN (SELECT value FROM json_each(?))']
        const args = [id, sessions.length === 1 ? sessions[0] : JSON.stringify(sessions)]
        for (const part of parts) {
          if (Number.isInteger(part.throughSeq)) {
            where.push('NOT (session = ? AND seq > ?)')
            args.push(part.sessionId, part.throughSeq)
          }
        }
        row = index.db.prepare(
          `SELECT call_id, session, seq, time, name, ok, args, text FROM tool_outputs WHERE ${where.join(' AND ')} ORDER BY time DESC, seq DESC LIMIT 1`
        ).get(...args)
      }
      if (row !== undefined) return { ...formatHit(parts, row), failedParts }
      // When SQLite caught up every targeted part cleanly with zero failures, avoid an
      // expensive redundant log scan for a nonexistent call_id.
      if (failedParts.length === 0) return { found: false, failedParts }
    }
    // Scan logs newest-first as fallback when SQLite is unavailable or indexing a part failed,
    // skipping pruned surfaceOp replacement events so original full tool outputs are recovered.
    const signal = AbortSignal.timeout(HISTORY_TIMEOUT_MS)
    const scanParts = pinnedPart !== undefined ? [pinnedPart] : [...parts].reverse()
    const mergedFailedParts = [...failedParts]
    for (const part of scanParts) {
      let matchedResult
      let matchedName
      let matchedArgs = ''
      try {
        for await (const event of eventsBackwards(part.sessionId, signal, HISTORY_SCAN_PAGES, undefined, part.throughSeq)) {
          if (matchedResult === undefined) {
            const ended = decodeToolEnd(event, part.sessionId)
            if (ended !== undefined && ended.callId === id && (pinnedSeq === undefined || event.seq === pinnedSeq)) {
              matchedResult = { event, ended }
            }
          } else {
            const started = decodeToolStart(event, part.sessionId)
            if (started !== undefined && started.callId === id) {
              matchedName = started.name
              matchedArgs = started.args
              break
            }
          }
        }
      } catch (error) {
        rt.warn('ds-bot: scanning tool output %s in %s failed: %s', id, part.sessionId, error)
        if (!mergedFailedParts.includes(part.number)) mergedFailedParts.push(part.number)
        continue
      }
      if (matchedResult !== undefined) {
        return {
          ...formatHit(parts, {
            call_id: id,
            session: part.sessionId,
            seq: matchedResult.event.seq,
            time: matchedResult.event.time ?? 0,
            name: String(matchedName ?? matchedResult.ended.fallbackName ?? 'tool'),
            args: matchedArgs || matchedResult.ended.fallbackArgs || '',
            ok: matchedResult.ended.ok,
            text: matchedResult.ended.body,
          }),
          failedParts: mergedFailedParts,
        }
      }
    }
    return { found: false, failedParts: mergedFailedParts }
  }

  // Without the index: what the user, other Bots, and the Bot itself said, across all
  // parts, oldest first, by reading the logs.
  async function scanOwnChat(botId, query, limit, askingId, { roomId, taskId, partNumber } = {}) {
    const wanted = query.toLowerCase()
    const allParts = resolveParts(botId, askingId, { roomId, taskId })
    const parts = Number.isInteger(partNumber) ? allParts.filter(part => part.number === partNumber) : allParts
    const group = isGroupScope(botId, roomId, taskId)
    const signal = AbortSignal.timeout(HISTORY_TIMEOUT_MS)
    const lines = []
    const failedParts = []
    let capped = false
    for (const part of [...parts].reverse()) {
      const read = {}
      try {
        for await (const line of rt.partLines(part.sessionId, signal, { group, pages: HISTORY_SCAN_PAGES, read, throughSeq: part.throughSeq })) {
          if (wanted !== '' && !line.text.toLowerCase().includes(wanted)) continue
          lines.push(`[${allParts.length > 1 ? `part ${part.number} · ` : ''}${rt.clock(line.time)}] ${excerpt(line.text, wanted)}`)
          if (lines.length >= limit) break
        }
      } catch (error) {
        rt.warn('ds-bot: scanning %s without index failed: %s', part.sessionId, error)
        failedParts.push(part.number)
        continue
      }
      capped ||= read.capped === true && read.complete !== true
      if (lines.length >= limit) break
    }
    return { lines: [...lines.reverse(), ...(capped ? ['(Older messages were not searched.)'] : [])], failedParts }
  }

  // The parts of a Bot's own chat, for the model: when each ran.
  const partIndex = parts => parts.map(part => `part ${part.number} (${rt.clock(part.startedAt)} – ${part.endedAt === undefined ? 'now' : rt.clock(part.endedAt)})`).join(', ')

  async function ownChatBrief(member) {
    let lines = []
    try { lines = await latestOwnChat(member.id, { limit: OWN_CHAT_BRIEF }) } catch (error) { rt.warn('ds-bot: brief for %s failed: %s', member.name, error) }
    return formatOwnChatBrief(lines)
  }

  function forgetChatIndexSession(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return
    forgetGen.set(sessionId, (forgetGen.get(sessionId) ?? 0) + 1)
    if (disposed || !chatIndex) return
    const index = chatIndex
    try {
      index.db.exec('BEGIN IMMEDIATE')
      index.deleteSessionToolLines.run(sessionId)
      index.deleteToolOutputs.run(sessionId)
      index.deleteToolCalls.run(sessionId)
      index.deleteToolMarks.run(sessionId)
      index.db.exec('COMMIT')
    } catch (error) {
      try { index.db.exec('ROLLBACK') } catch {}
      rt.warn?.('ds-bot: clearing chat index tool rows for %s failed: %s', sessionId, error)
    }
  }

  const checkpointChatIndex = opts => (disposed || !chatIndex ? undefined : checkpointWal(chatIndex.db, { walPath: `${indexPath}-wal`, ...opts }))

  Object.assign(rt, {
    eventsBackwards,
    ...(typeof rt.partsOfTask === 'function' ? {} : { partsOfTask: fallbackPartsOfTask }),
    overviewOwnChat,
    browseOwnChat,
    searchOwnChat,
    searchToolsOwnChat,
    latestOwnChat,
    aroundOwnChat,
    recallToolOutput,
    forgetChatIndexSession,
    checkpointChatIndex,
    partIndex,
    ownChatBrief,
  })
}
