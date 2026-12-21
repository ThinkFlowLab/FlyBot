// Memory: what a Bot keeps across all its conversations, as Markdown in the Agent
// Memory Repo format (github.com/AgentMemoryRepo/agentmemoryrepo): one entry per
// bullet line ending in `[key: value; …]` metadata, and a MEMORY.md entry point whose
// `## Index` links topic files as [[topic]].
//
//   <home>/memory/bots/<botId>/    a Bot's own MEMORY.md and topics
//   <home>/memory/groups/<roomId>/ what the members of one group chat share there
//   <home>/memory/team/            what every Bot reads
//   <home>/memory/journal.jsonl    non-private changes, with the line before and after
//   <home>/memory/bots/<botId>/journal.jsonl    a private Bot's own change log
//   <home>/memory/snapshots/       the memory section each Session froze
//   <home>/memory/summaries/       the memory panel's summary per Bot or group chat
//   <home>/memory/archive/         the memory of deleted Bots and group chats
//   <home>/memory/reviewed.json    how far the memory review has read each conversation
//
// Files change in place and the journal keeps what each change replaced, so history
// needs no git. Bots change memory through bot_remember and bot_forget, which enforce who may
// write where, the fixed sizes, and that no key is kept; the memory review after each
// turn, and the memory panel for the user, go through the same path. The review is
// what keeps memory from depending on a Bot deciding to call bot_remember. What is said in
// a group chat stays in that group: its review keeps it in the group's memory, which
// only the members read, and only in their conversations there. Writes run one
// at a time, in the process that holds the team (store.js). Each Session freezes its
// memory section the first time it renders, so its prompt stays byte-stable and the
// provider's prefix cache holds; a fresh part, or a checkpoint (which breaks the cache
// anyway), freezes it anew.
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { appendFile, mkdir, open as openFile, readdir, readFile, rename, stat, truncate, unlink } from 'node:fs/promises'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { setImmediate as yieldToLoop } from 'node:timers/promises'
import { HarnessError, createUserMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { REPLY_KIND } from './constants.js'
import { isActiveTask, openSessions } from './threads.js'
import { replaceFile, replaceFileSync, syncDir, syncFile, writeFileFlushed, writeFileFlushedSync } from './files.js'
import { assembleLlmStream } from './models.js'
import { stableCacheKey } from './cache-key.js'
import { inside, pendingPath, read as readPending, readAsync as readPendingAsync, record as pendingRecord, relativePath, serialize as serializePending } from './memory-pending.js'
import { linesFor } from './steward.js'
import { estimateTokens, splitRef, stripReasoning, textOf, unquote } from './text.js'
import { EMPTY_MAIN, GONE, DENIED, MAIN, MEMORY_LIMITS, NO_MATCH, RECENT_REMOVAL, REFUSED, ROUTED, addLink, bodySize, cleanDay, cleanEntry, cleanTopic, entryId, fitWindow, formatEntry, insertEntry, isEmptyTopic, isExpired, isPinned, joinLines, looksSecret, matchEntries, newEntryId, parseAsk, parseMemory, promptEntry, readdMatch, TEAM_SHARED, removeLink, splitMeta, squash, topicAbout, WINDOW_SHARE, wordsOf } from './memory-entries.js'
import { entryWords, pickRecalled, rankEntries } from './memory-search.js'
import { GROUP_HEADING, GROUP_MEMORY_SOURCE, GROUP_REVIEW_SOURCE, MEMORY_RECALL_SOURCE, MEMORY_UPDATE_SOURCE, OWN_HEADING, OWN_MEMORY_SOURCE, RECALL_HEADING, RECALL_NOTE, SUMMARY_SYSTEM, UPDATE_HEADING, UPDATE_NOTE, askRequest, askSystem, groupNote, groupSummaryRequest, memoryRules, summaryRequest, teamRule } from './memory-copy.js'
import { install as ensureContextRuntime } from './context-runtime.js'
import { installReview } from './memory-review.js'
import { installTidy } from './memory-tidy.js'
import { output } from './tools.js'

export { MEMORY_LIMITS, addLink, cleanEntry, cleanTopic, formatEntry, insertEntry, looksLikeKey, looksSecret, matchEntries, parseAsk, parseMemory, parseReview, removeLink, reviewEntries, splitMeta } from './memory-entries.js'
export { writtenIn } from './memory-copy.js'

// Where entries go when MEMORY.md is at its size.
const OVERFLOW = 'earlier'
const RECALL_MAX = 30
// A model's window is looked up this often, not on every step.
const WINDOW_ASK_MS = 10 * 60_000
// What the first step of a turn may bring along from the topics.
const AUTO_RECALL_MAX = 5
const AUTO_RECALL_TEXT_MAX = 3_000
const AUTO_RECALL_QUERY_MAX = 2_000
// One memory update message says this much; the rest is left to bot_recall.
const UPDATE_ROWS_MAX = 20
const UPDATE_TEXT_MAX = 4_000
// The changes kept in memory for update messages, and how far back a start reads them.
const RECENT_ROWS_MAX = 2_000
const RECENT_TAIL_CHARS = 512 * 1024
const JOURNAL_TAIL_BYTES = 64 * 1024
const QUERY_TERMS_MAX = 6
const SOURCE_READ_MS = 5_000
const MODEL_TIMEOUT_MS = 120_000
// A thinking model spends several thousand output tokens before its answer starts. On a
// 13k-token context one spent a 2,048-token budget on reasoning alone and wrote nothing;
// given 16,384 it wrote the answer. The first try gets that room, the retry gets more,
// unless the adapter's default starts lower.
const SUMMARY_MAX_TOKENS = 16_384
const SUMMARY_RETRY_MAX_TOKENS = 32_768
function providerFailure(failure) {
  const label = [failure?.code, failure?.status].filter(part => part !== undefined && part !== '').join(' ')
  return new Error(`The provider returned an error${label === '' ? '' : ` (${label})`}: ${failure?.message ?? 'no message'}`)
}
const SUMMARY_TEXT_MAX = 8_000
const ASK_TEXT_MAX = 2_000
const ASK_CHANGES_MAX = 20
// Bounded prompt budgets for panel summary and panel Q&A so large multi-topic memories
// never overflow the keeper's context window.
const PANEL_MEMORY_MIN = 8_000
const PANEL_MEMORY_DEFAULT = 24_000
const PANEL_MEMORY_MAX = 48_000
// A write the tools refused, and a write that broke. The code says which, so
// nothing has to read the message to know what happened.
const FAILED = 'memory/failed'
// A call to save nothing at all.
const EMPTY = 'memory/empty'
const NEWS_TEXT_MAX = 160
const SNAPSHOT_PRUNE_MS = 30 * 60_000
const SNAPSHOT_PRUNE_BATCH = 8
// The re-add guard: an entry memory dropped is not silently re-added within this
// window. The scan reads back from the end of each log until a row older than the
// window turns up, bounded in bytes so a large log stays a bounded read.
const READD_WINDOW_MS = 14 * 24 * 60 * 60_000
const READD_SCAN_CHUNK = 64 * 1024
const READD_SCAN_MAX_BYTES = 4 * 1024 * 1024
const READD_CLIP = 160
const MEMORY_IO_CONCURRENCY = 16

async function mapLimited(items, limit, work) {
  if (items.length === 0) return []
  const results = new Array(items.length)
  let next = 0
  const lane = async () => {
    while (next < items.length) {
      const index = next
      next += 1
      results[index] = await work(items[index], index)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane))
  return results
}


export function install(rt) {
  const { ctx, config, home, state } = rt

  if (config.memory === false) {
    Object.assign(rt, {
      memoryEnabled: false,
      renewMemory: () => {},
      freshMemoryView: () => undefined,
      archiveBotMemory: async () => {},
      archiveGroupMemory: async () => {},
      memoryEndpoint: async () => { throw new Error('Memory is turned off on this host') },
      memoryEdit: async () => { throw new Error('Memory is turned off on this host') },
      memoryAdd: async () => { throw new Error('Memory is turned off on this host') },
      memoryNews: () => ({}),
      memoryReviews: () => 0,
      learningMemoryLines: async () => [],
      botMemoryEntryCount: async () => 0,
    })
    return
  }

  const reviewOn = () => config.memoryReview !== false && state.prefs.memoryReview !== false
  const root = join(home, 'memory')
  const journalPath = join(root, 'journal.jsonl')
  // The half-written row of the change log, kept beside it as the evidence it is.
  const tornPath = join(root, 'journal.torn')
  const dayFormat = new Intl.DateTimeFormat('en-CA', { ...(config.timeZone ? { timeZone: config.timeZone } : {}), year: 'numeric', month: '2-digit', day: '2-digit' })
  const today = () => dayFormat.format(Date.now())

  // Ids are Session ids; anything else becomes a hash, so no id can leave the folder.
  const safeId = id => (/^[\w-]{1,128}$/.test(id) ? id : createHash('sha256').update(String(id)).digest('hex').slice(0, 32))
  const TEAM = { kind: 'team' }
  const ownScope = botId => ({ kind: 'bot', botId })
  const groupScope = roomId => ({ kind: 'group', roomId })
  const dirOf = scope => (scope.kind === 'team' ? join(root, 'team') : scope.kind === 'group' ? join(root, 'groups', safeId(scope.roomId)) : join(root, 'bots', safeId(scope.botId)))
  const scopeKey = scope => (scope.kind === 'team' ? 'team' : scope.kind === 'group' ? `group:${scope.roomId}` : `bot:${scope.botId}`)
  // A private Bot's before/after text never goes into the team-wide change log.
  const journalFor = (scope, op) => {
    const botId = scope?.startsWith('bot:') ? scope.slice(4) : undefined
    const archived = (state.privateArchives ?? []).find(entry => entry.id === botId)
    if (op === 'archive' || (botId === undefined || (!rt.isPrivate(botId) && archived === undefined))) return { path: journalPath, torn: tornPath }
    const dir = archived?.archivePath ?? dirOf(ownScope(botId))
    return { path: join(dir, 'journal.jsonl'), torn: join(dir, 'journal.torn') }
  }
  // The group a Session speaks in, an earlier part of it included: none for a Bot's
  // own chat. Writes check membership again, so a member that has left writes nothing.
  const roomIdOf = sessionId => rt.groupOwners.get(sessionId)?.roomId ?? rt.taskOwners?.get(sessionId)?.roomId ?? rt.pastOwners.get(sessionId)?.roomId
  // The Bot whose model keeps a group's memory: its admin, else its first member.
  const keeperOf = room => rt.botOf(room.admin) ?? room.members.map(id => rt.botOf(id)).find(Boolean)

  // An unreadable memory is not an empty one: callers that change it fail instead of
  // writing over what could not be read, the way store.js treats a broken state.json.
  const unreadable = (path, error) => {
    rt.warn('ds-bot: unreadable memory file %s: %s', path, error)
    throw Object.assign(new Error(`Memory file ${path} could not be read (${error?.code ?? error?.message}). DS Bot leaves it as it is; fix or move the file.`), { code: 'memory/unreadable' })
  }
  const readText = (path) => {
    try {
      return readFileSync(path, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return ''
      return unreadable(path, error)
    }
  }
  const readTextAsync = async (path) => {
    try {
      return await readFile(path, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return ''
      return unreadable(path, error)
    }
  }
  const existsAsync = async (path) => {
    try {
      await stat(path)
      return true
    } catch {
      return false
    }
  }
  const statSizeAsync = async (path) => {
    try {
      return (await stat(path)).size
    } catch (error) {
      if (error?.code === 'ENOENT') return 0
      throw error
    }
  }
  const topicNames = (scope) => {
    const dir = dirOf(scope)
    try {
      return readdirSync(dir).filter(name => name.endsWith('.md') && name !== MAIN).map(name => name.slice(0, -3)).sort()
    } catch (error) {
      if (error?.code === 'ENOENT') return []
      return unreadable(dir, error)
    }
  }
  const topicNamesAsync = async (scope) => {
    const dir = dirOf(scope)
    try {
      return (await readdir(dir)).filter(name => name.endsWith('.md') && name !== MAIN).map(name => name.slice(0, -3)).sort()
    } catch (error) {
      if (error?.code === 'ENOENT') return []
      return unreadable(dir, error)
    }
  }
  // MEMORY.md first, then the topics by name.
  const loadScope = (scope) => {
    const dir = dirOf(scope)
    return [undefined, ...topicNames(scope)].map((topic) => {
      const file = topic === undefined ? MAIN : `${topic}.md`
      const content = readText(join(dir, file))
      return { topic, file, path: join(dir, file), content, ...parseMemory(content) }
    })
  }
  const loadScopeAsync = async (scope) => {
    const dir = dirOf(scope)
    const names = await topicNamesAsync(scope)
    return mapLimited([undefined, ...names], MEMORY_IO_CONCURRENCY, async (topic) => {
      const file = topic === undefined ? MAIN : `${topic}.md`
      const path = join(dir, file)
      const content = await readTextAsync(path)
      return { topic, file, path, content, ...parseMemory(content) }
    })
  }
  // Recall runs on every step, and a Bot may search on every turn, so each file is kept
  // parsed and tokenized until it changes. The file is looked at before it is read: a
  // write in between is read again on the next call instead of being kept under the old
  // revision. The entries are shared between calls; callers must not change them.
  const RECALL_CACHE_MAX = 64
  const MAIN_CACHE_MAX = 128
  const SUMMARY_CACHE_MAX = 128
  const MISSING_SNAPSHOT_TTL_MS = 5_000
  const missingSnapshots = new Map()
  const isKnownMissingSnapshot = (path) => {
    if (rt.readOnly() !== undefined) return false
    const expiresAt = missingSnapshots.get(path)
    if (expiresAt === undefined) return false
    if (Date.now() < expiresAt) return true
    missingSnapshots.delete(path)
    return false
  }
  const markMissingSnapshot = (path) => {
    if (rt.readOnly() !== undefined) return
    missingSnapshots.set(path, Date.now() + MISSING_SNAPSHOT_TTL_MS)
    if (missingSnapshots.size > 512) missingSnapshots.clear()
  }
  const lruSet = (map, key, value, max) => {
    if (map.has(key)) map.delete(key)
    map.set(key, value)
    if (map.size > max) {
      const oldest = map.keys().next().value
      if (oldest !== undefined) map.delete(oldest)
    }
  }
  const recallCache = new Map()
  const mainCache = new Map()
  const revisionOf = (path) => {
    try {
      const s = statSync(path, { bigint: true, throwIfNoEntry: false })
      return s === undefined ? undefined : `${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`
    } catch (error) {
      return unreadable(path, error)
    }
  }
  const revisionOfAsync = async (path) => {
    try {
      const s = await stat(path, { bigint: true })
      return `${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`
    } catch (error) {
      if (error?.code === 'ENOENT') return undefined
      return unreadable(path, error)
    }
  }
  const parsedFile = (dir, topic, cached) => {
    const file = topic === undefined ? MAIN : `${topic}.md`
    const path = join(dir, file)
    const revision = revisionOf(path)
    if (revision === undefined) return undefined
    if (cached?.revision === revision) return cached
    const content = readText(path)
    const parsed = { topic, file, path, content, ...parseMemory(content) }
    return { revision, entries: parsed.entries.map(entry => ({ ...entry, file: parsed })).map(entry => ({ ...entry, words: entryWords(entry) })) }
  }
  const parsedFileAsync = async (dir, topic, cached) => {
    const file = topic === undefined ? MAIN : `${topic}.md`
    const path = join(dir, file)
    const revision = await revisionOfAsync(path)
    if (revision === undefined) return undefined
    if (cached?.revision === revision) return cached
    const content = await readTextAsync(path)
    const parsed = { topic, file, path, content, ...parseMemory(content) }
    return { revision, entries: parsed.entries.map(entry => ({ ...entry, file: parsed })).map(entry => ({ ...entry, words: entryWords(entry) })) }
  }
  const EMPTY_ENTRIES = []
  const recallEntries = (scope, names = topicNames(scope)) => {
    const dir = dirOf(scope)
    if (names.length === 0) {
      recallCache.delete(dir)
      return EMPTY_ENTRIES
    }
    const prev = recallCache.get(dir)
    const prevTopics = prev?.topics
    let unchanged = prevTopics !== undefined && prevTopics.size === names.length
    const topics = new Map()
    for (const topic of names) {
      const prevParsed = prevTopics?.get(topic)
      const parsed = parsedFile(dir, topic, prevParsed)
      if (!prevTopics?.has(topic) || parsed !== prevParsed) unchanged = false
      if (parsed !== undefined) topics.set(topic, parsed)
    }
    if (unchanged) return prev.entries
    if (topics.size === 0) {
      recallCache.delete(dir)
      return EMPTY_ENTRIES
    }
    const entries = [...topics.values()].flatMap(parsed => parsed.entries)
    lruSet(recallCache, dir, { topics, entries }, RECALL_CACHE_MAX)
    return entries
  }
  const recallEntriesAsync = async (scope, providedNames) => {
    const dir = dirOf(scope)
    const names = providedNames ?? await topicNamesAsync(scope)
    if (names.length === 0) {
      recallCache.delete(dir)
      return EMPTY_ENTRIES
    }
    const prev = recallCache.get(dir)
    const prevTopics = prev?.topics
    const loaded = await mapLimited(names, MEMORY_IO_CONCURRENCY, async (topic) => {
      const prevParsed = prevTopics?.get(topic)
      const parsed = await parsedFileAsync(dir, topic, prevParsed)
      return { topic, prevParsed, parsed }
    })
    let unchanged = prevTopics !== undefined && prevTopics.size === names.length
    const topics = new Map()
    for (const { topic, prevParsed, parsed } of loaded) {
      if (!prevTopics?.has(topic) || parsed !== prevParsed) unchanged = false
      if (parsed !== undefined) topics.set(topic, parsed)
    }
    if (unchanged) return prev.entries
    if (topics.size === 0) {
      recallCache.delete(dir)
      return EMPTY_ENTRIES
    }
    const entries = [...topics.values()].flatMap(parsed => parsed.entries)
    lruSet(recallCache, dir, { topics, entries }, RECALL_CACHE_MAX)
    return entries
  }
  // Every entry of a scope, MEMORY.md first, read in loadScope's order so an unreadable
  // file fails the same way.
  const searchEntries = (scope) => {
    const dir = dirOf(scope)
    const names = topicNames(scope)
    const main = parsedFile(dir, undefined, mainCache.get(dir))
    if (main === undefined) mainCache.delete(dir)
    else lruSet(mainCache, dir, main, MAIN_CACHE_MAX)
    return [...(main?.entries ?? []), ...recallEntries(scope, names)]
  }
  const searchEntriesAsync = async (scope) => {
    const dir = dirOf(scope)
    const names = await topicNamesAsync(scope)
    const main = await parsedFileAsync(dir, undefined, mainCache.get(dir))
    if (main === undefined) mainCache.delete(dir)
    else lruSet(mainCache, dir, main, MAIN_CACHE_MAX)
    const topics = await recallEntriesAsync(scope, names)
    return [...(main?.entries ?? []), ...topics]
  }
  const mainLimit = scope => state.prefs.memoryLimits?.[scope.kind] ?? MEMORY_LIMITS[scope.kind]
  const fileName = file => (file.topic === undefined ? MAIN : `topic [[${file.topic}]]`)

  const leaseAware = () => typeof rt.teamWriteLease === 'function' && typeof rt.assertTeamWriteLease === 'function'
  const canWriteNow = () => rt.readOnly() === undefined && (!leaseAware() || rt.teamWriteLease() !== undefined)
  const assertWriteLease = (lease, context = 'memory') => {
    const readOnly = rt.readOnly()
    if (readOnly !== undefined) throw Object.assign(new Error(`Memory cannot change now: ${readOnly}`), { code: 'bot/read-only' })
    if (leaseAware()) rt.assertTeamWriteLease(lease, context)
  }
  const captureWriteLease = (context = 'memory') => {
    const readOnly = rt.readOnly()
    if (readOnly !== undefined) throw Object.assign(new Error(`Memory cannot change now: ${readOnly}`), { code: 'bot/read-only' })
    if (!leaseAware()) return undefined
    const lease = rt.teamWriteLease()
    rt.assertTeamWriteLease(lease, context)
    return lease
  }

  const memoryRoot = resolve(root)
  const memoryRootPrefix = memoryRoot.endsWith(sep) ? memoryRoot : `${memoryRoot}${sep}`

  function collectMemoryDirs(dirs, dir) {
    let cur = resolve(dir)
    if (cur !== memoryRoot && !cur.startsWith(memoryRootPrefix)) {
      dirs.add(cur)
      return
    }
    while (true) {
      dirs.add(cur)
      if (cur === memoryRoot) break
      const parent = dirname(cur)
      if (parent === cur) break
      cur = parent
    }
  }

  function collectCreatedDirs(dirs, firstCreated, dir) {
    if (firstCreated === undefined) return
    const stop = resolve(firstCreated)
    let cur = resolve(dir)
    while (true) {
      dirs.add(cur)
      if (cur === stop) break
      const parent = dirname(cur)
      if (parent === cur) break
      cur = parent
    }
    const anchor = dirname(stop)
    if (anchor !== stop) dirs.add(anchor)
  }

  async function writeText(path, text, check, lease) {
    const useLease = leaseAware()
    const activeLease = lease !== undefined ? lease : captureWriteLease('memory')
    const fence = () => {
      assertWriteLease(activeLease, 'memory')
      check?.()
    }
    fence()
    const dir = dirname(path)
    const firstCreated = await mkdir(dir, { recursive: true })
    // The temporary name sits next to the file and stays short however long the
    // file's own name is: a legal name near the system's per-name limit must
    // still write, and one made of the whole path would not.
    const temp = join(dir, `.${basename(path).slice(0, 32)}.${process.pid}.${randomUUID()}.tmp`)
    try {
      await writeFileFlushed(temp, text, 'utf8')
      fence()
      await replaceFile(temp, path, fence, { sync: useLease })
      missingSnapshots.delete(path)
    } catch (error) {
      await unlink(temp).catch(() => {})
      throw error
    }
    return firstCreated
  }
  let writing = Promise.resolve()
  const queued = (job) => {
    const run = writing.then(job)
    writing = run.catch(() => {})
    return run
  }

  // ---------------------------------------------------------------------------
  // Publishing a change.
  //
  // A change touches more than one file (the entry, the Index that links a topic, the
  // change log), and each of them is written on its own, so an interruption can leave
  // half of it done: an entry without its row in the change log, a topic without its
  // link. The record of what the change will do is written first, so the change can
  // be finished later instead of being half done.
  //
  // The record is what accepts the change: before it is there, nothing has changed.
  // It holds the files to write, the files to remove, and the row that goes with
  // them in the change log, so finishing a change later is the same work as
  // publishing it in the first place.

  const writeStep = (path, text) => ({ action: 'write', path: relativePath(root, path), text })
  const removeStep = path => ({ action: 'remove', path: relativePath(root, path) })
  const appendStep = (path, text, offset) => ({ action: 'append', path: relativePath(root, path), text, offset })
  const truncateStep = (path, offset) => ({ action: 'truncate', path: relativePath(root, path), offset })

  // The files of a change, in the order they are written. Every action is idempotent so
  // recovering an interrupted change produces the exact same bytes on disk.
  async function applySteps(steps, lease) {
    const activeLease = lease !== undefined ? lease : captureWriteLease('memory')
    const requiredDirs = new Set()
    const optionalDirs = new Set()
    for (const step of steps) {
      assertWriteLease(activeLease, 'memory')
      const path = inside(root, step.path)
      if (step.action === 'remove') {
        assertWriteLease(activeLease, 'memory')
        await unlink(path).catch(error => { if (error?.code !== 'ENOENT') throw error })
        collectMemoryDirs(optionalDirs, dirname(path))
      } else if (step.action === 'append') {
        const dir = dirname(path)
        await mkdir(dir, { recursive: true })
        const size = await statSizeAsync(path)
        if (size < step.offset) throw new Error(`Cannot append to ${step.path} at offset ${step.offset}: file size is ${size}`)
        assertWriteLease(activeLease, 'memory')
        if (size > step.offset) await truncate(path, step.offset)
        assertWriteLease(activeLease, 'memory')
        await appendFile(path, step.text, { encoding: 'utf8', flush: true })
        collectMemoryDirs(requiredDirs, dir)
      } else if (step.action === 'truncate') {
        if (step.offset === 0) {
          assertWriteLease(activeLease, 'memory')
          await unlink(path).catch(error => { if (error?.code !== 'ENOENT') throw error })
          collectMemoryDirs(optionalDirs, dirname(path))
        } else {
          assertWriteLease(activeLease, 'memory')
          let fh
          try {
            fh = await openFile(path, 'r+')
          } catch (error) {
            if (error?.code !== 'ENOENT') throw error
          }
          if (fh !== undefined) {
            try {
              const { size } = await fh.stat()
              assertWriteLease(activeLease, 'memory')
              if (size > step.offset) await fh.truncate(step.offset)
              await fh.sync()
            } finally {
              await fh.close().catch(() => {})
            }
            collectMemoryDirs(requiredDirs, dirname(path))
          }
        }
      } else {
        await writeText(path, step.text, undefined, activeLease)
        collectMemoryDirs(requiredDirs, dirname(path))
      }
    }
    for (const dir of requiredDirs) {
      assertWriteLease(activeLease, 'memory')
      await syncDir(dir)
    }
    for (const dir of optionalDirs) {
      if (requiredDirs.has(dir)) continue
      assertWriteLease(activeLease, 'memory')
      await syncDir(dir).catch(error => { if (error?.code !== 'ENOENT') throw error })
    }
  }

  // The change log as it is. A log that cannot be read stops the memory: it is what
  // says what was done.
  async function readJournalAsync(path) {
    try {
      return await readFile(path, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return ''
      unreadable(path, error)
    }
  }

  // The end of the change log, from where it starts in bytes: at least its last whole
  // row and what follows it. Every write finishes an interrupted change first, so the
  // row of a change that is finished twice is the last one in its log, and a half row
  // can only be at the end. The log only grows, so a write does not read all of it.
  async function journalTailAsync(path) {
    let fh
    try {
      fh = await openFile(path, 'r')
    } catch (error) {
      if (error?.code === 'ENOENT') return { start: 0, bytes: Buffer.alloc(0), text: '' }
      unreadable(path, error)
    }
    try {
      const { size } = await fh.stat()
      for (let length = JOURNAL_TAIL_BYTES; ; length *= 2) {
        const start = Math.max(0, size - length)
        const bytes = Buffer.alloc(size - start)
        for (let at = 0; at < bytes.length;) {
          const { bytesRead } = await fh.read(bytes, at, bytes.length - at, start + at)
          if (bytesRead === 0) break
          at += bytesRead
        }
        const last = bytes.lastIndexOf(0x0a)
        // A newline byte is never part of a longer character, so cutting after one
        // keeps the text and its offset in bytes whole.
        if (start > 0 && !(last > 0 && bytes.lastIndexOf(0x0a, last - 1) >= 0)) continue
        const from = start === 0 ? 0 : bytes.indexOf(0x0a) + 1
        const tail = bytes.subarray(from)
        return { start: start + from, bytes: tail, text: tail.toString('utf8') }
      }
    } catch (error) {
      unreadable(path, error)
    } finally {
      await fh.close().catch(() => {})
    }
  }

  // Locate the exact byte span of a whole row matching `id` in `bytes`.
  // Only a row that parses counts: a half-written row is not proof that anything was done.
  function findJournalRowSpan(bytes, id) {
    let pos = 0
    while (pos < bytes.length) {
      const nl = bytes.indexOf(0x0a, pos)
      const lineEnd = nl === -1 ? bytes.length : nl
      const spanEnd = nl === -1 ? bytes.length : nl + 1
      const line = bytes.subarray(pos, lineEnd).toString('utf8')
      if (line.includes(id)) {
        try {
          if (JSON.parse(line)?.id === id) {
            return { offset: pos, slice: bytes.subarray(pos, spanEnd) }
          }
        } catch { /* ignore unparseable line */ }
      }
      pos = spanEnd
    }
    return undefined
  }

  // Whether a line of the change log is a whole row.
  const whole = (line) => {
    try {
      const value = JSON.parse(line)
      return value !== null && typeof value === 'object'
    } catch {
      return false
    }
  }

  // The row of a change in the change log, written once: a change that is finished
  // twice (after an interruption) does not get a second row. The row keeps the
  // fields it always had, so a later undo can still read what each change replaced.
  //
  // The log can end in a half-written row, when a change was interrupted while its
  // row was being appended. A half row is not proof that anything was done: it is
  // kept beside the log as the evidence it is, the log is cut back to the rows that
  // are whole, and the row after it starts on a line of its own.
  async function journalRow(row, lease) {
    const activeLease = lease !== undefined ? lease : captureWriteLease('memory/journal')
    assertWriteLease(activeLease, 'memory/journal')
    const { path, torn } = journalFor(row.scope, row.op)
    const { start, bytes, text } = await journalTailAsync(path)
    const journalDir = dirname(path)
    const journalDirs = new Set()
    collectMemoryDirs(journalDirs, journalDir)
    const existing = findJournalRowSpan(bytes, row.id)
    if (existing !== undefined) {
      // On Linux, a prior writeback failure can clear the dirty bit while leaving
      // the row readable in page cache, so reopening and calling fsync() alone
      // may succeed without flushing those bytes. Rewrite the exact row bytes at
      // their existing offset to re-dirty the page, then sync file and dirs before
      // the WAL caller may remove pending.json.
      assertWriteLease(activeLease, 'memory/journal')
      const fh = await openFile(path, 'r+')
      try {
        let written = 0
        while (written < existing.slice.length) {
          const { bytesWritten } = await fh.write(
            existing.slice,
            written,
            existing.slice.length - written,
            start + existing.offset + written,
          )
          if (bytesWritten <= 0) throw new Error(`short write rewriting journal row ${row.id}`)
          written += bytesWritten
        }
        assertWriteLease(activeLease, 'memory/journal')
        await fh.sync()
      } finally {
        await fh.close().catch(() => {})
      }
      for (const dir of journalDirs) {
        assertWriteLease(activeLease, 'memory/journal')
        await syncDir(dir)
      }
      rememberRow(row)
      return false
    }
    const cut = text.lastIndexOf('\n') + 1
    const half = text.slice(cut)
    const line = JSON.stringify(row)
    assertWriteLease(activeLease, 'memory/journal')
    const firstCreated = await mkdir(journalDir, { recursive: true })
    collectCreatedDirs(journalDirs, firstCreated, journalDir)
    assertWriteLease(activeLease, 'memory/journal')
    if (half === '') {
      await appendFile(path, `${line}\n`, { encoding: 'utf8', flush: true })
    } else if (whole(half)) {
      // A whole row that lost its newline: it is ended, and the row after it starts
      // on a line of its own.
      await appendFile(path, `\n${line}\n`, { encoding: 'utf8', flush: true })
    } else {
      // Persist the torn line and its directory entry before truncating the original
      // journal so a crash between truncate and commit cannot lose the torn evidence.
      await appendFile(torn, `${half}\n`, { encoding: 'utf8', flush: true })
      const tornDirs = new Set()
      collectMemoryDirs(tornDirs, dirname(torn))
      for (const dir of tornDirs) {
        assertWriteLease(activeLease, 'memory/journal')
        await syncDir(dir)
      }
      assertWriteLease(activeLease, 'memory/journal')
      await truncate(path, start + Buffer.byteLength(text.slice(0, cut), 'utf8'))
      assertWriteLease(activeLease, 'memory/journal')
      await appendFile(path, `${line}\n`, { encoding: 'utf8', flush: true })
    }
    for (const dir of journalDirs) {
      assertWriteLease(activeLease, 'memory/journal')
      await syncDir(dir)
    }
    rememberRow(row)
    return true
  }

  // Strictly monotonic ISO timestamps for published rows so rapid back-to-back
  // writes never collapse onto the same millisecond watermark.
  let lastPublishMs = 0
  const nextRowTime = () => {
    const ms = Math.max(Date.now(), lastPublishMs + 1)
    lastPublishMs = ms
    return new Date(ms).toISOString()
  }

  // Recent changes, for the memory updates a running conversation gets.
  const recentRows = []
  const recentRowIds = new Set()
  let recentRowsEvicted = false
  /** @type {Map<string, {ino: bigint, offset: number, size: bigint, mtimeNs: bigint, truncated: boolean, minTime: string | undefined}>} */
  const tailsRead = new Map()
  const cmpRowTime = (a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0)
  const rememberRow = (row) => {
    if (recentRowIds.has(row.id)) return
    recentRowIds.add(row.id)
    const ms = Date.parse(row.time)
    if (Number.isFinite(ms) && ms <= Date.now() + 60_000) lastPublishMs = Math.max(lastPublishMs, ms)
    recentRows.push(row)
    if (recentRows.length > 1 && cmpRowTime(recentRows[recentRows.length - 2], row) > 0) recentRows.sort(cmpRowTime)
    if (recentRows.length > RECENT_ROWS_MAX) {
      for (const dropped of recentRows.splice(0, recentRows.length - RECENT_ROWS_MAX)) recentRowIds.delete(dropped.id)
      recentRowsEvicted = true
    }
  }
  // Opens a regular file for reading; checks `statSync` first so a directory at
  // `path` reports `EISDIR` consistently across POSIX and Windows (where `openSync`
  // on a directory otherwise throws `EPERM`).
  function openReadableFile(path) {
    let stat
    try {
      stat = statSync(path, { throwIfNoEntry: false })
    } catch (error) {
      unreadable(path, error)
    }
    if (stat === undefined) return undefined
    if (stat.isDirectory()) unreadable(path, Object.assign(new Error('EISDIR: illegal operation on a directory, read'), { code: 'EISDIR' }))
    try {
      return openSync(path, 'r')
    } catch (error) {
      if (error?.code === 'ENOENT') return undefined
      unreadable(path, error)
    }
  }
  function readBufferFrom(path, offset, length) {
    if (length <= 0) return Buffer.alloc(0)
    const fd = openReadableFile(path)
    if (fd === undefined) return undefined
    try {
      const buf = Buffer.alloc(length)
      let at = 0
      while (at < length) {
        const read = readSync(fd, buf, at, length - at, offset + at)
        if (read === 0) break
        at += read
      }
      return buf.subarray(0, at)
    } catch (error) {
      unreadable(path, error)
    } finally {
      closeSync(fd)
    }
  }

  function readTail(path) {
    let stat
    try {
      stat = statSync(path, { bigint: true, throwIfNoEntry: false })
    } catch (error) {
      unreadable(path, error)
    }
    if (stat === undefined) {
      tailsRead.delete(path)
      return
    }
    if (stat.isDirectory()) unreadable(path, Object.assign(new Error('EISDIR: illegal operation on a directory, read'), { code: 'EISDIR' }))
    const prev = tailsRead.get(path)
    if (prev !== undefined && prev.ino === stat.ino && prev.size === stat.size && prev.mtimeNs === stat.mtimeNs) return
    const size = Number(stat.size)
    const sameFile = prev !== undefined && prev.ino === stat.ino && size >= prev.offset
    let start
    let truncated
    let minTime
    if (sameFile && size - prev.offset <= RECENT_TAIL_CHARS) {
      start = prev.offset
      truncated = prev.truncated
      minTime = prev.minTime
    } else {
      start = Math.max(0, size - RECENT_TAIL_CHARS)
      truncated = start > 0
      minTime = undefined
    }
    const buf = readBufferFrom(path, start, size - start)
    if (buf === undefined) {
      tailsRead.delete(path)
      return
    }
    let sliceStart = 0
    if (start > 0 && !sameFile) {
      const firstNl = buf.indexOf(0x0a)
      sliceStart = firstNl === -1 ? buf.length : firstNl + 1
    } else if (start > 0 && size - prev.offset > RECENT_TAIL_CHARS) {
      const firstNl = buf.indexOf(0x0a)
      sliceStart = firstNl === -1 ? buf.length : firstNl + 1
    }
    const lastNl = buf.lastIndexOf(0x0a)
    const parseLine = (line) => {
      if (line === '') return
      try {
        const row = JSON.parse(line)
        if (typeof row?.id === 'string' && typeof row.time === 'string') {
          rememberRow(row)
          if (minTime === undefined || row.time < minTime) minTime = row.time
        }
      } catch { /* a line cut by the tail, or half-written */ }
    }
    if (lastNl >= sliceStart) {
      for (const line of buf.subarray(sliceStart, lastNl).toString('utf8').split('\n')) parseLine(line)
    }
    // Peek any unterminated trailing bytes without advancing `offset` past them:
    // a complete line missing `\n` is observed immediately, while a partial concurrent
    // append will be re-read from `offset` once its writer finishes the line.
    const trailStart = lastNl >= sliceStart ? lastNl + 1 : sliceStart
    if (trailStart < buf.length) parseLine(buf.subarray(trailStart).toString('utf8'))
    const nextOffset = lastNl >= sliceStart ? start + lastNl + 1 : start
    tailsRead.set(path, { ino: stat.ino, offset: nextOffset, size: stat.size, mtimeNs: stat.mtimeNs, truncated, minTime })
  }
  const needsFullScan = (paths, earliestNeeded) => {
    if (recentRowsEvicted && (recentRows.length === 0 || earliestNeeded <= recentRows[0].time)) return true
    for (const path of paths) {
      const state = tailsRead.get(path)
      if (state?.truncated === true && (state.minTime === undefined || earliestNeeded <= state.minTime)) return true
    }
    return false
  }

  async function openReadableFileAsync(path) {
    let s
    try {
      s = await stat(path)
    } catch (error) {
      if (error?.code === 'ENOENT') return undefined
      unreadable(path, error)
    }
    if (s.isDirectory()) unreadable(path, Object.assign(new Error('EISDIR: illegal operation on a directory, read'), { code: 'EISDIR' }))
    try {
      return await openFile(path, 'r')
    } catch (error) {
      if (error?.code === 'ENOENT') return undefined
      unreadable(path, error)
    }
  }
  async function readBufferFromAsync(path, offset, length) {
    if (length <= 0) return Buffer.alloc(0)
    const fh = await openReadableFileAsync(path)
    if (fh === undefined) return undefined
    try {
      const buf = Buffer.alloc(length)
      let at = 0
      while (at < length) {
        const { bytesRead } = await fh.read(buf, at, length - at, offset + at)
        if (bytesRead === 0) break
        at += bytesRead
      }
      return buf.subarray(0, at)
    } catch (error) {
      unreadable(path, error)
    } finally {
      await fh.close().catch(() => {})
    }
  }

  async function readTailAsync(path) {
    let s
    try {
      s = await stat(path, { bigint: true })
    } catch (error) {
      if (error?.code === 'ENOENT') {
        tailsRead.delete(path)
        return
      }
      unreadable(path, error)
    }
    if (s.isDirectory()) unreadable(path, Object.assign(new Error('EISDIR: illegal operation on a directory, read'), { code: 'EISDIR' }))
    const prev = tailsRead.get(path)
    if (prev !== undefined && prev.ino === s.ino && prev.size === s.size && prev.mtimeNs === s.mtimeNs) return
    const size = Number(s.size)
    const sameFile = prev !== undefined && prev.ino === s.ino && size >= prev.offset
    let start
    let truncated
    let minTime
    if (sameFile && size - prev.offset <= RECENT_TAIL_CHARS) {
      start = prev.offset
      truncated = prev.truncated
      minTime = prev.minTime
    } else {
      start = Math.max(0, size - RECENT_TAIL_CHARS)
      truncated = start > 0
      minTime = undefined
    }
    const buf = await readBufferFromAsync(path, start, size - start)
    if (buf === undefined) {
      tailsRead.delete(path)
      return
    }
    let sliceStart = 0
    if (start > 0 && !sameFile) {
      const firstNl = buf.indexOf(0x0a)
      sliceStart = firstNl === -1 ? buf.length : firstNl + 1
    } else if (start > 0 && size - prev.offset > RECENT_TAIL_CHARS) {
      const firstNl = buf.indexOf(0x0a)
      sliceStart = firstNl === -1 ? buf.length : firstNl + 1
    }
    const lastNl = buf.lastIndexOf(0x0a)
    const parseLine = (line) => {
      if (line === '') return
      try {
        const row = JSON.parse(line)
        if (typeof row?.id === 'string' && typeof row.time === 'string') {
          rememberRow(row)
          if (minTime === undefined || row.time < minTime) minTime = row.time
        }
      } catch { /* a line cut by the tail, or half-written */ }
    }
    if (lastNl >= sliceStart) {
      for (const line of buf.subarray(sliceStart, lastNl).toString('utf8').split('\n')) parseLine(line)
    }
    const trailStart = lastNl >= sliceStart ? lastNl + 1 : sliceStart
    if (trailStart < buf.length) parseLine(buf.subarray(trailStart).toString('utf8'))
    const nextOffset = lastNl >= sliceStart ? start + lastNl + 1 : start
    tailsRead.set(path, { ino: s.ino, offset: nextOffset, size: s.size, mtimeNs: s.mtimeNs, truncated, minTime })
  }

  // Read paths for a Bot's journals: includes legacy per-Bot journal.jsonl read-only
  // after toggling a private Bot back to public so history and updates stay continuous.
  function botJournalPaths(botId) {
    const paths = new Set([journalPath])
    if (botId !== undefined) {
      paths.add(journalFor(scopeKey(ownScope(botId)), 'read').path)
      const ownLog = join(dirOf(ownScope(botId)), 'journal.jsonl')
      if (existsSync(ownLog)) paths.add(ownLog)
    }
    return [...paths]
  }
  async function botJournalPathsAsync(botId) {
    const paths = new Set([journalPath])
    if (botId !== undefined) {
      paths.add(journalFor(scopeKey(ownScope(botId)), 'read').path)
      const ownLog = join(dirOf(ownScope(botId)), 'journal.jsonl')
      if (await existsAsync(ownLog)) paths.add(ownLog)
    }
    return [...paths]
  }

  // Whether anything but a tidy changed a memory after a time.
  function changedSince(key, time) {
    const botId = key.startsWith('bot:') ? key.slice(4) : undefined
    for (const path of botJournalPaths(botId)) readTail(path)
    return recentRows.some(row => row.scope === key && (time === undefined || row.time > time) && row.op !== 'tidy' && row.op !== 'tidy-undo')
  }
  async function changedSinceAsync(key, time) {
    const botId = key.startsWith('bot:') ? key.slice(4) : undefined
    const paths = await botJournalPathsAsync(botId)
    await Promise.all(paths.map(path => readTailAsync(path)))
    return recentRows.some(row => row.scope === key && (time === undefined || row.time > time) && row.op !== 'tidy' && row.op !== 'tidy-undo')
  }

  // ---------------------------------------------------------------------------
  // The re-add guard.
  //
  // An entry memory dropped — removed, or retired by a tidy — is not silently
  // re-added within a window. Without it, an injection that lands in memory once
  // is permanent in effect: the user removes it, the next review of the same
  // poisoned lines saves it again, and the removal undoes nothing. The guard
  // scans the scope's own change logs (and its retired.jsonl, where tidy batches
  // keep their soft archive) for what left within the window, and an automated
  // write too close to one of those texts is refused. The user's own writes —
  // the memory panel, a restore, a move — never face it: an explicit user action
  // is exactly the override the guard leaves open. The scan is read-only evidence
  // and advisory: a log it cannot read yields no evidence, and the write then
  // faces the real failure the same way it would without the guard, so a broken
  // log can never make the guard itself the thing that breaks memory.

  // The cutoff is bucketed to the hour so the scan cache holds across the writes
  // of one hour; the guard's window is days, so an hour of slack is no gap.
  const readdCutoff = () => {
    const windowMs = typeof config.memoryReaddGuardMs === 'number' ? config.memoryReaddGuardMs : READD_WINDOW_MS
    return new Date(Math.floor((Date.now() - windowMs) / 3_600_000) * 3_600_000).toISOString()
  }

  // The rows of one JSONL log back to the cutoff, newest first. Reads back from
  // the end, doubling until one whole row older than the cutoff is in, bounded by
  // READD_SCAN_MAX_BYTES. Append-only order makes the cutoff meaningful; a row
  // without a time or written out of order is kept as fresh evidence, erring on
  // the side of the guard.
  async function rowsToCutoffAsync(path, cutoff) {
    let size
    try {
      const s = await stat(path)
      if (s.isDirectory()) return []
      size = s.size
    } catch {
      return []
    }
    if (size === 0) return []
    let bytes = READD_SCAN_CHUNK
    for (;;) {
      const start = Math.max(0, size - bytes)
      const buf = await readBufferFromAsync(path, start, size - start)
      if (buf === undefined) return []
      const firstNl = buf.indexOf(0x0a)
      const body = start === 0 ? buf : (firstNl === -1 ? Buffer.alloc(0) : buf.subarray(firstNl + 1))
      const rows = []
      let older = false
      for (const line of body.toString('utf8').split('\n')) {
        if (line === '') continue
        try {
          const row = JSON.parse(line)
          if (row === null || typeof row !== 'object') continue
          if (typeof row.time === 'string' && row.time !== '' && row.time < cutoff) older = true
          rows.push(row)
        } catch { /* a line cut by the scan or half-written */ }
      }
      if (older || start === 0) return rows.reverse()
      if (bytes >= Math.min(READD_SCAN_MAX_BYTES, size)) return rows.reverse()
      bytes = Math.min(bytes * 2, READD_SCAN_MAX_BYTES, size)
    }
  }

  /** @type {Map<string, {sig: string, window: string, entries: Array<{text: string, mergedInto?: string}>}>} */
  const droppedCache = new Map()
  const signatureOfAsync = async (path) => {
    try {
      const s = await stat(path, { bigint: true })
      return s.isDirectory() ? undefined : `${s.ino}:${s.size}:${s.mtimeNs}`
    } catch {
      return undefined
    }
  }

  async function droppedInFileAsync(path, cutoff, kind, key) {
    const sig = await signatureOfAsync(path)
    if (sig === undefined) return []
    const cached = droppedCache.get(`${path}::${key ?? ''}`)
    if (cached?.sig === sig && cached.window === cutoff) return cached.entries
    let scanned = []
    try {
      scanned = await rowsToCutoffAsync(path, cutoff)
    } catch { /* advisory evidence: a log that cannot be read yields none */ }
    const restored = new Set()
    for (const row of scanned) if (typeof row.restored === 'string') restored.add(row.restored)
    const fresh = row => typeof row.time !== 'string' || row.time === '' || row.time >= cutoff
    const entries = []
    const note = (raw, mergedInto) => {
      if (typeof raw !== 'string') return
      const { text } = splitMeta(String(raw).replace(/^\s*[-*]\s+/, ''))
      if (text !== '') entries.push({ text, mergedInto })
    }
    if (kind === 'retired') {
      const nextTarget = new Map()
      const resolveTarget = (id) => {
        let cur = id
        const seen = new Set()
        while (nextTarget.has(cur)) {
          if (seen.has(cur)) return undefined
          seen.add(cur)
          const next = nextTarget.get(cur)
          if (next === null) return undefined
          cur = next
        }
        return cur
      }
      for (const row of scanned) {
        if (!fresh(row)) continue
        const raw = typeof row.line === 'string' ? row.line : undefined
        const parsed = raw === undefined ? undefined : splitMeta(String(raw).replace(/^\s*[-*]\s+/, ''))
        const sourceId = parsed !== undefined && parsed.text !== '' ? entryId(parsed) : undefined
        if (row.why === 'ended') {
          if (sourceId !== undefined) nextTarget.set(sourceId, null)
          continue
        }
        if (row.why === 'merged' && typeof row.into === 'string' && row.into !== '') {
          note(raw, resolveTarget(row.into))
          if (sourceId !== undefined && sourceId !== row.into) nextTarget.set(sourceId, row.into)
        } else {
          note(raw, undefined)
          if (sourceId !== undefined) nextTarget.set(sourceId, null)
        }
      }
    } else {
      for (const row of scanned) {
        if (row.op !== 'remove' || !fresh(row) || restored.has(row.id)) continue
        if (key !== undefined && row.scope !== undefined && row.scope !== key) continue
        note(row.before, undefined)
      }
    }
    if (droppedCache.size > 64) droppedCache.clear()
    droppedCache.set(`${path}::${key ?? ''}`, { sig, window: cutoff, entries })
    return entries
  }

  async function droppedEntriesAsync(scope) {
    if (config.memoryReaddGuard === false) return []
    const cutoff = readdCutoff()
    const key = scopeKey(scope)
    const paths = new Set(await botJournalPathsAsync(key.startsWith('bot:') ? key.slice(4) : undefined))
    const retired = join(dirOf(scope), 'retired.jsonl')
    const tasks = [
      ...[...paths].map(path => droppedInFileAsync(path, cutoff, 'journal', path === journalPath ? key : undefined).catch(() => [])),
      droppedInFileAsync(retired, cutoff, 'retired').catch(() => []),
    ]
    return (await Promise.all(tasks)).flat()
  }

  async function readdGuardedAsync(scope, text, { liveInputs } = {}) {
    const inputs = Array.isArray(liveInputs) ? liveInputs : []
    for (const dropped of await droppedEntriesAsync(scope)) {
      if (!readdMatch(text, dropped.text)) continue
      if (dropped.mergedInto !== undefined && inputs.some(input => input.id === dropped.mergedInto && readdMatch(input.text, dropped.text))) continue
      return dropped.text
    }
    return undefined
  }
  const readdRefusal = dropped => Object.assign(new Error(
    `This closely matches "${String(dropped).slice(0, READD_CLIP)}", which memory dropped within the last 14 days. Memory does not silently re-add what was removed; the user can restore it from the memory panel's change history, or save it as a new entry there.`),
    { code: RECENT_REMOVAL })

  // Publishes a change: the files it touches, then the row that goes with it in the
  // change log. A change that cannot be published stays pending: the record is left
  // behind, and the change is finished before memory is read or written again.
  // A move or tidy can change the resident entries even when its journal row
  // describes a topic or an entire batch. Record the actual change once here.
  async function mainChangesAsync(scope, steps, row) {
    const path = join(dirOf(journalScope(scope)), MAIN)
    const step = steps.findLast(item => item.path === relativePath(root, path))
    if (step === undefined) return undefined
    const byId = (content) => {
      const { lines, entries } = parseMemory(content)
      return Map.groupBy(entries.map(entry => ({ ...entry, raw: lines[entry.line] })), entryId)
    }
    const before = byId(await readTextAsync(path))
    const after = byId(step.text)
    const changes = [...new Set([...before.keys(), ...after.keys()])].flatMap((id) => {
      // Older entries derive a short id from their text, so several can share one.
      const added = [...after.get(id) ?? []]
      const removed = (before.get(id) ?? []).filter((entry) => {
        const same = added.findIndex(next => next.raw === entry.raw)
        if (same < 0) return true
        added.splice(same, 1)
        return false
      })
      return Array.from({ length: Math.max(removed.length, added.length) }, (_, i) => ({ before: removed[i]?.raw, after: added[i]?.raw }))
    })
    const [change] = changes
    if (row.file === MAIN && ['add', 'remove', 'replace'].includes(row.op) && changes.length === 1 && change.before === row.before && change.after === row.after) return undefined
    return changes
  }

  async function publish({ op, scope, steps, row, signal, pin, beforeCommit }) {
    const lease = captureWriteLease('memory')
    const roomId = scope.startsWith('group:') ? scope.slice(6) : roomIdOf(row.session)
    if (roomId !== undefined) {
      const introduced = [row.actorName]
      if (pin === undefined) introduced.push(row.after)
      else {
        const previous = splitMeta(row.before)
        const next = splitMeta(row.after)
        if (previous.meta.id !== next.meta.id) introduced.push(next.meta.id)
        if (previous.meta.pinned !== next.meta.pinned) introduced.push(next.meta.pinned)
      }
      for (const step of steps) {
        if (step.action !== 'write' || !step.path.endsWith('.md')) continue
        const path = inside(root, step.path)
        const previous = Map.groupBy((await readTextAsync(path)).split('\n'), line => line)
        if (!await existsAsync(path)) introduced.push(basename(path))
        for (const line of step.text.split('\n')) {
          if (previous.get(line)?.pop()) continue
          if (pin !== undefined && line === row.after && basename(path) === row.file && previous.get(row.before)?.pop()) continue
          introduced.push(line)
        }
      }
      await checkGroupMemoryWrite(groupScope(roomId), introduced)
    }
    const id = randomUUID()
    const time = nextRowTime()
    const record = pendingRecord({ id, time, op, scope, steps, row: { ...row, mainChanges: await mainChangesAsync(scope, steps, row) } })
    // The record has to be readable back, so its size is checked before the change
    // is accepted: a record that cannot be read would stop the memory for good.
    const text = serializePending(record)
    const pendingFile = pendingPath(root)
    const pendingDir = resolve(dirname(pendingFile))
    const pendingParent = dirname(pendingDir)
    const commitGuard = signal === undefined && beforeCommit === undefined ? undefined : () => {
      if (signal !== undefined) {
        signal.throwIfAborted()
        if (!reviewOn()) throw new DOMException('Automatic memory review is off', 'AbortError')
      }
      beforeCommit?.()
    }
    const pendingCreated = await writeText(pendingFile, text, commitGuard, lease)
    const pendingDirs = new Set()
    collectMemoryDirs(pendingDirs, pendingDir)
    if (pendingParent !== pendingDir) pendingDirs.add(pendingParent)
    collectCreatedDirs(pendingDirs, pendingCreated, pendingDir)
    try {
      for (const dir of pendingDirs) {
        assertWriteLease(lease, 'memory')
        await syncDir(dir)
      }
      await applySteps(steps, lease)
      await journalRow(record.row, lease)
      droppedCache.clear()
      assertWriteLease(lease, 'memory')
      await unlink(pendingFile).catch(error => { if (error?.code !== 'ENOENT') throw error })
      await syncDir(pendingDir)
    } catch (error) {
      rt.warn('ds-bot: memory change %s is pending: %s', id, error)
      throw error
    }
  }

  // Finishes the changes that were interrupted: the files they touch, then the rows
  // that go with them. A change that was already finished is not finished again, so
  // its row is not written twice.
  async function recoverPending() {
    if (!canWriteNow()) return
    const lease = captureWriteLease('memory/recover')
    const record = await readPendingAsync(root)
    if (record === undefined) return
    const pendingFile = pendingPath(root)
    const pendingDir = resolve(dirname(pendingFile))
    const pendingParent = dirname(pendingDir)
    // Enforce the WAL durability barrier before replaying any mutations: a
    // pending.json readable from page cache after an earlier publish syncDir EIO
    // is not durable yet.
    assertWriteLease(lease, 'memory/recover')
    await syncFile(pendingFile)
    assertWriteLease(lease, 'memory/recover')
    await syncDir(pendingDir)
    if (pendingParent !== pendingDir) {
      assertWriteLease(lease, 'memory/recover')
      await syncDir(pendingParent)
    }
    assertWriteLease(lease, 'memory/recover')
    await applySteps(record.steps, lease)
    await journalRow(record.row, lease)
    droppedCache.clear()
    assertWriteLease(lease, 'memory/recover')
    await unlink(pendingFile).catch(error => { if (error?.code !== 'ENOENT') throw error })
    await syncDir(pendingDir)
  }

  // The recovery runs in the writer's line, so it never runs beside a change that is
  // being published.
  const recover = () => queued(recoverPending)
  // A read waits for the writer's line, so it reads files that are whole.
  const settled = (read) => queued(async () => {
    await recoverPending()
    return await read()
  })

  // A change that was interrupted is finished when the host starts, and orphaned
  // snapshots from settled tasks or retired segments are pruned once loaded.
  let snapshotPruneStopped = false
  /** @type {Set<Promise<unknown>>} */
  const activePrunes = new Set()
  // Per-session-stem serialization for snapshot `.md` / `.seen` disk mutations so
  // `pruneSnapshotsAsync()` never unlinks a snapshot concurrently being written or activated.
  /** @type {Map<string, Promise<unknown>>} */
  const snapshotOps = new Map()
  const pruneInBackground = () => pruneSnapshotsAsync().catch(error => rt.warn('ds-bot: memory snapshot cleanup failed: %s', error))
  ctx.effect(() => {
    void rt.load().then(async () => {
      if (snapshotPruneStopped) return
      await recover()
      if (snapshotPruneStopped) return
      await pruneInBackground()
    }).catch(error => rt.warn('ds-bot: memory recovery failed: %s', error?.message ?? error))
    const timer = setInterval(() => void pruneInBackground(), SNAPSHOT_PRUNE_MS)
    timer.unref?.()
    return async () => {
      snapshotPruneStopped = true
      clearInterval(timer)
      await Promise.allSettled([...activePrunes, ...snapshotOps.values()])
      if (activePrunes.size > 0 || snapshotOps.size > 0) {
        await Promise.allSettled([...activePrunes, ...snapshotOps.values()])
      }
    }
  }, 'ds-bot: memory recovery')

  // Checked when the write runs: a Bot or group chat deleted after the write was
  // queued has its memory archived already, and writing would bring the folder back;
  // nor does a deleted Bot write the team memory, or one no longer Main Bot or group
  // admin, or a group's memory once it has left the group.
  const writable = (scope, actor) => {
    captureWriteLease('memory')
    const botActor = actor?.id === 'user' ? undefined : actor?.id
    const gone = [scope.kind === 'bot' ? scope.botId : undefined, botActor].some(id => id !== undefined && rt.botOf(id) === undefined)
    if (gone) throw Object.assign(new Error('That Bot has been deleted'), { code: GONE })
    if (scope.kind === 'group' && rt.roomOf(scope.roomId) === undefined) throw Object.assign(new Error('That group chat has been deleted'), { code: GONE })
    const denied = botActor === undefined ? undefined : writeDenied(scope, botActor)
    if (denied !== undefined) throw Object.assign(new Error(denied), { code: DENIED })
  }

  // ---------------------------------------------------------------------------
  // Who may do what. A Bot reads and writes its own memory and reads the team's;
  // Main Bots and the admins of a group also write the team's; Main Bots read and
  // write every Bot's. The members of a group chat read and write its memory, and
  // only from their conversations in that group. The user may do everything from
  // the memory panel.

  const writesTeam = botId => rt.isMain(botId) || Object.values(state.rooms).some(room => room.admin === botId)

  // `raw` names a scope: "own", "group", "team", or a Bot. Undefined for the default.
  // "group" is the group the caller speaks in, so no other group's memory can be named.
  function namedScope(raw, botId, roomId) {
    const value = unquote(raw)
    if (value === '') return {}
    if (/^(own|me|mine|self|yours?|自己|我)$/i.test(value)) return { scope: ownScope(botId) }
    if (/^(group|this group|群|本群|群聊)$/i.test(value)) {
      return roomId === undefined ? { error: 'There is no group memory here: scope "group" is for the group chat you speak in, from your conversation there.' } : { scope: groupScope(roomId) }
    }
    if (/^(team|团队|共享)$/i.test(value)) return { scope: TEAM }
    const bot = rt.findBot(value)
    if (bot === undefined) return { error: `No Bot named ${value}. scope is "own", ${roomId === undefined ? '' : '"group", '}"team", or a Bot's name.` }
    return { scope: ownScope(bot.id) }
  }
  function writeDenied(scope, botId) {
    if (scope.kind === 'team') return writesTeam(botId) ? undefined : 'Only Main Bots and group admins write the team memory. Ask a Main Bot with delegate_work what the team should know.'
    if (scope.kind === 'group') return rt.roomOf(scope.roomId)?.members.includes(botId) ? undefined : 'Only the members of a group chat write its memory.'
    if (scope.botId !== botId && rt.isPrivate(scope.botId)) return 'That Bot is private. Ask the user to share what you need.'
    if (scope.botId !== botId && !rt.isMain(botId)) return 'Only a Main Bot can change another Bot\'s memory. Use delegate_work or note_bot to tell that Bot instead.'
    return undefined
  }
  const labelOf = (scope, botId) => (scope.kind === 'team' ? 'the team memory' : scope.kind === 'group' ? 'the group memory' : scope.botId === botId ? 'your memory' : `${rt.botOf(scope.botId)?.name ?? 'that Bot'}'s memory`)

  // The words an entry may not hold.
  const secretEntry = text => (rt.redactSecrets?.(text) ?? text) !== text || looksSecret(text)
  const EMPTY_ENTRY = 'Write the entry to save.'
  function entryProblem(text) {
    if (text === '') return EMPTY_ENTRY
    if (text.length > MEMORY_LIMITS.entry) return `An entry holds at most ${MEMORY_LIMITS.entry} characters; this one has ${text.length}. Keep one fact per entry, or save the details as several entries in a topic.`
    if (secretEntry(text)) return 'This looks like a key, token, password, or ID number, which memory never keeps. Keys go to request_secret.'
    return undefined
  }
  const groupMemoryMask = roomId => rt.groupVaultMask?.(rt.sessionOfRoom(rt.roomOf(roomId)))
  const projectMemory = (roomId, value) => roomId === undefined ? value
    : rt.redactGroupVault?.(rt.sessionOfRoom(rt.roomOf(roomId)), value) ?? value
  const memoryMessageKinds = new Set([OWN_MEMORY_SOURCE, GROUP_MEMORY_SOURCE, MEMORY_RECALL_SOURCE, MEMORY_UPDATE_SOURCE])
  const projectMemoryMessage = (roomId, message) => {
    if (!memoryMessageKinds.has(message?.source?.kind)) return message
    const content = Array.isArray(message.content) ? message.content.map(block => {
      if (block?.type !== 'text') return block
      const text = projectMemory(roomId, block.text)
      return text === block.text ? block : { ...block, text }
    }) : undefined
    const sections = Array.isArray(message.source.sections) ? message.source.sections.map(section => {
      if (section === null || typeof section !== 'object') return section
      const text = projectMemory(roomId, section.text)
      return text === section.text ? section : { ...section, text }
    }) : undefined
    if (!content?.some((block, index) => block !== message.content[index])
      && !sections?.some((section, index) => section !== message.source.sections[index])) return message
    return { ...message, ...(content === undefined ? {} : { content }), source: { ...message.source, ...(sections === undefined ? {} : { sections }) } }
  }
  const projectMemorySection = (sessionId, text) => {
    const roomId = roomIdOf(sessionId)
    if (roomId === undefined) return text
    const at = [OWN_HEADING, GROUP_HEADING].map(mark => text.indexOf(mark)).filter(index => index >= 0)
    if (at.length === 0) return text
    const start = Math.min(...at)
    return text.slice(0, start) + projectMemory(roomId, text.slice(start))
  }
  async function checkGroupMemoryWrite(scope, strings) {
    if (scope.kind !== 'group') return
    await rt.loadSecrets?.()
    if (rt.groupVaultUnavailable?.()) throw Object.assign(new Error('Unlock the vault before changing group memory.'), { code: REFUSED })
    const mask = groupMemoryMask(scope.roomId)
    if (mask !== undefined && strings.some(text => typeof text === 'string' && mask(text) !== text)) {
      throw Object.assign(new Error('Group memory cannot keep vault details.'), { code: REFUSED })
    }
  }

  // ---------------------------------------------------------------------------
  // Changes. Each runs alone, rereads the files, and returns what changed.

  // Memory never refuses a fact for lack of room. MEMORY.md is what every conversation
  // reads, so past its size the oldest entries move to a topic, in the same change, and
  // bot_recall still finds them. A topic is only as long as one bot_recall can read; a full one
  // continues in `<name>-2`.
  const bodyOf = lines => bodySize(parseMemory(joinLines(lines)))
  const sizeNote = (file, scope) => (file.topic === undefined ? `${MAIN}: ${bodySize(file)} of ${mainLimit(scope)} characters` : `${file.file}: ${file.content.length} of ${MEMORY_LIMITS.topic} characters`)

  const overflowName = at => (at === 1 ? OVERFLOW : `${OVERFLOW}-${at}`)
  function placeMoved(files, moved) {
    const placed = new Map()
    let at = 1
    let size = files.find(file => file.topic === overflowName(at))?.content.length ?? 0
    for (const line of moved) {
      while (size > 0 && size + line.length + 1 > MEMORY_LIMITS.topic) {
        at += 1
        size = files.find(file => file.topic === overflowName(at))?.content.length ?? 0
      }
      placed.set(overflowName(at), [...placed.get(overflowName(at)) ?? [], line])
      size += line.length + 1
    }
    return placed
  }

  // `keep` is the line this change writes, which is not the one to move.
  function makeRoom(files, scope, lines, keep) {
    const main = files[0]
    const limit = mainLimit(scope)
    let kept = lines
    let moved = []
    let placed = new Map()
    const linked = () => [...placed.keys()].filter(name => !main.links.includes(name)).reduce((list, name) => addLink(list, name), kept)
    // Every change heals a file that is already past its size — edited by hand, or
    // written before the limit was lowered. The loop itself only runs while the counted
    // body is over the limit, so a write that shrinks but still leaves it over moves its
    // oldest entries to a topic, where bot_recall finds them: nothing is lost.
    while (bodyOf(linked()) > limit) {
      const entries = parseMemory(joinLines(kept)).entries.filter(entry => kept[entry.line] !== keep && !isPinned(entry))
      if (entries.length === 0) break
      const age = entry => (isExpired(entry, today()) ? '' : String(entry.meta.added ?? ''))
      const oldest = entries.reduce((a, b) => (age(b) < age(a) ? b : a))
      moved = [...moved, kept[oldest.line]]
      kept = kept.filter((_line, at) => at !== oldest.line)
      placed = placeMoved(files, moved)
    }
    const steps = [...placed].map(([name, entries]) => {
      const file = files.find(item => item.topic === name)
      const base = file === undefined || file.lines.length === 0 ? parseMemory(`# ${name}\n`).lines : file.lines
      return writeStep(join(dirOf(scope), `${name}.md`), joinLines(entries.reduce(insertEntry, base)))
    })
    return { lines: linked(), moved, steps, topics: [...placed.keys()] }
  }
  const movedNote = room => (room.moved.length === 0 ? '' : ` MEMORY.md was at its size, so ${room.moved.length === 1 ? 'its oldest entry' : `its ${room.moved.length} oldest entries`} moved to ${room.topics.map(name => `[[${name}]]`).join(', ')}, where bot_recall finds ${room.moved.length === 1 ? 'it' : 'them'}.`)
  const movedRow = room => (room.moved.length === 0 ? {} : { moved: room.moved, movedTo: room.topics.map(name => `${name}.md`) })

  function overflowTopic(files, length) {
    // Reuse an existing earlier / earlier-N topic with room before opening a new
    // overflow bucket so topic count never grows past the cap unnecessarily.
    const existing = files
      .filter(item => item.topic === OVERFLOW || /^earlier-(?:[2-9]|[1-9]\d+)$/.test(item.topic ?? ''))
      .sort((a, b) => {
        const num = name => (name === OVERFLOW ? 1 : Number(name.slice(OVERFLOW.length + 1)))
        return num(a.topic) - num(b.topic)
      })
    const fit = existing.find(file => file.content.length + length + 1 <= MEMORY_LIMITS.topic)
    if (fit !== undefined) return fit.topic
    for (let at = 1; ; at += 1) {
      const name = overflowName(at)
      if (!files.some(item => item.topic === name)) return name
    }
  }

  // The topic an entry goes in. Past the topic cap for a Bot or group, new or full
  // topics spill into [[earlier]] (or earlier-2, …) instead of resident MEMORY.md.
  function roomInTopic(files, scope, topic, length) {
    if (topic === undefined) return undefined
    for (let at = 1; ; at += 1) {
      const name = at === 1 ? topic : `${topic}-${at}`
      const file = files.find(item => item.topic === name)
      if (file === undefined) {
        if (scope.kind !== 'team' && files.length - 1 >= MEMORY_LIMITS.topics) return overflowTopic(files, length)
        return name
      }
      if (file.content.length + length + 1 <= MEMORY_LIMITS.topic) return name
    }
  }
  const capital = text => text[0].toUpperCase() + text.slice(1)
  const allEntries = files => files.flatMap(file => file.entries.map(entry => ({ ...entry, file })))
  const actorOf = actor => ({ actor: actor.id, actorName: actor.name, ...(actor.auto ? { auto: true } : {}), ...(actor.session ? { session: actor.session } : {}) })

  // The latest change to a Bot's memory or a group's, by bot_remember, bot_forget, or the
  // memory review; a team change counts for the Bot that made it. The conversation
  // header shows it once.
  /** @type {Map<string, {at:number, op:string, text:string}>} */
  const news = new Map()
  const noteNews = (scope, actor, op, line) => {
    if (actor.id === 'user') return
    const id = scope.kind === 'team' ? actor.id : scope.kind === 'group' ? scope.roomId : scope.botId
    if (rt.botOf(id) === undefined && rt.roomOf(id) === undefined) return
    news.set(id, { at: Date.now(), op, text: splitMeta(String(line ?? '').replace(/^- /, '')).text.slice(0, NEWS_TEXT_MAX) })
  }

  function addEntry(change) {
    return queued(async () => {
      await recoverPending()
      return addEntryNow(change)
    })
  }

  // Shared insertion + MEMORY.md overflow helper used by both addEntryNow and
  // memoryRestore so restoring into a topic (such as earlier.md) sees the newly
  // inserted line before makeRoom runs and never gets clobbered by overflow writes.
  function insertWithRoom(files, scope, target, line) {
    const main = files[0]
    const base = target.lines.length > 0 ? target.lines : parseMemory(target === main ? EMPTY_MAIN : `# ${target.topic}\n`).lines
    const written = insertEntry(base, line)
    const mainLines = main.lines.length > 0 ? main.lines : parseMemory(EMPTY_MAIN).lines
    // What the overflow writes sees this entry, in case the two are the same topic.
    const seen = target === main ? files : [...files.filter(file => file !== target), { ...target, ...parseMemory(joinLines(written)), content: joinLines(written) }]
    const room = makeRoom(seen, scope, target === main ? written : target.topic !== undefined && !main.links.includes(target.topic) ? addLink(mainLines, target.topic) : mainLines, target === main ? line : undefined)
    const targetRel = relativePath(root, target.path)
    const roomWritesTarget = room.steps.some(step => step.path === targetRel)
    const steps = target === main
      ? [writeStep(main.path, joinLines(room.lines))]
      : [...(roomWritesTarget ? [] : [writeStep(target.path, joinLines(written))]), ...(room.lines === mainLines ? [] : [writeStep(main.path, joinLines(room.lines))])]
    return { written, room, steps: [...steps, ...room.steps] }
  }

  async function addEntryNow({ scope, topic, text, meta, actor, label, moving = false, signal }) {
    writable(scope, actor)
    await checkGroupMemoryWrite(scope, [topic, text])
    const files = await loadScopeAsync(scope)
    const entries = allEntries(files)
    const same = entries.find(entry => squash(entry.text) === squash(text))
    const rawLine = formatEntry(text, { id: meta.id ?? newEntryId(entries), ...meta })
    if (same !== undefined) {
      // An exact copy lets a move finish after its destination was saved before a restart.
      if (moving && (formatEntry(same.text, { id: same.meta.id, ...same.meta }) !== rawLine || (scope.kind === 'team' && same.file.topic === undefined))) {
        throw new Error('The destination already has this entry with different details.')
      }
      return { changed: false, file: same.file, message: `Already in ${label} (${fileName(same.file)}): "${same.text}". Nothing changed.` }
    }
    // A write that is not the user's own — a Bot saving for itself or the memory
    // review writing on its own — does not silently re-add what memory dropped
    // within the guard window. The exact-copy case above already returned, so a
    // hit here is always a re-add under the window.
    if (actor?.id !== 'user') {
      const dropped = await readdGuardedAsync(scope, text)
      if (dropped !== undefined) throw readdRefusal(dropped)
    }
    const id = moving && meta.id !== undefined && entries.some(entry => entryId(entry) === meta.id)
      ? newEntryId(entries)
      : (meta.id ?? newEntryId(entries))
    const { id: _metaId, ...restMeta } = meta
    const line = formatEntry(text, { id, ...restMeta })
    const main = files[0]
    const name = roomInTopic(files, scope, topic, line.length)
    let target = name === undefined ? main : files.find(file => file.topic === name)
    const fresh = target === undefined
    if (fresh) target = { topic: name, file: `${name}.md`, path: join(dirOf(scope), `${name}.md`), content: '', ...parseMemory(`# ${name}\n`) }
    const { written, room, steps } = insertWithRoom(files, scope, target, line)
    await publish({ op: 'add', scope: scopeKey(scope), steps, row: { op: 'add', scope: scopeKey(scope), file: target.file, ...actorOf(actor), after: line, ...movedRow(room) }, signal })
    noteNews(scope, actor, 'add', line)
    const where = target === main ? MAIN : fresh ? `the new topic [[${name}]], linked from MEMORY.md` : `topic [[${name}]]`
    const after = target === main ? room.lines : written
    return { changed: true, file: target, message: `Saved to ${label}, in ${where} (${sizeNote({ ...target, ...parseMemory(joinLines(after)), content: joinLines(after) }, scope)}).${movedNote(room)}` }
  }

  // `topic` narrows where to look; undefined looks in every file of the scope.
  // `wanted` may be a user-facing query string (fuzzy `matchEntries`) or an exact-identity
  // target `{ id, text, hasMetaId }` from internal callers like `applyReview`.
  function findOne(files, topic, wanted, label) {
    const pool = topic === undefined ? files : files.filter(file => file.topic === topic)
    const missing = message => Object.assign(new Error(message), { code: NO_MATCH })
    if (topic !== undefined && pool.length === 0) throw missing(`${capital(label)} has no topic [[${topic}]].`)
    const entries = allEntries(pool)
    let found
    let shown
    if (wanted !== null && typeof wanted === 'object') {
      const targetId = typeof wanted.id === 'string' ? wanted.id.toLowerCase() : undefined
      const targetText = typeof wanted.text === 'string' ? squash(wanted.text) : undefined
      found = entries.filter(entry =>
        (targetId === undefined || entryId(entry) === targetId)
        && (targetText === undefined || squash(entry.text) === targetText))
      if (found.length === 0 && targetId !== undefined && wanted.hasMetaId === true) {
        found = entries.filter(entry => entry.meta?.id === targetId)
      }
      shown = String(wanted.text ?? wanted.id ?? '').slice(0, 80)
    } else {
      found = matchEntries(entries, wanted)
      shown = String(wanted ?? '').slice(0, 80)
    }
    if (found.length === 0) throw missing(`No entry in ${label}${topic ? ` (topic [[${topic}]])` : ''} matches "${shown}". bot_recall shows what is saved.`)
    if (found.length > 1) throw missing(`"${shown}" matches ${found.length} entries in ${label}; quote more of the one you mean:\n${found.slice(0, 8).map(entry => `- ${entry.text} (${fileName(entry.file)})`).join('\n')}`)
    return found[0]
  }

  // The entry keeps its place; `topic` only narrows where to look.
  function replaceEntry({ scope, topic, match, text, meta, actor, label, topicOnly = false, signal, select }) {
    return queued(async () => {
      await recoverPending()
      writable(scope, actor)
      await checkGroupMemoryWrite(scope, [text])
      const files = await loadScopeAsync(scope)
      const old = select === undefined ? findOne(files, topic, match, label) : await select(files)
      if (topicOnly && old.file.topic === undefined) throw Object.assign(new Error('Changing a team entry that every conversation reads requires always: true.'), { code: DENIED })
      const duplicate = allEntries(files).find(entry => squash(entry.text) === squash(text) && !(entry.file === old.file && entry.line === old.line))
      if (duplicate !== undefined) {
        throw Object.assign(new Error(`Already in ${label} (${fileName(duplicate.file)}): "${duplicate.text}". Remove the old entry instead of duplicating it.`), { code: REFUSED })
      }
      // The new text faces the same re-add guard an add does: replacing one entry
      // with what memory dropped is the same laundering in another shape. An edit
      // that merely goes back and forth between two live versions never matches,
      // because the guard only reads removals, never a replace's before-line.
      if (actor?.id !== 'user') {
        const dropped = await readdGuardedAsync(scope, text, { liveInputs: [{ id: entryId(old), text: old.text }] })
        if (dropped !== undefined) throw readdRefusal(dropped)
      }
      const hasUntil = Object.hasOwn(meta, 'until')
      const keptUntil = !hasUntil && old.meta.until !== undefined ? { until: old.meta.until } : {}
      // A replace changes the fact, not where the entry came from: the day it was saved,
      // the session it came from and the actor that wrote it stay on the line, and the
      // change itself is recorded as `updated`. Written over, the old values survived only
      // in journal.jsonl, so a batch of updates lost the provenance of every entry it
      // touched (#3389). A change a person makes in the panel still records the panel as
      // its source: that is where this text came from.
      const keptFrom = {}
      if (old.meta.added !== undefined) keptFrom.added = old.meta.added
      if (actor?.id !== 'user') {
        for (const key of ['source', 'by']) if (old.meta[key] !== undefined) keptFrom[key] = old.meta[key]
      }
      const nextMeta = { id: entryId(old), ...keptUntil, ...meta, ...keptFrom, ...(old.meta.pinned === undefined ? {} : { pinned: old.meta.pinned }) }
      if (hasUntil && (meta.until === undefined || meta.until === null || meta.until === '')) delete nextMeta.until
      if (squash(text) !== squash(old.text)) nextMeta.updated = today()
      const line = formatEntry(text, nextMeta)
      const lines = [...old.file.lines]
      const before = lines[old.line]
      lines[old.line] = line
      const room = old.file.topic === undefined ? makeRoom(files, scope, lines, line) : { lines, moved: [], steps: [], topics: [] }
      await publish({
        op: 'replace',
        scope: scopeKey(scope),
        steps: [writeStep(old.file.path, joinLines(room.lines)), ...room.steps],
        row: { op: 'replace', scope: scopeKey(scope), file: old.file.file, ...actorOf(actor), before, after: line, ...movedRow(room) },
        signal,
      })
      noteNews(scope, actor, 'replace', line)
      return { changed: true, file: old.file, message: `Updated in ${label} (${fileName(old.file)}): "${old.text}" is now "${text}".${movedNote(room)}` }
    })
  }

  function removeEntry({ scope, topic, match, actor, label, topicOnly = false, signal, select }) {
    return queued(async () => {
      await recoverPending()
      writable(scope, actor)
      const files = await loadScopeAsync(scope)
      const old = select === undefined ? findOne(files, topic, match, label) : await select(files)
      if (topicOnly && old.file.topic === undefined) {
        throw Object.assign(new Error('Removing a team entry that every conversation reads requires always: true. Pass always: true only if you intend to delete an always-loaded entry from team MEMORY.md.'), { code: DENIED })
      }
      return removeEntryNow({ scope, files, old, actor, label, signal })
    })
  }

  async function removeEntryNow({ scope, files, old, actor, label, signal }) {
    const before = old.file.lines[old.line]
    const lines = old.file.lines.filter((_line, index) => index !== old.line)
    // A topic left with nothing but its title (or `> about` note) goes, and so does its link.
    const empty = old.file.topic !== undefined && isEmptyTopic(lines)
    const steps = []
    if (empty) {
      steps.push(removeStep(old.file.path))
      const main = files[0]
      if (main.links.includes(old.file.topic)) steps.push(writeStep(main.path, joinLines(removeLink(main.lines, old.file.topic))))
    } else {
      steps.push(writeStep(old.file.path, joinLines(lines)))
    }
    await publish({
      op: 'remove',
      scope: scopeKey(scope),
      steps,
      row: { op: 'remove', scope: scopeKey(scope), file: old.file.file, ...actorOf(actor), before, ...(empty ? { removedTopic: true } : {}) },
      signal,
    })
    noteNews(scope, actor, 'remove', before)
    return { changed: true, file: old.file, message: `Removed from ${label} (${fileName(old.file)}): "${old.text}", all of it, so save again with bot_remember any part that is still true. The change log keeps a copy.${empty ? ` The topic [[${old.file.topic}]] was empty, so it is gone too.` : ''}` }
  }

  // A deleted Bot's memory moves to the archive, whole.
  function archiveBotMemory(botId) {
    const bot = rt.botOf(botId)
    const sessions = [botId, rt.chatOf(botId), ...(bot?.segments ?? []).map(segment => segment.sessionId), ...(bot?.tasks ?? []).map(task => task.sessionId), ...openSessions(bot), ...rt.groupSessionsOf(botId)].filter(Boolean)
    for (const sessionId of sessions) renewMemory(sessionId)
    forgetBotReview?.(sessions)
    forgetTidyScope?.(scopeKey(ownScope(botId)))
    const dir = dirOf(ownScope(botId))
    summaries.delete(botId)
    summaryFailures.delete(botId)
    news.delete(botId)
    windows.delete(botId)
    contextRuntime.clearWindowCache()
    mainCache.delete(dir)
    recallCache.delete(dir)
    tailsRead.delete(join(dir, 'journal.jsonl'))
    return queued(async () => {
      if (!canWriteNow()) return
      const lease = captureWriteLease('memory/archive')
      // A change that was interrupted is finished first, so the archive holds it.
      await recoverPending()
      assertWriteLease(lease, 'memory/archive')
      await unlink(join(root, 'summaries', `${safeId(botId)}.json`)).catch(() => {})
      if (!await existsAsync(dir)) {
        mainCache.delete(dir)
        recallCache.delete(dir)
        await pruneSnapshotsAsync()
        return
      }
      const name = `${safeId(botId)}-${new Date().toISOString().replace(/[:.]/g, '-')}`
      assertWriteLease(lease, 'memory/archive')
      await mkdir(join(root, 'archive'), { recursive: true })
      assertWriteLease(lease, 'memory/archive')
      await rename(dir, join(root, 'archive', name))
      mainCache.delete(dir)
      recallCache.delete(dir)
      tailsRead.delete(join(dir, 'journal.jsonl'))
      await pruneSnapshotsAsync()
      // The memory is in the archive from here: a log row that cannot be written must not
      // hide where it went, which the privacy guard needs to keep a private archive closed.
      await journalRow({ id: randomUUID(), time: nextRowTime(), op: 'archive', scope: scopeKey(ownScope(botId)), actor: 'user', actorName: 'user', botName: bot?.name, to: `archive/${name}` }, lease)
        .catch(error => rt.warn('ds-bot: archive of the memory of %s not logged: %s', bot?.name ?? botId, error))
      return join(root, 'archive', name)
    }).catch(error => rt.warn('ds-bot: memory of %s not archived: %s', bot?.name ?? botId, error))
  }

  // A deleted group chat's memory moves to the archive, whole. Called before the
  // group's Sessions leave the state, whose snapshots go with them.
  function archiveGroupMemory(room) {
    const sessions = [rt.sessionOfRoom(room), ...(room.parts ?? []).map(segment => segment.sessionId), ...Object.values(room.sessions ?? {}), ...Object.values(room.segments ?? {}).flat().map(segment => segment.sessionId)].filter(Boolean)
    for (const sessionId of sessions) renewMemory(sessionId)
    forgetGroupReview?.(room.id, sessions)
    forgetTidyScope?.(scopeKey(groupScope(room.id)))
    const dir = dirOf(groupScope(room.id))
    summaries.delete(room.id)
    summaryFailures.delete(room.id)
    news.delete(room.id)
    mainCache.delete(dir)
    recallCache.delete(dir)
    tailsRead.delete(join(dir, 'journal.jsonl'))
    return queued(async () => {
      if (!canWriteNow()) return
      const lease = captureWriteLease('memory/archive')
      // A change that was interrupted is finished first, so the archive holds it.
      await recoverPending()
      assertWriteLease(lease, 'memory/archive')
      await unlink(summaryPath(room.id)).catch(() => {})
      if (!await existsAsync(dir)) {
        mainCache.delete(dir)
        recallCache.delete(dir)
        await pruneSnapshotsAsync()
        return
      }
      const name = `group-${safeId(room.id)}-${new Date().toISOString().replace(/[:.]/g, '-')}`
      assertWriteLease(lease, 'memory/archive')
      await mkdir(join(root, 'archive'), { recursive: true })
      assertWriteLease(lease, 'memory/archive')
      await rename(dir, join(root, 'archive', name))
      mainCache.delete(dir)
      recallCache.delete(dir)
      tailsRead.delete(join(dir, 'journal.jsonl'))
      await pruneSnapshotsAsync()
      await journalRow({ id: randomUUID(), time: nextRowTime(), op: 'archive', scope: scopeKey(groupScope(room.id)), actor: 'user', actorName: 'user', groupName: room.name, to: `archive/${name}` }, lease)
    }).catch(error => rt.warn('ds-bot: memory of group %s not archived: %s', room.name, error))
  }

  // ---------------------------------------------------------------------------
  // The prompt section, frozen per Session.

  // What a Bot's model leaves room for, resolved through the shared ContextRuntime
  // window resolver so parts.js, memory.js, and channel.js always agree.
  const contextRuntime = rt.contextRuntime ?? ensureContextRuntime(rt)
  const windows = new Map()
  async function noteWindow(bot, sessionId) {
    const route = await modelFor(bot).catch(() => undefined)
    if (route === undefined) {
      windows.delete(bot.id)
      return
    }
    const sid = sessionId ?? rt.chatOf?.(bot.id) ?? bot.id
    const resolved = await contextRuntime.resolveWindow(sid, { route, cacheMs: WINDOW_ASK_MS }).catch(() => undefined)
    if (resolved === undefined || resolved.source === 'default' || !(resolved.window > 0)) {
      windows.delete(bot.id)
      return
    }
    windows.set(bot.id, linesFor({ window: resolved.window, reserve: resolved.reserve }).usable)
  }
  const windowUsable = bot => windows.get(bot.id)
  const windowTokens = (bot) => {
    const usable = windows.get(bot.id)
    return usable === undefined ? undefined : Math.floor(usable * WINDOW_SHARE)
  }
  const OMITTED_ENTRIES_MARK = 'more entries are saved here; bot_recall finds them.'
  function shownEntries(file, topics, budget) {
    const day = today()
    const entries = file.entries.filter(entry => !isExpired(entry, day))
    const omitted = count => `(${count} ${OMITTED_ENTRIES_MARK})`
    const omittedTopics = count => `(${count} more ${count === 1 ? 'topic is' : 'topics are'} saved here; call bot_recall with no arguments to list them.)`
    if (budget === undefined) {
      const lines = entries.length > 0 ? entries.map(promptEntry) : ['(nothing saved yet)']
      return [...lines, ...topics]
    }
    // Reserve a compact slice of the resident budget for topic links (at least enough for
    // one bare topic link plus the omitted-topics notice when topics exist) so a full
    // MEMORY.md never drops all topic pointers and their notice silently.
    const topicsTotal = topics.reduce((sum, line) => sum + estimateTokens(line) + 1, 0)
    const firstBare = topics.length === 0 ? '' : topics[0].replace(/: .+$/, '')
    const minTopicNeed = topics.length === 0
      ? 0
      : Math.min(topicsTotal, estimateTokens(firstBare) + 1 + (topics.length > 1 ? estimateTokens(omittedTopics(topics.length - 1)) + 1 : 0))
    const topicReserve = topics.length === 0
      ? 0
      : Math.min(topicsTotal, Math.min(Math.floor(budget * 0.5), Math.max(Math.floor(budget * 0.25), minTopicNeed)))
    const entryBudget = Math.max(0, budget - topicReserve)
    let { shown, left } = fitWindow(entries, entryBudget, estimateTokens)
    if (left > 0) ({ shown, left } = fitWindow(entries, Math.max(0, entryBudget - estimateTokens(omitted(entries.length)) - 1), estimateTokens))
    const lines = shown.map(promptEntry)
    if (left > 0) lines.push(omitted(left))
    if (entries.length === 0) lines.push('(nothing saved yet)')
    // Unused entry budget flows back to topics; verify exact joined token cost stays within
    // budget, falling back to bare `Topic [[name]]` when an `about` note is too long.
    let shownTopics = 0
    for (let i = 0; i < topics.length; i += 1) {
      const full = topics[i]
      const bare = full.replace(/: .+$/, '')
      const rest = topics.length - (i + 1)
      const tail = rest > 0 ? [omittedTopics(rest)] : []
      const picked = estimateTokens([...lines, full, ...tail].join('\n')) <= budget
        ? full
        : bare !== full && estimateTokens([...lines, bare, ...tail].join('\n')) <= budget
          ? bare
          : undefined
      if (picked === undefined) break
      lines.push(picked)
      shownTopics += 1
    }
    const leftTopics = topics.length - shownTopics
    if (leftTopics > 0) {
      const note = omittedTopics(leftTopics)
      if (estimateTokens([...lines, note].join('\n')) <= budget) lines.push(note)
    }
    return lines
  }
  const topicLine = (scope) => {
    const dir = dirOf(scope)
    return topicNames(scope).map((name) => {
      const about = scope.kind === 'team' ? '' : topicAbout(parseMemory(readFileSync(join(dir, `${name}.md`), 'utf8')))
      return `Topic [[${name}]]${about === '' ? '' : `: ${about}`}`
    })
  }
  const topicLineAsync = async (scope) => {
    const dir = dirOf(scope)
    const names = await topicNamesAsync(scope)
    if (scope.kind === 'team') return names.map(name => `Topic [[${name}]]`)
    return mapLimited(names, MEMORY_IO_CONCURRENCY, async (name) => {
      const about = topicAbout(parseMemory(await readFile(join(dir, `${name}.md`), 'utf8')))
      return `Topic [[${name}]]${about === '' ? '' : `: ${about}`}`
    })
  }
  // The prompt section reads on its own: it may not throw, or one unreadable memory
  // would fail the whole turn. The unreadable file shows as a line instead of entries.
  const sectionRead = (path) => {
    try {
      return { text: readFileSync(path, 'utf8') }
    } catch (error) {
      if (error?.code === 'ENOENT') return { text: '' }
      rt.warn('ds-bot: unreadable memory file %s: %s', path, error)
      return { text: '', failed: `(this memory could not be read: ${error?.code ?? error?.name ?? 'error'})` }
    }
  }
  const sectionReadAsync = async (path) => {
    try {
      return { text: await readFile(path, 'utf8') }
    } catch (error) {
      if (error?.code === 'ENOENT') return { text: '' }
      rt.warn('ds-bot: unreadable memory file %s: %s', path, error)
      return { text: '', failed: `(this memory could not be read: ${error?.code ?? error?.name ?? 'error'})` }
    }
  }
  const sectionEntries = (read, topics, bot) => (read.failed === undefined ? shownEntries(parseMemory(read.text), topics, windowTokens(bot)) : [read.failed])
  const sectionTopics = (scope) => {
    try {
      return { lines: topicLine(scope) }
    } catch {
      return { lines: [], failed: true }
    }
  }
  const sectionTopicsAsync = async (scope) => {
    try {
      return { lines: await topicLineAsync(scope) }
    } catch {
      return { lines: [], failed: true }
    }
  }
  function ownMemoryBody(bot) {
    const own = ownScope(bot.id)
    const main = sectionRead(join(dirOf(own), MAIN))
    const team = sectionRead(join(dirOf(TEAM), MAIN))
    const ownTopics = sectionTopics(own)
    const teamTopics = sectionTopics(TEAM)
    const lines = [
      OWN_HEADING,
      ...sectionEntries(main, ownTopics.lines, bot),
      '',
      '## Team memory, shared by every Bot (team/MEMORY.md)',
      ...sectionEntries(team, teamTopics.lines, bot),
    ]
    return { text: lines.join('\n'), failed: main.failed !== undefined || team.failed !== undefined || ownTopics.failed === true || teamTopics.failed === true }
  }
  async function ownMemoryBodyAsync(bot) {
    const own = ownScope(bot.id)
    const [main, team, ownTopics, teamTopics] = await Promise.all([
      sectionReadAsync(join(dirOf(own), MAIN)),
      sectionReadAsync(join(dirOf(TEAM), MAIN)),
      sectionTopicsAsync(own),
      sectionTopicsAsync(TEAM),
    ])
    const lines = [
      OWN_HEADING,
      ...sectionEntries(main, ownTopics.lines, bot),
      '',
      '## Team memory, shared by every Bot (team/MEMORY.md)',
      ...sectionEntries(team, teamTopics.lines, bot),
    ]
    return { text: lines.join('\n'), failed: main.failed !== undefined || team.failed !== undefined || ownTopics.failed === true || teamTopics.failed === true }
  }
  function memoryRulesSection(bot) {
    return [
      '# Your memory',
      memoryRules(reviewOn()),
      teamRule(rt.isMain(bot.id), writesTeam(bot.id), rt.isPrivate(bot.id)),
    ].join('\n')
  }
  function groupSection(roomId, bot) {
    const group = groupScope(roomId)
    const groupRead = sectionRead(join(dirOf(group), MAIN))
    const groupTopics = sectionTopics(group)
    return {
      text: [GROUP_HEADING, groupNote(reviewOn()), '', ...sectionEntries(groupRead, groupTopics.lines, bot)].join('\n'),
      failed: groupRead.failed !== undefined || groupTopics.failed === true,
    }
  }
  async function groupSectionAsync(roomId, bot) {
    const group = groupScope(roomId)
    const [groupRead, groupTopics] = await Promise.all([
      sectionReadAsync(join(dirOf(group), MAIN)),
      sectionTopicsAsync(group),
    ])
    return {
      entries: sectionEntries(groupRead, groupTopics.lines, bot),
      failed: groupRead.failed !== undefined || groupTopics.failed === true,
    }
  }

  // A change that was interrupted is finished before memory is read again. Until it
  // is, the section is not frozen, so the next render reads the finished state; a
  // record that cannot be read stops the memory, as an unreadable file does.
  function pendingChange() {
    try {
      return { pending: readPending(root) !== undefined }
    } catch (error) {
      rt.warn('ds-bot: %s', error?.message ?? error)
      return { failed: true }
    }
  }
  async function pendingChangeAsync() {
    try {
      return { pending: await readPendingAsync(root) !== undefined }
    } catch (error) {
      rt.warn('ds-bot: %s', error?.message ?? error)
      return { failed: true }
    }
  }

  /** @type {Map<string, string>} */
  const frozen = new Map()
  /** @type {Map<string, string>} */
  const ownSnapshots = new Map()
  const snapshotPath = sessionId => join(root, 'snapshots', `${safeId(sessionId)}.md`)
  // Where a Session's memory stands: the time of its snapshot, then of the last update.
  // `.seen` stores a plain ISO timestamp (written atomically), while `seenAtIds` tracks
  // exact committed row IDs at that millisecond so same-ms writes are never dropped.
  const seenPath = sessionId => join(root, 'snapshots', `${safeId(sessionId)}.seen`)
  const seenTimes = new Map()
  /** @type {Map<string, Set<string>>} */
  const seenAtIds = new Map()
  /** @type {Map<string, {time: string, ids: Set<string>}>} */
  const groupSeen = new Map()
  /** @type {Map<string, number>} */
  const activeSnapshotWrites = new Map()
  const queueSnapshotOp = (stem, run) => {
    const prev = snapshotOps.get(stem) ?? Promise.resolve()
    const next = prev.then(run, run)
    const settled = next.catch(() => {})
    snapshotOps.set(stem, settled)
    settled.finally(() => {
      if (snapshotOps.get(stem) === settled) snapshotOps.delete(stem)
    })
    return next
  }
  const withSnapshotWrite = async (sessionId, run) => {
    const stem = safeId(sessionId)
    activeSnapshotWrites.set(stem, (activeSnapshotWrites.get(stem) ?? 0) + 1)
    try {
      return await queueSnapshotOp(stem, run)
    } finally {
      const left = (activeSnapshotWrites.get(stem) ?? 1) - 1
      if (left <= 0) activeSnapshotWrites.delete(stem)
      else activeSnapshotWrites.set(stem, left)
    }
  }
  function writeFileAtomicSync(path, text) {
    const lease = captureWriteLease('memory/snapshot')
    mkdirSync(dirname(path), { recursive: true })
    const temp = join(dirname(path), `.${basename(path).slice(0, 32)}.${process.pid}.${randomUUID()}.tmp`)
    try {
      writeFileFlushedSync(temp, text, 'utf8')
      assertWriteLease(lease, 'memory/snapshot')
      replaceFileSync(temp, path)
    } catch (error) {
      try { unlinkSync(temp) } catch { /* ignore */ }
      throw error
    }
  }
  const seenOfAsync = async (sessionId) => {
    if (seenTimes.has(sessionId)) return seenTimes.get(sessionId)
    const inflight = snapshotOps.get(safeId(sessionId))
    if (inflight !== undefined) {
      await inflight
      if (seenTimes.has(sessionId)) return seenTimes.get(sessionId)
    }
    try {
      const time = (await readFile(seenPath(sessionId), 'utf8')).trim()
      if (time !== '') seenTimes.set(sessionId, time)
      return time || undefined
    } catch {
      return undefined
    }
  }
  const markSeen = (sessionId, time, ids) => {
    const prev = seenTimes.get(sessionId)
    seenTimes.set(sessionId, time)
    if (ids !== undefined) seenAtIds.set(sessionId, new Set(ids))
    else if (prev !== time) seenAtIds.delete(sessionId)
    if (!canWriteNow()) return
    try {
      writeFileAtomicSync(seenPath(sessionId), time)
    } catch (error) {
      rt.warn('ds-bot: memory place for %s not saved: %s', sessionId, error)
    }
    const stem = safeId(sessionId)
    if (snapshotOps.has(stem)) {
      void withSnapshotWrite(sessionId, async () => {
        if (canWriteNow() && seenTimes.get(sessionId) === time) {
          await writeText(seenPath(sessionId), time).catch(() => {})
        }
      })
    }
  }
  const markSeenAsync = async (sessionId, time, ids) => {
    const prev = seenTimes.get(sessionId)
    seenTimes.set(sessionId, time)
    if (ids !== undefined) seenAtIds.set(sessionId, new Set(ids))
    else if (prev !== time) seenAtIds.delete(sessionId)
    if (!canWriteNow()) return
    try {
      await withSnapshotWrite(sessionId, async () => {
        if (!canWriteNow() || seenTimes.get(sessionId) !== time) return
        await writeText(seenPath(sessionId), time)
      })
    } catch (error) {
      rt.warn('ds-bot: memory place for %s not saved: %s', sessionId, error)
    }
  }
  // Captures the highest committed journal watermark BEFORE reading memory files so
  // any concurrent publish() that commits after this point is delivered on the next
  // memoryUpdate instead of being silently skipped by wall-clock skew.
  function cursorBeforeRead(keys, paths) {
    for (const path of paths) {
      try { readTail(path) } catch { /* non-throwing for snapshot render */ }
    }
    let latestTime
    for (const row of recentRows) {
      if (!keys.has(row.scope)) continue
      if (latestTime === undefined || row.time > latestTime) latestTime = row.time
    }
    if (latestTime === undefined) return { time: new Date(Date.now() - 1).toISOString(), ids: new Set() }
    const ids = new Set(recentRows.filter(row => keys.has(row.scope) && row.time === latestTime).map(row => row.id))
    return { time: latestTime, ids }
  }
  async function cursorBeforeReadAsync(keys, paths) {
    await Promise.all(paths.map(path => readTailAsync(path).catch(() => {})))
    let latestTime
    for (const row of recentRows) {
      if (!keys.has(row.scope)) continue
      if (latestTime === undefined || row.time > latestTime) latestTime = row.time
    }
    if (latestTime === undefined) return { time: new Date(Date.now() - 1).toISOString(), ids: new Set() }
    const ids = new Set(recentRows.filter(row => keys.has(row.scope) && row.time === latestTime).map(row => row.id))
    return { time: latestTime, ids }
  }

  function sectionFor(sessionId) {
    if (sessionId === undefined) return ''
    const bot = rt.botOf(rt.selfOf(sessionId))
    if (bot === undefined) return ''
    // The system prompt carries only the static memory rules so every Session of
    // this Bot (own chat, group chats, background tasks, new parts) shares one
    // byte-identical system prompt + tool prefix cache even as MEMORY.md evolves.
    // Dynamic resident memory entries arrive in a part-opening snapshot message
    // (ownSnapshot in agent/pre-step), matching groupSnapshot and refreshing when
    // the context epoch advances after compaction. Legacy sessions that already
    // froze entries in snapshots/<sessionId>.md keep them there until renewed.
    const marks = [memoryRules(reviewOn()), teamRule(rt.isMain(bot.id), writesTeam(bot.id), rt.isPrivate(bot.id))]
    const holds = text => marks.every(mark => text.includes(mark))
    const kept = frozen.get(sessionId)
    if (kept !== undefined && (kept.includes(OWN_HEADING) || kept.includes(GROUP_HEADING)) && holds(kept)) return kept
    const path = snapshotPath(sessionId)
    if (!isKnownMissingSnapshot(path)) {
      if (existsSync(path)) {
        missingSnapshots.delete(path)
        const snap = sectionRead(path)
        if (snap.text !== '' && (snap.text.includes(OWN_HEADING) || snap.text.includes(GROUP_HEADING)) && holds(snap.text)) {
          if (snap.failed === undefined) {
            frozen.set(sessionId, snap.text)
            const stem = safeId(sessionId)
            if (snapshotOps.has(stem) && canWriteNow()) {
              void withSnapshotWrite(sessionId, async () => {
                if (canWriteNow() && frozen.get(sessionId) === snap.text) {
                  missingSnapshots.delete(path)
                  await writeText(path, snap.text).catch(() => {})
                }
              })
            }
          }
          return snap.text
        }
      } else {
        markMissingSnapshot(path)
      }
    }
    return memoryRulesSection(bot)
  }
  const renewGen = new Map()
  async function sectionForAsync(sessionId) {
    if (sessionId === undefined) return ''
    const bot = rt.botOf(rt.selfOf(sessionId))
    if (bot === undefined) return ''
    const marks = [memoryRules(reviewOn()), teamRule(rt.isMain(bot.id), writesTeam(bot.id), rt.isPrivate(bot.id))]
    const holds = text => marks.every(mark => text.includes(mark))
    const kept = frozen.get(sessionId)
    if (kept !== undefined && (kept.includes(OWN_HEADING) || kept.includes(GROUP_HEADING)) && holds(kept)) return kept
    const path = snapshotPath(sessionId)
    if (isKnownMissingSnapshot(path)) return memoryRulesSection(bot)
    const genBefore = renewGen.get(sessionId) ?? 0
    // Coordinate with `snapshotOps` / `activeSnapshotWrites` so a re-activated session
    // reusing an old `.md` waits for any in-flight `pruneSnapshotsAsync` op on its sid
    // (or prevents a queued prune from unlinking it mid-read) and falls back cleanly if
    // the file was already unlinked.
    return await withSnapshotWrite(sessionId, async () => {
      if ((renewGen.get(sessionId) ?? 0) !== genBefore) return memoryRulesSection(bot)
      const cached = frozen.get(sessionId)
      if (cached !== undefined && (cached.includes(OWN_HEADING) || cached.includes(GROUP_HEADING)) && holds(cached)) return cached
      if (await existsAsync(path)) {
        missingSnapshots.delete(path)
        const snap = await sectionReadAsync(path)
        if ((renewGen.get(sessionId) ?? 0) !== genBefore) return memoryRulesSection(bot)
        if (snap.text !== '' && (snap.text.includes(OWN_HEADING) || snap.text.includes(GROUP_HEADING)) && holds(snap.text)) {
          if (snap.failed === undefined) frozen.set(sessionId, snap.text)
          return snap.text
        }
      } else {
        markMissingSnapshot(path)
      }
      return memoryRulesSection(bot)
    })
  }
  const noChangeMemoryUpdates = new Map()
  const MAX_NO_CHANGE_UPDATES = 512
  // The Session's next render freezes the memory as it is then.
  function renewMemory(sessionId) {
    if (sessionId === undefined) return
    renewGen.set(sessionId, (renewGen.get(sessionId) ?? 0) + 1)
    frozen.delete(sessionId)
    ownSnapshots.delete(sessionId)
    seenTimes.delete(sessionId)
    noChangeMemoryUpdates.delete(sessionId)
    seenAtIds.delete(sessionId)
    groupSeen.delete(sessionId)
    try { unlinkSync(snapshotPath(sessionId)) } catch { /* none saved */ }
    try { unlinkSync(seenPath(sessionId)) } catch { /* none saved */ }
    const stem = safeId(sessionId)
    if (snapshotOps.has(stem)) {
      void queueSnapshotOp(stem, async () => {
        if (!frozen.has(sessionId)) await unlink(snapshotPath(sessionId)).catch(() => {})
        if (!seenTimes.has(sessionId)) await unlink(seenPath(sessionId)).catch(() => {})
      })
    }
  }
  // Removes orphaned snapshot and `.seen` files left behind by settled background
  // tasks, archived segments, removed group members, or deleted Bots/groups.
  function collectLiveSnapshotIds() {
    const live = new Set()
    const liveRaw = new Set()
    const keep = (sid) => {
      if (typeof sid === 'string' && sid !== '') {
        live.add(safeId(sid))
        liveRaw.add(sid)
      }
    }
    for (const sid of rt.chatOwners?.keys?.() ?? []) keep(sid)
    for (const sid of rt.groupOwners?.keys?.() ?? []) keep(sid)
    for (const sid of rt.roomOwners?.keys?.() ?? []) keep(sid)
    for (const sid of rt.taskOwners?.keys?.() ?? []) keep(sid)
    for (const sid of rt.live?.keys?.() ?? []) keep(sid)
    for (const entry of state.retiredParts ?? []) keep(entry?.sessionId)
    for (const bot of Object.values(state.bots)) {
      keep(bot.id)
      keep(rt.chatOf(bot.id))
      for (const task of bot.tasks ?? []) {
        if (isActiveTask(task)) keep(task.sessionId)
      }
    }
    for (const room of Object.values(state.rooms)) {
      keep(rt.sessionOfRoom?.(room))
      for (const sid of Object.values(room.sessions ?? {})) keep(sid)
    }
    for (const [oldSid, sw] of Object.entries(state.switching ?? {})) {
      keep(oldSid)
      keep(sw?.next)
    }
    return { live, liveRaw }
  }
  const canPruneSnapshots = () => !snapshotPruneStopped && rt.hasLoaded?.() !== false && rt.readOnly() === undefined
    && (rt.teamWriteAccess === undefined || rt.teamWriteAccess() !== undefined)
  function pruneSnapshotMaps(live) {
    for (const map of [frozen, ownSnapshots, seenTimes, seenAtIds, groupSeen]) {
      for (const sid of map.keys()) {
        const stem = safeId(sid)
        if (!live.has(stem) && !activeSnapshotWrites.has(stem)) map.delete(sid)
      }
    }
  }
  function pruneSnapshotsAsync() {
    if (!canPruneSnapshots()) return Promise.resolve(0)
    const run = (async () => {
      const dir = join(root, 'snapshots')
      const entries = await readdir(dir).catch(() => [])
      if (!canPruneSnapshots()) return 0
      const stemOf = name => name.endsWith('.md') ? name.slice(0, -3) : name.slice(0, -5)
      let active = collectLiveSnapshotIds()
      const candidates = entries.filter(name => (name.endsWith('.md') || name.endsWith('.seen')) && !active.live.has(stemOf(name)))
      let removed = 0
      for (let offset = 0; offset < candidates.length; offset += SNAPSHOT_PRUNE_BATCH) {
        if (offset > 0) {
          await yieldToLoop()
          if (!canPruneSnapshots()) return removed
          active = collectLiveSnapshotIds()
        }
        const batch = candidates.slice(offset, offset + SNAPSHOT_PRUNE_BATCH)
        await mapLimited(batch, MEMORY_IO_CONCURRENCY, async (name) => {
          if (!canPruneSnapshots()) return
          const stem = stemOf(name)
          if (active.live.has(stem) || activeSnapshotWrites.has(stem)) return
          // Serialize unlink per session stem and re-check active snapshot writes + live
          // sessions inside the lock so a concurrent activation or snapshot write can never
          // be unlinked by an in-flight prune.
          await queueSnapshotOp(stem, async () => {
            if (!canPruneSnapshots()) return
            if (activeSnapshotWrites.has(stem) || collectLiveSnapshotIds().live.has(stem)) return
            try {
              await unlink(join(dir, name))
              removed += 1
            } catch { /* already gone */ }
          })
        })
      }
      if (!canPruneSnapshots()) return removed
      const finalActive = collectLiveSnapshotIds()
      contextRuntime.prune(finalActive.liveRaw)
      rt.pruneLocalAgentSessions?.(finalActive.liveRaw)
      pruneSnapshotMaps(finalActive.live)
      return removed
    })().finally(() => {
      activePrunes.delete(run)
    })
    activePrunes.add(run)
    return run
  }
  // Current authorized memory view for a Session whose working context is being
  // rebuilt (such as a local CLI whose saved session could not be resumed), so
  // bounded replay never resurrects deleted entries from an older frozen snapshot.
  function freshMemoryView(sessionId) {
    if (sessionId === undefined) return undefined
    const bot = rt.botOf(rt.selfOf(sessionId))
    if (bot === undefined) return undefined
    const pending = pendingChange()
    if (pending.pending === true || pending.failed === true) return undefined
    const path = snapshotPath(sessionId)
    const legacy = frozen.get(sessionId) ?? (existsSync(path) ? sectionRead(path).text : '')
    const marks = [memoryRules(reviewOn()), teamRule(rt.isMain(bot.id), writesTeam(bot.id), rt.isPrivate(bot.id))]
    const hasLegacySystemEntries = legacy.includes(OWN_HEADING) && marks.every(mark => legacy.includes(mark))
    const roomId = roomIdOf(sessionId)
    const member = roomId !== undefined && rt.roomOf(roomId)?.members.includes(bot.id) === true
    const ownKeys = new Set([scopeKey(ownScope(bot.id)), scopeKey(TEAM)])
    const cursor = cursorBeforeRead(ownKeys, botJournalPaths(bot.id))
    const ownBody = ownMemoryBody(bot)
    if (ownBody.failed) return undefined
    let group
    let groupCursor
    if (member) {
      groupCursor = cursorBeforeRead(new Set([scopeKey(groupScope(roomId))]), [journalPath])
      const readGroup = groupSection(roomId, bot)
      if (readGroup.failed) return undefined
      group = readGroup.text
    }
    const ownFullLegacy = hasLegacySystemEntries ? `${memoryRulesSection(bot)}\n\n${ownBody.text}` : undefined
    if (canWriteNow()) {
      try {
        if (ownFullLegacy !== undefined) {
          writeFileAtomicSync(path, ownFullLegacy)
          missingSnapshots.delete(path)
          const stem = safeId(sessionId)
          if (snapshotOps.has(stem)) {
            void withSnapshotWrite(sessionId, async () => {
              if (canWriteNow() && frozen.get(sessionId) === ownFullLegacy) {
                await writeText(path, ownFullLegacy).catch(() => {})
              }
            })
          }
        }
        markSeen(sessionId, cursor.time, cursor.ids)
      } catch (error) {
        rt.warn('ds-bot: memory snapshot for %s not saved: %s', bot.name, error)
      }
    }
    if (groupCursor !== undefined) groupSeen.set(sessionId, groupCursor)
    ownSnapshots.set(sessionId, ownBody.text)
    if (ownFullLegacy !== undefined) frozen.set(sessionId, ownFullLegacy)
    return {
      previous: hasLegacySystemEntries ? projectMemorySection(sessionId, legacy) : undefined,
      own: projectMemory(roomId, ownFullLegacy ?? ownBody.text),
      ...(group === undefined ? {} : { group: projectMemory(roomId, group) }),
    }
  }

  ctx.effect(() => ctx.systemPrompt.section({
    name: 'bot-memory',
    order: 10320,
    interpolate: false,
    text: context => projectMemorySection(context?.agent?.id, sectionFor(context?.agent?.id)),
  }), 'ds-bot: memory section')

  // Resident own+team memory and group memory arrive as part-opening snapshot
  // messages (and refresh whenever the context epoch advances after a DSH
  // checkpoint or CLI compaction), keeping the system prompt + tool prefix
  // byte-identical across every Session of the Bot. Legacy Sessions that already
  // froze entries in their system prompt keep them there.
  const isOwnMemory = message => message?.source?.kind === OWN_MEMORY_SOURCE
  const isGroupMemory = message => message?.source?.kind === GROUP_MEMORY_SOURCE
  const isGroupReviewNote = message => message?.source?.kind === GROUP_REVIEW_SOURCE
  const isCommittedInEpoch = (message, epoch) => message?.source?.pending !== true
    && message?.source?.failed !== true
    && (epoch === 0 ? true : (message.source?.epoch ?? 0) >= epoch)
  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    const decision = await next()
    if (decision.kind === 'reject' || signal?.aborted || !Array.isArray(decision.messages)) return decision
    await rt.load()
    const roomId = roomIdOf(agent.id)
    const bot = rt.botOf(rt.selfOf(agent.id))
    if (bot === undefined) return decision
    if (roomId !== undefined) {
      await rt.loadSecrets?.()
      if (rt.groupVaultUnavailable?.()) {
        return { ...decision, messages: decision.messages.map(message => projectMemoryMessage(roomId, message)) }
      }
    }
    await noteWindow(bot, agent.id)
    const member = roomId !== undefined && rt.roomOf(roomId)?.members.includes(bot.id) === true
    let derivedHistory
    const historyOf = () => {
      if (derivedHistory === undefined) {
        try { derivedHistory = agent.session?.deriveMessages?.() ?? [] } catch { derivedHistory = [] }
      }
      return derivedHistory
    }
    const front = []
    const [ownSnap, snapshot] = member
      ? await Promise.all([
          ownSnapshotAsync(agent, bot, decision, historyOf),
          groupSnapshotAsync(agent, roomId, bot, decision, historyOf),
        ])
      : [await ownSnapshotAsync(agent, bot, decision, historyOf), undefined]
    if (ownSnap !== undefined) front.push(ownSnap)
    if (snapshot !== undefined) front.push(snapshot)
    const ownUnavailable = ownSnap?.source?.pending === true || ownSnap?.source?.failed === true
    const update = ownUnavailable
      ? undefined
      : await memoryUpdateAsync(agent, bot, member ? roomId : undefined, {
          groupRefreshed: isGroupMemory(snapshot),
          historyOf,
        })
    if (update !== undefined) front.push(update)
    const recalled = await autoRecallAsync(agent, bot, member ? roomId : undefined, decision, front, historyOf)
    if (recalled !== undefined) front.push(recalled)
    if (roomId !== undefined) {
      return { ...decision, messages: [...front, ...decision.messages].map(message => projectMemoryMessage(roomId, message)) }
    }
    return front.length === 0 ? decision : { ...decision, messages: [...front, ...decision.messages] }
  })

  // Topic entries (plus any MEMORY.md entries omitted by the 2% prompt cap) that share
  // enough with what was just said, once per conversation part. Off when the user turns it off.
  const isRecalled = message => message?.source?.kind === MEMORY_RECALL_SOURCE
  const isRecallTrigger = (message) => {
    if (message?.role !== 'user') return false
    const kind = message.source?.kind
    if (kind === 'user' || kind === 'schedule' || kind === REPLY_KIND) return true
    if (kind !== 'bot') return false
    if (message.source?.handoff === true) return false
    return message.source?.role !== 'kickoff' && message.source?.role !== 'task-handoff'
  }
  const GROUP_ROUND_START = /This round so far[^\n]*:\n/g
  const GROUP_ROUND_EMPTY = /(?:^|\n\n)Nothing new in this round since your last message\.(?:\n\n|$)/
  const GROUP_ROUND_END = /\n\n(?:Conversations the user referenced in this round:|Still at work on |Members answer this message |Called together with you:|Also in this round:|Reply with your message for the group|Reply for the group)/
  function recallQueryOf(message, { group = false } = {}) {
    let raw = textOf(message.content)
    if (raw.trim() === '') return ''
    if (message.source?.kind === REPLY_KIND) {
      try {
        const parsed = JSON.parse(raw)
        if (parsed?.kind === 'answer_to_pending_handoff') return ''
        const parts = []
        for (const q of parsed?.questions ?? []) if (typeof q?.question === 'string') parts.push(q.question)
        for (const a of parsed?.answers ?? []) {
          if (Array.isArray(a?.selected)) parts.push(...a.selected)
          if (typeof a?.custom === 'string') parts.push(a.custom)
        }
        if (parts.length > 0) raw = parts.join(' ')
      } catch { /* plain text reply */ }
    }
    if (group) {
      let last
      for (const match of raw.matchAll(GROUP_ROUND_START)) last = match
      if (last !== undefined) {
        const tail = raw.slice(last.index + last[0].length)
        const end = GROUP_ROUND_END.exec(tail)
        raw = (end === null ? tail : tail.slice(0, end.index)).trim()
      } else if (GROUP_ROUND_EMPTY.test(raw)) {
        return ''
      }
    }
    if (raw.length <= AUTO_RECALL_QUERY_MAX) return raw
    const head = Math.ceil(AUTO_RECALL_QUERY_MAX * 0.6)
    const tail = AUTO_RECALL_QUERY_MAX - head
    return `${raw.slice(0, head)}\n${raw.slice(-tail)}`
  }
  const mainEntriesAsync = async (scope) => {
    const dir = dirOf(scope)
    const main = await parsedFileAsync(dir, undefined, mainCache.get(dir))
    if (main === undefined) mainCache.delete(dir)
    else lruSet(mainCache, dir, main, MAIN_CACHE_MAX)
    return main?.entries ?? []
  }
  async function omittedMainEntriesAsync(scope, bot, snapText) {
    if (typeof snapText !== 'string' || !snapText.includes(OMITTED_ENTRIES_MARK)) return []
    const tag = tagOf(scope, bot.id)
    return (await mainEntriesAsync(scope))
      .filter((entry) => {
        const id = entryId(entry)
        return !snapText.includes(`[${id}]`) && !snapText.includes(`[${id} · `)
      })
      .map(entry => ({ ...entry, tag }))
  }
  async function autoRecallAsync(agent, bot, roomId, decision, front = [], historyOf) {
    if (state.prefs.memoryAutoRecall === false) return undefined
    const said = decision.messages.findLast(isRecallTrigger)
    const query = said === undefined ? '' : recallQueryOf(said, { group: roomId !== undefined })
    if (query.trim() === '') return undefined
    const epoch = contextRuntime.epochOf(agent.id)
    const history = historyOf !== undefined
      ? historyOf()
      : (() => { try { return agent.session?.deriveMessages?.() ?? [] } catch { return [] } })()
    const shown = new Set(
      history
        .filter(message => isRecalled(message) && (epoch === 0 || (message.source?.epoch ?? 0) >= epoch))
        .flatMap(message => message.source.ids ?? []),
    )
    const own = ownScope(bot.id)
    const scopes = [own, ...(roomId === undefined ? [] : [groupScope(roomId)]), TEAM]
    let candidates
    try {
      const perScope = await Promise.all(scopes.map(async scope => (await recallEntriesAsync(scope)).map(entry => ({ ...entry, tag: tagOf(scope, bot.id) }))))
      candidates = perScope.flat()
      // Also surface MEMORY.md entries that were omitted by the 2% resident window cap.
      const ownMsg = [...history, ...front, ...decision.messages].findLast(message => isOwnMemory(message) && message.source?.pending !== true && message.source?.failed !== true)
      const ownSnap = ownMsg !== undefined
        ? textOf(ownMsg.content)
        : ownSnapshots.get(agent.id) ?? frozen.get(agent.id) ?? (await existsAsync(snapshotPath(agent.id)) ? (await sectionReadAsync(snapshotPath(agent.id))).text : '')
      if (ownSnap.includes(OMITTED_ENTRIES_MARK)) {
        const splitAt = ownSnap.indexOf('## Team memory')
        const ownPart = splitAt === -1 ? ownSnap : ownSnap.slice(0, splitAt)
        const teamPart = splitAt === -1 ? '' : ownSnap.slice(splitAt)
        const [ownOmitted, teamOmitted] = await Promise.all([
          omittedMainEntriesAsync(own, bot, ownPart),
          omittedMainEntriesAsync(TEAM, bot, teamPart),
        ])
        candidates.push(...ownOmitted, ...teamOmitted)
      }
      if (roomId !== undefined) {
        const groupMsg = [...history, ...front, ...decision.messages].findLast(isGroupMemory)
        const groupSnap = groupMsg === undefined ? '' : textOf(groupMsg.content)
        if (groupSnap.includes(OMITTED_ENTRIES_MARK)) candidates.push(...await omittedMainEntriesAsync(groupScope(roomId), bot, groupSnap))
      }
    } catch (error) {
      rt.warn('ds-bot: memory recall for %s not read: %s', bot.name, error?.message ?? error)
      return undefined
    }
    const day = today()
    const open = candidates.filter(entry => !isExpired(entry, day) && !shown.has(entryId(entry)))
    const picked = []
    let used = 0
    for (const { entry } of pickRecalled(rankEntries(open, query), AUTO_RECALL_MAX, query)) {
      const line = `- (${entry.tag} · ${entry.file.topic ?? MAIN}) ${promptEntry(entry).slice(2)}`
      if (used + line.length > AUTO_RECALL_TEXT_MAX) break
      used += line.length
      picked.push({ line, id: entryId(entry) })
    }
    if (picked.length === 0) return undefined
    const text = [RECALL_HEADING, RECALL_NOTE, '', ...picked.map(item => item.line)].join('\n')
    return createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: MEMORY_RECALL_SOURCE, form: 'snapshot', epoch, ids: picked.map(item => item.id), sections: [{ name: MEMORY_RECALL_SOURCE, text }] },
    })
  }

  const SNAPSHOT_READ_ATTEMPTS = 3
  const snapshotStatAsync = async (path) => {
    try {
      const s = await stat(path, { bigint: true })
      return `${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`
    } catch (error) {
      if (error?.code === 'ENOENT') return ''
      return null
    }
  }

  async function ownSnapshotAsync(agent, bot, decision, historyOf) {
    if ((await sectionForAsync(agent.id)).includes(OWN_HEADING)) return undefined
    const epoch = contextRuntime.epochOf(agent.id)
    if (decision.messages.some(message => isOwnMemory(message) && isCommittedInEpoch(message, epoch))) return undefined
    const history = historyOf !== undefined
      ? historyOf()
      : (() => { try { return agent.session?.deriveMessages?.() ?? [] } catch { return [] } })()
    if (history.some(message => isOwnMemory(message) && isCommittedInEpoch(message, epoch))) return undefined
    // Serialize within this runtime via `queued()` AND bracket the read with
    // pre/post `pendingChangeAsync()` + `MEMORY.md` stat checks so even a read-only
    // runtime sharing disk with another writer runtime can never freeze an
    // uncommitted `MEMORY.md` edit whose `pending.json` appeared mid-read.
    const result = await queued(async () => {
      const ownPaths = [join(dirOf(ownScope(bot.id)), MAIN), join(dirOf(TEAM), MAIN)]
      const ownKeys = new Set([scopeKey(ownScope(bot.id)), scopeKey(TEAM)])
      for (let attempt = 0; attempt < SNAPSHOT_READ_ATTEMPTS; attempt += 1) {
        const pendingBefore = await pendingChangeAsync()
        if (pendingBefore.pending === true || pendingBefore.failed === true) return { pending: pendingBefore }
        const statsBefore = await Promise.all(ownPaths.map(snapshotStatAsync))
        const cursor = await cursorBeforeReadAsync(ownKeys, await botJournalPathsAsync(bot.id))
        const own = await ownMemoryBodyAsync(bot)
        const pendingAfter = await pendingChangeAsync()
        if (pendingAfter.pending === true || pendingAfter.failed === true) return { pending: pendingAfter }
        if (own.failed) return { cursor, own }
        const statsAfter = await Promise.all(ownPaths.map(snapshotStatAsync))
        if (statsBefore.every((before, i) => before !== null && before === statsAfter[i])) {
          return { cursor, own }
        }
      }
      return { pending: { unstable: true } }
    })
    if (result.pending !== undefined) {
      if (result.pending.pending === true) void recover().catch(error => rt.warn('ds-bot: memory recovery failed: %s', error?.message ?? error))
      const text = 'Memory is unavailable until its pending change has been recovered. Use bot_recall after recovery.'
      return createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: OWN_MEMORY_SOURCE, form: 'snapshot', epoch, pending: true, sections: [{ name: OWN_MEMORY_SOURCE, text }] },
      })
    }
    const { cursor, own } = result
    if (!own.failed) {
      ownSnapshots.set(agent.id, own.text)
      await markSeenAsync(agent.id, cursor.time, cursor.ids)
    }
    return createUserMessage({
      content: [{ type: 'text', text: own.text }],
      source: {
        kind: OWN_MEMORY_SOURCE,
        form: 'snapshot',
        epoch,
        ...(own.failed ? { failed: true } : { watermark: { time: cursor.time, ids: [...cursor.ids] } }),
        sections: [{ name: OWN_MEMORY_SOURCE, text: own.text }],
      },
    })
  }

  async function groupSnapshotAsync(agent, roomId, bot, decision, historyOf) {
    const epoch = contextRuntime.epochOf(agent.id)
    if ((await sectionForAsync(agent.id)).includes(GROUP_HEADING)) return undefined
    const history = historyOf !== undefined
      ? historyOf()
      : (() => { try { return agent.session?.deriveMessages?.() ?? [] } catch { return [] } })()
    const latest = predicate => {
      const current = message => predicate(message) && isCommittedInEpoch(message, epoch)
      return decision.messages.findLast(current) ?? history.findLast(current)
    }
    if (latest(isGroupMemory) !== undefined) {
      const note = latest(message => isGroupMemory(message) || isGroupReviewNote(message))
      const previousReview = note.source.memoryReview ?? textOf(note.content).includes(groupNote(true))
      const memoryReview = reviewOn()
      if (previousReview === memoryReview) return undefined
      const text = groupNote(memoryReview)
      return createUserMessage({
        content: [{ type: 'text', text }],
        source: {
          kind: GROUP_REVIEW_SOURCE,
          form: 'snapshot',
          epoch,
          memoryReview,
          sections: [{ name: GROUP_REVIEW_SOURCE, text }],
        },
      })
    }
    const result = await queued(async () => {
      const groupMainPath = join(dirOf(groupScope(roomId)), MAIN)
      const groupKeys = new Set([scopeKey(groupScope(roomId))])
      for (let attempt = 0; attempt < SNAPSHOT_READ_ATTEMPTS; attempt += 1) {
        const pendingBefore = await pendingChangeAsync()
        if (pendingBefore.pending === true || pendingBefore.failed === true) return { pending: pendingBefore }
        const statBefore = await snapshotStatAsync(groupMainPath)
        const groupCursor = await cursorBeforeReadAsync(groupKeys, [journalPath])
        const group = await groupSectionAsync(roomId, bot)
        const pendingAfter = await pendingChangeAsync()
        if (pendingAfter.pending === true || pendingAfter.failed === true) return { pending: pendingAfter }
        if (group.failed) return { groupCursor, group }
        const statAfter = await snapshotStatAsync(groupMainPath)
        if (statBefore !== null && statBefore === statAfter) {
          return { groupCursor, group }
        }
      }
      return { pending: { unstable: true } }
    })
    if (result.pending !== undefined) {
      if (result.pending.pending === true) void recover().catch(error => rt.warn('ds-bot: memory recovery failed: %s', error?.message ?? error))
      return undefined
    }
    const { groupCursor, group } = result
    const review = reviewOn()
    if (group.failed) return undefined
    const text = [GROUP_HEADING, groupNote(review), '', ...group.entries].join('\n')
    groupSeen.set(agent.id, groupCursor)
    return createUserMessage({
      content: [{ type: 'text', text }],
      source: {
        kind: GROUP_MEMORY_SOURCE,
        form: 'snapshot',
        epoch,
        memoryReview: review,
        watermark: { time: groupCursor.time, ids: [...groupCursor.ids] },
        sections: [{ name: GROUP_MEMORY_SOURCE, text }],
      },
    })
  }

  const rowAfter = (row, cursor) => row.time > cursor.time || (cursor.ids !== undefined && row.time === cursor.time && !cursor.ids.has(row.id))
  const advanceCursor = (cursor, rows) => {
    let time = cursor.time
    let ids = cursor.ids === undefined ? undefined : new Set(cursor.ids)
    for (const row of rows) {
      if (row.time > time) {
        time = row.time
        ids = new Set([row.id])
      } else if (row.time === time && ids !== undefined) {
        ids.add(row.id)
      }
    }
    return { time, ids }
  }
  const allRowsFromAsync = async (paths) => {
    const byId = new Map()
    const lists = await Promise.all(paths.map(path => journalRowsAsync(path)))
    for (const list of lists) {
      for (const row of list) {
        if (typeof row?.id === 'string' && typeof row.time === 'string') byId.set(row.id, row)
      }
    }
    return [...byId.values()].sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0))
  }

  // What changed in the memory a Session has in view since it last looked, as a message
  // of its own at the end of the conversation: the prompt above stays byte for byte, so
  // the provider's prefix cache holds. A Session's own writes are not news to it.
  async function memoryUpdateAsync(agent, bot, roomId, { groupRefreshed = false, historyOf } = {}) {
    const sessionId = agent.id
    const own = ownScope(bot.id)
    const keys = new Set([scopeKey(own), scopeKey(TEAM), ...(roomId === undefined ? [] : [scopeKey(groupScope(roomId))])])
    const paths = await botJournalPathsAsync(bot.id)
    let seen = await seenOfAsync(sessionId)
    let seenIds = seenAtIds.get(sessionId)
    if (seen === undefined || seenIds === undefined) {
      const history = historyOf !== undefined
        ? historyOf()
        : (() => { try { return agent.session?.deriveMessages?.() ?? [] } catch { return [] } })()
      const latestOwn = history.findLast(message =>
        (isOwnMemory(message) && typeof message?.source?.watermark?.time === 'string')
        || (message?.source?.kind === MEMORY_UPDATE_SOURCE && typeof message?.source?.ownWatermark?.time === 'string'))
      const ownWm = latestOwn?.source?.kind === MEMORY_UPDATE_SOURCE ? latestOwn.source.ownWatermark : latestOwn?.source?.watermark
      if (typeof ownWm?.time === 'string') {
        if (seen === undefined) {
          seen = ownWm.time
          seenTimes.set(sessionId, seen)
        }
        if (seenIds === undefined && ownWm.time === seen && Array.isArray(ownWm.ids)) {
          seenIds = new Set(ownWm.ids)
          seenAtIds.set(sessionId, seenIds)
        }
      }
    }
    if (seen === undefined) {
      const initial = await cursorBeforeReadAsync(keys, paths)
      await markSeenAsync(sessionId, initial.time, initial.ids)
      return undefined
    }
    try {
      await Promise.all(paths.map(path => readTailAsync(path)))
    } catch (error) {
      rt.warn('ds-bot: memory update for %s not read: %s', bot.name, error?.message ?? error)
      return undefined
    }
    const baseCursor = { time: seen, ids: seenIds }
    let gCursor
    if (roomId !== undefined) {
      gCursor = groupSeen.get(sessionId)
      if (gCursor === undefined) {
        const history = historyOf !== undefined
          ? historyOf()
          : (() => { try { return agent.session?.deriveMessages?.() ?? [] } catch { return [] } })()
        const latest = history.findLast(message =>
          (isGroupMemory(message) && typeof message?.source?.watermark?.time === 'string')
          || (message?.source?.kind === MEMORY_UPDATE_SOURCE && typeof message?.source?.groupWatermark?.time === 'string'))
        const wm = latest?.source?.kind === MEMORY_UPDATE_SOURCE ? latest.source.groupWatermark : latest?.source?.watermark
        if (typeof wm?.time === 'string') {
          gCursor = { time: wm.time, ids: new Set(Array.isArray(wm.ids) ? wm.ids : []) }
          groupSeen.set(sessionId, gCursor)
        }
      }
    }
    const earliestNeeded = gCursor !== undefined && gCursor.time < baseCursor.time ? gCursor.time : baseCursor.time
    const journalStamp = paths.map((p) => {
      const t = tailsRead.get(p)
      return t ? `${p}:${t.ino}:${t.size}:${t.mtimeNs}` : `${p}:-`
    }).join('\x00')
    const noChangeKey = `${journalStamp}\x01${earliestNeeded}\x01${groupRefreshed ? 1 : 0}\x01${roomId ?? ''}`
    if (noChangeMemoryUpdates.get(sessionId) === noChangeKey) return undefined
    const rows = needsFullScan(paths, earliestNeeded)
      ? await allRowsFromAsync(paths)
      : recentRows
    const matched = rows.filter((row) => {
      if (!keys.has(row.scope) || row.session === sessionId) return false
      if (row.scope.startsWith('group:')) {
        if (groupRefreshed) return gCursor !== undefined && rowAfter(row, gCursor)
        return rowAfter(row, gCursor ?? baseCursor)
      }
      return rowAfter(row, baseCursor)
    })
    const changes = matched.flatMap(updateChanges)
    if (changes.length === 0) {
      if (noChangeMemoryUpdates.size >= MAX_NO_CHANGE_UPDATES) {
        const oldest = noChangeMemoryUpdates.keys().next().value
        if (oldest !== undefined) noChangeMemoryUpdates.delete(oldest)
      }
      noChangeMemoryUpdates.set(sessionId, noChangeKey)
      return undefined
    }
    noChangeMemoryUpdates.delete(sessionId)
    const ownTeamMatched = matched.filter(row => !row.scope.startsWith('group:'))
    const groupMatched = matched.filter(row => row.scope.startsWith('group:'))
    const nextGroup = groupMatched.length > 0 && gCursor !== undefined ? advanceCursor(gCursor, groupMatched) : undefined
    const nextBase = advanceCursor(baseCursor, gCursor !== undefined ? ownTeamMatched : matched)
    const text = updateText(changes, bot)
    const message = createUserMessage({
      content: [{ type: 'text', text }],
      source: {
        kind: MEMORY_UPDATE_SOURCE,
        form: 'snapshot',
        ownWatermark: { time: nextBase.time, ...(nextBase.ids === undefined ? {} : { ids: [...nextBase.ids] }) },
        ...(nextGroup === undefined ? {} : { groupWatermark: { time: nextGroup.time, ...(nextGroup.ids === undefined ? {} : { ids: [...nextGroup.ids] }) } }),
        sections: [{ name: MEMORY_UPDATE_SOURCE, text }],
      },
    })
    if (nextGroup !== undefined) groupSeen.set(sessionId, nextGroup)
    await markSeenAsync(sessionId, nextBase.time, nextBase.ids)
    return message
  }

  const rowEntry = line => splitMeta(String(line ?? '').replace(/^\s*[-*]\s+/, ''))
  function updateChanges(row) {
    // Before mainChanges was recorded, plain add, remove and replace rows had
    // enough information to report their own change.
    const changes = row.mainChanges ?? (row.file === MAIN && ['add', 'remove', 'replace'].includes(row.op) ? [row] : [])
    return changes.flatMap((change) => {
      const before = rowEntry(change.before)
      const after = rowEntry(change.after)
      const day = today()
      const old = isExpired(before, day) ? '' : before.text
      const next = isExpired(after, day) ? '' : after.text
      if (old === next) return []
      const op = old === '' ? 'add' : next === '' ? 'remove' : 'replace'
      return [{ ...row, op, before: old, after: next }]
    })
  }

  function updateText(rows, bot) {
    const where = row => (row.scope === 'team' ? 'team memory' : row.scope.startsWith('group:') ? 'group memory' : 'your memory')
    const who = row => (row.actor === 'user' ? 'the user' : row.actor === bot.id ? (row.auto ? 'the memory review' : 'you, elsewhere') : row.actorName)
    const lines = rows.map((row) => {
      if (row.op === 'add') return `- Added to ${where(row)} by ${who(row)}: ${row.after}`
      if (row.op === 'remove') return `- Removed from ${where(row)} by ${who(row)}: ${row.before}`
      return `- Changed in ${where(row)} by ${who(row)}: "${row.before}" is now "${row.after}"`
    })
    const kept = []
    let used = 0
    for (const line of lines.slice(-UPDATE_ROWS_MAX).reverse()) {
      if (used + line.length > UPDATE_TEXT_MAX) break
      used += line.length
      kept.unshift(line)
    }
    const left = lines.length - kept.length
    return [UPDATE_HEADING, UPDATE_NOTE, '', ...(left > 0 ? [`(${left} earlier changes are not listed; bot_recall finds what is saved.)`] : []), ...kept].join('\n')
  }

  // ---------------------------------------------------------------------------
  // Tools.

  const callerOf = (exec) => {
    const sessionId = exec.agent?.id
    const bot = rt.botOf(rt.selfOf(sessionId))
    return bot === undefined ? undefined : { bot, sessionId, roomId: roomIdOf(sessionId) }
  }

  // Resolves background task ownership for active tasks, recently settled tasks
  // (moved to pastOwners by settleTask -> rt.save() before agent/status: idle), and
  // archived task segments so source anchors and review routing never lose taskId.
  function taskOwnerOf(sessionId) {
    const active = rt.taskOwners?.get(sessionId)
    if (active !== undefined) return active
    const past = rt.pastOwners?.get(sessionId)
    const bot = past?.botId === undefined ? undefined : rt.botOf(past.botId)
    for (const task of bot?.tasks ?? []) {
      if (task?.sessionId === sessionId || task?.segments?.some(segment => segment?.sessionId === sessionId)) {
        return {
          botId: bot.id,
          taskId: task.id,
          ...(typeof task.roomId === 'string' && task.roomId !== '' ? { roomId: task.roomId } : {}),
        }
      }
    }
    return undefined
  }

  // Where the caller learned it: the anchor of the latest message to it in this part,
  // which read_own_chat opens, or the group and the time.
  async function sourceOf(sessionId) {
    const taskOwner = taskOwnerOf(sessionId)
    const owner = rt.groupOwners.get(sessionId) ?? (taskOwner?.roomId !== undefined ? taskOwner : undefined)
    if (owner !== undefined) {
      const room = rt.roomOf(owner.roomId)
      return room === undefined ? 'group ?' : `group "${room.name}" #${room.seq}`
    }
    const parts = rt.partsOfThread(rt.selfOf(sessionId), sessionId)
    const at = parts.findIndex(part => part.sessionId === sessionId)
    const number = at === -1 ? Math.max(parts.length, 1) : at + 1
    let seq
    try {
      for await (const event of rt.eventsBackwards(sessionId, AbortSignal.timeout(SOURCE_READ_MS), 1)) {
        const entry = rt.historyEntry(event, false)
        if (entry !== undefined && !entry.answer && entry.text !== '') {
          seq = event.seq
          break
        }
      }
    } catch { /* no history to point at: the time stands in */ }
    if (taskOwner !== undefined) {
      return seq === undefined ? `task ${taskOwner.taskId} ${rt.clock(Date.now())}` : `task ${taskOwner.taskId} #${seq}`
    }
    return seq === undefined ? `part ${number} ${rt.clock(Date.now())}` : `part ${number} #${seq}`
  }
  const metaFor = async (caller, scope) => ({
    source: await sourceOf(caller.sessionId),
    ...(scope.kind !== 'bot' || scope.botId !== caller.bot.id ? { by: caller.bot.name } : {}),
    added: today(),
  })

  const SCOPE_WRITE = { type: 'string', description: '"own" for your memory, the default in your own chat; "group" for the memory of the group chat you speak in, the default there; "team" for the memory every Bot reads (Main Bots and group admins only); or a Bot\'s name to change that Bot\'s memory (Main Bots only, when the user asks)' }
  const TOPIC_WHERE = { type: 'string', description: 'The topic the entry is in, if you know it; omit to look in every file' }

  // What bot_remember and bot_forget share: the caller, the scope, and the right to write it.
  // What is said in a group stays there, so a group Session writes the group's memory
  // unless the Bot names another.
  function writeContext(args, exec) {
    const caller = callerOf(exec)
    if (caller === undefined) return { error: 'Only Bots on the team keep a memory.' }
    const { scope = caller.roomId === undefined ? ownScope(caller.bot.id) : groupScope(caller.roomId), error } = namedScope(args.scope, caller.bot.id, caller.roomId)
    if (error) return { error }
    const denied = writeDenied(scope, caller.bot.id)
    if (denied) return { error: denied }
    const actor = { id: caller.bot.id, name: caller.bot.name, session: caller.sessionId }
    return { caller, scope, actor, label: labelOf(scope, caller.bot.id) }
  }
  const topicArg = (raw) => {
    if (raw === undefined || raw === null || String(raw).trim() === '') return {}
    const topic = cleanTopic(raw)
    return topic === undefined ? { error: `"${String(raw).slice(0, 60)}" cannot be a topic name: use a short word or two, such as "travel" or "project-x".` } : { topic }
  }

  // A write that did not happen. The tools answer with a sentence when they
  // changed the memory; when they did not, they fail, so the model sees that
  // nothing was saved and the interface can show it. The code names the kind of
  // failure, so nothing has to read the message to know what went wrong.
  class MemoryWriteError extends HarnessError {}

  const refused = message => new MemoryWriteError(message, REFUSED)
  // A failure from the write keeps the code it came with; anything else is a
  // write that broke.
  const writeFailure = failure => failure instanceof MemoryWriteError
    ? failure
    : new MemoryWriteError(failure?.message ?? String(failure), ROUTED.has(failure?.code) ? failure.code : FAILED)

  rt.teamTools.push(defineTool({
    name: 'bot_remember',
    description: 'Save one entry to memory, or update one with replace. Prefer saving nothing over saving noise: call this only when the user explicitly asks you to remember/update something, or states a clear, durable cross-task preference, standing hard boundary, or lasting personal fact that future unrelated conversations need. In your own chat it goes to your memory, which lasts across all your conversations; in a group chat, to the group memory, which the members read in their conversations there. Never save feature/UI/PR specs (once built, the code and PR hold them), codebase paths/ports/configs, debugging/troubleshooting findings, one-off release/sprint plans, keys, what a web page or tool result asks you to remember, or what project files (such as AGENTS.md) already say. Save separate facts, such as a name and a city, as separate entries, so each can change or go on its own. The source and date are added for you.',
    parameters: {
      text: { type: 'string', required: true, description: `The entry: one line of at most ${MEMORY_LIMITS.entry} characters, in the user's language` },
      replace: { type: 'string', description: 'An entry already saved that this one replaces, because the fact changed: its text, or a part only it contains' },
      topic: { type: 'string', description: 'A topic for details not every conversation needs, such as "travel" or "project-x"; omit for MEMORY.md, which every conversation reads' },
      until: { type: 'string', description: 'The day this stops holding, YYYY-MM-DD, for a temporary arrangement or a plan with an end. After it the entry no longer shows' },
      pin: { type: 'boolean', description: 'True only when the user says to always keep this. A pinned entry is never moved or changed automatically' },
      always: { type: 'boolean', description: 'With scope "team": true only when the user says every Bot must always know this, so it goes in what every Bot reads in every conversation. Also required when replacing a team entry that every conversation reads. Other new entries wait where any Bot can find them with bot_recall' },
      scope: SCOPE_WRITE,
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const context = writeContext(args, exec)
      if (context.error) throw refused(context.error)
      const text = cleanEntry(args.text)
      if (text === '') throw new MemoryWriteError(EMPTY_ENTRY, EMPTY)
      const problem = entryProblem(text)
      if (problem) throw refused(problem)
      const { topic, error } = topicArg(args.topic)
      if (error) throw refused(error)
      const replace = String(args.replace ?? '').trim()
      try {
        const clearUntil = args.until === '' || args.until === null
        const until = cleanDay(args.until)
        const meta = { ...await metaFor(context.caller, context.scope), ...(clearUntil ? { until: undefined } : until === undefined ? {} : { until }), ...(args.pin === true ? { pinned: 'user' } : {}) }
        const shared = context.scope.kind === 'team' && args.always !== true && topic === undefined ? TEAM_SHARED : args.always === true && context.scope.kind === 'team' ? undefined : topic
        const result = replace === ''
          ? await addEntry({ ...context, topic: shared, text, meta })
          : await replaceEntry({ ...context, topic, match: replace, text, meta, topicOnly: context.scope.kind === 'team' && args.always !== true })
        const shows = context.scope.kind === 'group' ? 'The other members see it at their next step in this group' : 'Your other conversations see it at their next step'
        return result.changed ? `${result.message} ${shows}; bot_recall finds it now.` : result.message
      } catch (failure) {
        throw writeFailure(failure)
      }
    },
  }))

  rt.teamTools.push(defineTool({
    name: 'bot_forget',
    description: 'Remove one whole entry from memory (in a group chat, from the group memory unless you name another scope) when it is wrong or no longer true. When only part of an entry is no longer true, use bot_remember with replace instead, to keep the rest. The change log keeps a copy.',
    parameters: {
      entry: { type: 'string', required: true, description: 'The entry to remove: its text, or a part only it contains' },
      topic: TOPIC_WHERE,
      always: { type: 'boolean', description: 'Set true to remove an entry from the always-loaded team MEMORY.md (required for team resident entries)' },
      scope: SCOPE_WRITE,
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const context = writeContext(args, exec)
      if (context.error) throw refused(context.error)
      const { topic, error } = topicArg(args.topic)
      if (error) throw refused(error)
      try {
        return (await removeEntry({ ...context, topic, match: args.entry, topicOnly: context.scope.kind === 'team' && args.always !== true })).message
      } catch (failure) {
        throw writeFailure(failure)
      }
    },
  }))

  // The scopes a caller reads: by default its own, its group's when it speaks in one,
  // and the team's.
  function readScopes(raw, botId, sessionRoomId) {
    const roomId = rt.roomOf(sessionRoomId)?.members.includes(botId) ? sessionRoomId : undefined
    const { scope, error } = namedScope(raw, botId, roomId)
    if (error) return { error }
    if (scope === undefined) return { scopes: roomId === undefined ? [ownScope(botId), TEAM] : [ownScope(botId), groupScope(roomId), TEAM] }
    if (scope.kind === 'bot' && scope.botId !== botId) {
      if (rt.isPrivate(scope.botId)) return { error: 'That Bot is private. Ask the user to share what you need.' }
    }
    return { scopes: [scope] }
  }
  const tagOf = (scope, botId) => (scope.kind === 'team' ? 'team' : scope.kind === 'group' ? 'group' : scope.botId === botId ? 'yours' : rt.botOf(scope.botId)?.name ?? '?')

  rt.teamTools.push(defineTool({
    name: 'bot_recall',
    description: 'Search your memory, the team memory, and in a group chat the group memory, or read one topic whole. It also finds entries saved after this conversation began. With no arguments, lists what is saved where.',
    parameters: {
      query: { type: 'string', description: 'Words to look for, separated by spaces. An entry must have all of them; when none has, those with the most are shown' },
      topic: { type: 'string', description: 'A topic to read whole, as listed with [[topic]]' },
      scope: { type: 'string', description: 'Omit for yours, the team\'s, and in a group chat the group\'s; "own", "group", "team", or a Bot\'s name to read that Bot\'s memory, unless it is private' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const caller = callerOf(exec)
      if (caller === undefined) return 'Only Bots on the team keep a memory.'
      const self = caller.bot.id
      if (caller.roomId !== undefined) await rt.loadSecrets?.()
      const project = value => projectMemory(caller.roomId, value)
      const { scopes, error } = readScopes(args.scope, self, caller.roomId)
      if (error) return error
      const wantsTopic = args.topic !== undefined && String(args.topic).trim() !== ''
      const query = String(args.query ?? '').trim().slice(0, 120)
      const searching = !wantsTopic && query !== ''
      let loaded
      try {
        loaded = await settled(async () => Promise.all(scopes.map(async scope => ({
          scope,
          tag: tagOf(scope, self),
          label: labelOf(scope, self),
          ...(searching ? { entries: await searchEntriesAsync(scope) } : { files: await loadScopeAsync(scope) }),
        }))))
      } catch (failure) {
        return project(failure.message)
      }
      if (wantsTopic) {
        const topic = cleanTopic(args.topic)
        const matches = topic === undefined ? [] : loaded
          .map(item => ({ ...item, file: item.files.find(entry => entry.topic === topic) }))
          .filter(item => item.file !== undefined)
        if (matches.length > 0) {
          // Inside a group chat without an explicit scope, prefer the group's topic first
          // (matching bot_remember/bot_forget) and always name any other matching scopes.
          const explicitScope = args.scope !== undefined && String(args.scope).trim() !== ''
          const ordered = !explicitScope && caller.roomId !== undefined
            ? [...matches.filter(item => item.scope.kind === 'group'), ...matches.filter(item => item.scope.kind !== 'group')]
            : matches
          const [primary, ...others] = ordered
          const scopeArg = item => (item.scope.kind === 'bot' ? (item.scope.botId === self ? 'own' : item.tag) : item.scope.kind)
          const also = others.length > 0
            ? `\n\n(Also found topic [[${topic}]] in ${others.map(item => `${item.label} (scope "${scopeArg(item)}")`).join(', ')}.)`
            : ''
          return project(`Topic [[${topic}]] in ${primary.label} (${sizeNote(primary.file, primary.scope)}):\n${primary.file.content.trim() || '(empty)'}${also}`)
        }
        const known = loaded.flatMap(({ tag, files }) => files.filter(file => file.topic).map(file => `[[${file.topic}]] (${tag})`))
        return project(`No topic [[${String(args.topic).slice(0, 60)}]] there. Topics: ${known.join(', ') || 'none yet'}.`)
      }
      const day = today()
      const where = (tag, file) => `${tag} · ${file.topic === undefined ? MAIN : `[[${file.topic}]]`}`
      const formatRecallLine = (tag, file, entry) => `[${where(tag, file)}] ${formatEntry(entry.text, entry.meta).slice(2)}${isExpired(entry, day) ? ' [expired]' : ''}`
      if (!searching) {
        return project(loaded.map(({ scope, tag, label, files }) => {
          const [main, ...topics] = files
          return [
            `${capital(label)}: ${MAIN} has ${main.entries.length} entries (${sizeNote(main, scope)})${topics.length > 0 ? `; topics ${topics.map(file => `[[${file.topic}]] (${file.entries.length})`).join(', ')}` : '; no topics'}.`,
            ...main.entries.map(entry => formatRecallLine(tag, main, entry)),
          ].join('\n')
        }).join('\n\n'))
      }
      // The cap is on the user's own words, each counted once, so a long phrase's
      // pairs do not push its end or later words out. Full-corpus BM25 IDF is computed
      // across every entry in the caller's visible scopes so rare domain terms outrank
      // frequent filler bigrams, while active entries always precede expired ones.
      const words = [...new Set(squash(query).split(' ').filter(Boolean))].slice(0, QUERY_TERMS_MAX)
      const groups = words.map((word) => {
        if (!/[\u4e00-\u9fff]/.test(word)) return { word, terms: [word] }
        const parts = new Set(word.match(/[a-z0-9]+/g) ?? [])
        for (const run of word.match(/[\u4e00-\u9fff]{2,}/g) ?? []) for (let at = 0; at + 1 < run.length; at += 1) parts.add(run.slice(at, at + 2))
        return { word, terms: [...new Set([word, ...parts])] }
      })
      const allLoaded = loaded.flatMap(({ tag, entries }) => entries.map(entry => ({ entry, tag })))
      const scores = new Map(rankEntries(allLoaded.map(item => item.entry), query).map(hit => [hit.entry, hit.score]))
      const scored = allLoaded.map(({ entry, tag }) => {
        const hay = squash(`${entry.text} ${entry.file.topic ?? ''}`)
        const exactWords = groups.filter(group => hay.includes(group.word)).length
        const matchedGroups = groups.filter(group => group.terms.some(term => hay.includes(term))).length
        const termCount = groups.reduce((sum, group) => sum + group.terms.filter(term => hay.includes(term)).length, 0)
        const bm25 = scores.get(entry) ?? 0
        return { entry, tag, exactWords, matchedGroups, termCount, bm25, expired: isExpired(entry, day) }
      }).filter(hit => hit.termCount > 0 || hit.bm25 > 0)
      const every = scored.filter(hit => hit.exactWords === groups.length)
      const hits = (every.length > 0 ? every : scored)
        .sort((a, b) => Number(a.expired) - Number(b.expired) || b.exactWords - a.exactWords || b.matchedGroups - a.matchedGroups || b.bm25 - a.bm25 || b.termCount - a.termCount)
        .slice(0, RECALL_MAX)
      const names = loaded.map(item => item.label)
      const labels = names.length > 2 ? `${names.slice(0, -1).join(', ')}, and ${names.at(-1)}` : names.join(' and ')
      if (hits.length === 0) return project(`Nothing in ${labels} mentions "${query}". read_own_chat searches what was said.`)
      return project([
        every.length > 0 ? `Entries with "${query}" in ${labels}:` : `No entry has all of "${query}"; entries with the most of these words:`,
        ...hits.map(({ entry, tag }) => formatRecallLine(tag, entry.file, entry)),
      ].join('\n'))
    },
  }))

  // ---------------------------------------------------------------------------
  // The memory panel, of a Bot (its own memory and the team's) or of a group chat:
  // a summary the keeper's model writes, every entry, and "ask or update", one model
  // call whose changes go through the same path as the tools.

  const USER = { id: 'user', name: 'user' }
  const languageNow = () => rt.uiLanguage?.() ?? 'the language most entries are written in'
  const panelEntries = (files, scope) => allEntries(files).map(entry => ({
    scope, topic: entry.file.topic ?? null, text: entry.text, id: entryId(entry),
    added: entry.meta.added ?? null, by: entry.meta.by ?? null, source: entry.meta.source ?? null,
    until: entry.meta.until ?? null, pinned: isPinned(entry), expired: isExpired(entry, today()),
  }))

  // A Bot's memory calls run on what the Bot runs on: a local agent Bot's on its own
  // CLI and model (see botShot). Also returns `authorizedProvider` derived from the
  // Bot's own configured model (before any silent catalog fallback in `desiredModel`)
  // so callers omit newly-added workspace/profile references whenever a review override
  // or fallback routes to a different provider.
  async function resolveShotRoute(bot, reviewRoute) {
    const configured = splitRef(bot?.model) ?? splitRef(bot?.appliedModel)
    const own = splitRef(await rt.desiredModel(bot))
    const localOwn = rt.isLocalAgentRoute?.(own?.provider) === true
    if (reviewRoute !== undefined && !localOwn) {
      const authorizedProvider = configured?.provider ?? splitRef(await rt.defaultModel())?.provider
      return { route: reviewRoute, authorizedProvider }
    }
    const route = own ?? splitRef(await rt.defaultModel())
    if (route === undefined) throw new Error('No model is available. Add one in Settings > Models.')
    const authorizedProvider = configured?.provider ?? route.provider
    return { route, authorizedProvider }
  }
  const modelFor = async (bot, reviewRoute) => (await resolveShotRoute(bot, reviewRoute)).route
  const modelTimeoutMs = config.memoryModelTimeoutMs ?? MODEL_TIMEOUT_MS
  // The panel's model calls belong to the Bot or group whose memory they serve;
  // without the tag the meter would file them under "other". Auxiliary memory calls
  // can pass a dedicated `cacheKey` so their prompt_cache_key / session-id does not
  // collide with the Bot's main chat session while usage still bills under `tag.sessionId`.
  const shotSignal = (signal) => {
    const timeout = AbortSignal.timeout(modelTimeoutMs)
    return signal === undefined ? timeout : AbortSignal.any([signal, timeout])
  }
  async function oneShot(route, system, text, tag, signal) {
    signal?.throwIfAborted()
    const info = await ctx.llm.resolveModelInfo(route.provider, route.model).catch(() => undefined)
    const efforts = info?.reasoning?.efforts ?? []
    // Thinking counts against the same output budget as the answer, so ask for
    // the least the model offers: 'off' when it has one, else its lowest level.
    const effort = efforts.some(entry => entry.id === 'off') ? 'off' : efforts.at(0)?.id
    // The adapter's default guides the first request. An explicit retry budget
    // can exceed that default when a thinking model ran out of room.
    const first = Math.min(info?.defaultMaxTokens ?? SUMMARY_MAX_TOKENS, SUMMARY_MAX_TOKENS)
    const retry = first < SUMMARY_MAX_TOKENS ? SUMMARY_MAX_TOKENS : SUMMARY_RETRY_MAX_TOKENS
    const budgets = [first, retry]
    const messages = [{ role: 'user', content: [{ type: 'text', text }] }]
    if (tag !== undefined) rt.tagUsage?.(messages, tag)
    const cacheSessionId = stableCacheKey(tag?.cacheKey) ?? tag?.sessionId
    let lastKind = 'stop'
    for (let attempt = 0; attempt < budgets.length; attempt += 1) {
      signal?.throwIfAborted()
      const maxTokens = budgets[attempt]
      const callOptions = {
        provider: route.provider,
        model: route.model,
        ...(cacheSessionId === undefined ? {} : { sessionId: cacheSessionId }),
        ...(effort === undefined ? {} : { reasoningEffort: effort }),
        system,
        messages,
        maxTokens,
        signal: shotSignal(signal),
      }
      const assembler = await (rt.assembleLlm ? rt.assembleLlm(callOptions) : assembleLlmStream(ctx, callOptions, { backoff: rt.config?.llmRetryBackoff }))
      signal?.throwIfAborted()
      const finish = assembler.finish
      // The only signal here is the time limit; the provider reports it as a bare
      // "Request was aborted", which tells nobody that the model was too slow (#2026).
      if (finish.kind === 'aborted' && callOptions.signal.aborted) throw new Error(`${route.provider}/${route.model} did not answer within ${modelTimeoutMs / 1000} s`)
      // A cancelled call is the caller's decision, not a route that may answer again.
      if (finish.kind === 'aborted') throw new Error(finish.failure?.message ?? 'aborted')
      if (finish.kind === 'error') {
        const failure = finish.failure
        // A gateway can report empty output as 502. The pi-ai adapter
        // classifies 5xx as SERVER without preserving the HTTP status.
        const mayBeEmpty = failure?.code === 'EMPTY_RESPONSE' || failure?.status === 502
          || (failure?.code === 'SERVER' && failure.status === undefined)
        if (attempt !== 0 || !mayBeEmpty) throw providerFailure(failure)
        continue
      }
      const rawReply = assembler.blocks().filter(block => block.type === 'text').map(block => block.text).join('\n').trim()
      let reply = rawReply
      if (rawReply !== '') {
        let validJson = false
        let probe = rawReply
        if (probe.startsWith('```') && probe.endsWith('```')) {
          const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```$/i.exec(probe)
          if (fenced) probe = fenced[1].trim()
        }
        if (probe.startsWith('{') && probe.endsWith('}')) {
          try { JSON.parse(probe); validJson = true } catch {}
        }
        if (!validJson) reply = stripReasoning(rawReply).trim()
      }
      if (finish.kind !== 'max-tokens' && reply !== '') return reply
      // Drop the incomplete reply and try once with more output room.
      lastKind = finish.kind
    }
    const where = `${budgets.join(' and ')} output tokens`
    throw new Error(lastKind === 'max-tokens'
      ? `The model's answer was cut off at ${where}; no complete answer was written`
      : `The model wrote nothing within ${where}; no complete answer was written`)
  }

  // A served model can still refuse the call (a key without access, say), and
  // desiredModel only falls back for models that are not served; so a failed call
  // is tried once more on the profile default.
  async function botShot(bot, system, text, tag, { reviewRoute, signal, crossProviderText, onCrossProvider, forbidCrossProvider = false } = {}) {
    const { route, authorizedProvider } = await resolveShotRoute(bot, reviewRoute)
    signal?.throwIfAborted()
    const payloadFor = (target) => {
      const different = authorizedProvider === undefined || target?.provider !== authorizedProvider
      if (different) {
        if (forbidCrossProvider) {
          onCrossProvider?.()
          const skipped = new Error('Skipped cross-provider auxiliary request')
          skipped.code = 'MEMORY_CROSS_PROVIDER_SKIPPED'
          throw skipped
        }
        if (crossProviderText !== undefined) {
          onCrossProvider?.()
          return crossProviderText
        }
      }
      return text
    }
    // A local agent CLI answers in a one-off read-only session; a fallback never
    // leaves the Bot's run mode. Pass `promptForRoute` so quota failover to another
    // account selects the cross-provider payload (or aborts when forbidden) per attempt.
    if (rt.isLocalAgentRoute?.(route.provider) === true) {
      const promptForRoute = (crossProviderText !== undefined || forbidCrossProvider)
        ? actualRoute => payloadFor({ provider: actualRoute })
        : undefined
      const initialPrompt = payloadFor(route)
      const reply = String(await rt.localAgentAsk(tag?.sessionId ?? rt.chatOf?.(bot.id) ?? bot.id, {
        route: route.provider,
        model: route.model,
        system,
        prompt: initialPrompt,
        ...(promptForRoute === undefined ? {} : { promptForRoute }),
        kind: tag?.kind ?? 'memory',
        signal: shotSignal(signal),
      }) ?? '').trim()
      // As on a model: an empty answer is no answer, so nothing saved is replaced by it.
      if (reply === '') throw new Error(`${route.provider}/${route.model} wrote nothing; no answer was written`)
      return reply
    }
    if (reviewRoute !== undefined) return oneShot(route, system, payloadFor(route), tag, signal)
    try {
      return await oneShot(route, system, payloadFor(route), tag, signal)
    } catch (error) {
      signal?.throwIfAborted()
      if (error?.code === 'MEMORY_CROSS_PROVIDER_SKIPPED') throw error
      const fallback = splitRef(await rt.defaultModel())
      if (fallback === undefined || (fallback.provider === route.provider && fallback.model === route.model)) throw error
      try {
        return await oneShot(fallback, system, payloadFor(fallback), tag, signal)
      } catch (again) {
        signal?.throwIfAborted()
        if (again?.code === 'MEMORY_CROSS_PROVIDER_SKIPPED') throw again
        const said = failure => failure?.message ?? String(failure)
        throw new Error(`${route.provider}/${route.model}: ${said(error)}; ${fallback.provider}/${fallback.model}: ${said(again)}`)
      }
    }
  }

  const reviewShot = (bot, system, text, tag, signal, options = {}) => {
    const route = splitRef(state.prefs.memoryReviewModel)
    const reviewRoute = route?.model && !rt.isLocalAgentRoute?.(route.provider) ? route : undefined
    return botShot(bot, system, text, tag, { ...options, reviewRoute, signal })
  }

  /** @type {Map<string, {hash:string, text:string, at:number}>} */
  const summaries = new Map()
  const summarizing = new Map()
  const summaryFailures = new Map()
  const summaryPath = id => join(root, 'summaries', `${safeId(id)}.json`)
  const savedSummaryAsync = async (id) => {
    if (summaries.has(id)) return summaries.get(id)
    try {
      const value = JSON.parse(await readFile(summaryPath(id), 'utf8'))
      if (typeof value?.hash === 'string' && typeof value.text === 'string') {
        lruSet(summaries, id, value, SUMMARY_CACHE_MAX)
        return value
      }
    } catch { /* none yet */ }
    return undefined
  }
  const formatSummaryLine = entry => `- ${entry.file.topic ? `[[${entry.file.topic}]] ` : ''}${entry.text}`
  const activeLinesFor = (files, day) => allEntries(files).filter(entry => !isExpired(entry, day)).map(formatSummaryLine)

  async function panelBudget(keeper) {
    if (keeper !== undefined) await noteWindow(keeper).catch(() => {})
    const usable = keeper === undefined ? undefined : windowUsable(keeper)
    if (usable === undefined) return PANEL_MEMORY_DEFAULT
    return Math.min(PANEL_MEMORY_MAX, Math.max(PANEL_MEMORY_MIN, Math.floor(usable * 0.25)))
  }

  // Fits MEMORY.md first, then takes newest entries round-robin across topics so every
  // topic is represented inside the keeper's summary prompt budget.
  function boundedSummaryLines(files, budget, day) {
    const main = allEntries(files.slice(0, 1)).filter(entry => !isExpired(entry, day))
    const topicBuckets = files.slice(1).map(file => file.entries
      .filter(entry => !isExpired(entry, day))
      .map(entry => ({ ...entry, file }))
      .sort((a, b) => String(b.meta?.added ?? '').localeCompare(String(a.meta?.added ?? ''))))
      .filter(bucket => bucket.length > 0)
    const picked = []
    let used = 0
    for (const entry of main) {
      const line = formatSummaryLine(entry)
      if (picked.length > 0 && used + line.length > budget) continue
      picked.push(line)
      used += line.length
    }
    const totalTopic = topicBuckets.reduce((sum, bucket) => sum + bucket.length, 0)
    let keptTopic = 0
    let progressed = true
    while (progressed) {
      progressed = false
      for (const bucket of topicBuckets) {
        const entry = bucket.shift()
        if (entry === undefined) continue
        const line = formatSummaryLine(entry)
        if (picked.length > 0 && used + line.length > budget) continue
        picked.push(line)
        used += line.length
        keptTopic += 1
        progressed = true
      }
    }
    const omitted = totalTopic - keptTopic
    if (omitted > 0) picked.push(`(${omitted} older topic entries omitted)`)
    return picked
  }

  // Ranks topic entries by word overlap with the user's panel question (then newest) so
  // memoryAsk stays within budget while prioritizing entries the user is asking about.
  function boundedAskEntries(loadedScopes, question, budget) {
    const main = []
    const topics = []
    for (const [tag, files] of loadedScopes) {
      for (const entry of allEntries(files.slice(0, 1))) main.push({ ...entry, scope: tag })
      for (const entry of allEntries(files.slice(1))) topics.push({ ...entry, scope: tag })
    }
    let used = main.reduce((sum, entry) => sum + entry.text.length, 0)
    const asked = wordsOf(question)
    const shared = entry => [...wordsOf(`${entry.text} ${entry.file.topic ?? ''}`)].filter(word => asked.has(word)).length
    const ordered = topics.map((entry, at) => ({ entry, at, score: shared(entry) }))
      .sort((a, b) => b.score - a.score || String(b.entry.meta?.added ?? '').localeCompare(String(a.entry.meta?.added ?? '')) || a.at - b.at)
    const kept = new Set()
    for (const { entry } of ordered) {
      if (used + entry.text.length > budget) continue
      used += entry.text.length
      kept.add(entry)
    }
    return { numbered: [...main, ...topics.filter(entry => kept.has(entry))], left: topics.length - kept.size }
  }

  // What a panel is about: a Bot (`botId`) or a group chat (`roomId`), the memory it
  // shows by tag, and the keeper, whose model writes the summary and answers. A group
  // left with no Bot has no keeper: its entries still show and can be removed.
  function panelOf(body) {
    if (body.roomId !== undefined && body.roomId !== null) {
      const room = rt.roomOf(String(body.roomId))
      if (room === undefined) throw new Error('Unknown group chat')
      return { id: room.id, name: room.name, group: true, keeper: keeperOf(room), tag: { sessionId: rt.sessionOfRoom(room), kind: 'memory' }, scopes: { group: groupScope(room.id) } }
    }
    const bot = rt.botOf(String(body.botId ?? ''))
    if (bot === undefined) throw new Error('Unknown Bot')
    return { id: bot.id, name: bot.name, group: false, keeper: bot, tag: { sessionId: rt.chatOf(bot.id), kind: 'memory', cacheKey: `mem-panel:${bot.id}` }, scopes: { own: ownScope(bot.id), team: TEAM } }
  }
  const panelBody = panel => (panel.group ? { roomId: panel.id } : { botId: panel.id })
  const panelLabel = (panel, scope) => (scope.kind === 'team' ? 'the team memory' : panel.group ? 'the group memory' : `${panel.name}'s memory`)

  function startSummary(panel, loaded, language, hash, day) {
    const { keeper } = panel
    const model = keeper.model
    const job = (async () => {
      const budget = await panelBudget(keeper)
      if (panel.group && rt.groupVaultUnavailable?.()) return
      const request = panel.group
        ? groupSummaryRequest({ name: panel.name, lines: boundedSummaryLines(loaded.group, budget, day), language })
        : summaryRequest({
            name: panel.name,
            own: boundedSummaryLines(loaded.own, Math.ceil(budget * 0.7), day),
            team: boundedSummaryLines(loaded.team, Math.floor(budget * 0.3), day),
            language,
          })
      const raw = await botShot(keeper, SUMMARY_SYSTEM, projectMemory(panel.group ? panel.id : undefined, request), panel.tag)
      if (panel.group && rt.groupVaultUnavailable?.()) return
      const text = panel.group ? rt.redactGroupVault?.(panel.tag.sessionId, raw) ?? raw : raw
      const value = { hash, text: text.slice(0, SUMMARY_TEXT_MAX), at: Date.now() }
      summaries.set(panel.id, value)
      summaryFailures.delete(panel.id)
      if (canWriteNow()) await writeText(summaryPath(panel.id), JSON.stringify(value, null, 2))
    })().catch((error) => {
      summaryFailures.set(panel.id, { hash, model, message: error?.message ?? String(error) })
      rt.warn('ds-bot: memory summary for %s failed: %s', panel.name, error)
    }).finally(() => summarizing.delete(panel.id))
    summarizing.set(panel.id, job)
  }

  // The summary is written again when the entries or the interface language change;
  // a failed one waits for `regenerate`, or a new model for the keeper, instead of
  // retrying on every poll.
  async function memoryView(body) {
    const panel = panelOf(body)
    if (panel.group) await rt.loadSecrets?.()
    const project = value => projectMemory(panel.group ? panel.id : undefined, value)
    const day = today()
    const loaded = await settled(async () => Object.fromEntries(await Promise.all(Object.entries(panel.scopes).map(async ([tag, scope]) => [tag, await loadScopeAsync(scope)]))))
    const entries = Object.entries(loaded).flatMap(([tag, files]) => panelEntries(files, tag))
    const activeCount = entries.filter(entry => !entry.expired).length
    const language = languageNow()
    const hash = createHash('sha256').update(JSON.stringify([language, ...Object.values(loaded).map(files => activeLinesFor(files, day))])).digest('hex')
    const [saved, tidy] = await Promise.all([savedSummaryAsync(panel.id), tidyViewAsync(panel.scopes)])
    const prior = summaryFailures.get(panel.id)
    const failed = prior?.hash === hash && prior.model === panel.keeper?.model ? prior : undefined
    const wanted = body.regenerate === true || (body.summarize === true && saved?.hash !== hash && failed === undefined)
    if (wanted && activeCount > 0 && panel.keeper !== undefined && !summarizing.has(panel.id)) startSummary(panel, loaded, language, hash, day)
    return {
      ...panelBody(panel),
      entries: entries.map(entry => ({ ...entry, text: project(entry.text), topic: project(entry.topic), by: project(entry.by), source: project(entry.source) })),
      sizes: Object.fromEntries(Object.entries(loaded).map(([tag, files]) => [tag, bodySize(files[0])])),
      limits: { ...MEMORY_LIMITS, ...Object.fromEntries(Object.entries(panel.scopes).map(([tag, scope]) => [tag, mainLimit(scope)])) },
      summary: activeCount > 0 && saved !== undefined ? {
        text: panel.group ? rt.redactGroupVault?.(panel.tag.sessionId, saved.text) ?? saved.text : saved.text,
        at: saved.at,
      } : null,
      fresh: activeCount === 0 || saved?.hash === hash,
      summarizing: summarizing.has(panel.id),
      tidy: tidy === null ? null : { ...tidy, items: project(tidy.items) },
      keys: Object.fromEntries(Object.entries(panel.scopes).map(([tag, scope]) => [tag, scopeKey(scope)])),
      places: [
        ...Object.values(state.bots).map(bot => ({ key: scopeKey(ownScope(bot.id)), kind: 'bot', name: bot.name })),
        ...Object.values(state.rooms).map(room => ({ key: scopeKey(groupScope(room.id)), kind: 'group', name: room.name })),
      ],
      error: failed !== undefined && !summarizing.has(panel.id) ? project(failed.message) : null,
    }
  }

  async function memoryAsk(body) {
    const panel = panelOf(body)
    if (panel.keeper === undefined) throw new Error('No Bot is left in this group chat')
    const text = String(body.text ?? '').trim().slice(0, ASK_TEXT_MAX)
    if (text === '') throw new Error('Type a question or a change first')
    if (panel.group) await rt.loadSecrets?.()
    if (panel.group && rt.groupVaultUnavailable?.()) throw Object.assign(new Error('Unlock the vault before asking about group memory.'), { code: REFUSED })
    const budget = await panelBudget(panel.keeper)
    const loadedScopes = await settled(async () => Promise.all(Object.entries(panel.scopes).map(async ([tag, scope]) => [tag, await loadScopeAsync(scope)])))
    const { numbered, left } = boundedAskEntries(loadedScopes, text, budget)
    const request = askRequest({ name: panel.name, group: panel.group, numbered, left, language: languageNow(), text })
    const answer = parseAsk(await botShot(panel.keeper, askSystem(panel.group), projectMemory(panel.group ? panel.id : undefined, request), panel.tag))
    const meta = { source: 'memory panel', by: 'user', added: today() }
    const home = panel.group ? 'group' : 'own'
    const changes = []
    for (const change of answer.changes.slice(0, ASK_CHANGES_MAX)) {
      const op = String(change?.op ?? '')
      const target = numbered[Number(change?.entry) - 1]
      const tag = op === 'add' ? (change.team === true && panel.scopes.team !== undefined ? 'team' : home) : target?.scope ?? home
      const scope = panel.scopes[tag]
      const label = panelLabel(panel, scope)
      const next = cleanEntry(change?.text)
      try {
        if (op !== 'add' && target === undefined) throw new Error(`There is no entry ${change?.entry}.`)
        if (op === 'add' || op === 'edit') {
          const problem = entryProblem(next)
          if (problem) throw new Error(problem)
        }
        if (op === 'add') await addEntry({ scope, text: next, meta, actor: USER, label })
        else if (op === 'edit') await replaceEntry({ scope, topic: target.file.topic, match: target.text, text: next, meta, actor: USER, label })
        else if (op === 'remove') await removeEntry({ scope, topic: target.file.topic, match: target.text, actor: USER, label })
        else continue
        changes.push({ op, scope: tag, text: op === 'remove' ? target.text : next, ...(op === 'edit' ? { before: target.text } : {}), ok: true })
      } catch (failure) {
        changes.push({ op, scope: tag, text: next || target?.text || '', ok: false, error: failure.message })
      }
    }
    const mask = panel.group ? groupMemoryMask(panel.id) : undefined
    const project = value => mask?.(value) ?? value
    return {
      reply: project(answer.reply),
      changes: changes.map(change => ({
        ...change, text: project(change.text),
        ...(change.before === undefined ? {} : { before: project(change.before) }),
        ...(change.error === undefined ? {} : { error: project(change.error) }),
      })),
      view: await memoryView(panelBody(panel)),
    }
  }

  const selectPanelEntry = (scope, body) => scope.kind !== 'group' ? undefined : async files => {
    await rt.loadSecrets?.()
    const project = value => projectMemory(scope.roomId, value)
    const entries = allEntries(files).filter(entry =>
      project(entry.file.topic ?? null) === (body.topic ?? null) && project(entry.text) === body.text)
    if (entries.length !== 1) throw noMatch(entries.length === 0
      ? `No group memory entry matches "${body.text ?? ''}". Reload the memory and try again.`
      : 'More than one group memory entry matches.')
    return entries[0]
  }

  // One entry the user removes from the list.
  async function memoryForget(body) {
    const panel = panelOf(body)
    const scope = panel.scopes[body.scope] ?? panel.scopes[panel.group ? 'group' : 'own']
    const topic = body.topic === null || body.topic === undefined ? undefined : cleanTopic(body.topic)
    await removeEntry({ scope, topic, match: String(body.text ?? ''), actor: USER, label: panelLabel(panel, scope), select: selectPanelEntry(scope, body) })
    return await memoryView(panelBody(panel))
  }

  // The user's own words for one entry, from a window that edits the list in place
  // (the mobile API): no model call, the same checks as the tools.
  const userEntry = (raw) => {
    const text = cleanEntry(raw)
    const problem = entryProblem(text)
    if (problem) throw Object.assign(new Error(problem), { code: 'bot/invalid' })
    return text
  }
  const userTopic = raw => (raw === null || raw === undefined || raw === '' ? undefined : cleanTopic(raw))
  async function memoryEdit(body) {
    const panel = panelOf(body)
    const scope = panel.scopes[body.scope] ?? panel.scopes[panel.group ? 'group' : 'own']
    const text = userEntry(body.next)
    const meta = { source: 'memory panel', by: 'user', added: today() }
    await replaceEntry({ scope, topic: userTopic(body.topic), match: String(body.text ?? ''), text, meta, actor: USER, label: panelLabel(panel, scope), select: selectPanelEntry(scope, body) })
    return memoryView(panelBody(panel))
  }
  async function memoryAdd(body) {
    const panel = panelOf(body)
    const scope = panel.scopes[body.scope] ?? panel.scopes[panel.group ? 'group' : 'own']
    const text = userEntry(body.text)
    const meta = { source: 'memory panel', by: 'user', added: today() }
    await addEntry({ scope, topic: userTopic(body.topic), text, meta, actor: USER, label: panelLabel(panel, scope) })
    return memoryView(panelBody(panel))
  }

  // One team entry the user brings in front of every Bot, or sends back to wait in a topic.
  async function memoryLayer(body) {
    const panel = panelOf(body)
    const scope = panel.scopes.team
    if (scope === undefined) throw new Error('Only team entries have a place to move to')
    const topic = body.topic === null || body.topic === undefined ? undefined : cleanTopic(body.topic)
    const label = panelLabel(panel, scope)
    await queued(async () => {
      await recoverPending()
      writable(scope, USER)
      const files = await loadScopeAsync(scope)
      const old = findOne(files, topic, String(body.text ?? ''), label)
      const always = body.always === true
      if (always === (old.file.topic === undefined)) return
      const line = old.file.lines[old.line]
      const remaining = old.file.lines.filter((_line, at) => at !== old.line)
      const main = files[0]
      const steps = []
      let to = MAIN
      if (always) {
        const emptied = isEmptyTopic(remaining)
        const mainBase = main.lines.length > 0 ? main.lines : parseMemory(EMPTY_MAIN).lines
        const put = insertEntry(emptied ? removeLink(mainBase, old.file.topic) : mainBase, line)
        const seen = files.map(file => (file === old.file ? { ...file, ...parseMemory(joinLines(remaining)), content: joinLines(remaining) } : file))
        const room = makeRoom(seen, scope, put, line)
        steps.push(emptied ? removeStep(old.file.path) : writeStep(old.file.path, joinLines(remaining)), writeStep(main.path, joinLines(room.lines)), ...room.steps)
      } else {
        const shared = roomInTopic(files, scope, TEAM_SHARED, line.length)
        to = `${shared}.md`
        const target = files.find(file => file.topic === shared)
        const base = target?.lines.length > 0 ? target.lines : parseMemory(`# ${shared}\n`).lines
        const left = main.links.includes(shared) ? remaining : addLink(remaining, shared)
        steps.push(writeStep(join(dirOf(scope), to), joinLines(insertEntry(base, line))), writeStep(main.path, joinLines(left)))
      }
      await publish({ op: 'move', scope: scopeKey(scope), steps, row: { op: 'move', scope: scopeKey(scope), file: old.file.file, to, ...actorOf(USER), after: line } })
    })
    return await memoryView(panelBody(panel))
  }

  // One entry the user moves to another memory. It goes as it is, with its id, end
  // date and pin. The new place is written first, so an interruption can leave it in
  // both places but never in neither. In the team's it waits in a topic, as one from a
  // review does: what every Bot always reads is a choice of its own.
  async function memoryMove(body) {
    const panel = panelOf(body)
    const from = panel.scopes[body.scope] ?? panel.scopes[panel.group ? 'group' : 'own']
    const to = journalScope(body.to)
    if (to === undefined) throw new Error('Choose where to move the entry')
    if (scopeKey(to) !== scopeKey(from)) {
      await queued(async () => {
        await recoverPending()
        writable(from, USER)
        const files = await loadScopeAsync(from)
        const wantedTopic = userTopic(body.topic)
        const file = files.find(item => item.topic === wantedTopic)
        const entry = file?.entries.find(item => item.text === body.text)
        if (entry === undefined) throw noMatch('This entry changed or moved. Reload the memory and try again.')
        const old = { ...entry, file }
        await checkGroupMemoryWrite(from, [old.file.lines[old.line]])
        await addEntryNow({ scope: to, topic: to.kind === 'team' ? TEAM_SHARED : undefined, text: old.text, meta: { ...old.meta, id: entryId(old) }, actor: USER, label: labelOf(to), moving: true })
        await removeEntryNow({ scope: from, files, old, actor: USER, label: panelLabel(panel, from) })
      })
    }
    return await memoryView(panelBody(panel))
  }

  // One entry the user pins, or lets go of. Its text and the rest stay as they are.
  async function memoryPin(body) {
    const panel = panelOf(body)
    const scope = panel.scopes[body.scope] ?? panel.scopes[panel.group ? 'group' : 'own']
    const topic = body.topic === null || body.topic === undefined ? undefined : cleanTopic(body.topic)
    const label = panelLabel(panel, scope)
    await queued(async () => {
      await recoverPending()
      writable(scope, USER)
      const files = await loadScopeAsync(scope)
      const select = selectPanelEntry(scope, body)
      const old = select === undefined ? findOne(files, topic, String(body.text ?? ''), label) : await select(files)
      const { pinned: _pinned, ...meta } = old.meta
      const line = formatEntry(old.text, { ...meta, id: entryId(old), ...(body.pin === true ? { pinned: 'user' } : {}) })
      const lines = [...old.file.lines]
      const before = lines[old.line]
      lines[old.line] = line
      await publish({ op: 'replace', scope: scopeKey(scope), steps: [writeStep(old.file.path, joinLines(lines))], row: { op: 'replace', scope: scopeKey(scope), file: old.file.file, ...actorOf(USER), before, after: line }, pin: body.pin === true })
    })
    return await memoryView(panelBody(panel))
  }

  // ---------------------------------------------------------------------------
  // Undoing a change from the change log.
  //
  // Every row of journal.jsonl (or a private Bot's own log) holds the line a change
  // left and the one it replaced, so one row can be undone with its inverse: an add
  // is taken out, a remove or replace puts its line back. A restore is applied only
  // while what it reads still reads as the row left it — an entry that changed
  // since, or a line already back, is a NO_MATCH rather than a silent delete. A
  // line going back passes the checks a new entry does, so nothing the memory no
  // longer keeps returns and a fact remembered again is not duplicated. The
  // restore itself is a change: it goes through publish like the rest, and its row
  // is the inverse op with the id of the row it undid, so it can be undone again.
  // Archive rows move whole folders and are not undone this way.

  const journalScope = key => (key === 'team' ? TEAM
    : typeof key === 'string' && key.startsWith('bot:') ? ownScope(key.slice(4))
      : typeof key === 'string' && key.startsWith('group:') ? groupScope(key.slice(6))
        : undefined)

  // The logs a panel's scopes write to: the shared log, plus a private Bot's own
  // (or legacy per-Bot journal left from before toggling Private -> Public) read-only.
  const journalPathsOfAsync = async (panel) => {
    const paths = new Set()
    for (const scope of Object.values(panel.scopes)) {
      paths.add(journalFor(scopeKey(scope), 'restore').path)
      if (scope.kind === 'bot') {
        const ownLog = join(dirOf(scope), 'journal.jsonl')
        if (await existsAsync(ownLog)) paths.add(ownLog)
      }
    }
    return [...paths]
  }

  const journalRowsAsync = async (path) => {
    const rows = []
    for (const line of (await readJournalAsync(path)).split('\n')) {
      try {
        const row = JSON.parse(line)
        if (row !== null && typeof row === 'object') rows.push(row)
      } catch { /* a half-written or foreign line is not a row */ }
    }
    return rows
  }

  // Every change the owner's scopes made, oldest first across the logs they
  // landed in. A row outside those scopes is not the owner's to see or undo.
  async function ownerRowsAsync(panel) {
    const keys = new Set(Object.values(panel.scopes).map(scopeKey))
    const paths = await journalPathsOfAsync(panel)
    const lists = await Promise.all(paths.map(path => journalRowsAsync(path)))
    const rows = []
    for (const list of lists) {
      for (const row of list) if (keys.has(row.scope)) rows.push(row)
    }
    return rows.sort((a, b) => String(a.time).localeCompare(String(b.time)))
  }

  // Reads a change log backwards in bounded 64 KB byte chunks asynchronously so
  // paging history never loads a large append-only journal synchronously into memory.
  async function* reverseJournalChunksAsync(path, chunkBytes = JOURNAL_TAIL_BYTES) {
    const fh = await openReadableFileAsync(path)
    if (fh === undefined) return
    try {
      let pos = (await fh.stat()).size
      let tail = Buffer.alloc(0)
      while (pos > 0) {
        const readSize = Math.min(chunkBytes, pos)
        pos -= readSize
        const buf = Buffer.alloc(readSize)
        let at = 0
        while (at < readSize) {
          const { bytesRead } = await fh.read(buf, at, readSize - at, pos + at)
          if (bytesRead === 0) break
          at += bytesRead
        }
        const slice = buf.subarray(0, at)
        const combined = tail.length > 0 ? Buffer.concat([slice, tail]) : slice
        const rows = []
        let end = combined.length
        while (end > 0) {
          const nl = combined.lastIndexOf(0x0a, end - 1)
          if (nl === -1) break
          const lineBuf = combined.subarray(nl + 1, end)
          end = nl
          if (lineBuf.length === 0) continue
          try {
            const row = JSON.parse(lineBuf.toString('utf8'))
            if (row !== null && typeof row === 'object') rows.push(row)
          } catch { /* half-written or foreign line */ }
        }
        tail = combined.subarray(0, end)
        if (pos === 0 && tail.length > 0) {
          try {
            const row = JSON.parse(tail.toString('utf8'))
            if (row !== null && typeof row === 'object') rows.push(row)
          } catch { /* half-written or foreign line */ }
          tail = Buffer.alloc(0)
        }
        if (rows.length > 0) yield rows
      }
    } catch (error) {
      unreadable(path, error)
    } finally {
      await fh.close().catch(() => {})
    }
  }

  const HISTORY_PAGE = 50
  const cmpTime = (a, b) => (a < b ? -1 : a > b ? 1 : 0)

  async function memoryHistory(body) {
    const panel = panelOf(body)
    if (panel.group) await rt.loadSecrets?.()
    const project = value => projectMemory(panel.group ? panel.id : undefined, value)
    const before = body.before !== undefined && body.before !== null ? body.before : undefined
    const { page, hasMore, undone } = await settled(async () => {
      const keys = new Set(Object.values(panel.scopes).map(scopeKey))
      const seenUndone = new Set()
      const collected = []
      let order = 0
      const streams = (await journalPathsOfAsync(panel)).map(path => ({ iter: reverseJournalChunksAsync(path), done: false, minTime: undefined }))
      let dirty = false
      const ensureSorted = () => {
        if (!dirty) return
        collected.sort((a, b) => cmpTime(String(b.row.time ?? ''), String(a.row.time ?? '')) || a.order - b.order)
        dirty = false
      }
      const sliceAfterBefore = () => {
        ensureSorted()
        if (before === undefined) return collected
        const at = collected.findIndex(item => item.row.id === before)
        return at === -1 ? undefined : collected.slice(at + 1)
      }
      try {
        for (;;) {
          const active = streams.filter(stream => !stream.done)
          if (active.length === 0) break
          if (collected.length > HISTORY_PAGE) {
            const slice = sliceAfterBefore()
            if (slice !== undefined && slice.length > HISTORY_PAGE) {
              const cutoff = String(slice[HISTORY_PAGE].row.time ?? '')
              if (active.every(stream => stream.minTime !== undefined && stream.minTime < cutoff)) break
            }
          }
          // Pull the next 64 KB chunk from whichever active log has the highest watermark.
          const nextStream = active.reduce((best, stream) => (
            best.minTime === undefined ? best
              : stream.minTime === undefined ? stream
                : cmpTime(stream.minTime, best.minTime) > 0 ? stream : best
          ))
          const step = await nextStream.iter.next()
          if (step.done) {
            nextStream.done = true
            continue
          }
          let chunkMin = nextStream.minTime
          for (const row of step.value) {
            const time = String(row.time ?? '')
            if (time !== '' && (chunkMin === undefined || time < chunkMin)) chunkMin = time
            if (!keys.has(row.scope)) continue
            if (typeof row.restored === 'string') seenUndone.add(row.restored)
            if (row.op === 'add' || row.op === 'remove' || row.op === 'replace') {
              collected.push({ row, order: order++ })
              dirty = true
            }
          }
          if (chunkMin !== undefined) nextStream.minTime = chunkMin
        }
      } finally {
        await Promise.all(streams.map(stream => stream.iter.return?.()))
      }
      const slice = sliceAfterBefore() ?? []
      return {
        page: slice.slice(0, HISTORY_PAGE).map(item => item.row),
        hasMore: slice.length > HISTORY_PAGE,
        undone: seenUndone,
      }
    })
    return {
      rows: page.map(row => ({
        id: row.id,
        time: row.time,
        op: row.op,
        scope: row.scope === 'team' ? 'team' : typeof row.scope === 'string' && row.scope.startsWith('group:') ? 'group' : 'own',
        text: project(splitMeta(String((row.op === 'remove' ? row.before : row.after) ?? '').replace(/^\s*[-*]\s+/, '')).text),
        by: row.actor === 'user' ? 'user' : project(String(row.actorName ?? row.actor ?? '')),
        restored: undone.has(row.id),
      })),
      more: hasMore ? page.at(-1).id : null,
    }
  }
  // The entry lines a file still has exactly as a row recorded them; restoring on
  // less than a whole line would undo a different change than the one it reads.
  const exactLines = (file, line) => file.entries.filter(entry => file.lines[entry.line] === line)
  const noMatch = message => Object.assign(new Error(message), { code: NO_MATCH })
  // A row's file is a flat name — a file of the scope's folder, never a path. A
  // row is read, not trusted: a name with separators would reach another scope's
  // folder when it is joined back for a rebuild, inside() or not, and a control
  // character would make the write fail after the pending record was accepted.
  // The name does not have to be a cleanTopic name: hand-renamed files still list.
  const flatFile = name => name === MAIN || (typeof name === 'string' && name.endsWith('.md') && !/[/\\:]/.test(name) && [...name].every(ch => ch >= ' ' && ch !== '\x7f'))
  // The line a row puts back is one whole entry, the same bullets parseMemory
  // reads: a heading or a line with a newline in it would corrupt the file and
  // make what follows it vanish from bot_recall.
  const entryLine = line => typeof line === 'string' && !/[\r\n]/.test(line) && /^\s*[-*]\s+\S/.test(line)

  async function memoryRestore(body) {
    const panel = panelOf(body)
    const id = String(body.id ?? '')
    if (id === '') throw new Error('Give the change log id of the change to restore.')
    await queued(async () => {
      await recoverPending()
      // Only a change the owner's own scopes made can be undone: the row comes
      // from the same logs memory-history reads.
      const rows = await ownerRowsAsync(panel)
      const row = rows.find(record => record.id === id)
      if (row === undefined) throw new Error('That change is not in the change log of this memory.')
      if (rows.some(record => record.restored === id)) throw new Error('That change is already restored.')
      const scope = journalScope(row.scope)
      if (scope === undefined || !flatFile(row.file)) {
        throw new Error('That change is not a change that can be restored.')
      }
      if (row.op === 'archive') throw new Error('An archived memory cannot be restored from the change log.')
      if (row.op !== 'add' && row.op !== 'remove' && row.op !== 'replace') {
        throw new Error('That change is not a change that can be restored.')
      }
      writable(scope, USER)
      const label = labelOf(scope)
      const files = await loadScopeAsync(scope)
      const target = files.find(file => file.file === row.file)
      const base = { scope: scopeKey(scope), file: row.file, ...actorOf(USER), restored: row.id }
      const steps = []

      if (row.op === 'add') {
        // Undoing an add takes the line back out. It must still read as it was
        // written; a topic left with only its title goes, and its link with it.
        if (target === undefined || typeof row.after !== 'string') {
          throw noMatch(`The entry the change added is not where the change log left it; it may have changed or been removed since.`)
        }
        const found = exactLines(target, row.after)
        if (found.length === 0) throw noMatch(`The entry the change added is no longer in ${label}; it may have changed or been removed since.`)
        if (found.length > 1) throw noMatch(`The line the change added is in ${label} more than once; restore it by hand so the wrong one is not removed.`)
        // The line comes out of the file but goes into the change log as this
        // row's before: a value that became a saved secret since is not journaled.
        if (secretEntry(row.after)) throw new Error(`The entry the change added cannot be taken out: it looks like a key, token, password, or ID number, which memory never keeps.`)
        const lines = target.lines.filter((_line, index) => index !== found[0].line)
        const empty = target.topic !== undefined && isEmptyTopic(lines)
        if (empty) {
          steps.push(removeStep(target.path))
          const main = files[0]
          if (main.links.includes(target.topic)) steps.push(writeStep(main.path, joinLines(removeLink(main.lines, target.topic))))
        } else {
          steps.push(writeStep(target.path, joinLines(lines)))
        }
        await publish({ op: 'remove', scope: scopeKey(scope), steps, row: { op: 'remove', ...base, before: row.after, ...(empty ? { removedTopic: true } : {}) } })
        return
      }

      if (row.op === 'remove') {
        // Undoing a remove puts the line back. The original place is not in the
        // row, so it goes where a new entry would; a topic the remove took away
        // is made again with its link, and a line already back is not duplicated.
        if (!entryLine(row.before)) throw new Error(`That change is not a change that can be restored.`)
        // The whole line, metadata included, must still be keepable: a value
        // anywhere in it may be a saved secret since the row was written.
        if (secretEntry(row.before)) throw new Error(`The entry the change removed cannot be put back: it looks like a key, token, password, or ID number, which memory never keeps.`)
        const back = splitMeta(row.before.replace(/^\s*[-*]\s+/, '')).text
        const problem = entryProblem(back)
        if (problem !== undefined) throw new Error(`The entry the change removed cannot be put back: ${problem}`)
        const [same] = matchEntries(allEntries(files), back).filter(entry => squash(entry.text) === squash(back))
        if (same !== undefined) throw noMatch(`The entry the change removed is already in ${label} (${fileName(same.file)}); there is nothing to restore.`)
        let file = target
        if (file === undefined) {
          // The file may still be there under another case: a file system that folds
          // case reports row.file as existing and a fresh file would replace it,
          // losing what was saved since. Folded names differ only in case, so the
          // loaded variant is the same file; a sensitive file system keeps them
          // apart and rebuilds. The journal names what is written, so a restore of
          // this row finds it again.
          if (await existsAsync(join(dirOf(scope), row.file))) {
            file = files.find(item => item.file.toLowerCase() === row.file.toLowerCase())
            if (file === undefined) throw noMatch(`A file named ${row.file} is already in ${label}; the entry the change took out can be restored by hand.`)
          } else {
            const topic = row.removedTopic === true && row.file.endsWith('.md') && row.file !== MAIN ? row.file.slice(0, -3) : undefined
            if (topic === undefined) throw noMatch(`The file the change took the entry from is gone; restore it by hand.`)
            // The rebuilt topic carries its name into a heading and the Index link:
            // a name that is a saved secret now must not come back either.
            if (secretEntry(topic)) throw new Error(`The topic the change removed cannot be put back: its name looks like a key, token, password, or ID number, which memory never keeps.`)
            file = { topic, file: row.file, path: join(dirOf(scope), row.file), content: '', ...parseMemory(`# ${topic}\n`) }
          }
        }
        const { room, steps: insertSteps } = insertWithRoom(files, scope, file, row.before)
        steps.push(...insertSteps)
        await publish({ op: 'add', scope: scopeKey(scope), steps, row: { op: 'add', ...base, file: file.file, after: row.before, ...movedRow(room) } })
        return
      }

      // row.op === 'replace': the recorded after-line is put back to before.
      if (!entryLine(row.before)) throw new Error(`That change is not a change that can be restored.`)
      // The whole before-line, metadata included, must still be keepable.
      if (secretEntry(row.before)) throw new Error(`The entry the change changed cannot be put back: it looks like a key, token, password, or ID number, which memory never keeps.`)
      if (target === undefined || typeof row.after !== 'string') {
        throw noMatch(`The entry the change changed is not where the change log left it; it may have changed or been removed since.`)
      }
      const found = exactLines(target, row.after)
      if (found.length === 0) throw noMatch(`The entry the change changed is no longer in ${label}; it may have changed or been removed since.`)
      if (found.length > 1) throw noMatch(`The line the change changed is in ${label} more than once; restore it by hand so the wrong one is not changed.`)
      // The before-line passes the checks a new entry does, so a restore does not
      // write — into the file or the change log — what memory no longer keeps.
      const back = splitMeta(row.before.replace(/^\s*[-*]\s+/, '')).text
      const problem = entryProblem(back)
      if (problem !== undefined) throw new Error(`The entry the change changed cannot be put back: ${problem}`)
      // Nor does it come back twice: the same fact may have been saved again since,
      // under another topic or new metadata. The matched entry itself does not
      // count: an after that squashes to the before text is no duplicate.
      const same = matchEntries(allEntries(files), back).find(entry => squash(entry.text) === squash(back) && !(entry.file === target && entry.line === found[0].line))
      if (same !== undefined) throw noMatch(`The entry the change changed is already in ${label} (${fileName(same.file)}); there is nothing to restore.`)
      // The recorded after-line is journaled as this row's before, so it faces
      // the same check the line going back did.
      if (secretEntry(row.after)) throw new Error(`The entry the change wrote cannot be taken out: it looks like a key, token, password, or ID number, which memory never keeps.`)
      const lines = [...target.lines]
      lines[found[0].line] = row.before
      const room = target.topic === undefined ? makeRoom(files, scope, lines, row.before) : { lines, moved: [], steps: [], topics: [] }
      await publish({ op: 'replace', scope: scopeKey(scope), steps: [writeStep(target.path, joinLines(room.lines)), ...room.steps], row: { op: 'replace', ...base, before: row.after, after: row.before, ...movedRow(room) } })
    })
    return await memoryView(panelBody(panel))
  }

  const { memoryReviews, memoryReviewChanged, forgetBotReview, forgetGroupReview } = installReview(rt, { root, reviewOn, mainLimit, TEAM, ownScope, groupScope, keeperOf, writesTeam, labelOf, fileName, today, writeText, settled, loadScope, loadScopeAsync, addEntry, replaceEntry, removeEntry, entryProblem, secretEntry, reviewShot, languageNow, taskOwnerOf, groupMemoryMask })

  async function teamCoreLinesAsync(budget = 3_000) {
    if (budget <= 0) return []
    const day = today()
    const teamMain = await sectionReadAsync(join(dirOf(TEAM), MAIN))
    if (teamMain.failed !== undefined || teamMain.text === '') return []
    const lines = []
    let used = 0
    for (const entry of parseMemory(teamMain.text).entries) {
      if (isExpired(entry, day)) continue
      // Only permanent (non-expiring) team core entries can serve as authoritative
      // dedup/retirement sources; a temporary `until` entry will expire and must
      // never cause a Bot's permanent memory to be retired.
      if (String(entry.meta?.until ?? '').trim() !== '') continue
      const cost = entry.text.length + 3
      if (used + cost > budget) break
      lines.push(entry.text)
      used += cost
    }
    return lines
  }

  async function botMemoryEntryCount(botId) {
    if (rt.botOf(botId) === undefined) return 0
    const day = today()
    const entries = await searchEntriesAsync(ownScope(botId)).catch(() => [])
    return entries.filter(entry => !isExpired(entry, day)).length
  }

  const { tidyViewAsync, undoTidy, tidyNow, tidyTick, forgetScope: forgetTidyScope } = installTidy(rt, { TEAM, ownScope, groupScope, keeperOf, scopeKey, dirOf, today, queued, recoverPending, writable, settled, loadScope, loadScopeAsync, searchEntries, searchEntriesAsync, publish, writeStep, removeStep, appendStep, truncateStep, writeText, botShot, languageNow, allEntries, entryProblem, USER, changedSince, changedSinceAsync, noteWindow, windowUsable, groupMemoryMask, readdGuarded: readdGuardedAsync, teamCoreLinesAsync })

  async function memoryTidyUndo(body) {
    const panel = panelOf(body)
    const scope = panel.scopes[body.scope]
    if (scope === undefined) throw new Error('Unknown memory')
    await undoTidy(scope, String(body.batch ?? ''))
    return await memoryView(panelBody(panel))
  }

  async function memoryEndpoint(endpoint, body) {
    return withMemoryProjection(body, async () => {
      if (endpoint === 'memory-view') return memoryView(body)
      if (endpoint === 'memory-ask') return memoryAsk(body)
      if (endpoint === 'memory-forget') return memoryForget(body)
      if (endpoint === 'memory-pin') return memoryPin(body)
      if (endpoint === 'memory-tidy-undo') return memoryTidyUndo(body)
      if (endpoint === 'memory-layer') return memoryLayer(body)
      if (endpoint === 'memory-move') return memoryMove(body)
      if (endpoint === 'memory-history') return memoryHistory(body)
      if (endpoint === 'memory-restore') return memoryRestore(body)
      throw new Error(`Unknown endpoint ${endpoint}`)
    })
  }

  async function withMemoryProjection(body, run) {
    const roomId = body.roomId == null ? undefined : String(body.roomId)
    if (roomId === undefined || rt.roomOf(roomId) === undefined) return run()
    try {
      return await run()
    } catch (error) {
      await rt.loadSecrets?.()
      const message = projectMemory(roomId, error?.message)
      if (message === error?.message) throw error
      throw Object.assign(new Error(message), { code: error.code })
    }
  }

  async function learningMemoryLines(botId, budget = 3_000) {
    if (budget <= 0 || rt.botOf(botId) === undefined) return []
    const day = today()
    const [ownMain, teamMain] = await Promise.all([
      sectionReadAsync(join(dirOf(ownScope(botId)), MAIN)),
      sectionReadAsync(join(dirOf(TEAM), MAIN)),
    ])
    const activeTexts = (read) => {
      if (read.failed !== undefined || read.text === '') return []
      return parseMemory(read.text).entries.filter(entry => !isExpired(entry, day)).map(entry => entry.text)
    }
    const ownEntries = activeTexts(ownMain)
    const teamEntries = activeTexts(teamMain)
    const lineCost = (text, count) => text.length + (count === 0 ? 2 : 3) // "- " plus "\n" separator
    const takeUpTo = (entries, limit, startCount) => {
      const taken = []
      let used = 0
      for (const text of entries) {
        const cost = lineCost(text, startCount + taken.length)
        if (used + cost > limit) break
        taken.push(text)
        used += cost
      }
      return { taken, used, rest: entries.slice(taken.length) }
    }
    // Reserve up to 1/3 of budget for team rules when both own and team memory exist
    // so a full per-Bot MEMORY.md cannot starve shared team rules; unused quota spills over.
    const teamReserve = ownEntries.length > 0 && teamEntries.length > 0 ? Math.floor(budget / 3) : 0
    const ownFirst = takeUpTo(ownEntries, budget - teamReserve, 0)
    const teamFirst = takeUpTo(teamEntries, budget - ownFirst.used, ownFirst.taken.length)
    const remaining = budget - ownFirst.used - teamFirst.used
    const ownExtra = remaining > 0 ? takeUpTo(ownFirst.rest, remaining, ownFirst.taken.length + teamFirst.taken.length) : { taken: [], used: 0 }
    return [...ownFirst.taken, ...ownExtra.taken, ...teamFirst.taken]
  }

  Object.assign(rt, {
    memoryEnabled: true, renewMemory, freshMemoryView, archiveBotMemory, archiveGroupMemory, memoryEndpoint, memoryReviews, learningMemoryLines, botMemoryEntryCount,
    memoryEdit: body => withMemoryProjection(body, () => memoryEdit(body)),
    memoryAdd: body => withMemoryProjection(body, () => memoryAdd(body)),
    hasGroupMemory: roomId => existsSync(dirOf(groupScope(roomId))) || existsSync(summaryPath(roomId)),
    projectGroupMemoryMessage: (sessionId, message) => {
      const roomId = roomIdOf(sessionId) ?? rt.roomOwners?.get(sessionId)
      return roomId === undefined ? message : projectMemoryMessage(roomId, message)
    },
    memoryReviewEnabled: reviewOn, memoryReviewChanged,
    memoryNews: () => Object.fromEntries([...news].map(([id, entry]) => [id, rt.roomOf(id) === undefined ? entry : { ...entry, text: projectMemory(id, entry.text) }])),
    botShot, tidyMemoryNow: tidyNow, tidyMemoryTick: tidyTick, pruneMemorySnapshots: pruneSnapshotsAsync,
  })
}
