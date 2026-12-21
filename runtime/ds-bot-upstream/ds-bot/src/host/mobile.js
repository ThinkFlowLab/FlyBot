// The client API for windows that draw the team themselves, a phone app above all
// (docs/plans/2026-10-24-mobile-api.md). On top of the calls the web client makes:
// a versioned handshake, group chats as display items, notices that a client which
// was away (a phone in the background, a dropped link) reads back on its return,
// profile photos by reference, direct memory edits, and usage totals for one Bot.
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { open, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { extname, isAbsolute, resolve } from 'node:path'
import { openTurnAt } from './btw.js'
import { HANDOFF_ACK, HISTORY_TIMEOUT_MS, shouldHideSilentText, SOURCE_KIND } from './constants.js'
import { within } from './folders.js'
import { cleanLocalTarget } from './local-targets.js'
import { approvedRealDirectory, readFileWithinRoot, rootedAccessPath } from './safe-file.js'
import { extractLocalMarkdownImages } from './im/outbound-images.js'
import { PREVIEW_EDGE, previewImage } from './preview.js'
import { isRelayToolCall } from './room-message.js'
import { addressOf } from './session-follow.js'
import { serviceOf } from './services.js'
import { presentedFileName, presentedFiles, relayRange, stripRelayPrefix } from '../shared/group-replies.js'
import { textOf } from './text.js'
import { hourKeys } from './usage.js'

const PKG = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))

// `api` changes only when a client written for the old one would misread an answer.
// Everything added beside it (an endpoint, a field, an item, notice or feed event kind)
// is named in CAPABILITIES instead, and clients skip what they do not know.
export const API_VERSION = 1
export const API_MIN = 1
export const CAPABILITIES = [
  'state',
  'state-avatar-refs',
  'avatar',
  'room-avatars',
  'chat',
  'room-chat',
  'agents',
  'send',
  'send-images',
  'send-files',
  'stage-upload-chunks',
  'feed',
  'feed-room',
  'notices',
  'questions',
  'views',
  'approvals',
  'stop-member-work',
  'memory',
  'memory-edit',
  'usage-summary',
  'stop-chat',
  'stop-agent',
  'row-meta',
  'chat-steps',
  'link-feed',
  'images',
  'image-preview',
  'file-download',
  'markdown-image',
  'markdown-image-preview',
  'file-download-chunks',
  'write-state',
  'push-register',
]
const RAW_BYTES = Symbol.for('dsbot.host.rawBytes')
export const NOTICE_KINDS = ['message', 'group', 'done', 'question', 'view', 'approval', 'secret', 'connector', 'handoff', 'learning', 'mail', 'computer', 'goal', 'blocked', 'paused', 'alert']
// The notice each kind of inbox item sends (inbox.js). A source's own kinds send 'alert'.
const INBOX_NOTICE_KIND = {
  question: 'question', view: 'view', approval: 'approval', secret: 'secret', connector: 'connector',
  handoff: 'handoff', learning: 'learning', mail: 'mail', computer: 'computer', goal: 'goal',
  blocked: 'blocked', model: 'blocked', paused: 'paused', 'room-paused': 'paused',
}

// Notices live in memory: a client away longer than this many notices, or across a
// restart (a new `boot`), reads the team again instead.
const NOTICES_KEPT = 200
// Chat photo previews kept in memory, about 50 KB each.
const PREVIEWS_KEPT = 200
const NOTICE_TEXT_MAX = 300
const ROOM_PAGE = 60
export const ROOM_EMPTY_SCAN_PAGES = 8
const ABORT_OR_TIMEOUT_CODES = new Set(['ABORT_ERR', 'SESSION_QUERY_ABORTED', 'gateway/cancelled', 'ETIMEDOUT'])
const UNREADABLE_HISTORY_CODES = new Set([
  'session/not-found',
  'SESSION_QUERY_SESSION_NOT_FOUND',
  'SESSION_QUERY_CORRUPT_SESSION',
  'SESSION_QUERY_INVALID_SURFACE',
  'SESSION_QUERY_SOURCE_CONFLICT',
  'session/log_unreadable',
])
const UNREADABLE_HISTORY_NAMES = new Set([
  'SessionPersistenceNotFoundError',
  'SessionPersistenceCorruptionError',
  'SessionFormatError',
  'SessionFormatUnsupportedError',
])
// Permanent on-disk header/identity corruption messages that DSH 0.2.2-rc.5
// `dsh-session-persistence-jsonl` throws as plain `Error` (no errno/code),
// which `dsh-session-query` wraps in `SESSION_QUERY_PERSISTENCE_FAILED`.
const PERMANENT_PERSISTENCE_CAUSE_RE = /^(?:corrupt session log\b|session generation filename identifies v\d+, but its header identifies v\d+|session header uses retired policy baseline fields)/i
const DUPLICATE_SESSION_ID_RE = /^duplicate JSONL session id "([\s\S]+)" appears in multiple project directories$/
const LEGACY_FLAT_LAYOUT_RE = /^session artifact "(?:\\.|[^"\\])+" uses the unsupported flat-file layout\b/
const ENCODING_MISMATCH_RE = /^session artifact "(?:\\.|[^"\\])+" uses \.jsonl(?:\.zstd)?, but this backend is configured for compression\b/
const RETIRED_POLICY_BASELINE_RE = /^session header uses retired policy baseline fields\b/i
const GENERATION_VERSION_MISMATCH_RE = /^session generation filename identifies v\d+, but its header identifies v\d+/i
const UNSUPPORTED_MIGRATION_RE = /(?:;\s*source v\d+ artifact remains unchanged\b|conflicts with its parent catalog\b)/i
const CORRUPT_LOG_PATH_RE = /^corrupt session log "([\s\S]+?)": /
const RAW_LOG_CAPTURE_RE = /\(raw log: ([\s\S]+?\.jsonl(?:\.zstd)?)\)$/
const GEN_VERSION_SUFFIX_RE = /\.v(\d+)\.jsonl(?:\.zstd)?$/
const SQLITE_TRANSIENT_OR_IO_CODE_RE = /^SQLITE_(?:BUSY|LOCKED|IOERR|NOMEM|FULL|PROTOCOL|INTERRUPT|ABORT|CANTOPEN|READONLY)/

function isHistoricalRawLog(rawPath) {
  const match = GEN_VERSION_SUFFIX_RE.exec(rawPath)
  if (match === null) return /\.jsonl(?:\.zstd)?$/.test(rawPath)
  return Number(match[1]) < 4
}

function collectErrorChain(error) {
  const nodes = []
  const seen = new Set()
  const stack = [error]
  while (stack.length > 0) {
    const current = stack.pop()
    if (current === undefined || current === null || typeof current !== 'object') continue
    if (seen.has(current)) continue
    seen.add(current)
    nodes.push(current)
    if (Array.isArray(current.errors)) {
      for (let i = current.errors.length - 1; i >= 0; i -= 1) stack.push(current.errors[i])
    }
    if (current.cause !== undefined && current.cause !== null) stack.push(current.cause)
  }
  return nodes
}

function isCompressionDecodeError(node) {
  return typeof node?.code === 'string' && (
    node.code.startsWith('ZSTD_')
    || node.code.startsWith('ERR_ZSTD')
    || node.code.startsWith('Z_')
  )
}

function isAbortOrTimeoutNode(node) {
  if (node?.name === 'AbortError' || node?.name === 'TimeoutError') return true
  return typeof node?.code === 'string' && ABORT_OR_TIMEOUT_CODES.has(node.code)
}

function isSystemOrSqliteError(node) {
  if (node === undefined || node === null || typeof node !== 'object') return false
  if (isCompressionDecodeError(node)) return false
  if (typeof node.syscall === 'string') return true
  if (typeof node.errcode === 'number') return true
  if (typeof node.code === 'string') {
    if (node.code === 'ERR_SQLITE_ERROR' || SQLITE_TRANSIENT_OR_IO_CODE_RE.test(node.code)) return true
    if (/^E(?!RR_)[A-Z0-9_]+$/.test(node.code)) return true
  }
  return typeof node.errno === 'number'
}

// Distinguishes permanently unreadable/missing persisted session logs for the
// target `sessionId` from transient, timeout/abort, OS/SQLite I/O, whole-root
// misconfiguration (encoding mismatch / flat-file layout), or cross-session
// migration scan failures against DSH 0.2.2-rc.5's `sessionController.page()` contract.
export function isUnreadableHistoryPartError(error, signal, sessionId) {
  if (signal?.aborted === true) return false
  if (error === undefined || error === null || typeof error !== 'object') return false

  const chain = collectErrorChain(error)
  // 1. Transient / abort / OS / SQLite failures anywhere in the cause chain ALWAYS win.
  for (const node of chain) {
    if (isAbortOrTimeoutNode(node) || isSystemOrSqliteError(node)) return false
  }

  // 2. Reject whole-root misconfiguration or cross-session corpus-scan failures
  //    (e.g. flat-file root layout, compression mismatch, foreign duplicate id, or
  //    DSH rc.5 v3->v4 migration failing in `listArtifacts()` on an unrelated sibling).
  let historicalRawLogPath
  for (const node of chain) {
    const msg = String(node.message ?? '')
    const rawMatch = RAW_LOG_CAPTURE_RE.exec(msg)
    if (ENCODING_MISMATCH_RE.test(msg) || LEGACY_FLAT_LAYOUT_RE.test(msg)) return false
    if (node.name === 'SessionFormatUnsupportedError' || node.name === 'SessionFormatUnsupportedMigrationError') {
      const msgWithoutRawLog = rawMatch !== null ? msg.slice(0, rawMatch.index).trimEnd() : msg
      if (UNSUPPORTED_MIGRATION_RE.test(msgWithoutRawLog)) return false
      if (rawMatch !== null && isHistoricalRawLog(rawMatch[1])) return false
    }
    const dupMatch = DUPLICATE_SESSION_ID_RE.exec(msg)
    if (dupMatch !== null && typeof sessionId === 'string' && sessionId !== '' && dupMatch[1] !== sessionId) {
      return false
    }
    if (node.name === 'SessionPersistenceCorruptionError' && rawMatch !== null && isHistoricalRawLog(rawMatch[1])) {
      historicalRawLogPath = rawMatch[1]
    }
  }
  if (historicalRawLogPath !== undefined) {
    // Before v3->v4 migration calls `listArtifacts()` across sibling sessions, DSH rc.5
    // already validated the target v3 session's own header via `readGenerationHeader`.
    // Therefore, inside a historical non-v4 `SessionPersistenceCorruptionError`:
    //   - `retired policy baseline fields` or `generation filename identifies vX...`
    //     came from an unrelated sibling header, not the target v3 session;
    //   - `corrupt session log "<path>": ...` naming a path other than `historicalRawLogPath`
    //     came from an unrelated sibling's identity validation.
    // Meanwhile, target v3 body corruption (e.g. torn JSONL record inside a Zstd frame)
    // stays classified as permanently unreadable so earlier intact history stays reachable.
    for (let i = 1; i < chain.length; i += 1) {
      const msg = String(chain[i].message ?? '')
      if (RETIRED_POLICY_BASELINE_RE.test(msg) || GENERATION_VERSION_MISMATCH_RE.test(msg)) {
        return false
      }
      const pathMatch = CORRUPT_LOG_PATH_RE.exec(msg)
      if (pathMatch !== null && pathMatch[1] !== historicalRawLogPath) {
        return false
      }
    }
  }

  const code = typeof error.code === 'string' ? error.code : undefined
  if (code !== undefined) {
    if (UNREADABLE_HISTORY_CODES.has(code)) return true
    if (code === 'SESSION_QUERY_PERSISTENCE_FAILED') {
      const cause = error.cause
      if (cause === undefined || cause === null || typeof cause !== 'object') return false
      if (typeof cause.name === 'string' && UNREADABLE_HISTORY_NAMES.has(cause.name)) return true
      if (typeof cause.code === 'string' && UNREADABLE_HISTORY_CODES.has(cause.code)) return true
      if (cause.code === undefined) {
        const causeMsg = String(cause.message ?? '')
        if (PERMANENT_PERSISTENCE_CAUSE_RE.test(causeMsg)) return true
        const dupMatch = DUPLICATE_SESSION_ID_RE.exec(causeMsg)
        if (dupMatch !== null && (typeof sessionId !== 'string' || sessionId === '' || dupMatch[1] === sessionId)) {
          return true
        }
      }
      return false
    }
    return false
  }

  return typeof error.name === 'string' && UNREADABLE_HISTORY_NAMES.has(error.name)
}

// A Session folder is only worth trusting as an image root when it is a nonblank
// absolute path: an empty string would skip every folder fallback, and a blank or
// relative one would resolve against the host process's own working directory.
const validFolder = dir => (typeof dir === 'string' && dir.trim() !== '' && isAbsolute(dir) ? dir : undefined)

// A Session's working folder without waking or resuming the Agent: live memory
// first, then cold on-disk state, so archived segments keep resolving to the
// folder they actually ran in. `resolveAgent` resumes dormant Agents and
// refuses archived segments outright, so it is only the compatibility fallback
// for minimal test stubs that omit `readSessionFolder`; when `readSessionFolder`
// exists its answer (including `undefined`, invalid values, or errors) is final
// and never falls back.
const readFolderForSession = async (rt, sessionId) => {
  if (typeof rt.readSessionFolder === 'function') {
    try { return validFolder(await rt.readSessionFolder(sessionId)) } catch { return undefined }
  }
  if (typeof rt.resolveAgent !== 'function') return undefined
  try {
    const agent = await rt.resolveAgent(sessionId)
    return validFolder(rt.sessionFolder?.(agent?.session))
  } catch {
    return undefined
  }
}

const liveThroughSeqOf = (agent) => {
  const raw = agent?.session?.seq
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 ? raw - 1 : undefined
}
// A round's events come in bursts; one `room` feed event covers each burst.
const ROOM_SIGNAL_MS = 150
// Non-revision pending items (approvals, browser holds) coalesce briefly into one `live` signal.
const LIVE_SIGNAL_MS = 50
const ROUND_EVENTS = new Set(['done', 'stopped', 'working', 'approval', 'failed', 'missed', 'lookup', 'resumed', 'cut'])
const POST_HEADER = /^\[Group post from [^\r\n]*\]\r?\n/
// Distinguishes user items projected from DSH session `user/message` events from
// user rows projected from the group ledger (`rowsOf(range)` -> `replyItem`), without
// adding private properties to wire payloads.
const sessionUserItems = new WeakSet()

const flat = text => String(text ?? '').replace(/\s+/g, ' ').trim()
const noticeText = (text) => {
  const line = flat(text)
  return line.length > NOTICE_TEXT_MAX ? `${line.slice(0, NOTICE_TEXT_MAX)}…` : line
}
// DSH names an image's type `mediaType`; older records said `mime`.
const mediaOf = attachment => attachment?.mediaType ?? attachment?.mime ?? attachment?.mimeType
const AVATAR_REF_MAX = 64
const avatarRefCache = new Map()
export const clearAvatarRefCache = () => { avatarRefCache.clear() }
export const avatarRef = (image) => {
  if (typeof image !== 'string') return createHash('sha256').update(image).digest('hex').slice(0, 16)
  let ref = avatarRefCache.get(image)
  if (ref !== undefined) {
    avatarRefCache.delete(image)
    avatarRefCache.set(image, ref)
    return ref
  }
  ref = createHash('sha256').update(image).digest('hex').slice(0, 16)
  avatarRefCache.set(image, ref)
  if (avatarRefCache.size > AVATAR_REF_MAX) avatarRefCache.delete(avatarRefCache.keys().next().value)
  return ref
}

// The prompts of a due scheduled task, as DSH frames them for the model.
function reminderText(text) {
  const one = /^reminder_prompt_json: (.*)$/m.exec(text)
  const batch = /^reminders_json: (.*)$/m.exec(text)
  try {
    const prompts = [...(one ? [JSON.parse(one[1])] : []), ...(batch ? JSON.parse(batch[1]).map(entry => entry?.reminder_prompt) : [])]
    return prompts.filter(prompt => typeof prompt === 'string' && prompt.trim() !== '').join(' · ')
  } catch {
    return ''
  }
}

const presentedFileRefs = value => presentedFiles(value).map(file => ({
  name: presentedFileName(file.path),
  path: file.path,
  ...(file.description ? { description: file.description } : {}),
  ...(file.sessionId ? { sessionId: file.sessionId } : {}),
  ...(Number.isInteger(file.seq) ? { seq: file.seq } : {}),
  ...(Number.isInteger(file.index) ? { index: file.index } : {}),
}))

const roomMessageId = (roomSeq, exchangeId) => Number.isInteger(roomSeq)
  ? { messageId: `line:${roomSeq}` }
  : typeof exchangeId === 'string' && exchangeId !== '' ? { messageId: `post:${exchangeId}` } : {}

// One reply of a round as an item: a member's message, the user's message that came in
// while the round ran, or an event of the round. `id` names it the same while the round
// runs and once its result is logged, so a client can swap the one for the other.
function replyItem(reply, id, extra = {}) {
  const who = { ...(reply.botId ? { botId: reply.botId } : {}), ...(reply.name ? { name: reply.name } : {}), ...(reply.color ? { color: reply.color } : {}) }
  const time = Number.isFinite(reply.time) ? reply.time : null
  const mentions = reply.mentionRefs === undefined ? {} : { mentionRefs: reply.mentionRefs }
  if (reply.kind === 'user') {
    const requestId = typeof reply.requestId === 'string' && reply.requestId.trim() !== ''
      ? reply.requestId.trim()
      : (typeof reply.rpcId === 'string' && reply.rpcId.trim() !== '' ? reply.rpcId.trim() : '')
    const durable = extra.live !== true && requestId !== '' && reply.durable === true
    return {
      id,
      kind: 'user',
      text: String(reply.text ?? ''),
      time,
      ...mentions,
      ...(requestId !== '' ? { requestId } : {}),
      ...(durable ? { durable: true } : {}),
      ...extra,
    }
  }
  if (reply.kind === undefined) {
    const files = presentedFileRefs(reply.presented)
    return { id, kind: 'bot', ...who, text: String(reply.text ?? ''), time, ...mentions, ...roomMessageId(reply.roomSeq), ...(Number.isFinite(reply.duration) ? { duration: reply.duration } : {}), ...(reply.claims ? { claims: reply.claims } : {}), ...(reply.changes ? { changes: reply.changes } : {}), ...(files.length > 0 ? { files } : {}), ...extra }
  }
  if (!ROUND_EVENTS.has(reply.kind)) return undefined
  return {
    id, kind: 'event', event: reply.kind, ...who,
    ...(typeof reply.text === 'string' && reply.text !== '' ? { text: reply.text } : {}),
    ...(reply.code ? { code: reply.code } : {}),
    ...(reply.status !== undefined ? { status: reply.status } : {}),
    ...(reply.requestId ? { requestId: reply.requestId } : {}),
    time, ...extra,
  }
}

function dedupeRoomUserItems(items, open) {
  if (!Array.isArray(items) || items.length < 2) return items
  // Defense-in-depth for two-path group history (DSH native user/message + group_relay ledger):
  // if the same requestId appears in both streams, keep one deterministic row (preferring the
  // native session user/message) and preserve durable confirmation when either side is durable.
  const chosen = new Map()
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]
    if (item?.kind !== 'user') continue
    const rid = typeof item.requestId === 'string' ? item.requestId.trim() : ''
    if (rid === '') continue
    const isSession = sessionUserItems.has(item)
    const prev = chosen.get(rid)
    if (prev === undefined) {
      chosen.set(rid, { index: i, isSession })
    } else if (!prev.isSession && isSession) {
      if (items[prev.index].durable === true && item.durable !== true) item.durable = true
      chosen.set(rid, { index: i, isSession: true })
    } else if (item.durable === true && items[prev.index].durable !== true) {
      items[prev.index].durable = true
    }
  }
  if (chosen.size === 0) return items
  const keepIndex = new Set()
  for (const entry of chosen.values()) keepIndex.add(entry.index)
  let hasDuplicate = false
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]
    const rid = item?.kind === 'user' && typeof item.requestId === 'string' ? item.requestId.trim() : ''
    if (rid !== '' && !keepIndex.has(i)) {
      hasDuplicate = true
      break
    }
  }
  if (!hasDuplicate) return items
  const out = []
  const shiftAt = Array.from({ length: items.length + 1 })
  let removed = 0
  for (let i = 0; i < items.length; i += 1) {
    shiftAt[i] = i - removed
    const item = items[i]
    const rid = item?.kind === 'user' && typeof item.requestId === 'string' ? item.requestId.trim() : ''
    if (rid !== '' && !keepIndex.has(i)) {
      removed += 1
      continue
    }
    out.push(item)
  }
  shiftAt[items.length] = items.length - removed
  if (Array.isArray(open)) {
    for (const entry of open) {
      if (Number.isInteger(entry?.at) && entry.at >= 0 && entry.at <= items.length) {
        entry.at = shiftAt[entry.at]
      }
    }
  }
  return out
}

// A group chat's own Session as display items, oldest first. The Session holds the
// user's messages, Bots' posts from outside the group, and one group_relay call per
// round. A round's result names where its rows are in the group's book of the ledger
// (`rowsOf` reads them); one from before the ledger lists the replies itself.
export function roomItems(events, rowsOf = () => [], seedTurn, mentionRefsOf = () => undefined) {
  const items = []
  const relays = new Map()
  let turn = seedTurn
  for (const event of events) {
    const seq = event.seq
    if (event.type === 'turn/start' && Number.isInteger(event.data?.turn)) turn = event.data.turn
    const eventTurn = event.data?.turn ?? turn
    const anchor = Number.isInteger(eventTurn) ? { turn: eventTurn } : {}
    if (event.type === 'user/message') {
      const source = event.data?.source
      const content = Array.isArray(event.data?.content) ? event.data.content : []
      const mentionRefs = mentionRefsOf(seq)
      const mentions = mentionRefs === undefined ? {} : { mentionRefs }
      if (source?.kind === 'user') {
        const imageBlocks = content.filter(block => block?.type === 'image' && block.attachment !== undefined)
        const imageRefs = imageBlocks.map(block => ({ attachmentId: block.attachment.attachmentId, mime: mediaOf(block.attachment), name: block.attachment.name }))
        const fileBlocks = content.filter(block => block?.type === 'file' && block.attachment !== undefined)
        const fileRefs = fileBlocks.map(block => ({ attachmentId: block.attachment.attachmentId, name: block.attachment.name, bytes: block.attachment.bytes }))
        const requestId = typeof source.rpcId === 'string' && source.rpcId.trim() !== '' ? source.rpcId.trim() : ''
        const userItem = {
          id: `${seq}`, kind: 'user', text: textOf(content),
          ...(requestId !== '' ? { requestId } : {}),
          ...(requestId !== '' && event.durable === true ? { durable: true } : {}),
          ...mentions,
          ...(imageBlocks.length > 0 ? { images: imageBlocks.length, imageRefs } : {}),
          ...(fileBlocks.length > 0 ? { fileRefs } : {}),
          time: event.time ?? null,
          ...anchor,
        }
        sessionUserItems.add(userItem)
        items.push(userItem)
      } else if (source?.kind === 'schedule') {
        // An administrative [SCHEDULE CHANGE] sync declares itself "not a delivery of
        // the task": the phone transcript never renders it as a phantom routine row.
        // Genuine [SCHEDULE REMINDER] deliveries frame their prompts as JSON fields,
        // so this first-line test can never swallow one (same matcher the host keeps
        // in schedules.js; this module cannot import it without a cycle).
        const text = textOf(content)
        if (!/^\[SCHEDULE CHANGE\](?:\r?\n|$)/.test(text.trimStart())) {
          items.push({ id: `${seq}`, kind: 'event', event: 'schedule',
            text: text === '[hidden until vault unlocks]' ? text : reminderText(text), time: event.time ?? null })
        }
      } else if (source?.kind === SOURCE_KIND && source.role === 'post') {
        // A post a running round logged shows inside that round; a member's late failure,
        // picked-up work, stopped work or finished work is an event of the round it opens.
        if (source.logged !== undefined || source.failed !== undefined || source.resumed === true || source.stopped === true || source.done === true || source.resumedPause === true) continue
        const file = source.length === undefined ? undefined : content.find(block => block?.type === 'file')?.attachment
        const files = presentedFileRefs(source.presented)
        items.push({
          id: `${seq}`, kind: 'bot', botId: source.senderSessionId ?? null, name: source.senderName ?? null,
          text: textOf(content).replace(POST_HEADER, ''), time: event.time ?? null,
          ...mentions,
          ...roomMessageId(undefined, source.exchangeId),
          ...(source.claims ? { claims: source.claims } : {}),
          ...(source.changes ? { changes: source.changes } : {}),
          ...(file ? {
            whole: {
              length: source.length, file,
              ...(Number.isFinite(source.displayLength) ? { displayLength: source.displayLength } : {}),
              ...(source.wholePostMentionRefs === undefined ? {} : { mentionRefs: source.wholePostMentionRefs }),
            },
          } : {}),
          ...(files.length > 0 ? { files } : {}),
          ...anchor,
        })
      }
      continue
    }
    if (isRelayToolCall(event)) {
      relays.set(event.data.callId, items.length)
      continue
    }
    if (event.type !== 'tool/result') continue
    const callId = event.data?.message?.toolCallId
    const text = textOf(event.data?.message?.content)
    const range = relayRange(text)
    let replies
    if (range !== undefined) replies = rowsOf(range)
    else {
      try { replies = JSON.parse(stripRelayPrefix(text))?.replies } catch { continue }
    }
    if (!Array.isArray(replies)) continue
    relays.delete(callId)
    replies.forEach((reply, index) => {
      const item = replyItem(reply ?? {}, `${callId ?? seq}:${index}`, anchor)
      if (item !== undefined) items.push(item)
    })
  }
  // Relays whose result is not in these events yet: still running, or answered on the
  // next page.
  const open = [...relays.entries()].map(([callId, at]) => ({ callId, at }))
  const deduped = dedupeRoomUserItems(items, open)
  return { items: deduped, open }
}

// Totals of usage rows, [hour, owner, model, kind, input, cacheRead, cacheWrite, output, calls].
const totals = rows => rows.reduce((sum, row) => ({
  input: sum.input + row[4], cacheRead: sum.cacheRead + row[5], cacheWrite: sum.cacheWrite + row[6], output: sum.output + row[7], calls: sum.calls + row[8],
}), { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, calls: 0 })

export function install(rt) {
  const { ctx, state } = rt
  const boot = randomUUID()
  let seq = 0
  const kept = []

  function addNotice(entry) {
    if (!NOTICE_KINDS.includes(entry.kind)) return undefined
    seq += 1
    const notice = { seq, time: Date.now(), ...entry, text: noticeText(entry.text) }
    kept.push(notice)
    if (kept.length > NOTICES_KEPT) kept.splice(0, kept.length - NOTICES_KEPT)
    rt.publishFeed?.('notice', notice)
    return notice
  }

  // A notice for a Bot names it as it is called now; a deleted Bot leaves none.
  const botNotice = (botId, entry) => {
    const bot = rt.botOf(botId)
    return bot === undefined ? undefined : addNotice({ botId, name: bot.name, ...entry })
  }

  const roomTimers = new Map()
  const roomChanged = (roomId) => {
    if (roomTimers.has(roomId)) return
    const timer = setTimeout(() => {
      roomTimers.delete(roomId)
      rt.publishFeed?.('room', { roomId })
    }, ROOM_SIGNAL_MS)
    // Not unref'd: the signal is due shortly and dispose clears it; an unref'd timer left
    // a client waiting on it with nothing else to keep the loop alive (Node 22).
    roomTimers.set(roomId, timer)
  }

  // Every line a group logs: the group changed, and a member's message or finished work
  // is news for a client that is not looking.
  rt.roomLineAdded = (room, line) => {
    roomChanged(room.id)
    if (line.botId === undefined || line.who === 'User') return
    const base = { roomId: room.id, title: room.name }
    if (line.kind === undefined) {
      const summary = line.text || (Array.isArray(line.presented) ? line.presented.map(file => presentedFileName(file.path)).join(', ') : '')
      const anchor = line.session === true ? roomMessageId(undefined, line.exchangeId) : roomMessageId(line.seq)
      botNotice(line.botId, { kind: 'group', ...base, text: rt.redactGroupVault?.(rt.sessionOfRoom(room), summary) ?? summary, ...anchor })
    }
    else if (line.kind === 'done') botNotice(line.botId, { kind: 'done', ...base, text: '' })
  }

  // Whatever waits on the user, wherever it was asked: a new inbox item (inbox.js) is
  // one notice. The kind names what waits; the text is the item's own summary, and the
  // phone decides how much of it a notification shows.
  const offInbox = rt.onInboxAdded?.((item) => {
    const kind = INBOX_NOTICE_KIND[item.kind] ?? 'alert'
    const room = item.roomId === undefined ? undefined : rt.roomOf(item.roomId)
    const text = item.kind === 'approval' ? item.tool ?? '' : item.text ?? ''
    const entry = { kind, ...(item.sessionId ? { sessionId: item.sessionId } : {}), ...(room ? { roomId: room.id, title: room.name } : {}), text }
    if (item.botId !== undefined && rt.botOf(item.botId) !== undefined) botNotice(item.botId, entry)
    else if (room !== undefined) addNotice({ name: room.name, ...entry })
  })

  ctx.on('session/event', (session, event) => {
    const id = session?.id
    if (id === undefined) return
    const room = rt.roomOf(id)
    if (room !== undefined) {
      // A round starts or ends, or a user message enters/leaves the room's pending inbox.
      if (
        event.type === 'tool/call'
        || event.type === 'tool/result'
        || event.type === 'user/message'
        || (event.type === 'agent/inbox/spliced' && (
          (Array.isArray(event.data?.inserted) && event.data.inserted.some(m => m?.source?.kind === 'user'))
          || (Number.isInteger(event.data?.removedCount) && event.data.removedCount > 0)
        ))
      ) roomChanged(room.id)
      return
    }
    if (event.type !== 'assistant/message') return
    const botId = rt.chatOwners.get(id)
    if (botId === undefined || rt.taskOwners?.has(id) || (state.exchangeTurns[id] ?? []).includes(event.data?.turn)) return
    const liveEntry = rt.live?.get(id)
    const info = liveEntry?.info
    const botTriggered = info?.kind === SOURCE_KIND && info.audience !== 'user' && liveEntry?.userInput !== true
      && ['reply', 'report', 'task-report', 'ask_back', 'answer', 'request', 'kickoff'].includes(info.role)
    const content = Array.isArray(event.data?.message?.content) ? event.data.message.content : []
    const text = content
      .filter(block => block?.type === 'text' && typeof block.text === 'string')
      .map(block => block.text)
      .filter(part => part.trim() !== '' && !shouldHideSilentText(part, botTriggered))
      .join('\n')
      .trim()
    // The fixed reply that opens a fresh part is not the Bot speaking.
    if (text !== '' && text !== HANDOFF_ACK) botNotice(botId, { kind: 'message', sessionId: id, text })
  })

  let liveTimer
  const liveChanged = () => {
    if (liveTimer !== undefined) return
    liveTimer = setTimeout(() => {
      liveTimer = undefined
      rt.publishFeed?.('live', {})
    }, LIVE_SIGNAL_MS)
  }
  const offApproval = rt.onApproval?.(() => liveChanged())
  const offHolds = rt.browserChannel?.subscribeHolds?.(() => liveChanged())
  const offInboxChange = rt.onInboxChanged?.(() => liveChanged())

  ctx.effect(() => () => {
    for (const timer of roomTimers.values()) clearTimeout(timer)
    roomTimers.clear()
    clearTimeout(liveTimer)
    liveTimer = undefined
    offApproval?.()
    offHolds?.()
    offInboxChange?.()
    offInbox?.()
    clearAvatarRefCache()
  }, 'ds-bot: mobile room signals')

  rt.apiVersion = API_VERSION
  rt.noticeCursor = () => ({ boot, seq })

  function hello(body) {
    const offered = Array.isArray(body.api) ? body.api.filter(Number.isInteger) : [API_VERSION]
    const common = offered.filter(version => version >= API_MIN && version <= API_VERSION)
    const rpc = rt.remoteRpc?.()
    const canStageFile = typeof ctx.get?.('fileUploads')?.uploadStream === 'function'
    return {
      api: common.length > 0 ? Math.max(...common) : null,
      apiMin: API_MIN,
      apiMax: API_VERSION,
      plugin: { name: PKG.name, version: PKG.version },
      capabilities: [...CAPABILITIES, ...(canStageFile ? ['stage-file'] : []), ...(rpc ? ['rpc'] : [])],
      boot,
      seq,
      revision: state.revision,
      readOnly: rt.readOnly() ?? null,
      memory: rt.memoryEnabled !== false,
      feed: 'api/bot/feed',
      ...(rpc ? { rpc } : {}),
    }
  }

  function notices(body) {
    const fresh = body.boot !== boot
    const since = fresh ? 0 : Number.isInteger(body.since) ? body.since : 0
    const oldest = kept[0]?.seq ?? seq + 1
    // Notices past the ring were dropped: the client reads the team again.
    const gap = !fresh && since < oldest - 1
    return { boot, seq, reset: fresh || gap, notices: kept.filter(notice => notice.seq > since) }
  }

  // A state answer with each photo replaced by its reference; `avatar` sends the image.
  const avatarByRef = entry => {
    const image = entry.avatar?.image
    return typeof image === 'string'
      ? { ...entry, avatar: { ...entry.avatar, image: undefined, imageRef: avatarRef(image) } }
      : entry
  }
  rt.slimAvatars = value => ({
    ...value,
    bots: value.bots.map(avatarByRef),
    rooms: value.rooms.map(avatarByRef),
  })

  function avatar(body) {
    if (body.botId === undefined && typeof body.roomId === 'string') {
      const room = rt.roomOf(body.roomId)
      if (room === undefined) throw Object.assign(new Error('Unknown group chat'), { code: 'bot/not-found' })
      const image = room.avatar?.image
      return typeof image === 'string' ? { roomId: room.id, ref: avatarRef(image), image } : { roomId: room.id, ref: null, image: null }
    }
    const bot = rt.botOf(String(body.botId ?? ''))
    if (bot === undefined) throw Object.assign(new Error('Unknown Bot'), { code: 'bot/not-found' })
    const image = bot.avatar?.image
    return typeof image === 'string' ? { botId: bot.id, ref: avatarRef(image), image } : { botId: bot.id, ref: null, image: null }
  }

  async function roomChat(body) {
    const room = rt.roomOf(String(body.roomId ?? ''))
    if (room === undefined) throw Object.assign(new Error('Unknown group chat'), { code: 'bot/not-found' })
    const cursor = body.cursor ?? undefined
    const after = cursor === undefined && body.after && typeof body.after === 'object' ? body.after : null
    const parts = rt.partsOf(undefined, room.id)
    const index = Number.isInteger(cursor?.part) ? cursor.part : parts.length - 1
    if (index < 0 || index >= parts.length) return { roomId: room.id, items: [], cursor: null, running: false, speaking: null }
    const headPart = parts[index]
    const headAgent = await (rt.resolveLiveAgent ?? rt.resolveAgent)(headPart.sessionId).catch(() => undefined)
    const headThroughSeq = liveThroughSeqOf(headAgent)
    const running = [...rt.roomProgress.entries()].filter(([, round]) => round.roomId === room.id)
    const speaking = running.map(([, round]) => round.slots?.find(slot => slot.status === 'speaking')?.id ?? round.speaking).find(Boolean) ?? null
    const currentSeq = headThroughSeq ?? -1
    const turnAt = (session, events) => openTurnAt(ctx.get?.('sessionProjections'), session, events[0]?.seq)
    const currentRoomSeq = Number.isInteger(room.seq) ? room.seq : 0
    const currentLedgerGen = rt.roomLedgerGen?.(room.id) ?? 0

    const collectOpenCounts = (entries) => {
      const counts = {}
      for (const [callId, round] of entries) {
        const said = Number.isInteger(round.from) ? rt.groupRows?.(room.id, round.from, undefined, round.anchor) ?? [] : round.replies ?? []
        counts[callId] = said.length
      }
      return counts
    }
    const stampPartSession = (items, sessionId) => {
      for (const item of items) {
        if (!item || typeof item !== 'object') continue
        if (item.sessionId === undefined) item.sessionId = sessionId
        if (item.kind === 'user') {
          if (item.live === true) {
            // Running-round live rows (before relay tool/result settles) never confirm durability.
            delete item.durable
          } else if (sessionUserItems.has(item)) {
            if (typeof item.requestId === 'string' && item.requestId.trim() !== '' && typeof rt.isUserMessageDurable === 'function') {
              if (rt.isUserMessageDurable(sessionId, item.requestId.trim(), { liveFrame: false }) === true) {
                item.durable = true
              } else {
                delete item.durable
              }
            }
          } else if (item.durable !== true) {
            // Group ledger rows derive durability strictly from the ledger's own persisted write
            // state (`rowsView` -> `replyItem`), never from prior DSH inbox confirmation.
            delete item.durable
          }
        }
        if (typeof item.text === 'string') {
          const text = rt.redactGroupVault?.(sessionId, item.text) ?? item.text
          if (text !== item.text) {
            item.text = text
            delete item.mentionRefs
          }
        }
      }
      return items
    }
    const collectPendingInboxItems = () => {
      if (cursor !== undefined || index !== parts.length - 1 || !headAgent?.inbox) return []
      const lanes = [
        ...(Array.isArray(headAgent.inbox.nextStep) ? headAgent.inbox.nextStep : []),
        ...(Array.isArray(headAgent.inbox.nextTurn) ? headAgent.inbox.nextTurn : []),
      ]
      if (lanes.length === 0) return []
      const out = []
      const seenKeys = new Set()
      for (let i = 0; i < lanes.length; i += 1) {
        const raw = lanes[i]
        if (raw?.source?.kind !== 'user') continue
        const inboxId = typeof raw.id === 'string' && raw.id !== '' ? raw.id : undefined
        const requestId = typeof raw.source?.rpcId === 'string' && raw.source.rpcId.trim() !== '' ? raw.source.rpcId.trim() : ''
        if (rt.isRoomIdentityCancelled?.(room.id, { inboxId, rpcId: requestId || undefined }) === true) continue
        const dedupeKey = requestId !== '' ? `rpc:${requestId}` : (inboxId ? `id:${inboxId}` : `idx:${i}`)
        if (seenKeys.has(dedupeKey)) continue
        seenKeys.add(dedupeKey)
        const projected = rt.projectPendingMessage?.(headPart.sessionId, raw) ?? raw
        const content = Array.isArray(projected?.content) ? projected.content : []
        const imageBlocks = content.filter(block => block?.type === 'image' && block.attachment !== undefined)
        const imageRefs = imageBlocks.map(block => ({ attachmentId: block.attachment.attachmentId, mime: mediaOf(block.attachment), name: block.attachment.name }))
        const fileBlocks = content.filter(block => block?.type === 'file' && block.attachment !== undefined)
        const fileRefs = fileBlocks.map(block => ({ attachmentId: block.attachment.attachmentId, name: block.attachment.name, bytes: block.attachment.bytes }))
        const rawTime = raw.time ?? raw.createdAt ?? raw.enqueuedAt
        out.push({
          id: `inbox:${inboxId ?? (requestId || i)}`,
          kind: 'user',
          text: textOf(content),
          ...(requestId !== '' ? { requestId } : {}),
          ...(imageBlocks.length > 0 ? { images: imageBlocks.length, imageRefs } : {}),
          ...(fileBlocks.length > 0 ? { fileRefs } : {}),
          time: Number.isFinite(rawTime) ? rawTime : null,
          live: true,
        })
      }
      return stampPartSession(out, headPart.sessionId)
    }
    const pendingInboxItems = collectPendingInboxItems()
    const pendingInboxSig = pendingInboxItems.map(item => `${item.id}:${item.requestId ?? ''}`).join('\0')
    const makeTip = (openCounts) => ({
      boot,
      sessionId: headPart.sessionId,
      part: index,
      seq: currentSeq,
      roomSeq: currentRoomSeq,
      ledgerGen: currentLedgerGen,
      openCounts,
      ...(pendingInboxSig !== '' ? { pendingInboxSig } : {}),
    })

    // Incremental fast path: strictly an optimization (fail-closed to a full page on any doubt).
    // Invariant: every user-visible group row written to the room ledger goes through `say()`
    // in `ds-bot/src/host/groups.js`, which increments `room.seq`. Therefore:
    //   1. When `currentSeq === after.seq && currentRoomSeq === after.roomSeq` and running
    //      round open counts are unchanged, zero visible rows or session events landed ->
    //      return an empty delta with zero `sessionController.page()` I/O.
    //   2. When `currentSeq > after.seq` with no previously open live rounds, fetch only the
    //      small delta window (provided any `room.seq` bump is covered by a round in the delta).
    //   3. All other cases (live round appends/cancellations, `room.seq` bumps without matching
    //      new-round coverage, boot/part/session mismatches, rewinds) fall through to a full page.
    if (
      after !== null
      && body.steps !== true
      && index === parts.length - 1
      && pendingInboxSig === ''
      && (after.pendingInboxSig ?? '') === ''
      && after.boot === boot
      && after.sessionId === headPart.sessionId
      && after.part === index
      && Number.isInteger(after.seq)
      && after.seq >= 0
      && currentSeq >= 0
      && currentSeq >= after.seq
      && Number.isInteger(after.roomSeq)
      && currentRoomSeq >= after.roomSeq
    ) {
      const prevOpenCounts = after.openCounts && typeof after.openCounts === 'object' ? after.openCounts : {}
      const nextOpenCounts = collectOpenCounts(running)
      const prevCallIds = Object.keys(prevOpenCounts)
      let openCompatible = true
      for (const callId of prevCallIds) {
        const prevCount = prevOpenCounts[callId]
        if (!Number.isInteger(prevCount) || prevCount < 0) { openCompatible = false; break }
        if (!Object.hasOwn(nextOpenCounts, callId) || nextOpenCounts[callId] < prevCount) {
          openCompatible = false
          break
        }
      }
      const ledgerGenMatches = after.ledgerGen === undefined || after.ledgerGen === currentLedgerGen
      if (openCompatible && ledgerGenMatches && currentSeq === after.seq && currentRoomSeq === after.roomSeq) {
        const unchanged = running.length === prevCallIds.length
          && running.every(([callId]) => nextOpenCounts[callId] === prevOpenCounts[callId])
        if (unchanged) {
          return {
            roomId: room.id,
            items: [],
            pendingInbox: [],
            incremental: true,
            tip: makeTip(nextOpenCounts),
            running: running.length > 0,
            speaking,
          }
        }
      } else if (openCompatible && currentSeq > after.seq && prevCallIds.length === 0) {
        const seqGap = currentSeq - after.seq
        if (seqGap <= ROOM_PAGE) {
          const deltaPage = await ctx.sessionController.page({
            address: { kind: 'session', sessionId: headPart.sessionId },
            ...(headThroughSeq !== undefined ? { throughSeq: headThroughSeq } : {}),
            maxMessages: Math.min(ROOM_PAGE, seqGap + 4),
          }, AbortSignal.timeout(HISTORY_TIMEOUT_MS))
          const rawEvents = deltaPage.records.map(record => rt.projectGroupSessionEvent?.(headPart.sessionId, record.event) ?? record.event)
          const covered = !deltaPage.hasMore || (rawEvents.length > 0 && rawEvents[0].seq <= after.seq + 1)
          if (covered) {
            const newEvents = rawEvents.filter(ev => Number.isInteger(ev?.seq) && ev.seq > after.seq)
            let minNewRoundFrom = Infinity
            const { items: deltaItems, open: deltaOpen } = roomItems(newEvents, (range) => {
              if (Number.isInteger(range?.from) && range.from < minNewRoundFrom) minNewRoundFrom = range.from
              return rt.groupRows?.(room.id, range.from, range.to, range.anchor) ?? []
            }, turnAt(headAgent?.session, newEvents), seq => rt.sessionMentionRefs?.(headPart.sessionId, seq))
            stampPartSession(deltaItems, headPart.sessionId)
            const splicedCalls = new Set()
            for (const { callId, at } of deltaOpen.reverse()) {
              const round = rt.roomProgress.get(callId)
              if (round === undefined) continue
              splicedCalls.add(callId)
              if (Number.isInteger(round.from) && round.from < minNewRoundFrom) minNewRoundFrom = round.from
              const said = Number.isInteger(round.from) ? rt.groupRows?.(room.id, round.from, undefined, round.anchor) ?? [] : round.replies ?? []
              const live = stampPartSession(said.map((reply, idx) => replyItem(reply, `${callId}:${idx}`, { live: true })).filter(Boolean), headPart.sessionId)
              deltaItems.splice(at, 0, ...live)
            }
            const roomSeqCovered = currentRoomSeq === after.roomSeq || minNewRoundFrom <= after.roomSeq + 1
            // If any running round was not opened inside `newEvents`, or a visible `say()` row
            // landed outside new-round coverage, fall back to a full page.
            if (roomSeqCovered && running.every(([callId]) => splicedCalls.has(callId))) {
              return {
                roomId: room.id,
                items: dedupeRoomUserItems(deltaItems),
                pendingInbox: [],
                incremental: true,
                tip: makeTip(nextOpenCounts),
                running: running.length > 0,
                speaking,
              }
            }
          }
        }
      }
    }

    // Walk backward across consecutive empty pages (filtered/invisible records) or freshly
    // rolled-over empty parts within a bounded scan budget; stop as soon as any display item
    // is found, or pause with the next cursor so the client can continue loading.
    const deadline = AbortSignal.timeout(HISTORY_TIMEOUT_MS)
    const settledCallIds = new Set()
    let curIndex = index
    let curBeforeSeq = Number.isInteger(cursor?.beforeSeq) ? cursor.beforeSeq : undefined
    let cachedPartIndex = index
    let curAgent = headAgent
    let curLiveThrough = headThroughSeq
    let items = []
    let nextCursor = null

    for (let scanned = 0; curIndex >= 0 && scanned < ROOM_EMPTY_SCAN_PAGES; scanned += 1) {
      const curPart = parts[curIndex]
      if (curIndex !== cachedPartIndex) {
        cachedPartIndex = curIndex
        curAgent = await (rt.resolveLiveAgent ?? rt.resolveAgent)(curPart.sessionId).catch(() => undefined)
        curLiveThrough = liveThroughSeqOf(curAgent)
      }
      const boundThrough = Number.isInteger(curPart.throughSeq) ? curPart.throughSeq : undefined
      const curThrough = curLiveThrough !== undefined && boundThrough !== undefined
        ? Math.min(curLiveThrough, boundThrough)
        : (boundThrough ?? curLiveThrough)

      let events = []
      let hasMore = false
      if (curThrough === undefined || curThrough >= 0) {
        let page
        try {
          page = await ctx.sessionController.page({
            address: { kind: 'session', sessionId: curPart.sessionId },
            ...(curThrough !== undefined ? { throughSeq: curThrough } : {}),
            ...(curBeforeSeq !== undefined ? { beforeSeq: curBeforeSeq } : {}),
            maxMessages: ROOM_PAGE,
          }, deadline)
        } catch (error) {
          // Only skip permanently unreadable parts on explicit backward pagination
          // (`cursor !== undefined`), where desktop/mobile clients prepend earlier
          // items (`reduceEarlierRoomView`). On latest-page/refresh requests
          // (`cursor === undefined`), skipping either the head part or a recently
          // archived part behind an empty head would return an older part to
          // `mergeLatestPage`, which can invert order (`[B, A]`) or replace
          // already-rendered messages.
          const canSkipUnreadable = cursor !== undefined
          if (!canSkipUnreadable || !isUnreadableHistoryPartError(error, deadline, curPart.sessionId)) throw error
          rt.warn?.('ds-bot: skipping unreadable room history part %s of %s: %s', curPart.sessionId, room.id, error?.message ?? error)
          nextCursor = curIndex > 0 ? { part: curIndex - 1 } : null
          if (nextCursor === null) break
          curIndex = nextCursor.part
          curBeforeSeq = undefined
          continue
        }
        events = page.records
          .map(record => rt.projectGroupSessionEvent?.(curPart.sessionId, record.event) ?? record.event)
          .filter(event => boundThrough === undefined || !Number.isInteger(event?.seq) || event.seq <= boundThrough)
        hasMore = page.hasMore === true
      }

      const built = roomItems(
        events,
        range => rt.groupRows?.(room.id, range.from, range.to, range.anchor) ?? [],
        turnAt(curAgent?.session, events),
        seq => rt.sessionMentionRefs?.(curPart.sessionId, seq),
      )
      const partItems = stampPartSession(built.items, curPart.sessionId)
      if (body.steps === true) {
        await rt.applySteps?.(partItems, events, curPart.sessionId, {
          atTip: curBeforeSeq === undefined && curIndex === parts.length - 1,
        })
      }
      // The newest part shows what the running round has said so far, where its call sits.
      // Collect settled `tool/result` callIds before splicing so neither same-page unparseable
      // results nor results from newer empty pages of this scan splice stale live rows.
      if (cursor === undefined && curIndex === parts.length - 1) {
        for (const event of events) {
          if (event?.type !== 'tool/result') continue
          const callId = event.data?.message?.toolCallId
          if (typeof callId === 'string') settledCallIds.add(callId)
        }
        for (const { callId, at } of built.open.reverse()) {
          if (settledCallIds.has(callId)) continue
          const round = rt.roomProgress.get(callId)
          if (round === undefined) continue
          const said = Number.isInteger(round.from) ? rt.groupRows?.(room.id, round.from, undefined, round.anchor) ?? [] : round.replies ?? []
          const live = stampPartSession(said.map((reply, idx) => replyItem(reply, `${callId}:${idx}`, { live: true })).filter(Boolean), curPart.sessionId)
          partItems.splice(at, 0, ...live)
        }
      }

      const firstSeq = events[0]?.seq
      const more = hasMore && events.length > 0 && Number.isInteger(firstSeq)
        && (curBeforeSeq === undefined || firstSeq < curBeforeSeq)
      nextCursor = more ? { part: curIndex, beforeSeq: firstSeq } : curIndex > 0 ? { part: curIndex - 1 } : null

      if (partItems.length > 0 || nextCursor === null) {
        items = partItems
        break
      }
      curIndex = nextCursor.part
      curBeforeSeq = nextCursor.beforeSeq
    }

    const dedupedItems = dedupeRoomUserItems(items)
    let remainingPendingInbox = []
    if (cursor === undefined && pendingInboxItems.length > 0) {
      const committedRequestIds = new Set()
      for (const item of dedupedItems) {
        if (item?.kind === 'user' && typeof item.requestId === 'string' && item.requestId.trim() !== '') {
          committedRequestIds.add(item.requestId.trim())
        }
      }
      remainingPendingInbox = pendingInboxItems.filter(item => !(
        typeof item.requestId === 'string'
        && item.requestId.trim() !== ''
        && committedRequestIds.has(item.requestId.trim())
      ))
    }

    return {
      roomId: room.id,
      ...(cursor === undefined ? { tip: makeTip(collectOpenCounts(running)), pendingInbox: remainingPendingInbox } : {}),
      items: dedupedItems,
      cursor: nextCursor,
      running: running.length > 0,
      speaking,
    }
  }

  function memoryTarget(body) {
    return body.roomId !== undefined && body.roomId !== null ? { roomId: String(body.roomId) } : { botId: String(body.botId ?? '') }
  }

  async function usageSummary(body) {
    const bot = rt.botOf(String(body.botId ?? ''))
    if (bot === undefined) throw Object.assign(new Error('Unknown Bot'), { code: 'bot/not-found' })
    const timeZone = typeof body.timeZone === 'string' ? body.timeZone.slice(0, 64) : undefined
    const view = await rt.usageView({ timeZone })
    const owner = view.owners.findIndex(entry => entry.kind === 'bot' && entry.id === bot.id)
    const rows = owner < 0 ? [] : view.rows.filter(row => row[1] === owner)
    const hourOf = hourKeys(timeZone)
    const since = hours => hourOf(Date.now() - (hours - 1) * 3_600_000)
    const within = hours => rows.filter(row => row[0] >= since(hours))
    const month = within(24 * 30)
    const models = view.models.map((model, index) => ({ key: model.key, name: model.name, ...totals(month.filter(row => row[2] === index)) }))
      .filter(model => model.calls > 0 || model.input > 0 || model.output > 0)
    return { botId: bot.id, day: totals(within(24)), week: totals(within(24 * 7)), month: totals(month), models, scanning: view.scanning }
  }

  // Previews by attachment id, least recently used first; null for a photo sent whole.
  const previews = new Map()
  const mdPreviews = new Map()
  const MD_PREVIEWS_KEPT = 64
  const imageLocators = new Map()
  const IMAGE_LOCATOR_TTL = 5 * 60_000
  const IMAGE_LOCATORS_KEPT = 500
  const keep = (key, small) => {
    previews.delete(key)
    previews.set(key, small)
    while (previews.size > PREVIEWS_KEPT) previews.delete(previews.keys().next().value)
  }
  const keepMdPreview = (key, small) => {
    mdPreviews.delete(key)
    mdPreviews.set(key, small)
    while (mdPreviews.size > MD_PREVIEWS_KEPT) mdPreviews.delete(mdPreviews.keys().next().value)
  }
  const keepImageLocator = (key, targetId, block) => {
    imageLocators.delete(key)
    imageLocators.set(key, { targetId, block, expires: Date.now() + IMAGE_LOCATOR_TTL })
    while (imageLocators.size > IMAGE_LOCATORS_KEPT) imageLocators.delete(imageLocators.keys().next().value)
  }
  const encodePayloadBytes = (field, buf, wantBinary) => (wantBinary
    ? { [RAW_BYTES]: buf }
    : { [field]: buf.toString('base64') })
  const shown = (key, wantBinary = false) => {
    const small = previews.get(key)
    keep(key, small)
    return { mime: 'image/jpeg', preview: true, ...encodePayloadBytes('data', small, wantBinary) }
  }

  const throughSeqOf = async (targetId) => {
    // A session held only in the live agents map may not be in ctx.sessions yet;
    // fall back to its agent session so the scan bound is not read off stale disk.
    const live = ctx.sessions?.get?.(targetId) ?? serviceOf(ctx, 'agents')?.get?.(targetId)?.session
    const rawLive = live?.seq
    if (typeof rawLive === 'number' && Number.isSafeInteger(rawLive) && rawLive >= 0) return rawLive - 1
    if (rt.readSessionSeq !== undefined) {
      const seq = await rt.readSessionSeq(targetId).catch(() => undefined)
      return typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0 ? seq - 1 : undefined
    }
    if (typeof rt.resolveAgent !== 'function') return undefined
    const agent = await rt.resolveLiveAgent?.(targetId).catch(() => undefined)
    const rawSeq = agent?.session?.seq
    return typeof rawSeq === 'number' && Number.isSafeInteger(rawSeq) && rawSeq >= 0 ? rawSeq - 1 : undefined
  }

  const eventContentBlocks = (event) => {
    const out = []
    if (Array.isArray(event?.data?.content)) out.push(...event.data.content)
    if (Array.isArray(event?.data?.message?.content)) out.push(...event.data.message.content)
    // The claim-to-commit window: the message is already claimed out of the inbox
    // (so the inbox scan above misses it) but its `user/message` event is not on
    // disk yet. Its image block still rides the `agent/inbox/spliced` record.
    if (event?.type === 'agent/inbox/spliced' && Array.isArray(event.data?.inserted)) {
      for (const item of event.data.inserted) {
        if (Array.isArray(item?.content)) out.push(...item.content)
      }
    }
    return out
  }

  const resolveKnownOwner = (id) => {
    const room = rt.roomOf(id) ?? rt.roomOf(rt.pastOwners.get(id)?.roomId)
    const botId = room === undefined
      ? rt.chatOwners.get(id) ?? rt.pastOwners.get(id)?.botId ?? rt.taskOwners?.get(id)?.botId ?? rt.groupOwners?.get(id)?.botId
      : undefined
    const ok = botId !== undefined || room !== undefined || rt.agentOf?.(id) !== undefined
    return { room, botId, ok }
  }

  const IMAGE_INLINE_MAX_BINARY = Math.floor(2.5 * 1024 * 1024)
  const IMAGE_INLINE_MAX_BASE64 = Math.floor(2.2 * 1024 * 1024)

  function encodeImageReply(field, bytes, mime, { wantBinary = false, offset, chunkable = false, remote = false, extra = {} } = {}) {
    const inlineMax = wantBinary ? IMAGE_INLINE_MAX_BINARY : IMAGE_INLINE_MAX_BASE64
    if (offset !== undefined) {
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > bytes.length) {
        throw Object.assign(new Error('Invalid image offset'), { code: 'bot/invalid' })
      }
      const nextOffset = Math.min(bytes.length, offset + FILE_CHUNK_BYTES)
      const slice = bytes.subarray(offset, nextOffset)
      return {
        mime,
        size: bytes.length,
        nextOffset,
        done: nextOffset === bytes.length,
        ...extra,
        ...encodePayloadBytes(field, slice, wantBinary),
      }
    }
    if (bytes.length > inlineMax && (chunkable || remote)) {
      if (chunkable) {
        const nextOffset = Math.min(bytes.length, FILE_CHUNK_BYTES)
        return {
          mime,
          size: bytes.length,
          nextOffset,
          done: nextOffset === bytes.length,
          ...extra,
          ...encodePayloadBytes(field, bytes.subarray(0, nextOffset), wantBinary),
        }
      }
      throw Object.assign(new Error('Image is too large for a single frame'), { code: 'bot/refused' })
    }
    return { mime, ...extra, ...encodePayloadBytes(field, bytes, wantBinary) }
  }

  async function serveImageBlock(block, wantPreview, attachments, wantBinary = false, chunkOpts = {}) {
    const key = String(block.attachment.attachmentId)
    const hasCachedPreview = wantPreview && chunkOpts.offset === undefined && previews.has(key)
    if (hasCachedPreview) {
      if (previews.get(key) !== null) return shown(key, wantBinary)
      keep(key, null)
    }
    // An image block's ref names no file: DSH reads it as an image, not a file.
    const bytes = Buffer.from((await attachments.readImage(block.attachment, AbortSignal.timeout(HISTORY_TIMEOUT_MS))).data)
    const mime = mediaOf(block.attachment) ?? 'image/png'
    const { width, height } = block.attachment
    if (wantPreview && chunkOpts.offset === undefined && !hasCachedPreview && !(Math.max(width, height) <= PREVIEW_EDGE)) {
      // A photo that cannot be shrunk is sent as it is, and remembered as such;
      // transient queue-full/timeout errors are NOT cached so later requests retry.
      let transientError = false
      const small = await previewImage(bytes, mime, `att:${key}`).catch(() => {
        transientError = true
        return null
      })
      if (!transientError) keep(key, small)
      if (small !== null) return shown(key, wantBinary)
    }
    return encodeImageReply('data', bytes, mime, {
      wantBinary,
      offset: chunkOpts.offset,
      chunkable: chunkOpts.chunkable === true,
      remote: chunkOpts.remote === true,
    })
  }

  async function scanAddressForImage(address, throughSeq, attachmentId, wantPreview, attachments, { wantBinary = false, onFound, chunkOpts = {}, skipUnreadable = false } = {}) {
    let beforeSeq
    for (;;) {
      const signal = AbortSignal.timeout(HISTORY_TIMEOUT_MS)
      let page
      try {
        page = await ctx.sessionController.page({
          address,
          ...(throughSeq !== undefined ? { throughSeq } : {}),
          ...(beforeSeq !== undefined ? { beforeSeq } : {}),
          maxMessages: 500,
        }, signal)
      } catch (error) {
        if (skipUnreadable && isUnreadableHistoryPartError(error, signal, address?.sessionId)) {
          rt.warn?.('ds-bot: skipping unreadable history part %s while scanning for image: %s', address?.sessionId, error?.message ?? error)
          return null
        }
        throw error
      }
      for (const record of page.records) {
        for (const block of eventContentBlocks(record.event)) {
          if (block?.type === 'image' && String(block.attachment?.attachmentId) === String(attachmentId)) {
            onFound?.(block)
            return await serveImageBlock(block, wantPreview, attachments, wantBinary, chunkOpts)
          }
        }
      }
      if (page.hasMore !== true) break
      beforeSeq = page.records[0]?.event?.seq
      if (beforeSeq === undefined) break
    }
    return null
  }

  const MAX_SUBAGENT_DEPTH = 16

  async function verifySubagentAncestry(parent, rawAncestors) {
    if (resolveKnownOwner(parent).ok) return true

    // Fast passive fallback for live nested subagents already in memory.
    let currentId = parent
    const seen = new Set()
    while (currentId && seen.size < MAX_SUBAGENT_DEPTH) {
      if (resolveKnownOwner(currentId).ok) return true
      if (seen.has(currentId)) break
      seen.add(currentId)
      const live = ctx.sessions?.get?.(currentId)
      const up = live?.header?.parentSession
      if (typeof up !== 'string' || up === '' || live?.header?.origin !== 'subagent') break
      currentId = up
    }

    // Passive verified ancestry chain from a known root session down to `parent`:
    // every hop is validated by DSH's sessionController without waking any agent.
    if (!Array.isArray(rawAncestors) || rawAncestors.length < 2 || rawAncestors.length > MAX_SUBAGENT_DEPTH) {
      return false
    }
    const hops = rawAncestors.map((item) => {
      if (typeof item === 'string') return { sessionId: item.trim(), mode: undefined }
      return {
        sessionId: typeof item?.sessionId === 'string' ? item.sessionId.trim() : '',
        mode: typeof item?.mode === 'string' && item.mode.trim() !== '' ? item.mode.trim() : undefined,
      }
    })
    if (hops.some(hop => hop.sessionId === '') || hops.at(-1)?.sessionId !== parent) return false
    if (!resolveKnownOwner(hops[0].sessionId).ok) return false
    for (let i = 1; i < hops.length; i += 1) {
      const hopAddr = addressOf({ sessionId: hops[i].sessionId, parent: hops[i - 1].sessionId, mode: hops[i].mode })
      try {
        await ctx.sessionController.page({ address: hopAddr, maxMessages: 1 }, AbortSignal.timeout(HISTORY_TIMEOUT_MS))
      } catch {
        return false
      }
    }
    return true
  }

  async function image(body, options = {}) {
    const sessionId = String(body.sessionId ?? '')
    const parent = typeof body.parent === 'string' && body.parent.trim() !== '' ? body.parent.trim() : undefined
    const mode = typeof body.mode === 'string' && body.mode.trim() !== '' ? body.mode.trim() : undefined
    const wantBinary = options?.supportsBinary === true && body.binary === true
    const chunkOpts = { offset: body.offset, chunkable: body.chunkable === true, remote: options?.remote === true }
    const attachments = ctx.get?.('attachments')
    if (attachments === undefined) throw Object.assign(new Error('Attachments unavailable'), { code: 'bot/refused' })

    if (parent !== undefined) {
      const allowed = await verifySubagentAncestry(parent, body.ancestors)
      if (!allowed) throw Object.assign(new Error('Unknown session'), { code: 'bot/not-found' })
      const address = addressOf({ sessionId, parent, mode })
      const found = await scanAddressForImage(address, undefined, body.attachmentId, body.preview === true, attachments, { wantBinary, chunkOpts })
      if (found) return found
      throw Object.assign(new Error('Unknown attachment'), { code: 'bot/not-found' })
    }

    const { room, botId, ok } = resolveKnownOwner(sessionId)
    if (!ok) throw Object.assign(new Error('Unknown session'), { code: 'bot/not-found' })
    const wantedId = String(body.attachmentId)
    const sessions = [...new Set([
      ...(room !== undefined ? [rt.sessionOfRoom(room)] : []),
      sessionId,
      ...rt.partsOf(botId, room?.id).map(part => part.sessionId).reverse(),
    ])]
    const locatorKey = `${sessionId}\n${wantedId}`
    const cachedLocator = imageLocators.get(locatorKey)
    if (cachedLocator !== undefined && cachedLocator.expires > Date.now() && sessions.includes(cachedLocator.targetId)) {
      imageLocators.delete(locatorKey)
      imageLocators.set(locatorKey, cachedLocator)
      return await serveImageBlock(cachedLocator.block, body.preview === true, attachments, wantBinary, chunkOpts)
    }
    // Check live and retained session inboxes first so queued images render previews
    // before the agent claims them into the paged transcript.
    const liveAgents = serviceOf(ctx, 'agents')
    const projections = serviceOf(ctx, 'sessionProjections')
    const liveSessions = serviceOf(ctx, 'sessions')
    for (const targetId of sessions) {
      const liveAgent = liveAgents?.get?.(targetId)
      const queuedMsgs = liveAgent
        ? [...(liveAgent.inbox?.nextTurn ?? []), ...(liveAgent.inbox?.nextStep ?? [])]
        : (() => {
            const retained = liveSessions?.list?.()?.find?.(item => item?.id === targetId)
            if (!retained || typeof projections?.snapshot !== 'function') return []
            try {
              const inbox = projections.snapshot(retained, ['inbox']).values?.inbox
              return [...(inbox?.['next-turn'] ?? []), ...(inbox?.['next-step'] ?? [])]
            } catch {
              return []
            }
          })()
      for (const msg of queuedMsgs) {
        const content = Array.isArray(msg?.content) ? msg.content : []
        for (const block of content) {
          if (block?.type === 'image' && String(block.attachment?.attachmentId) === wantedId) {
            return await serveImageBlock(block, body.preview === true, attachments, wantBinary, chunkOpts)
          }
        }
      }
    }
    for (const targetId of sessions) {
      const throughSeq = await throughSeqOf(targetId)
      if (throughSeq !== undefined && throughSeq < 0) continue
      const found = await scanAddressForImage(
        { kind: 'session', sessionId: targetId },
        throughSeq,
        body.attachmentId,
        body.preview === true,
        attachments,
        {
          wantBinary,
          onFound: (block) => keepImageLocator(locatorKey, targetId, block),
          chunkOpts,
          skipUnreadable: true,
        },
      )
      if (found) return found
    }
    throw Object.assign(new Error('Unknown attachment'), { code: 'bot/not-found' })
  }

  // Save an attachment or a presented file onto the device. The bytes travel as
  // base64 over the same call the rest of the phone API uses; the client writes
  // them to a file it can hand to Android.
  const FILE_DOWNLOAD_MAX = 16 * 1024 * 1024 // Compatibility for older, whole-file clients.
  const FILE_CHUNK_BYTES = 512 * 1024
  const FILE_MIMES = { pdf: 'application/pdf', txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', json: 'application/json', zip: 'application/zip', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', mp3: 'audio/mpeg', mp4: 'video/mp4' }
  const nameOf = value => String(value).split(/[\\/]/).pop() || 'file'
  const mimeOf = value => FILE_MIMES[(nameOf(value).split('.').pop() ?? '').toLowerCase()] ?? 'application/octet-stream'
  const tooLarge = () => Object.assign(new Error('This file is too large to save here (over 16 MB)'), { code: 'bot/refused' })
  const unavailable = () => Object.assign(new Error('This file is no longer available'), { code: 'bot/not-found' })
  const fileLocators = new Map()
  const FILE_LOCATOR_TTL = 60_000
  const FILE_LOCATORS_KEPT = 200

  async function attachmentChunk(attachments, ref, offset, wantBinary = false) {
    const path = attachments.fileHostPath?.(ref)
    if (path !== undefined) {
      const handle = await open(path, 'r').catch(error => {
        if (error.code === 'ENOENT') throw unavailable()
        throw error
      })
      try {
        const info = await handle.stat()
        if (!info.isFile() || info.size !== ref.bytes || offset > info.size) throw unavailable()
        const bytes = Buffer.alloc(Math.min(FILE_CHUNK_BYTES, info.size - offset))
        const { bytesRead } = await handle.read(bytes, 0, bytes.length, offset)
        if (bytesRead !== bytes.length) throw unavailable()
        return { name: nameOf(ref.name), mime: mediaOf(ref) ?? mimeOf(ref.name), ...encodePayloadBytes('bytes', bytes, wantBinary), size: info.size, version: ref.attachmentId, nextOffset: offset + bytesRead, done: offset + bytesRead === info.size }
      } finally { await handle.close() }
    }
    const chunks = []
    let seen = 0
    let length = 0
    for await (const chunk of attachments.readFileStream(ref, AbortSignal.timeout(HISTORY_TIMEOUT_MS))) {
      const start = Math.max(0, offset - seen)
      seen += chunk.length
      const data = Buffer.from(chunk).subarray(start, start + FILE_CHUNK_BYTES - length)
      if (data.length > 0) { chunks.push(data); length += data.length }
      if (length === FILE_CHUNK_BYTES) break
    }
    const size = ref.bytes
    if (offset > size || (length === 0 && offset < size)) throw unavailable()
    const nextOffset = offset + length
    return { name: nameOf(ref.name), mime: mediaOf(ref) ?? mimeOf(ref.name), ...encodePayloadBytes('bytes', Buffer.concat(chunks), wantBinary), size, version: ref.attachmentId, nextOffset, done: nextOffset >= size }
  }

  async function fileDownload(body, options = {}) {
    await rt.load()
    const wantBinary = options?.supportsBinary === true && body.binary === true
    const chunked = body.offset !== undefined
    const offset = chunked ? body.offset : 0
    if (!Number.isSafeInteger(offset) || offset < 0) throw Object.assign(new Error('Invalid file offset'), { code: 'bot/invalid' })
    const attachments = ctx.get?.('attachments')
    if (attachments === undefined) throw Object.assign(new Error('Attachments unavailable'), { code: 'bot/refused' })
    const attachmentId = typeof body.attachmentId === 'string' ? body.attachmentId : undefined
    const presentedSeq = Number.isInteger(body.seq) ? body.seq : undefined
    const presentedIndex = Number.isInteger(body.index) ? body.index : 0
    if (attachmentId === undefined && presentedSeq === undefined) throw Object.assign(new Error('No file named'), { code: 'bot/invalid' })
    const sessionId = String(body.sessionId ?? '')
    const groupOwner = rt.groupOwners?.get(sessionId)
    const pastOwner = rt.pastOwners.get(sessionId)
    const memberBotId = groupOwner?.botId ?? (pastOwner?.roomId !== undefined ? pastOwner.botId : undefined)
    const room = rt.roomOf(sessionId) ?? rt.roomOf(groupOwner?.roomId ?? pastOwner?.roomId)
    const projectDownload = async download => {
      const result = await download
      if (room === undefined) return result
      return { ...result, name: rt.redactGroupVault(rt.sessionOfRoom(room), result.name) }
    }
    const botId = memberBotId ?? (room === undefined
      ? rt.chatOwners.get(sessionId) ?? pastOwner?.botId ?? rt.botOf(sessionId)?.id
      : undefined)
    const dshAgent = botId === undefined && room === undefined ? rt.agentOf?.(sessionId) : undefined
    if (botId === undefined && room === undefined && dshAgent === undefined) throw Object.assign(new Error('Unknown session'), { code: 'bot/not-found' })
    const owned = new Set([
      ...(dshAgent !== undefined ? [sessionId] : []),
      ...(room !== undefined && memberBotId === undefined ? [rt.sessionOfRoom(room)] : []),
      ...(room !== undefined && memberBotId !== undefined && room.sessions?.[memberBotId] ? [room.sessions[memberBotId]] : []),
      ...(room === undefined && botId !== undefined ? [rt.chatOf(botId)] : []),
      ...rt.partsOf(botId, room?.id).map(part => part.sessionId),
    ].filter(Boolean))
    // Presented files keep their own part's sessionId, because seq is local to one Session.
    if (presentedSeq !== undefined && !owned.has(sessionId)) throw unavailable()
    const sessions = presentedSeq !== undefined ? [sessionId] : [...owned].reverse()
    const overflowDownload = async ref => {
      const file = await rt.projectRoomOverflow(ref, FILE_DOWNLOAD_MAX).catch(() => undefined)
      if (file === undefined) throw unavailable()
      const { bytes, name } = file
      const result = { name: nameOf(name), mime: 'text/plain', size: bytes.length }
      if (!chunked) return { ...result, ...encodePayloadBytes('bytes', bytes, wantBinary) }
      const version = createHash('sha256').update(bytes).update('\0').update(name).digest('hex')
      if (offset > bytes.length || (body.version !== undefined && body.version !== version)) throw unavailable()
      const nextOffset = Math.min(bytes.length, offset + FILE_CHUNK_BYTES)
      return { ...result, version, nextOffset, done: nextOffset === bytes.length, ...encodePayloadBytes('bytes', bytes.subarray(offset, nextOffset), wantBinary) }
    }
    if (room !== undefined && attachmentId !== undefined && presentedSeq === undefined) {
      const overflow = rt.roomOverflow(room, attachmentId)
      if (overflow !== undefined) return overflowDownload(overflow)
    }
    const locatorKey = chunked && attachmentId !== undefined && presentedSeq === undefined ? `${sessionId}\n${attachmentId}` : undefined
    const locator = fileLocators.get(locatorKey)
    if (locator !== undefined && locator.expires > Date.now() && sessions.includes(locator.targetId)) {
      return projectDownload(attachmentChunk(attachments, locator.ref, offset, wantBinary))
    }
    for (const targetId of sessions) {
      const throughSeq = await throughSeqOf(targetId)
      if (throughSeq !== undefined && throughSeq < 0) continue
      let beforeSeq
      for (;;) {
        const signal = AbortSignal.timeout(HISTORY_TIMEOUT_MS)
        let page
        try {
          page = await ctx.sessionController.page({
            address: { kind: 'session', sessionId: targetId },
            ...(throughSeq !== undefined ? { throughSeq } : {}),
            ...(beforeSeq !== undefined ? { beforeSeq } : {}),
            maxMessages: 500,
          }, signal)
        } catch (error) {
          if (isUnreadableHistoryPartError(error, signal, targetId)) {
            rt.warn?.('ds-bot: skipping unreadable history part %s while scanning for file: %s', targetId, error?.message ?? error)
            break
          }
          throw error
        }
        for (const record of page.records) {
          const event = record.event
          if (presentedSeq !== undefined && event?.type === 'deliverables/presented' && Number(event.seq) === presentedSeq) {
            const file = Array.isArray(event.data?.files) ? event.data.files[presentedIndex] : undefined
            if (typeof file?.path !== 'string') continue
            const realPath = await rt.real?.(file.path)
            if (realPath && await rt.inData?.(realPath)) throw unavailable()
            if (await rt.isPrivatePathBlocked?.(realPath ?? file.path, memberBotId ?? botId)) throw unavailable()
            const info = await stat(realPath ?? file.path).catch(() => undefined)
            if (info?.isFile() !== true) throw unavailable()
            if (chunked) {
              const version = `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}`
              if (offset === 0 && typeof body.knownVersion === 'string' && body.knownVersion !== '' && body.knownVersion === version) {
                return projectDownload({ unchanged: true, name: file.name || nameOf(file.path), mime: mimeOf(file.path), size: info.size, version })
              }
              if (body.version !== undefined && body.version !== version) throw unavailable()
              if (offset > info.size) throw unavailable()
              const handle = await open(realPath ?? file.path, 'r')
              try {
                const bytes = Buffer.alloc(Math.min(FILE_CHUNK_BYTES, info.size - offset))
                const { bytesRead } = await handle.read(bytes, 0, bytes.length, offset)
                if (bytesRead !== bytes.length) throw unavailable()
                return projectDownload({ name: file.name || nameOf(file.path), mime: mimeOf(file.path), ...encodePayloadBytes('bytes', bytes, wantBinary), size: info.size, version, nextOffset: offset + bytesRead, done: offset + bytesRead === info.size })
              } finally { await handle.close() }
            }
            if (info.size > FILE_DOWNLOAD_MAX) throw tooLarge()
            const bytes = await readFile(realPath ?? file.path)
            return projectDownload({ name: typeof file.name === 'string' && file.name !== '' ? file.name : nameOf(file.path), mime: mimeOf(file.path), ...encodePayloadBytes('bytes', bytes, wantBinary), size: bytes.length })
          }
          if (attachmentId === undefined) continue
          const content = Array.isArray(event?.data?.content) ? event.data.content : []
          for (const block of content) {
            if (block?.type !== 'file' || String(block.attachment?.attachmentId) !== attachmentId) continue
            const source = event.data?.source
            if (room !== undefined && event.type === 'user/message' && source?.kind === SOURCE_KIND && source.role === 'post'
              && source.externalPost === true && Number.isInteger(source.length) && typeof source.fullText === 'string') {
              return overflowDownload(block.attachment)
            }
            if (chunked) {
              if (locatorKey !== undefined) {
                fileLocators.delete(locatorKey)
                fileLocators.set(locatorKey, { targetId, ref: block.attachment, expires: Date.now() + FILE_LOCATOR_TTL })
                if (fileLocators.size > FILE_LOCATORS_KEPT) fileLocators.delete(fileLocators.keys().next().value)
              }
              return projectDownload(attachmentChunk(attachments, block.attachment, offset, wantBinary))
            }
            const chunks = []
            let size = 0
            for await (const chunk of attachments.readFileStream(block.attachment, AbortSignal.timeout(HISTORY_TIMEOUT_MS))) {
              size += chunk.length
              if (size > FILE_DOWNLOAD_MAX) throw tooLarge()
              chunks.push(Buffer.from(chunk))
            }
            const bytes = Buffer.concat(chunks)
            return projectDownload({ name: nameOf(block.attachment.name ?? 'file'), mime: mediaOf(block.attachment) ?? mimeOf(block.attachment.name ?? ''), ...encodePayloadBytes('bytes', bytes, wantBinary), size: bytes.length })
          }
        }
        if (page.hasMore !== true) break
        beforeSeq = page.records[0]?.event?.seq
        if (beforeSeq === undefined) break
      }
    }
    throw unavailable()
  }

  const MARKDOWN_IMAGE_MAX = 8 * 1024 * 1024
  const MARKDOWN_IMAGE_MIMES = new Map([
    ['.png', 'image/png'],
    ['.jpg', 'image/jpeg'],
    ['.jpeg', 'image/jpeg'],
    ['.gif', 'image/gif'],
    ['.webp', 'image/webp'],
    ['.bmp', 'image/bmp'],
    ['.svg', 'image/svg+xml'],
  ])

  const isRelayCall = event => isRelayToolCall(event)

  async function roomHasImageReply(roomId, sessionId, botId, path, memberSession) {
    if (!memberSession && !rt.partsOf(undefined, roomId).some(part => part.sessionId === sessionId)) return false
    const signal = AbortSignal.timeout(HISTORY_TIMEOUT_MS)
    let targetClean = null
    try { targetClean = cleanLocalTarget(path) } catch { targetClean = null }
    const matchesPath = (candidate) => {
      if (candidate === path) return true
      if (targetClean === null) return false
      try { return cleanLocalTarget(candidate) === targetClean } catch { return false }
    }
    const hasImage = item => item.kind === 'bot' && extractLocalMarkdownImages(item.text).some(image => matchesPath(image.path))
    const matches = item => item.botId === botId && hasImage(item)
    const rowsOf = range => rt.groupRows?.(roomId, range.from, range.to, range.anchor) ?? []
    const matchingResults = new Set()
    let beforeSeq
    do {
      const page = await ctx.sessionController.page({
        address: { kind: 'session', sessionId },
        ...(beforeSeq === undefined ? {} : { beforeSeq }),
        maxMessages: ROOM_PAGE,
      }, signal).catch(() => undefined)
      const records = page?.records ?? []
      for (const { event } of [...records].reverse()) {
        if (memberSession) {
          if (event.type === 'assistant/message' && rt.displayItems(sessionId, [event]).some(hasImage)) return true
        } else if (isRelayCall(event)) {
          const callId = event.data.callId
          if (matchingResults.has(callId)) return true
          const round = rt.roomProgress.get(callId)
          if (round?.roomId === roomId) {
            const rows = Number.isInteger(round.from) ? rowsOf(round) : round.replies ?? []
            if (rows.some(row => {
              const item = replyItem(row, '')
              return item !== undefined && matches(item)
            })) return true
          }
        } else if (event.type === 'tool/result' || event.type === 'user/message') {
          if (!roomItems([event], rowsOf).items.some(matches)) continue
          if (event.type === 'user/message') return true
          const callId = event.data?.message?.toolCallId
          if (typeof callId === 'string') matchingResults.add(callId)
        }
      }
      if (!page?.hasMore || records.length === 0) return false
      beforeSeq = records[0].event.seq
    } while (!signal.aborted)
    return false
  }

  async function markdownImage(body, { allowAgentArtifacts = false, trustedAuthorId, supportsBinary = false, remote = false } = {}) {
    const sessionId = String(body.sessionId ?? '')
    const raw = typeof body.path === 'string' ? body.path.trim() : ''
    if (raw === '') throw Object.assign(new Error('No image named'), { code: 'bot/invalid' })
    let cleanPath
    try {
      cleanPath = cleanLocalTarget(raw, {
        empty: 'No image named',
        unsupported: 'Unsupported image scheme',
        invalidFileUrl: 'Invalid image URL',
      })
    } catch (error) {
      throw Object.assign(error, { code: 'bot/invalid' })
    }
    const groupOwner = rt.groupOwners?.get(sessionId)
    const pastOwner = rt.pastOwners.get(sessionId)
    const room = rt.roomOf(sessionId) ?? rt.roomOf(groupOwner?.roomId ?? pastOwner?.roomId)
    const botId = groupOwner?.botId ?? (pastOwner?.roomId !== undefined ? pastOwner.botId : undefined)
      ?? (room === undefined ? rt.chatOwners.get(sessionId) ?? pastOwner?.botId ?? rt.botOf(sessionId)?.id : undefined)
    if (botId === undefined && room === undefined && rt.agentOf?.(sessionId) === undefined) throw Object.assign(new Error('Unknown session'), { code: 'bot/not-found' })
    const requestedAuthorId = trustedAuthorId ?? body.botId
    const authorId = room !== undefined && typeof requestedAuthorId === 'string' && rt.botOf(requestedAuthorId) !== undefined
      && (room.members?.includes(requestedAuthorId) || rt.botOf(requestedAuthorId)?.private !== true)
      ? requestedAuthorId
      : undefined
    const targetSessionId = room !== undefined
      ? (sessionId === room.id && rt.sessionOfRoom(room) !== sessionId && !(room.parts ?? []).some(part => part.sessionId === sessionId)
        ? rt.sessionOfRoom(room) ?? sessionId
        : sessionId)
      : (sessionId === botId && pastOwner === undefined && !rt.chatOwners.has(sessionId)
        ? rt.chatOf(botId) ?? sessionId
        : sessionId)
    const baseDir = await readFolderForSession(rt, targetSessionId)
      ?? rt.workDirOf?.({ botId, roomId: room?.id }) ?? rt.teamFolder?.() ?? rt.defaultTeamFolder?.()
    if (!baseDir) throw Object.assign(new Error('Workspace unavailable'), { code: 'bot/not-found' })
    const realBase = await (rt.realBeyond?.(baseDir) ?? rt.real(baseDir))
    const baseOpenPath = await rootedAccessPath(cleanPath, baseDir, realBase)
    let openPath = baseOpenPath
    let authorizedRoot = realBase
    const candidate = baseOpenPath ?? resolve(realBase, cleanPath)
    let realPath = await (rt.realBeyond?.(candidate) ?? rt.real(candidate))
    let allowed = baseOpenPath !== undefined && within(baseOpenPath, realBase) && within(realPath, realBase)
    // When a group member has its own working folder distinct from the group's
    // session folder, check the validated author's folder first for relative paths
    // so a same-named file in the team workspace never shadows the author's image.
    if (!isAbsolute(cleanPath) && authorId !== undefined) {
      const authorDir = rt.workDirOf?.({ botId: authorId, roomId: room?.id })
      if (authorDir) {
        const realAuthorBase = await (rt.realBeyond?.(authorDir) ?? rt.real(authorDir))
        if (realAuthorBase !== realBase) {
          const authorOpenPath = await rootedAccessPath(cleanPath, authorDir, realAuthorBase)
          const authorCandidate = authorOpenPath ?? resolve(realAuthorBase, cleanPath)
          const realAuthorPath = await (rt.realBeyond?.(authorCandidate) ?? rt.real(authorCandidate))
          if (authorOpenPath !== undefined && within(authorOpenPath, realAuthorBase) && within(realAuthorPath, realAuthorBase)
            && await stat(realAuthorPath).then(info => info.isFile(), () => false)) {
            realPath = realAuthorPath
            openPath = authorOpenPath
            authorizedRoot = realAuthorBase
            allowed = true
          }
        }
      }
    }
    if (!allowed && isAbsolute(cleanPath)) {
      const roomId = room?.id
      const workDirs = [
        rt.teamFolder?.(),
        rt.defaultTeamFolder?.(),
        rt.workDirOf?.({ botId, roomId }),
        ...(authorId !== undefined ? [
          rt.workDirOf?.({ botId: authorId, roomId }),
          rt.workDirOf?.({ botId: authorId }),
        ] : []),
      ].filter(Boolean)
      for (const dir of new Set(workDirs)) {
        const realDir = await rt.real(dir)
        const rooted = await rootedAccessPath(cleanPath, dir, realDir)
        if (rooted !== undefined && within(rooted, realDir) && within(realPath, realDir)) {
          openPath = rooted
          authorizedRoot = realDir
          allowed = true
          break
        }
      }
      if (!allowed) {
        const approvedImageRoot = async (dirs) => {
          for (const dir of dirs ?? []) {
            const approved = await approvedRealDirectory(dir)
            const rooted = approved === undefined ? undefined : await rootedAccessPath(cleanPath, dir, approved)
            if (rooted !== undefined && within(rooted, approved) && within(realPath, approved)) return { approved, rooted }
          }
          return undefined
        }
        const extraRoomId = roomId ?? groupOwner?.roomId ?? pastOwner?.roomId ?? rt.taskOwners?.get(sessionId)?.roomId
        const roomGrant = await approvedImageRoot(rt.extraDirsOf({ botId: extraRoomId === undefined ? botId : undefined, roomId: extraRoomId }))
        if (roomGrant !== undefined) {
          openPath = roomGrant.rooted
          authorizedRoot = roomGrant.approved
          allowed = true
        }
        const extraAuthorId = botId ?? requestedAuthorId
        // Owning a room Session does not prove the Bot linked a particular image.
        const authorGrant = allowed === true || extraRoomId === undefined || typeof extraAuthorId !== 'string'
          ? undefined
          : await approvedImageRoot(rt.extraDirsOf({ botId: extraAuthorId, roomId: extraRoomId }))
        if (authorGrant !== undefined && (trustedAuthorId === extraAuthorId
          || await roomHasImageReply(extraRoomId, targetSessionId, extraAuthorId, raw, botId !== undefined))) {
          openPath = authorGrant.rooted
          authorizedRoot = authorGrant.approved
          allowed = true
        }
      }
      if (!allowed && allowAgentArtifacts && rt.engineOfBot(rt.botOf(authorId ?? botId)) === 'local-antigravity') {
        const rawUserHome = resolve(homedir())
        const realUserHome = await rt.real(homedir())
        for (const dir of ['antigravity-cli', 'antigravity']) {
          const artifactRoot = resolve(rawUserHome, '.gemini', dir, 'brain')
          const realArtifactRoot = resolve(realUserHome, '.gemini', dir, 'brain')
          const rooted = await rootedAccessPath(cleanPath, artifactRoot, realArtifactRoot)
          if (rooted !== undefined && within(rooted, realArtifactRoot) && within(realPath, realArtifactRoot)) {
            openPath = rooted
            authorizedRoot = realArtifactRoot
            allowed = true
            break
          }
        }
      }
      if (!allowed) {
        const partIds = new Set([
          ...rt.partsOf(botId, room?.id).map(part => part.sessionId),
          ...(authorId !== undefined ? [
            ...rt.partsOf(authorId, room?.id).map(part => part.sessionId),
            ...rt.partsOf(authorId).map(part => part.sessionId),
          ] : []),
        ])
        for (const partSessionId of partIds) {
          const partDir = await readFolderForSession(rt, partSessionId)
          if (partDir) {
            const realPartDir = await rt.real(partDir)
            const rooted = await rootedAccessPath(cleanPath, partDir, realPartDir)
            if (rooted !== undefined && within(rooted, realPartDir) && within(realPath, realPartDir)) {
              openPath = rooted
              authorizedRoot = realPartDir
              allowed = true
              break
            }
          }
        }
      }
    }
    // Same private-Bot and sensitive-directory fences as outbound-files.js: a
    // shared workspace can still hold a nested folder of a private Bot, and its
    // images must not reach other readers. In a group chat the image is read on
    // behalf of every reader, not of its author, so no Bot is `self` there — and
    // that holds for archived parts of a deleted group and for group task Sessions
    // too, whose room is already gone or never directly resolvable.
    const isGroup = room !== undefined
      || groupOwner?.roomId !== undefined
      || pastOwner?.roomId !== undefined
      || rt.taskOwners?.get(sessionId)?.roomId !== undefined
    const self = isGroup ? undefined : authorId ?? botId
    const privateOwnerOf = typeof rt.privateOwnerOf === 'function'
      ? async (target, base) => rt.privateOwnerOf(target, { self, base })
      : async () => undefined
    const privateOwner = (await privateOwnerOf(realPath, realBase))
      ?? (openPath !== undefined && openPath !== realPath ? await privateOwnerOf(openPath, realBase) : undefined)
    const realOf = async path => (rt.realBeyond?.(path) ?? rt.real(path))
    const home = await realOf(homedir()).catch(() => resolve(homedir()))
    const team = rt.teamFolder?.()
    const realTeam = team === undefined ? undefined : await realOf(team)
    const hitsSensitive = async (dir) => {
      const realDir = await realOf(dir)
      const workspaceException = realTeam !== undefined && within(realPath, realTeam) && !within(realDir, realTeam) && within(realTeam, realDir)
      return [resolve(dir), realDir].some(candidate => within(realPath, candidate) && !workspaceException)
    }
    let sensitive = false
    for (const dir of [resolve(home, '.dsh'), resolve(home, '.ds-bot')]) {
      if (await hitsSensitive(dir)) { sensitive = true; break }
    }
    if (!allowed || authorizedRoot === undefined || openPath === undefined || privateOwner !== undefined || sensitive || await rt.inData?.(realPath)) {
      throw Object.assign(new Error('Image outside workspace'), { code: 'bot/forbidden' })
    }
    const mime = MARKDOWN_IMAGE_MIMES.get(extname(realPath).toLowerCase())
    if (mime === undefined) throw Object.assign(new Error('Unsupported image format'), { code: 'bot/invalid' })
    let bytes
    try {
      bytes = await readFileWithinRoot(authorizedRoot, openPath, MARKDOWN_IMAGE_MAX)
    } catch (error) {
      if (error?.safeFileReason === 'too-large') throw Object.assign(new Error('Image too large'), { code: 'bot/refused' })
      if (error?.safeFileReason === 'outside') throw Object.assign(new Error('Image outside workspace'), { code: 'bot/forbidden' })
      if (error?.safeFileReason === 'changed') throw Object.assign(new Error('Image changed while reading'), { code: 'bot/refused' })
      throw Object.assign(new Error('Image not found'), { code: 'bot/not-found' })
    }
    const wantBinary = supportsBinary === true && body.binary === true
    const wantPreview = body.preview === true
    const rev = `${bytes.length}:${createHash('sha256').update(bytes).digest('hex').slice(0, 16)}`
    if (body.offset !== undefined) {
      if (typeof body.version === 'string' && body.version !== rev) {
        throw Object.assign(new Error('Image changed while reading'), { code: 'bot/stale' })
      }
      return encodeImageReply('bytes', bytes, mime, {
        wantBinary,
        offset: body.offset,
        chunkable: true,
        extra: { rev },
      })
    }
    if (wantPreview) {
      const previewRev = `${rev}:p`
      if (typeof body.knownRev === 'string' && (body.knownRev === previewRev || body.knownRev === rev)) {
        return { mime: mdPreviews.get(rev) ? 'image/jpeg' : mime, unchanged: true, preview: true, size: bytes.length, rev: body.knownRev }
      }
      if (mdPreviews.has(rev)) {
        const cached = mdPreviews.get(rev)
        keepMdPreview(rev, cached)
        if (cached !== null) {
          return { mime: 'image/jpeg', preview: true, size: cached.length, rev: previewRev, ...encodePayloadBytes('bytes', cached, wantBinary) }
        }
      } else {
        let transientError = false
        const small = await previewImage(bytes, mime, `md:${rev}`).catch(() => {
          transientError = true
          return null
        })
        if (!transientError) keepMdPreview(rev, small)
        if (small !== null) {
          return { mime: 'image/jpeg', preview: true, size: small.length, rev: previewRev, ...encodePayloadBytes('bytes', small, wantBinary) }
        }
      }
    }
    if (typeof body.knownRev === 'string' && body.knownRev === rev) {
      return { mime, unchanged: true, size: bytes.length, rev }
    }
    return encodeImageReply('bytes', bytes, mime, {
      wantBinary,
      chunkable: body.chunkable === true,
      remote,
      extra: { size: bytes.length, rev },
    })
  }

  async function mobileEndpoint(endpoint, body, options) {
    switch (endpoint) {
      case 'hello': return hello(body)
      case 'notices': return notices(body)
      case 'avatar': return avatar(body)
      case 'room-chat': return roomChat(body)
      case 'image': return image(body, options)
      case 'file-download': return fileDownload(body, options)
      case 'markdown-image': return markdownImage(body, options)
      case 'usage-summary': return usageSummary(body)
      case 'memory-edit': return rt.memoryEdit({ ...memoryTarget(body), scope: body.scope, topic: body.topic, text: body.text, next: body.next })
      case 'memory-add': return rt.memoryAdd({ ...memoryTarget(body), scope: body.scope, topic: body.topic, text: body.text })
      default: throw Object.assign(new Error(`Unknown endpoint ${endpoint}`), { code: 'bot/not-found' })
    }
  }

  Object.assign(rt, { addNotice, mobileEndpoint })
}
