// Group chats: the room ledger, members' group Sessions, 3-way message protocol
// (`visible` / `invite` / `call`), SQLite-backed Bot-to-Bot delegations (`room_work`
// + `calls` + `waits`), group report-back, and group tools (`group_relay`,
// `read_own_chat`, `read_group_chat`).
//
// 3-way protocol:
//   - `visible` (`note`): written to `ledger/group-*.jsonl`, 0 model wakes. Body `@Name`
//     written by a Bot is strictly display-only and never creates calls or wakes.
//   - `invite`: user message (`admin` mode / `everyone` ordered / user `@Name` or `@all`),
//     kickoff, or goal cue — grants 1 speaking opportunity (may `[PASS]`), no owed deliverable.
//   - `call`: explicit Bot-to-Bot delegation (`delegate_work` / `post_to_group(intent='request')`)
//     persisted in `coordination.sqlite` (`works(kind='room_work') + calls + waits`), with
//     directed wait-cycle detection, single-settlement barrier back to the fixed caller,
//     and hard-signal no-progress pause (no fixed round/text heuristics).
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { claimsFor } from './claims.js'
import {
  GROUP_LINE_READ,
  HISTORY_PAGE,
  HISTORY_TIMEOUT_MS,
  INSTANT_WORK_TOOLS,
  MESSAGE_INLINE_MAX,
  ROOM_REPLY_TIMEOUT_MS,
  ROOM_STEP_GAP_MS,
  ROOM_WORK_GRACE_MS,
  SOURCE_KIND,
  TEXT_KEPT,
  isWorkTool,
} from './constants.js'
import { searchGroupBook } from './group-search.js'
import { extractClaimKeys, mergeDuplicateRevision, normalizeGoalKey, stripLeadingMentions } from './handoffs.js'
import { parseBook } from './ledger.js'
import {
  addressedMembers,
  classifyBotGroupSpeech,
  explicitCallees,
  isCallRoute,
  isInviteRoute,
  isResultRoute,
  isVisibleRoute,
  resolveUserInvite,
  roomCall,
  roomResult,
  roomVisible,
  waitsOnMember,
} from './room-message.js'
import { createRoomReports } from './room-reports.js'
import { redactDeep } from './secrets.js'
import { escapeRegExp, excerpt, headOf, reminderPrompts, splitRef, stripReasoning, textOf } from './text.js'
import { foregroundAddress, roomMemberAddress } from './threads.js'
import { GROUP_REF, output } from './tools.js'
import { failureLine } from './turns.js'
import { REPLY_ELISION, parseReplies, presentedFiles, relayRange } from '../shared/group-replies.js'
import { viaIsIm, viaOf } from '../shared/im-platforms.js'
import { captureMentionRefs, mentionSpans, referenceSpans, speakerOf } from '../shared/mentions.js'
import { stripToolCallTags } from '../shared/assistant-text.js'

const ROOM_LOG_MAX = 60
const ROOM_FIRST_LOOK = 12
const ROOM_DELTA_MAX = 24
const ROOM_EARLIER_MAX = 8
const ROOM_READ_MAX = 30
const BACKFILL_WINDOW = 5

const CALLER_WORK_KIND = 'room_caller'
const CALL_WORK_KIND = 'room_call'
const CHAIN_WORK_KIND = 'room_chain'
const REPORT_WORK_KIND = 'room_report'
const TERMINAL_STATUSES = new Set(['done', 'failed', 'stopped'])
const isPrivateBot = bot => bot?.private === true || bot?.privacy === true
const roomChainWorkId = roomId => `rw_chain:${roomId}`

const SHOWN_ONLY = new Set(['working', 'approval'])
// Kind rows that stay visible after a refused write (a notice carries its own kind).
const KIND_RESIDUE = new Set(['done', 'stopped', 'cut', 'resumed', 'lookup'])
const memberLine = record => record !== undefined && !SHOWN_ONLY.has(record.kind)

const unseenWindow = (room, memberId) => {
  const seen = Number.isInteger(room.seen?.[memberId]) ? room.seen[memberId] : undefined
  const floor = Number.isInteger(room.cleanFloor?.[memberId]) ? room.cleanFloor[memberId] : undefined
  if (seen === undefined && floor === undefined) {
    return { all: room.log, lines: room.log.slice(-ROOM_FIRST_LOOK) }
  }
  const since = Math.max(seen ?? 0, floor ?? 0)
  const all = room.log.filter(line => line.seq > since && line.botId !== memberId)
  return { all, lines: all.slice(-ROOM_DELTA_MAX) }
}
const unseenLines = (room, memberId) => unseenWindow(room, memberId).lines

const goalNotice = (line) => {
  switch (line.event) {
    case 'draft': return 'The user asked for a goal for this group; the admin is aligning it with them.'
    case 'start': return `Goal "${line.title}" started with ${line.count} stages; stage 1 "${line.next ?? ''}" is current.`
    case 'pass': return line.next !== undefined
      ? `Goal "${line.title}": stage ${line.stage} of ${line.count} passed; stage ${line.stage + 1} "${line.next}" is current.`
      : `Goal "${line.title}": stage ${line.stage} of ${line.count} passed; every stage passed.`
    case 'rework': return `Goal "${line.title}": stage ${line.stage} was sent back: ${line.text ?? ''}`
    case 'revise': return `Goal "${line.title}" was changed: ${line.text ?? ''}`
    case 'pause': return line.text ? `Goal "${line.title}" is paused (${line.text}). Start no new stage work.` : `Goal "${line.title}" is paused. Start no new stage work.`
    case 'resume': return `Goal "${line.title}" is resumed.`
    case 'complete': return `Goal "${line.title}" is complete.`
    case 'stop': return `Goal "${line.title}" was stopped: ${line.text ?? ''}`
    default: return line.text ?? ''
  }
}

const noticeText = (line) => {
  if (line.reason === 'missed') return `${(line.names ?? []).join(' and ')} did not answer within ${line.minutes} minutes, so this round moved on without it. If it is still working, it posts its result later as a late reply; if it is urgent, the user can write here or the admin can follow up.`
  if (line.reason === 'paused' && line.cause === 'no_progress') return `Paused: ${[line.from, ...(line.names ?? [])].filter(Boolean).join(' and ')} made no measurable progress across ${line.count ?? line.limit ?? 3} attempts. Waiting for the user to continue or adjust.`
  if (line.reason === 'paused' && line.idle && (line.names ?? []).length === 0) return `Paused: Bots here posted ${line.limit} status updates with no new work, the last from ${line.from ?? 'a member'}. Waiting for the user to continue.`
  if (line.reason === 'paused' && line.idle && line.cause === 'cycle') return `Paused: ${[line.from, ...(line.names ?? [])].filter(Boolean).join(' and ')} formed a wait cycle. Waiting for the user.`
  if (line.reason === 'paused') return `Paused: Bots waited on the same unresolved step without measurable progress. Waiting for the user to continue or stop.`
  if (line.reason === 'admin-passed') return `${(line.names ?? []).join(' and ') || 'The admin'} did not answer or delegate to anyone. The user can address a member with @Name.`
  if (line.reason === 'folder') return `The group's folder ${line.path} is gone, so its members work in the team workspace; set the group's folder again in the group's settings.`
  if (line.reason === 'goal') return goalNotice(line)
  if (line.reason === 'failed') return `${(line.names ?? []).join(' and ')} stopped: its model call failed (${line.detail}). What it was doing here is not finished; the user can switch its model in its settings or ask it to go on.`
  if (line.reason === 'helper-failed') return `${(line.names ?? []).join(' and ')}'s background helper did not finish: ${line.detail}. The work it was doing here is not finished; ask it to go on if it still matters.`
  return line.text ?? ''
}
const presentedLine = file => `[Presented file ${file.path}${file.description ? `: ${file.description}` : ''}]`

// `text` is what to show of a message line, by default what the log keeps of it.
export const lineText = (line, text = line.text) => {
  if (line.kind === 'lookup') return `[${speakerOf(line)} looked up its own chat${line.text ? ` for "${line.text}"` : ''}]`
  if (line.kind === 'resumed') return `[${speakerOf(line)}'s work here was cut off when DeepSeek Harness restarted; it is picking it back up and posts when done]`
  if (line.kind === 'cut') return `[${speakerOf(line)}'s work here was cut off by a restart again, so it stopped; ask it to go on if it still matters]`
  if (line.kind === 'stopped') return `[The user stopped ${speakerOf(line)}'s work here]`
  if (line.kind === 'done') return `[${speakerOf(line)} finished the work it was asked for]`
  if (line.kind === 'notice') return `[${noticeText(line)}]`
  const body = [text, ...(line.presented ?? []).map(presentedLine)].filter(Boolean).join('\n')
  return `${speakerOf(line)}: ${body}`
}
const transcript = (lines, textOfLine = line => line.text, project = line => line) => lines.map(line => lineText(project(line), textOfLine(line))).join('\n')

// Models often echo the transcript format ("Name: …") despite the instruction.
export const stripOwnName = (name, text) => text.replace(new RegExp(`^\\s*\\**${escapeRegExp(name)}\\**\\s*[:：]\\s*`), '').trim()
export const isPass = text => text === '' || /^\s*[[【(（]\s*pass\s*[\]】)）]|^\s*pass\s*[.。!！]?\s*$/i.test(text)
// The write a drawn line queued is remembered per book AND seq: `room.seq` counts from 1 in
// every room, so a bare seq would make two rooms share one entry in this host-wide table.
export const lineWriteKeyOf = (roomId, seq) => `group-${roomId}:${seq}`

// Who "@" names in order, using the same span rules as the chat bubbles.
export const mentionsIn = (text, members, references = []) => {
  const found = []
  let all = false
  for (const span of mentionSpans(text, members, { references: references.flatMap(reference => reference.labels) })) {
    if (span.all) all = true
    else if (!found.includes(span.bot)) found.push(span.bot)
  }
  return { all, found }
}

function mentionsOf(opener, everyone) {
  if (opener.route) {
    if (isVisibleRoute(opener.route)) return { all: false, found: [] }
    if (isCallRoute(opener.route) && !opener.mentions) {
      return { all: false, found: explicitCallees(opener.route, everyone, opener.botId) }
    }
    if (isResultRoute(opener.route) || isInviteRoute(opener.route)) {
      return { all: false, found: addressedMembers(opener.route, everyone, opener.botId) }
    }
  }
  const saved = opener?.mentions
  if (saved === undefined || !Array.isArray(saved.ids)) return undefined
  const byId = new Map(everyone.map(bot => [bot.id, bot]))
  const found = []
  for (const id of saved.ids) {
    const bot = byId.get(id)
    if (bot !== undefined && !found.includes(bot)) found.push(bot)
  }
  return { all: saved.all === true, found }
}

export const referenceNote = references => (references?.length
  ? `Conversations the user referenced in this round:\n\n${references.map(reference => reference.text).join('\n\n')}`
  : '')

const ROOM_REPLY = 'Reply with your message for the group, no name prefix: in a discussion, one or two short messages. When you are asked to do something, call your first tool in the same step as your opening note — if you stop without a tool call, your turn ends and no work runs. The group does not wait for you and sees what you write while you work: say what you will do, write again only when something matters, and end with the result, never a promise to do it later. Reply [PASS] to stay silent when you have nothing new to add or the message is for someone else.'
const ROOM_REPLY_COMPACT = 'Reply for the group (no name prefix; [PASS] to stay silent).'
const ROOM_CALLS = 'Use delegate_work to assign tasks to group members; their results return to you automatically once finished. Plain "@Name" in your message text is display-only and never wakes or delegates to other members.'

const slotLabel = (slot, self) => {
  if (slot.status === 'speaking') return slot === self ? `${slot.name} (you, now)` : `${slot.name} (answering now)`
  if (slot.status === 'posted') return `${slot.name} (posted)`
  if (slot.status === 'passed') return `${slot.name} (passed)`
  if (slot.status === 'missed') return `${slot.name} (no answer)`
  if (slot.status === 'working') return `${slot.name} (working on it; posts when done)`
  if (slot.status === 'waiting-approval') return `${slot.name} (waiting for the user's approval; posts when done)`
  if (slot.status === 'waiting-answer') return `${slot.name} (waiting for the user's answer; posts when answered)`
  if (slot.status === 'failed') return `${slot.name} (could not answer: error)`
  if (slot.status === 'left') return `${slot.name} (left the group)`
  return slot.name
}

const adminNote = room => [
  'You are this group\'s admin.',
  room.mode === 'admin' ? 'Plain messages come to you first: answer them, or assign tasks to members with delegate_work.' : '',
  'When the user asks, change the group with update_group.',
  'When the user wants this group to reach a goal, set it with group_goal: align with the user first (goal-grill skill), then start it.',
].filter(Boolean).join(' ')

const roomKickoff = language => `The user just created this group and has not written yet. Greet the user in one short message and ask what they want this group to work on. Do not delegate to members yet, and do not reply [PASS]. No name prefix. Write in ${language ?? 'the user\'s language if known; otherwise Chinese'}.`

const lostSession = error => error?.code === 'session/not-found' || /\bis corrupt\b|\bcorrupt session log\b/i.test(String(error?.message ?? ''))
const fileLine = file => `[File "${file.name}" (${file.bytes} bytes) attached]`
const lineOverflow = line => {
  if (line?.files?.length !== 1 || typeof line.botId !== 'string' || line.kind !== undefined) return undefined
  const [file] = line.files
  if (line.overflow === true || /^\[A long message: \d+ characters\. Its start is below; all of it is in the attached file\. Read the file before you act on it\./.test(line.text)) return file
  // Legacy Bot posts can lose the preview marker; their linked file still has the overflow writer's name and size.
  if (file.bytes > MESSAGE_INLINE_MAX && /^Post from .*\.txt$/su.test(file.name)) return file
}
const POST_HEADER = /^\[Group post from (?:[^\r\n]*\]\r?\n|[^\]\r\n]*\])/
const digestOf = text => createHash('sha256').update(String(text ?? '')).digest('hex').slice(0, 16)

function legacyNoticeRecord(reply, time) {
  const botId = reply.botId
  if (reply.kind === 'goal') {
    const { who: _who, kind: _kind, seq: _seq, time: _time, about: _about, botId: _botId, name: _name, color: _color, ...fields } = reply
    return { who: 'DS Bot', kind: 'notice', reason: 'goal', ...fields, ...time }
  }
  if (reply.kind === 'paused') {
    return {
      who: 'DS Bot', kind: 'notice', reason: 'paused',
      ...(reply.idle !== undefined ? { idle: reply.idle } : {}),
      ...(reply.name ? { from: reply.name } : {}),
      ...(botId ? { about: botId } : {}),
      ...(reply.count !== undefined ? { count: reply.count } : {}),
      ...(reply.limit !== undefined ? { limit: reply.limit } : {}),
      ...(Array.isArray(reply.names) ? { names: reply.names } : {}),
      ...time,
    }
  }
  if (reply.kind === 'failed') {
    return {
      who: 'DS Bot', kind: 'notice', reason: 'failed',
      ...(reply.name ? { names: [reply.name] } : {}),
      ...(botId ? { about: botId } : {}),
      ...(reply.code !== undefined ? { code: reply.code } : {}),
      ...(reply.status !== undefined ? { status: reply.status } : {}),
      ...(reply.text !== undefined ? { message: reply.text, detail: reply.text } : {}),
      ...time,
    }
  }
  if (reply.kind === 'helper-failed') {
    return {
      who: 'DS Bot', kind: 'notice', reason: 'helper-failed',
      ...(reply.name ? { names: [reply.name] } : {}),
      ...(botId ? { about: botId } : {}),
      ...(reply.stopReason ? { stopReason: reply.stopReason } : {}),
      ...(reply.helper ? { helper: reply.helper } : {}),
      ...(reply.text !== undefined ? { detail: reply.text } : {}),
      ...time,
    }
  }
  if (reply.kind === 'missed' || reply.kind === 'admin-passed') {
    return {
      who: 'DS Bot', kind: 'notice', reason: reply.kind,
      ...(reply.name ? { names: [reply.name] } : {}),
      ...(botId ? { about: botId } : {}),
      ...(reply.kind === 'missed' ? { minutes: reply.minutes ?? Math.round(ROOM_REPLY_TIMEOUT_MS / 60000) } : {}),
      ...time,
    }
  }
  if (reply.kind === 'folder') {
    return {
      who: 'DS Bot', kind: 'notice', reason: 'folder',
      ...(reply.path ? { path: reply.path } : {}),
      ...(reply.text !== undefined ? { text: reply.text } : {}),
      ...time,
    }
  }
  return {
    who: 'DS Bot', kind: 'notice', reason: reply.kind,
    ...(reply.name ? { names: [reply.name] } : {}),
    ...(botId ? { about: botId } : {}),
    ...(reply.text !== undefined ? { text: reply.text } : {}),
    ...time,
  }
}

export function extractGroupSessionLines(events, botNameOf = () => undefined) {
  const lines = []
  const relayCalls = new Set()
  for (const event of events) {
    if (event?.type === 'user/message') {
      const source = event.data?.source
      const content = Array.isArray(event.data?.content) ? event.data.content : []
      const files = content.filter(block => block?.type === 'file' && block.attachment !== undefined).map(block => block.attachment)
      const time = Number.isFinite(event.time) ? { time: event.time } : {}
      if (source?.kind === 'user') {
        const text = [textOf(content), ...files.map(fileLine)].filter(Boolean).join('\n')
        const via = viaOf(source)
        lines.push({ who: 'User', text, ...(files.length > 0 ? { files } : {}), ...(via === undefined ? {} : { via }), ...time, ...(Number.isInteger(event.seq) ? { eventSeq: event.seq } : {}), ...(typeof event.data?.id === 'string' ? { messageId: event.data.id } : {}) })
      } else if (source?.kind === 'schedule') {
        const prompts = reminderPrompts(textOf(content))
        const text = prompts.length > 0 ? prompts.join('\n') : textOf(content)
        lines.push({ who: 'User', schedule: true, text, ...time, ...(Number.isInteger(event.seq) ? { eventSeq: event.seq } : {}), ...(typeof event.data?.id === 'string' ? { messageId: event.data.id } : {}) })
      } else if (source?.kind === SOURCE_KIND && source.role === 'post') {
        if (source.logged !== undefined || source.failed !== undefined || source.resumed === true || source.stopped === true || source.done === true || source.resumedPause === true) continue
        const raw = textOf(content).replace(POST_HEADER, '')
        const text = [raw, ...files.map(fileLine)].filter(Boolean).join('\n')
        const presented = presentedFiles(source.presented)
        const botId = source.senderSessionId
        const who = source.senderName ?? botNameOf(botId) ?? 'Bot'
        lines.push({ who, ...(botId ? { botId } : {}), text, ...(files.length > 0 ? { files } : {}), ...(source.externalPost === true && Number.isInteger(source.length) ? { overflow: true } : {}), ...(presented.length > 0 ? { presented } : {}), ...(source.duration === undefined ? {} : { duration: source.duration }), ...time })
      }
      continue
    }
    if (event?.type === 'tool/call') {
      const name = event.data?.name
      if (name === 'group_relay' || (name === 'run_code' && String(event.data?.arguments ?? '').includes('group_relay'))) {
        if (event.data?.callId !== undefined) relayCalls.add(event.data.callId)
      }
      continue
    }
    if (event?.type !== 'tool/result') continue
    const callId = event.data?.message?.toolCallId
    if (!relayCalls.has(callId)) continue
    relayCalls.delete(callId)
    const raw = textOf(event.data?.message?.content)
    if (relayRange(raw) !== undefined) continue
    const parsed = parseReplies(raw)
    if (parsed.broken) lines.push({ gap: true })
    for (const reply of parsed.replies) {
      if (!reply || typeof reply !== 'object' || reply.kind === 'working' || reply.kind === 'approval') continue
      const time = Number.isFinite(reply.time) ? { time: reply.time } : {}
      if (reply.kind === 'user') {
        lines.push({ who: 'User', text: reply.text ?? '', ...(reply.via ? { via: reply.via } : {}), ...time })
      } else if (reply.kind === undefined) {
        const botId = reply.botId
        const who = reply.name ?? botNameOf(botId) ?? 'Bot'
        const presented = presentedFiles(reply.presented)
        lines.push({ who, ...(botId ? { botId } : {}), text: reply.text ?? '', ...(presented.length > 0 ? { presented } : {}), ...time })
      } else if (reply.kind === 'lookup' || reply.kind === 'done' || reply.kind === 'stopped' || reply.kind === 'cut' || reply.kind === 'resumed') {
        const botId = reply.botId
        const who = reply.name ?? botNameOf(botId) ?? 'Bot'
        lines.push({ who, ...(botId ? { botId } : {}), kind: reply.kind, text: reply.text ?? '', ...time })
      } else {
        lines.push(legacyNoticeRecord(reply, time))
      }
    }
    if (parsed.broken) lines.push({ gap: true })
  }
  return lines
}

function sameSessionLine(a, b) {
  if (a?.gap === true || b?.gap === true) return false
  if ((a.kind ?? undefined) !== (b.kind ?? undefined)) return false
  if (a.kind !== undefined) {
    if (a.kind === 'notice' && a.reason !== b.reason) return false
    return a.botId === undefined || b.botId === undefined || a.botId === b.botId
  }
  const userA = a.botId === undefined && a.who === 'User'
  const userB = b.botId === undefined && b.who === 'User'
  if (userA !== userB) return false
  if (!userA && a.botId !== undefined && b.botId !== undefined && a.botId !== b.botId) return false
  if (!userA && (a.botId === undefined || b.botId === undefined) && a.who !== b.who) return false
  const textA = String(a.text ?? '')
  const textB = String(b.text ?? '')
  if (textA === textB) return true
  if (textA !== '' && textB !== '') return textA.startsWith(textB) || textB.startsWith(textA)
  return userA && textA === '' && b.images !== undefined
}

export function alignGroupSessionLines(sessionLines, kept) {
  if (sessionLines.length === 0) return []
  const sorted = [...kept].filter(record => Number.isInteger(record?.seq)).sort((a, b) => a.seq - b.seq)
  if (sorted.length === 0) {
    const end = sessionLines.findIndex(line => line.gap === true)
    const prefix = end === -1 ? sessionLines : sessionLines.slice(0, end)
    return prefix.map((line, index) => ({ ...line, seq: index + 1 }))
  }
  const oldestSeq = sorted[0].seq
  const anchors = [0]
  const firstMessage = sorted.findIndex(line => line.kind === undefined)
  if (firstMessage > 0) anchors.push(firstMessage)
  for (const anchor of anchors) {
    const win = Math.min(BACKFILL_WINDOW, sorted.length - anchor)
    if (win <= 0) continue
    const candidates = []
    for (let idx = 0; idx <= sessionLines.length - win; idx += 1) {
      let ok = true
      for (let offset = 0; offset < win; offset += 1) {
        if (!sameSessionLine(sessionLines[idx + offset], sorted[anchor + offset])) { ok = false; break }
      }
      if (ok) candidates.push(idx)
    }
    if (candidates.length === 0) continue
    const target = sorted[anchor]
    const best = candidates.reduce((pick, idx) => {
      const dist = Math.abs(idx - (target.seq - 1))
      const pickDist = Math.abs(pick - (target.seq - 1))
      if (dist !== pickDist) return dist < pickDist ? idx : pick
      const gap = Math.abs((sessionLines[idx].time ?? 0) - (target.time ?? 0))
      const pickGap = Math.abs((sessionLines[pick].time ?? 0) - (target.time ?? 0))
      return gap < pickGap ? idx : pick
    })
    const recovered = []
    for (let i = best - 1; i >= 0; i -= 1) {
      if (sessionLines[i]?.gap === true) break
      const seq = target.seq - (best - i)
      if (seq >= 1 && seq < oldestSeq) recovered.push({ ...sessionLines[i], seq })
    }
    return recovered.reverse()
  }
  return undefined
}

export function install(rt) {
  const { ctx } = rt

  const bookOf = roomId => `group-${roomId}`
  const activityContexts = new Map()
  rt.groupActivityContext = (room, sessionId, turn) => {
    const context = activityContexts.get(`${sessionId}:${turn}`)
    if (context === undefined || context.roomId !== room.id) return {}
    const line = rt.ledger.record(bookOf(room.id), context.seq)
      ?? room.log.find(item => item.seq === context.seq)
    const trigger = line !== undefined && line.kind === undefined
      ? projectRoomLine(room, line).text : undefined
    const work = context.workId ? existingDb()?.getWork(context.workId) : undefined
    return { trigger, goal: context.goal, workStatus: work?.status }
  }
  const writes = () => rt.readOnly?.() === undefined
  const db = () => rt.coordDb ?? null
  const existingDb = () => (typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : db())
  const writableDb = () => {
    const handle = db()
    if (handle === null || handle.isClosed?.() || handle.readonly || !writes()) return null
    return handle
  }
  const existingWritableDb = () => {
    const handle = existingDb()
    if (handle === null || handle.isClosed?.() || handle.readonly || !writes()) return null
    return handle
  }
  const saveSoon = () => void rt.save().catch(() => {})

  const oldLogName = id => (/^[\w-]{1,128}$/.test(id) ? id : createHash('sha256').update(String(id)).digest('hex').slice(0, 32))
  rt.ledger.importer('group-', (book) => {
    const roomId = book.slice('group-'.length)
    const lines = new Map()
    const keep = (line, text = line.text) => lines.set(line.seq, typeof text === 'string'
      ? { ...line, text, length: line.length ?? text.length }
      : line)
    for (const line of rt.roomOf(roomId)?.log ?? []) {
      if (!Number.isInteger(line?.seq)) continue
      let text = line.text
      if (line.length !== undefined) {
        try { text = readFileSync(join(rt.home, 'group-lines', roomId, `${line.seq}.txt`), 'utf8') } catch { /* only its start was kept */ }
      }
      keep(line, text)
    }
    try {
      for (const line of parseBook(readFileSync(join(rt.home, 'group-logs', `${oldLogName(roomId)}.jsonl`), 'utf8'))) {
        if (Number.isInteger(line.seq)) keep(line)
      }
    } catch { /* no log of its own yet */ }
    return [...lines.values()].sort((a, b) => a.seq - b.seq)
  })

  const reconciled = new WeakSet()
  const ensureRoomLog = (room) => {
    if (typeof room.seq !== 'number') {
      room.log = (room.log ?? []).map((line, index) => ({ ...line, seq: index + 1 }))
      room.seq = room.log.length
    }
    room.seen ??= {}
    if (!reconciled.has(room)) {
      reconciled.add(room)
      const ahead = rt.ledger.after(bookOf(room.id), room.seq)
      if (ahead.length > 0) {
        room.seq = Math.max(room.seq, ...ahead.map(record => record.seq))
        room.log = [...room.log, ...ahead.filter(memberLine).map(record => cutLine(record))].slice(-ROOM_LOG_MAX)
      }
    }
  }
  rt.ensureRoomLog = ensureRoomLog

  const memberText = room => (line) => {
    const source = line.length === undefined ? line : rt.ledger.record(bookOf(room.id), line.seq)
    const whole = source === undefined ? undefined : projectRoomLine(room, source).text
    if (whole === undefined) return `${projectRoomLine(room, line).text}… (cut; ${line.length} characters in all, the rest was not kept)`
    const shown = headOf(whole, GROUP_LINE_READ)
    return whole.length > shown.length ? `${shown}… (cut; ${whole.length} characters in all)` : shown
  }

  const cutLine = (line, text = line.text ?? '') => {
    const kept = headOf(text, TEXT_KEPT)
    return kept.length === text.length ? line : { ...line, text: kept, length: text.length }
  }
  function keepGroupLine(roomId, line, text) {
    rt.ledger.open(bookOf(roomId))
    return cutLine(line, text)
  }

  function dropGroupLines(roomId) {
    clearPresented(roomId)
    backfilled.delete(roomId)
    // Deleting the key being visited is safe: Map iteration only skips entries removed before
    // it reaches them.
    for (const key of atHintAt.keys()) {
      if (key.startsWith(`${roomId}:`)) atHintAt.delete(key)
    }
    laterPosts.delete(roomId)
    stoppedFinishing.delete(roomId)
    const handle = existingWritableDb()
    if (handle !== null) {
      const works = handle.listWorks({ kind: 'room_work', roomId, activeOnly: true, limit: 500 })
      for (const work of works) {
        if (work.meta?.kind === REPORT_WORK_KIND) continue
        handle.stopWork(work.workId, { reason: 'Group deleted' })
      }
    }
    rt.ledger.drop(bookOf(roomId))
    if (!writes()) return
    void rm(join(rt.home, 'group-lines', roomId), { recursive: true, force: true }).catch(() => {})
    void rm(join(rt.home, 'group-logs', `${oldLogName(roomId)}.jsonl`), { force: true }).catch(() => {})
  }

  const backfilled = new Set()
  const backfilling = new Map()
  async function sessionEvents(sessionId, signal) {
    const agent = await rt.resolveAgent(sessionId).catch(() => undefined)
    const throughSeq = agent?.session?.seq !== undefined ? Number(agent.session.seq) - 1 : undefined
    if (throughSeq !== undefined && throughSeq < 0) return []
    const pages = []
    let beforeSeq
    for (;;) {
      const page = await ctx.sessionController.page({
        address: { kind: 'session', sessionId },
        ...(throughSeq === undefined ? {} : { throughSeq }),
        ...(beforeSeq === undefined ? {} : { beforeSeq }),
        maxMessages: HISTORY_PAGE,
      }, signal)
      const events = (page.records ?? []).map(record => record.event).filter(Boolean)
      if (events.length > 0) pages.push(events)
      if (!page.hasMore || events.length === 0) break
      beforeSeq = events[0].seq
    }
    return pages.reverse().flat()
  }

  async function backfillGroupLog(roomId, since) {
    if (since === undefined || backfilled.has(roomId)) return
    const pending = backfilling.get(roomId)
    if (pending !== undefined) return pending
    const run = (async () => {
      const room = rt.roomOf(roomId)
      if (room === undefined) return
      ensureRoomLog(room)
      const book = bookOf(roomId)
      const records = rt.ledger.records(book)
      let oldestSeq
      for (const record of records) {
        if (Number.isInteger(record.seq) && (oldestSeq === undefined || record.seq < oldestSeq)) oldestSeq = record.seq
      }
      if (oldestSeq !== undefined && oldestSeq <= since + 1) return
      if (oldestSeq === undefined && room.seq <= since) return
      if (typeof ctx.sessionController?.page !== 'function') return
      const partIds = [...(room.parts ?? []).map(segment => segment.sessionId), rt.sessionOfRoom(room)].filter(Boolean)
      const signal = AbortSignal.timeout(HISTORY_TIMEOUT_MS)
      const botNameOf = botId => rt.botOf(botId)?.name
      const partLines = []
      let lostError
      for (let i = partIds.length - 1; i >= 0; i -= 1) {
        try {
          partLines.unshift(extractGroupSessionLines(await sessionEvents(partIds[i], signal), botNameOf))
        } catch (error) {
          if (lostSession(error)) {
            lostError ??= error
            partLines.unshift([{ gap: true }])
            continue
          }
          throw new Error(`its Session history could not be read: ${error?.message ?? error}`, { cause: error })
        }
      }
      const sessionLines = partLines.flat()
      const kept = records.filter(record => Number.isInteger(record.seq))
      const recovered = alignGroupSessionLines(sessionLines, kept)
      // The room counts as backfilled only once the recovered lines are on disk. A failed
      // write takes them out of the book again, so the caller hears of it, and the room
      // stays unmarked for the next call to retry. That throw also skips the warning on
      // missing lines below: the lines were in the Session, and the caller warns instead.
      // A read-only host keeps the recovered lines in its cache for the lookup at hand but
      // writes nothing, so it leaves the room unmarked: once it takes over as the writer it
      // reads the book from disk again, and the next call recovers the lines and saves them.
      const writable = rt.readOnly?.() === undefined
      const added = recovered !== undefined && recovered.length > 0 ? rt.ledger.prepend(book, recovered) : 0
      if (!writable) return
      if (added > 0) {
        let unsaved
        await rt.ledger.written(book).catch((error) => { unsaved = { error } })
        if (unsaved !== undefined) throw new Error(`the lines recovered from its Session could not be saved: ${unsaved.error?.message ?? unsaved.error}`)
      }
      let earliestSeq = oldestSeq
      for (const record of rt.ledger.records(book)) {
        if (Number.isInteger(record.seq) && (earliestSeq === undefined || record.seq < earliestSeq)) earliestSeq = record.seq
      }
      const missing = (earliestSeq ?? (room.seq + 1)) - since - 1
      if (missing > 0) {
        if (lostError !== undefined) {
          rt.warn('ds-bot: %d lines of group "%s" left its log before they were reviewed and could not be recovered from its Session: %s', missing, room.name, lostError.message ?? lostError)
        } else {
          rt.warn('ds-bot: %d lines of group "%s" left its log before they were reviewed and were not in its Session', missing, room.name)
        }
      }
      backfilled.add(roomId)
    })().finally(() => {
      if (backfilling.get(roomId) === run) backfilling.delete(roomId)
    })
    backfilling.set(roomId, run)
    return run
  }

  const roomLineListeners = new Set()
  // Invariant: every visible group row written to `bookOf(room.id)` MUST go through `say()`
  // so `room.seq` advances monotonically. `host/mobile.js` relies on `room.seq` to invalidate
  // `room-chat` incremental fast-path tips whenever a visible row lands (including zero-wake
  // posts, notices, and `rt.logRoom` cards).
  // Invariant: room.seq only ever moves here, once per line; drawLine never numbers.
  // The write each drawn seq queued, so a caller can name it instead of guessing from the
  // book's tail. Dropped as soon as its outcome is known.
  const lineWrites = new Map()
  // `room.seq` starts at 1 in every room, so a key of the seq alone would collide across rooms.
  // Exported so a test can pin the key space without pretending to drive the whole round.
  const lineWriteKey = (room, seq) => lineWriteKeyOf(room.id, seq)
  const maskRoomLine = (line, mask, fileMask = mask) => {
    let projected = line
    for (const field of ['text', 'message', 'detail', 'helper', 'path', 'title', 'next', 'changes']) {
      if (line[field] === undefined) continue
      const value = mask(line[field])
      if (value !== line[field]) projected = { ...projected, [field]: value }
    }
    for (const field of ['presented', 'files', 'images']) {
      if (!Array.isArray(line[field])) continue
      const files = line[field].map(fileMask)
      if (files.some((file, index) => file !== line[field][index])) projected = { ...projected, [field]: files }
    }
    return projected.text === line.text ? projected : { ...projected, mentionRefs: undefined }
  }
  const projectRoomLine = (room, line, options) => {
    const id = rt.sessionOfRoom(room)
    return maskRoomLine(line, value => rt.redactGroupVault?.(id, value, options) ?? value, file =>
      rt.projectGroupFile?.(id, file, options) ?? file)
  }
  // Read-only observation point for tests: it only reads the keys already in the table, never
  // takes part in a write, and scopes itself to one room through the `bookOf` prefix above.
  rt.lineWriteKeysOf = roomId => [...lineWrites.keys()].filter(key => String(key).startsWith(`${bookOf(roomId)}:`))
  const appendLine = (room, line, references, options) => {
    ensureRoomLog(room)
    if (lineOverflow(line) !== undefined) line = { ...line, overflow: true }
    const projected = projectRoomLine(room, line, { storage: true })
    if (projected !== line) line = { ...projected, eventSeq: undefined }
    room.seq += 1
    const record = { ...line, seq: room.seq, time: line.time ?? Date.now() }
    // #2659: every visible line passes through here — in-round speech, external posts, late
    // replies and recovered progress text — so this is the one place that can tell a Bot its
    // body @Name woke nobody. A notice carries a `kind` and is not a dropped @.
    if (line.kind === undefined && line.botId !== undefined && isVisibleRoute(line.route)) {
      const sender = rt.botOf(line.botId)
      if (sender !== undefined) {
        hintUnwokenMentions(room, sender, line.text, { route: line.route, externalPost: options?.externalPost }, { called: options?.called })
      }
    }
    if (line.kind === undefined && typeof line.text === 'string') {
      const stored = rt.sessionMentionRefs?.(line.eventSession ?? rt.sessionOfRoom(room), line.eventSeq)
      const bots = line.botId === undefined ? room.members.map(rt.botOf).filter(Boolean) : Object.values(rt.state.bots)
      const text = line.botId === undefined ? line.text : stripToolCallTags(line.text)
      const labels = references?.flatMap(reference => reference.labels)
      const skips = referenceSpans(text, labels)
      record.mentionRefs = stored?.filter(ref => !skips.some(span => ref.start < span.end && span.start < ref.end))
        ?? captureMentionRefs(text, bots, { references: labels })
    }
    rt.ledger.append(bookOf(room.id), record)
    // The write this record queued is the last one of the book right now: `append` returned
    // after pushing it, and nothing else can have appended to this book in between (no await).
    // A caller that must undo its result when the line never lands takes this, never the tail
    // it would read later, which by then may belong to an unrelated line. Kept beside the
    // record so nothing about the write reaches the book itself.
    const write = rt.ledger.written?.(bookOf(room.id))
    if (write !== undefined) {
      // Keyed by book AND seq: room.seq counts from 1 in every room, so a bare seq would let
      // two rooms overwrite each other's entry in this host-wide map.
      const key = lineWriteKey(room, record.seq)
      lineWrites.set(key, write)
      if (lineWrites.size > ROOM_LOG_MAX) lineWrites.delete(lineWrites.keys().next().value)
      void write.then(() => lineWrites.delete(key), () => lineWrites.delete(key))
    }
    return record
  }
  const drawLine = (room, record) => {
    const projected = projectRoomLine(room, record)
    rt.roomLineAdded?.(room, projected)
    if (!memberLine(record)) return record
    // Insert in seq order, not plain append: a ledger-gated line draws after its write
    // resolves while an ungated line with a higher seq may already be in the window — the
    // transcript the members read must still follow the book.
    const line = cutLine(record)
    const at = Number.isInteger(line.seq) ? room.log.findIndex(other => Number.isInteger(other.seq) && other.seq > line.seq) : -1
    room.log = (at === -1 ? [...room.log, line] : [...room.log.slice(0, at), line, ...room.log.slice(at)]).slice(-ROOM_LOG_MAX)
    for (const listener of roomLineListeners) {
      try { listener(room, projected) } catch (error) { rt.warn('ds-bot: room line listener failed: %s', error) }
    }
    return record
  }
  const unsavedNotice = error => `The last line may not have been saved: ${error?.message ?? error}`
  // Whether the room was already told this exact thing by the line just before. Only the
  // trailing line counts: a notice anywhere in the window means a failure that has since been
  // recovered from, and a new one after it must be told again.
  const toldUnsaved = (room, text) => {
    const tail = room.log.at(-1)
    return tail !== undefined && tail.kind === 'notice' && tail.reason === 'unsaved' && tail.text === text
  }
  // One way to tell the room a line it wrote did not reach the book, so every path dedupes
  // the same way and none of them can flood the room on a retry loop.
  const sayUnsaved = (room, error) => {
    const text = unsavedNotice(error)
    if (toldUnsaved(room, text)) return
    try {
      say(room, { who: 'DS Bot', kind: 'notice', reason: 'unsaved', text })
    } catch {}
  }
  // A line the book did not keep calls nobody: the caller hears the rejection (and closes its
  // batch), the room hears a warning of its own. This one draws synchronously; a refusal leaves
  // the line in `room.log` (members' prompts read it) while `rowsView` keeps it out of the rows
  // a client fetches. Only the gated paths await `written` before drawing.
  const say = (room, line, references, options) => {
    const record = appendLine(room, line, references, options)
    // `written` is part of the ledger contract; only a partial test facade can lack it.
    if (record.reason !== 'unsaved') {
      rt.ledger.written?.(bookOf(room.id)).catch((error) => {
        rt.warn('ds-bot: a line said in %s was not saved: %s', room.name, error?.message ?? error)
        sayUnsaved(room, error)
      })
    }
    return drawLine(room, record)
  }

  function rowOf(record) {
    const botId = record.botId ?? record.about
    const bot = botId === undefined ? undefined : rt.botOf(botId)
    const who = { botId, name: bot?.name ?? (record.kind === 'notice' ? record.names?.[0] : record.who), color: bot?.color }
    const time = record.time
    if (record.kind === undefined) {
      const mentions = record.mentionRefs === undefined ? {} : { mentionRefs: record.mentionRefs }
      if (record.botId === undefined) return { kind: 'user', text: record.text, time, ...mentions, ...(record.via ? { via: record.via } : {}) }
      return {
        ...who, text: record.text, time,
        ...mentions,
        roomSeq: record.seq,
        ...(record.duration === undefined ? {} : { duration: record.duration }),
        ...(record.claims === undefined ? {} : { claims: record.claims }),
        ...(record.changes === undefined ? {} : { changes: record.changes }),
        ...(record.presented?.length ? { presented: record.presented } : {}),
      }
    }
    if (record.kind === 'lookup') return { kind: 'lookup', ...who, text: record.text, time }
    if (record.kind !== 'notice') return { kind: record.kind, ...who, time, ...(record.changes === undefined ? {} : { changes: record.changes }) }
    switch (record.reason) {
      case 'failed': return { kind: 'failed', ...who, code: record.code, ...(record.status ? { status: record.status } : {}), ...(record.requestId ? { requestId: record.requestId } : {}), text: record.message ?? record.detail, time }
      case 'helper-failed': return { kind: 'helper-failed', ...who, ...(record.stopReason ? { stopReason: record.stopReason } : {}), ...(record.helper ? { helper: record.helper } : {}), text: record.detail, time }
      case 'missed': return { kind: 'missed', ...who, time }
      case 'admin-passed': return { kind: 'admin-passed', ...who, time }
      case 'paused': return { kind: 'paused', idle: record.idle, ...(record.cause !== undefined ? { cause: record.cause } : {}), ...who, name: bot?.name ?? record.from, count: record.count ?? record.limit, limit: record.limit, names: record.names, time }
      case 'folder': return { kind: 'folder', text: noticeText(record), time }
      // A line the book refused is said in the room; the history draws it as plain text.
      case 'unsaved': return { kind: 'folder', text: noticeText(record), time }
      case 'goal': {
        const { who: _who, kind: _kind, reason: _reason, seq: _seq, time: _time, about: _about, ...fields } = record
        return { kind: 'goal', ...fields, time }
      }
      default: return undefined
    }
  }

  const rowsView = (roomId, from, to, anchor) => {
    const room = rt.roomOf(roomId)
    if (room !== undefined) ensureRoomLog(room)
    let end = to
    if (end === undefined) {
      const nextFrom = rt.ledger.nextAnchor(bookOf(roomId), from, anchor)
      if (nextFrom !== undefined) end = nextFrom - 1
    }
    const booked = rt.ledger.range(bookOf(roomId), from, end).filter(record => record.session !== true)
    const known = new Set(booked.map(record => record.seq).filter(Number.isInteger))
    // A line the book refused stays only in room.log; the window must still see the ones the
    // chat itself shows (the unsaved notice and the kind rows). A refused text line never is
    // one of them, so the tail merge is a named set, not "whatever the book does not have".
    const refused = (room?.log ?? []).filter(line => Number.isInteger(line.seq)
      && (from === undefined || line.seq >= from)
      && (end === undefined || line.seq <= end)
      && !known.has(line.seq)
      // A session row is the group Session's own copy of a line, never a row for the client.
      && line.session !== true
      && (line.kind === 'notice' || KIND_RESIDUE.has(line.kind)))
    const rows = [...booked, ...refused].sort((a, b) => a.seq - b.seq).map(line => rowOf(projectRoomLine(room, line))).filter(Boolean)
    return { rows, open: end === undefined }
  }
  const groupRows = (roomId, from, to, anchor) => rowsView(roomId, from, to, anchor).rows
  const jsonText = text => JSON.stringify(text).slice(1, -1)
  const isLegacyReply = record => record.kind === undefined && record.session !== true
    && typeof record.botId === 'string' && typeof record.text === 'string'
  function hasCompleteText(record) {
    const length = record.text.length
    if (record.length !== undefined) return length === record.length
    return length !== TEXT_KEPT && length !== TEXT_KEPT - 1
      && length !== GROUP_LINE_READ && length !== GROUP_LINE_READ - 1
  }
  const isKeptReply = record => isLegacyReply(record) && hasCompleteText(record)
  const matchesOpening = (record, opening, partial) => (partial ? record.text.startsWith(opening) : record.text === opening)
    || (!hasCompleteText(record) && opening.startsWith(record.text))

  function restoreTrimmedReplies(replies, records) {
    const restored = []
    for (const reply of replies) {
      if (!reply || typeof reply !== 'object' || reply.__omitted__) return null
      const marker = typeof reply.text === 'string' ? REPLY_ELISION.exec(reply.text) : null
      if (marker === null) { restored.push(reply); continue }
      const head = reply.text.slice(0, marker.index)
      const tail = reply.text.slice(marker.index + marker[0].length)
      const omitted = Number(marker[1])
      if (reply.kind !== undefined || head.length !== 220 || tail.length !== 80 || omitted <= 100 || REPLY_ELISION.test(tail)) return null
      const length = head.length + omitted + tail.length
      const matches = records.filter((record) => {
        if (!isLegacyReply(record) || record.botId !== reply.botId || !matchesOpening(record, head, true)) return false
        if (!hasCompleteText(record)) return record.length === undefined || record.length === length
        return record.text.length === length && record.text.endsWith(tail)
      })
      if (matches.length !== 1 || !hasCompleteText(matches[0])) return null
      restored.push({ ...reply, text: matches[0].text })
    }
    return restored
  }

  function restoreRelayWindow(preview, records, marker) {
    const suffix = preview.slice(marker.index + marker[0].length)
    if (REPLY_ELISION.test(suffix)) return null
    const head = preview.slice(0, marker.index)
    const before = parseReplies(head).replies
    const tailFragment = /^((?:[^"\\]|\\.)*)"/.exec(suffix)
    if (tailFragment === null) return null
    let after
    try { after = JSON.parse(`{"replies":[{"text":"${suffix}`).replies } catch { return null }
    if (!Array.isArray(after) || after.some(reply => !reply || typeof reply !== 'object' || reply.__omitted__)) return null
    const tail = after[0]?.text
    if (typeof tail !== 'string' || tail.length < 16 || after[0].kind !== undefined) return null

    let partial
    const headFragment = /"text"\s*:\s*"((?:[^"\\]|\\.)*)$/.exec(head)
    if (headFragment !== null) {
      try { partial = JSON.parse(`${head}"}]}`).replies.at(-1) } catch { return null }
    }
    const first = partial ?? before.findLast(reply => reply?.kind === undefined && typeof reply?.botId === 'string' && typeof reply.text === 'string')
    if (typeof first?.text !== 'string' || first.text.length < 16 || first.kind !== undefined) return null
    const starts = records.filter(record => isLegacyReply(record) && record.botId === first.botId
      && matchesOpening(record, first.text, partial !== undefined))
    const ends = records.filter(record => isKeptReply(record) && jsonText(record.text).endsWith(tailFragment[1])
      && (after[0].botId === undefined || record.botId === after[0].botId))
    if (starts.length !== 1 || ends.length !== 1 || ends[0].seq < starts[0].seq) return null
    const span = records.slice(records.indexOf(starts[0]), records.indexOf(ends[0]) + 1)
    if (!span.every((record, i) => isKeptReply(record) && record.seq === starts[0].seq + i)) return null
    const hiddenText = span.reduce((length, record) => length + jsonText(record.text).length, 0)
      - (headFragment?.[1].length ?? jsonText(first.text).length) - tailFragment[1].length
    const omitted = Number(marker[1])
    if (span.length === 1) {
      if (partial === undefined || first.text.length + tail.length >= span[0].text.length || hiddenText !== omitted) return null
    } else if (hiddenText >= omitted) return null
    const missing = partial === undefined ? span.slice(1) : span
    return [...before, ...missing.map(rowOf), ...after.slice(1)]
  }

  function groupRelayReplies(sessionId, preview) {
    if (typeof sessionId !== 'string' || typeof preview !== 'string' || preview.length > 65_536) return null
    const marker = REPLY_ELISION.exec(preview)
    if (marker === null) return null
    const room = rt.roomOf(sessionId) ?? rt.roomOf(rt.pastOwners.get(sessionId)?.roomId)
    if (room === undefined) return null
    ensureRoomLog(room)
    const book = rt.ledger.records(bookOf(room.id))
    const anchor = book.findIndex(record => record.event === 'anchor')
    const records = anchor === -1 ? book : book.slice(0, anchor)
    if (records.some((record, i) => record.seq !== i + 1)
      || (anchor === -1 ? records.length !== room.seq : book[anchor].from > records.length + 1)) return null
    const project = rows => rows?.map(line => projectRoomLine(room, line)) ?? null
    if (marker.index === 260 && preview.length - marker.index - marker[0].length === 100) {
      return project(restoreRelayWindow(preview, records, marker))
    }
    let replies
    try { replies = JSON.parse(preview)?.replies } catch { /* a cut can break JSON syntax */ }
    if (Array.isArray(replies) && replies.some(reply => typeof reply?.text === 'string' && REPLY_ELISION.test(reply.text))) {
      const restored = restoreTrimmedReplies(replies, records)
      if (restored !== null) return project(restored)
    }
    return project(restoreRelayWindow(preview, records, marker))
  }

  const groupSearch = (roomId, query, page) => {
    const room = rt.roomOf(roomId)
    if (room !== undefined) ensureRoomLog(room)
    return searchGroupBook(rt.ledger.records(bookOf(roomId)).map(line => projectRoomLine(room, line)), query, page)
  }

  Object.assign(rt, {
    keepGroupLine, dropGroupLines, groupRows, groupRowsView: rowsView, groupRelayReplies, groupSearch, projectRoomLine,
    logRoom: (room, line) => say(room, line),
    roomsMatchingVault: mask => Object.values(rt.state.rooms).filter(room => {
      // The matches may occur only past the preview, in immutable attachment bytes.
      const matches = line => lineOverflow(line) !== undefined || maskRoomLine(line, value => redactDeep(value, mask)) !== line
      // A retained group Session can also hold a post that hasn't reached the room ledger.
      return room.sessionId !== undefined || room.parts?.length > 0 || rt.hasGroupMemory?.(room.id)
        || rt.ledger.records(bookOf(room.id)).some(matches) || room.log?.some(matches)
    }).map(room => room.id),
    roomOverflow,
    scrubGroupVaultPosts: async (mask) => {
      for (const room of Object.values(rt.state.rooms)) {
        const scrub = line => maskRoomLine(lineOverflow(line) === undefined ? line : { ...line, overflow: true }, value => redactDeep(value, mask))
        if (!await rt.ledger.mergeRecords(bookOf(room.id), [], scrub)) return false
        if (Array.isArray(room.log)) room.log = room.log.map(scrub)
      }
      return true
    },
    onRoomLine: (listener) => {
      roomLineListeners.add(listener)
      return () => roomLineListeners.delete(listener)
    },
    backfillGroupLog,
    groupLinesAfter: async (roomId, since) => rt.ledger.after(bookOf(roomId), since).filter(memberLine)
      .map(line => projectRoomLine(rt.roomOf(roomId), line)),
    groupLine: async (roomId, seq) => {
      const record = rt.ledger.record(bookOf(roomId), seq)
      return memberLine(record) ? projectRoomLine(rt.roomOf(roomId), record) : undefined
    },
    searchGroupLog: async (roomId, query) => (await rt.ledger.search(bookOf(roomId), query, { filter: memberLine }))
      .map(line => projectRoomLine(rt.roomOf(roomId), line)),
  })

  function roomOverflow(room, id) {
    if (id === undefined) return undefined
    const find = lines => lines.map(lineOverflow).find(file => file?.attachmentId === id)
    return find(room.log ?? []) ?? find(rt.ledger.records(bookOf(room.id)))
  }

  const noteFailure = (room, member, failure) => {
    const { code, status, requestId, message } = failure
    say(room, { who: 'DS Bot', kind: 'notice', reason: 'failed', names: [member.name], about: member.id, detail: failureLine(failure), code, ...(status ? { status } : {}), ...(requestId ? { requestId } : {}), message })
  }

  const noteHelperFailure = async (sessionId, { stopReason, helper, closing } = {}) => {
    if (rt.readOnly() !== undefined) return
    const owner = rt.groupOwners.get(sessionId)
    const room = rt.roomOf(owner?.roomId)
    const member = rt.botOf(owner?.botId)
    if (room === undefined || member === undefined || !room.members.includes(member.id)) return
    const reason = typeof stopReason === 'string' && stopReason !== '' ? stopReason.slice(0, 40) : 'error'
    const cleanHelper = typeof helper === 'string' && helper.trim() !== '' ? helper.trim().slice(0, 120) : undefined
    const cleanClosing = typeof closing === 'string' && closing.trim() !== '' ? closing.replace(/\s+/g, ' ').trim().slice(0, 240) : undefined
    const summary = `subagent ended (${reason})${cleanClosing ? `: ${cleanClosing}` : ''}`
    const detail = cleanHelper ? `${cleanHelper} — ${summary}` : summary
    say(room, {
      who: 'DS Bot',
      kind: 'notice',
      reason: 'helper-failed',
      names: [member.name],
      about: member.id,
      stopReason: reason,
      ...(cleanHelper ? { helper: cleanHelper } : {}),
      detail,
    })
    await rt.save()
  }
  rt.subagentFailureNotice = noteHelperFailure

  async function roomFolderNotice(roomId, folder) {
    const room = rt.roomOf(roomId)
    if (room === undefined || folder === undefined || room.workDir !== folder || room.folderNotice === folder) return
    room.folderNotice = folder
    say(room, { who: 'DS Bot', kind: 'notice', reason: 'folder', path: folder })
    await rt.save()
  }
  rt.roomFolderNotice = roomFolderNotice

  const activeGroupDeliveries = new Map()
  const pendingRoomPosts = new Map()
  const enterPendingRoomPost = (roomId) => {
    pendingRoomPosts.set(roomId, (pendingRoomPosts.get(roomId) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const next = (pendingRoomPosts.get(roomId) ?? 1) - 1
      if (next <= 0) pendingRoomPosts.delete(roomId)
      else pendingRoomPosts.set(roomId, next)
    }
  }
  const enterActiveGroupMember = (roomId, botId) => {
    const key = `${roomId}:${botId}`
    activeGroupDeliveries.set(key, (activeGroupDeliveries.get(key) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const next = (activeGroupDeliveries.get(key) ?? 1) - 1
      if (next <= 0) activeGroupDeliveries.delete(key)
      else activeGroupDeliveries.set(key, next)
    }
  }
  async function withActiveGroupMember(roomId, botId, fn) {
    const release = enterActiveGroupMember(roomId, botId)
    try {
      return await fn()
    } finally {
      release()
    }
  }

  async function groupSessionFor(room, member) {
    return withActiveGroupMember(room.id, member.id, async () => {
      await rt.waitForGroupNewPart?.(room.id, member.id)
      if (rt.roomOf(room.id) !== room || rt.deletingRooms?.has(room.id) || !room.members.includes(member.id) || rt.botOf(member.id) === undefined) return undefined
      room.sessions ??= {}
      const known = room.sessions[member.id]
      if (known !== undefined) {
        await rt.ensureCapabilities(known)
        return { id: known, brief: undefined }
      }
      const dir = rt.workDirOf({ botId: member.id, roomId: room.id })
      const id = await rt.createSession(`${member.name} · ${room.name}`, { dir, bot: member })
      const gone = rt.roomOf(room.id) !== room || rt.deletingRooms?.has(room.id) || !room.members.includes(member.id) || rt.botOf(member.id) === undefined
      if (gone || room.sessions?.[member.id] !== undefined) {
        void ctx.workspaceRegistry.archiveSession(id, { stopActivity: true })
          .catch(error => rt.warn('ds-bot: unused group Session of %s in %s not archived: %s', member.name, room.name, error))
        return gone ? undefined : groupSessionFor(room, member)
      }
      room.sessions[member.id] = id
      rt.groupOwners.set(id, { botId: member.id, roomId: room.id })
      const hadAnchoredSeen = Number.isInteger(room.seen?.[member.id]) || Number.isInteger(room.cleanFloor?.[member.id])
      const ref = await rt.desiredModel(member)
      if (ref !== undefined) {
        const modelScope = await rt.sessionModelScope?.(id, { cwd: dir }, ref) ?? { cwd: dir }
        const effort = await rt.desiredEffort(member, ref, modelScope)
        await rt.selectSessionModel(id, { ...splitRef(ref), ...(effort === undefined ? {} : { reasoningEffort: effort }) }, { modelScope })
          .catch(error => rt.warn('ds-bot: model for %s in %s not applied: %s', member.name, room.name, error))
      }
      await rt.applyPermission(member, id, room)
        .catch(error => rt.warn('ds-bot: permission for %s in %s not applied: %s', member.name, room.name, error))
      await rt.save()
      await rt.resolveAgent(id)
        .catch(error => rt.warn('ds-bot: scoped tools for %s in %s not applied: %s', member.name, room.name, error))
      await rt.ensureCapabilities(id)
      return { id, brief: hadAnchoredSeen ? undefined : await rt.ownChatBrief(member) }
    })
  }

  // ---------------------------------------------------------------------------
  // SQLite-backed Bot-to-Bot group delegation helpers (`coordination.sqlite`).
  // Replaces legacy `state.roomBatches`, `wakingBatches`, and heuristic idle counters.

  const isReportWork = work => work?.meta?.kind === REPORT_WORK_KIND
    || work?.meta?.migratedFrom === 'state.roomReports'
    || (typeof work?.workId === 'string' && work.workId.startsWith('room-report:'))
  const isChainWork = work => work?.meta?.kind === CHAIN_WORK_KIND
  const isDelegationWork = work => work !== undefined && work !== null && work.kind === 'room_work' && !isReportWork(work) && !isChainWork(work)
  const isCallWork = work => work?.meta?.kind === CALL_WORK_KIND
    || (work?.meta?.migratedFrom === 'state.roomBatches' && work.parentWorkId !== null && work.parentWorkId !== undefined)
  const isCallerWork = work => work?.meta?.kind === CALLER_WORK_KIND
    || (work?.meta?.migratedFrom === 'state.roomBatches' && (work.parentWorkId === null || work.parentWorkId === undefined))

  const roomClarification = (workId, kind) => writableDb()?.listInbox(workId, { unreadOnly: true, includeNotes: false, limit: Infinity })
    .find(message => message.kind === kind)
  const roomClarificationKey = (workId, seq) => `room-clarification:${workId}:${seq}`

  async function wakeRoomClarification(workId, kind, message, { recover = false } = {}) {
    const handle = writableDb()
    const work = workId === undefined ? undefined : handle?.getWork(workId)
    if (work?.originKind !== 'group' || (!isCallWork(work) && !isCallerWork(work))) return false
    const room = rt.roomOf(work.roomId)
    const member = rt.botOf(work.botId)
    if (room === undefined || member === undefined || !room.members.includes(member.id)
      || TERMINAL_STATUSES.has(work.status) || isHeldRoomStatus(work.status)) return true
    if (kind === 'answer' && work.status === 'running') return true
    message ??= roomClarification(workId, kind)
    if (message === undefined) return true
    const { payload, seq } = message
    const role = kind === 'ask' ? 'ask_back' : 'answer'
    const key = roomClarificationKey(workId, seq)
    const restartPrefix = `${key}:restart:`
    const restartKey = kind === 'ask' && message.dshIdempotencyKey?.startsWith(restartPrefix) ? message.dshIdempotencyKey : undefined
    const activeRoom = () => !disposed && rt.roomOf(room.id) === room && room.members.includes(member.id)
    const activeWork = () => {
      if (!activeRoom()) return undefined
      const current = handle.getWork(workId)
      if (current && !TERMINAL_STATUSES.has(current.status) && !isHeldRoomStatus(current.status)) return current
    }
    const openAsk = () => {
      if (recover) {
        const asker = handle.getWork(payload.askWork)
        if (!asker || TERMINAL_STATUSES.has(asker.status) || isHeldRoomStatus(asker.status)) return false
      }
      const waits = handle.listWaits({ workId: payload.askWork, targetWorkId: workId, kind: 'ask', status: 'open' })
      return waits.some(wait => wait.waitId === message.waitId)
    }
    let exchangeId = restartKey ?? key
    let answerAttempt
    const releaseActiveMember = enterActiveGroupMember(room.id, member.id)
    try {
      const session = await groupSessionFor(room, member)
      if (session === undefined) return true
      let queuedAgent
      let queued
      let retryAsk = false
      if (recover) {
        const query = { idempotencyKey: exchangeId }
        let delivery = await rt.queryDeliveryStatus(session.id, query)
        if (delivery?.status === 'queued' || delivery?.status === 'claimed') {
          queuedAgent = await rt.resolveAgent(session.id)
          queued = findParkedRoomDelivery(queuedAgent, exchangeId)
          if (queued === undefined) {
            delivery = await rt.queryDeliveryStatus(session.id, query, { liveStatus: queuedAgent.status })
            if (delivery?.status === 'queued') queued = findParkedRoomDelivery(queuedAgent, exchangeId)
          }
        }
        const lostQueue = delivery?.status === 'queued' && queued === undefined
        const lostClaim = delivery?.status === 'claimed' && queuedAgent?.status !== 'running'
        const interrupted = delivery?.status === 'aborted'
          && (delivery.consumed !== true || delivery.cancelCause === 'disposed'
            || delivery.cancelCause === 'interrupted' || delivery.turnEndKind === 'interrupted')
        retryAsk = kind === 'ask' && (lostQueue || lostClaim || interrupted)
        if (queued === undefined && !retryAsk
          && (delivery?.status !== 'not_found' || (message.readAt != null && restartKey === undefined))) return true
        if (lostQueue && retryAsk) rt.warn('ds-bot: queued group question %s missing from Session inbox', exchangeId)
      }
      const latest = activeWork()
      if (latest === undefined) return true
      if (kind === 'ask') {
        if (!openAsk()) return true
        if (retryAsk) {
          exchangeId = restartPrefix + randomUUID()
          if (!handle.replaceInboxDeliveryKey(workId, seq, message.dshIdempotencyKey, exchangeId)) return true
        }
        if (queued !== undefined) {
          // Questions are keyed per inbox row; the caller's active key may belong to its own delegation.
          await wakeParkedRoomDelivery(queuedAgent, exchangeId, queued)
          return true
        }
      } else {
        if (latest.status === 'running' || hasPendingChildWork(workId)
          || handle.listWaits({ workId, status: 'open' }).some(wait => wait.required)) return true
        answerAttempt = handle.recordDirectDeliveryAttempt({ workId, idempotencyKey: exchangeId, sessionId: session.id })
        // Empty child results do not warrant a synthesis turn after the answer.
        if (wakeSnapshotOfParent(workId) === undefined) {
          for (const result of unreadChildResultsOf(workId)) handle.ackInboxSeq(workId, result.seq)
        }
      }
      await rt.deliver({
        fromId: message.senderBotId,
        toId: member.id,
        sessionId: session.id,
        roomId: room.id,
        role,
        exchangeId,
        recordExchange: false,
        text: payload.text ?? payload.question ?? message.bodyPreview,
        files: payload.files,
        work: workId,
        workRef: payload.workRef,
        askWork: payload.askWork,
        coordWorkId: workId,
        coordExactSeq: seq,
        shouldEnqueue: kind === 'ask'
          ? () => activeWork() !== undefined && openAsk()
          : () => activeRoom() && Boolean(currentRoomDelivery(handle, answerAttempt)),
      })
    } catch (error) {
      if (answerAttempt && !error?.delivered && activeRoom() && currentRoomDelivery(handle, answerAttempt)) handle.parkWaiting(workId)
      rt.warn('ds-bot: group clarification for %s failed: %s', member.name, error)
    } finally {
      releaseActiveMember()
    }
    return true
  }
  rt.wakeRoomClarification = wakeRoomClarification

  function resumeRoomClarificationAnswer(workId) {
    const answer = roomClarification(workId, 'answer')
    if (answer === undefined) return undefined
    writableDb().parkWaiting(workId)
    return wakeRoomClarification(workId, 'answer', answer)
  }

  // Stable chain anchor per room so consecutive Bot-to-Bot delegation rounds between user
  // messages share one `root_work_id` for stagnation tracking (never enters `ready`/`running`).
  const ensureRoomChainWork = (handle, room, fallbackBotId) => {
    const chainId = roomChainWorkId(room.id)
    const existing = handle.getWork(chainId)
    if (existing && !TERMINAL_STATUSES.has(existing.status)) return existing
    const anchorBotId = room.admin ?? fallbackBotId ?? room.members[0] ?? 'room'
    return handle.createWork({
      workId: chainId,
      botId: anchorBotId,
      kind: 'room_work',
      logicalAddress: `room:${room.id}:chain`,
      status: 'idle',
      priority: 'background',
      roomId: room.id,
      originKind: 'group',
      visibility: 'room',
      privacyScoped: false,
      meta: { kind: CHAIN_WORK_KIND, roomId: room.id },
    }).work
  }

  const parkChainWorkIdle = (handle, workId) => {
    const claimed = handle.claimReady({ workId, owner: 'groups:chain' })
    if (claimed) {
      handle.yieldWork({ workId, claimToken: claimed.claimToken, nextStatus: 'idle' })
    }
  }

  const resetRoomChainProgress = (room) => {
    const handle = writableDb()
    if (handle === null || room === undefined) return
    const chainId = roomChainWorkId(room.id)
    handle.transaction(() => {
      const chain = handle.getWork(chainId)
      if (!chain || TERMINAL_STATUSES.has(chain.status)) return
      if (chain.status === 'idle' && (chain.stagnationCount ?? 0) === 0 && !chain.progressSignature) return
      if (chain.status !== 'paused') {
        handle.pauseWork(chainId, { reason: 'reset_progress', pauseChain: false })
      }
      handle.resumeWork(chainId, { resumeChain: false, resetProgress: true, reason: 'user_reset' })
      parkChainWorkIdle(handle, chainId)
    })
  }

  const listActiveRoomWorks = (roomId, { botId } = {}) => {
    const handle = existingDb()
    if (handle === null || handle.isClosed?.()) return []
    return handle.listWorks({
      kind: 'room_work',
      ...(roomId !== undefined ? { roomId } : {}),
      ...(botId !== undefined ? { botId } : {}),
      activeOnly: true,
      limit: 500,
    }).filter(isDelegationWork)
  }

  const getRoomWork = (workId) => {
    if (typeof workId !== 'string' || workId === '') return undefined
    const handle = existingDb()
    if (handle === null || handle.isClosed?.()) return undefined
    const work = handle.getWork(workId)
    return isDelegationWork(work) && !TERMINAL_STATUSES.has(work.status) ? work : undefined
  }

  const DELEGATION_ACTIVE_LIMIT = 100
  const DELEGATION_RECENT_LIMIT = 12
  const DELEGATION_RECENT_QUERY_LIMIT = 60

  const isVisibleRoomDelegation = (work) => {
    if (!isDelegationWork(work) || !isCallWork(work)) return false
    if (work.originKind === 'request_dedup') return false
    if (work.visibility !== 'room' || work.privacyScoped === true) return false
    if (isPrivateBot(rt.botOf(work.botId))) return false
    if (isPrivateBot(rt.botOf(work.meta?.callerBotId))) return false
    return true
  }

  const visibleResultSeqOf = (room, work) => {
    if (!TERMINAL_STATUSES.has(work.status) || typeof work.resultRef !== 'string') return undefined
    const match = /^G(\d+)$/.exec(work.resultRef.trim())
    if (!match) return undefined
    const seq = Number(match[1])
    if (!Number.isInteger(seq) || seq <= 0) return undefined
    const record = rt.ledger?.record?.(bookOf(room.id), seq)
      ?? (Array.isArray(room.log) ? room.log.find(line => line.seq === seq) : undefined)
    if (record === undefined || record.kind !== undefined || record.session === true) return undefined
    if (typeof record.botId !== 'string' || record.botId !== work.botId) return undefined
    return seq
  }

  const projectRoomDelegation = (room, work) => {
    const startedAt = Number.isFinite(work.startedAt)
      ? work.startedAt
      : (Number.isFinite(work.createdAt) ? work.createdAt : 0)
    const terminal = TERMINAL_STATUSES.has(work.status)
    const finishedAt = terminal
      ? (Number.isFinite(work.finishedAt)
        ? work.finishedAt
        : (Number.isFinite(work.updatedAt) ? work.updatedAt : null))
      : null
    const resultSeq = visibleResultSeqOf(room, work)
    return {
      id: work.workId,
      botId: work.botId,
      status: work.status,
      startedAt,
      ...(finishedAt !== null ? { finishedAt } : {}),
      ...(resultSeq !== undefined ? { resultSeq } : {}),
    }
  }

  const roomDelegationsView = (handleOverride) => {
    const handle = handleOverride ?? existingDb()
    if (handle === null || handle === undefined || handle.isClosed?.()) return {}
    const out = {}
    for (const room of Object.values(rt.state?.rooms ?? {})) {
      if (!room?.id) continue
      const active = handle.listWorks({
        kind: 'room_work',
        roomId: room.id,
        activeOnly: true,
        limit: DELEGATION_ACTIVE_LIMIT,
      })
        .filter(isVisibleRoomDelegation)
        .map(work => projectRoomDelegation(room, work))
        .sort((a, b) => (a.startedAt - b.startedAt) || a.id.localeCompare(b.id))
      const settled = handle.listWorks({
        kind: 'room_work',
        roomId: room.id,
        statuses: ['done', 'failed', 'stopped'],
        limit: DELEGATION_RECENT_QUERY_LIMIT,
      })
        .filter(isVisibleRoomDelegation)
        .map(work => projectRoomDelegation(room, work))
        .sort((a, b) => ((b.finishedAt ?? b.startedAt) - (a.finishedAt ?? a.startedAt)) || a.id.localeCompare(b.id))
        .slice(0, DELEGATION_RECENT_LIMIT)
      const entries = [...active, ...settled]
      if (entries.length > 0) out[room.id] = entries
    }
    return out
  }
  rt.roomDelegationsView = roomDelegationsView

  const openChildWaitsOf = (workId) => {
    const handle = existingDb()
    if (handle === null || handle.isClosed?.() || !workId) return []
    return handle.listWaits({ workId, kind: 'call', status: 'open', limit: 100 })
  }

  const isHeldRoomStatus = status => status === 'paused' || status === 'needs_verification' || status === 'stopping'

  const hasActiveRoomCalls = (roomId, { memberIds, ignoreTaskId, ignoreBotId, waitingForUser } = {}) => {
    const works = listActiveRoomWorks(roomId)
    const room = rt.roomOf(roomId)
    const handle = existingDb()
    const ignoredBotIdle = ignoreTaskId !== undefined && ignoreBotId !== undefined && !activeInRoom(room, ignoreBotId, ignoreTaskId)
    for (const work of works) {
      if (isHeldRoomStatus(work.status)) continue
      if (Array.isArray(memberIds) && !memberIds.includes(work.botId)) continue
      if (waitingForUser?.(room, work.botId) === true) continue
      if (ignoredBotIdle && work.botId === ignoreBotId) continue
      if (isCallWork(work)) return true
      const openWaits = openChildWaitsOf(work.workId)
      if (openWaits.length > 0) {
        if (ignoredBotIdle && handle !== null && openWaits.every((w) => {
          const target = w.targetWorkId ? handle.getWork(w.targetWorkId) : undefined
          return target?.botId === ignoreBotId
        })) continue
        return true
      }
    }
    return false
  }

  const openRoomCall = (room, callerBotId, callees, { parentWorkId, callerExchangeId, follows, returnAddress, goalText, dedupExcludeExchangeId } = {}) => {
    const handle = writableDb()
    if (handle === null || !callerBotId || callees.length === 0) return undefined
    const callerBot = rt.botOf(callerBotId)
    // Admission dedup keys for the call as a whole (#2551): the mention envelope is
    // addressing, not the assignment, so the same batch keys identically across private
    // `delegate_work` and group `@mention` entry points.
    const roster = Object.values(rt.state?.bots ?? {})
    const goalKey = normalizeGoalKey(stripLeadingMentions(String(goalText ?? ''), roster))
    const claimKeys = extractClaimKeys(String(goalText ?? ''))
    const outcome = handle.transaction(() => {
      // Dedup FIRST, before any caller barrier or child work is created: a callee already
      // executing this exact task must not be scheduled again, and no orphaned caller work
      // may be left behind when every callee is a duplicate. Both the duplicate scan AND
      // cycle detection run before ANY mutation (no revise rows, no caller barrier), so a
      // cycle rejection leaves zero side effects.
      const duplicates = []
      const admitted = []
      if (typeof rt.scanDuplicateAdmission === 'function') {
        for (const peer of callees) {
          const scan = rt.scanDuplicateAdmission(handle, { calleeBotId: peer.id, goalKey, claimKeys, callerBotId, excludeExchangeId: dedupExcludeExchangeId })
          if (scan.collision !== undefined) {
            duplicates.push({ peer, existing: scan.collision.work, collision: scan.collision })
            continue
          }
          admitted.push({ peer })
        }
      } else {
        for (const peer of callees) admitted.push({ peer })
      }
      // Cycle detection on pure reads, before anything is written. When no reusable caller
      // barrier exists yet, the caller's active room works still capture its wait chain.
      const reusableCaller = parentWorkId !== undefined
        ? undefined
        : handle.listWorks({
            botId: callerBotId,
            kind: 'room_work',
            roomId: room.id,
            status: 'waiting',
            limit: 20,
          }).filter(w => isCallerWork(w)
            && (callerExchangeId === undefined || w.meta?.callerExchangeId === callerExchangeId))[0]
      const cycleCallerWorkId = parentWorkId ?? reusableCaller?.workId
      for (const { peer } of admitted) {
        if (waitsOnMember(handle, room.id, callerBotId, peer.id, cycleCallerWorkId !== undefined ? { callerWorkId: cycleCallerWorkId } : {})) {
          return { cycle: true, target: peer, parentWork: undefined }
        }
      }
      if (admitted.length === 0) {
        // Everything is a duplicate: merge content into the existing executions where they
        // can honestly consume it — never into a group `room_work` (its inbox is skipped,
        // the callee reads the room log), never into a `paused`/`needs_verification` work,
        // and never for a duplicate inside the same room, where the mention already stands
        // in the room log the callee reads.
        const kickTargets = []
        for (const dup of duplicates) {
          const existing = dup.existing
          if (existing === undefined || existing.roomId === room.id) continue
          if (typeof goalText !== 'string' || goalText.trim() === '') continue
          const merge = mergeDuplicateRevision(handle, {
            existing,
            callerBotId,
            roomId: room.id,
            roomName: room.name,
            text: stripLeadingMentions(String(goalText), roster).trim(),
            dedupKey: `room-revise:${randomUUID()}`,
            senderAddress: `room:${room.id}:${callerBotId}`,
            senderBotId: callerBotId,
            senderName: callerBot?.name ?? 'teammate',
          })
          dup.merged = merge.merged === true
          dup.mergeSkipped = merge.skipped
          if (merge.merged === true) kickTargets.push({ botId: dup.peer.id, workId: existing.workId })
        }
        return { cycle: false, duplicate: true, duplicates, parentWork: undefined, children: [], kickTargets }
      }
      const chainWork = ensureRoomChainWork(handle, room, callerBotId)
      let parentWork = parentWorkId ? getRoomWork(parentWorkId) : (reusableCaller ?? undefined)
      if (parentWork === undefined) {
        const callerId = `rw_caller_${randomUUID()}`
        parentWork = handle.createWork({
          workId: callerId,
          botId: callerBotId,
          kind: 'room_work',
          logicalAddress: `room:${room.id}:${callerBotId}`,
          status: 'waiting',
          priority: 'background',
          rootWorkId: chainWork.workId,
          roomId: room.id,
          originKind: 'group',
          visibility: isPrivateBot(callerBot) ? 'private' : 'room',
          privacyScoped: isPrivateBot(callerBot),
          sessionId: room.sessions?.[callerBotId],
          meta: {
            kind: CALLER_WORK_KIND,
            roomId: room.id,
            callerBotId,
            ...(callerExchangeId ? { callerExchangeId } : {}),
            ...(follows ? { follows } : {}),
          },
        }).work
      }
      const rootWorkId = parentWork.rootWorkId ?? chainWork.workId
      const children = []
      for (const { peer } of admitted) {
        const childId = `rw_call_${randomUUID()}`
        const childWork = handle.createWork({
          workId: childId,
          botId: peer.id,
          kind: 'room_work',
          logicalAddress: `room:${room.id}:${peer.id}`,
          status: 'running',
          priority: 'background',
          rootWorkId,
          parentWorkId: parentWork.workId,
          roomId: room.id,
          originKind: 'group',
          visibility: isPrivateBot(peer) ? 'private' : 'room',
          privacyScoped: isPrivateBot(peer),
          sessionId: room.sessions?.[peer.id],
          meta: {
            kind: CALL_WORK_KIND,
            roomId: room.id,
            callerBotId,
            calleeBotId: peer.id,
            parentWorkId: parentWork.workId,
            ...(goalKey !== undefined ? { goalKey } : {}),
            ...(claimKeys.length > 0 ? { claimKeys } : {}),
            ...(follows ? { follows } : {}),
          },
        }).work
        const callRes = handle.createCall({
          callId: `rc_${randomUUID()}`,
          parentWorkId: parentWork.workId,
          childWorkId: childWork.workId,
          callerBotId,
          calleeBotId: peer.id,
          returnAddress: returnAddress ?? parentWork.logicalAddress,
          visibleScope: isPrivateBot(peer) ? 'private' : 'room',
          roomId: room.id,
          required: true,
          meta: {
            kind: CALL_WORK_KIND,
            roomId: room.id,
            ...(follows ? { follows } : {}),
          },
        })
        children.push({ peer, work: childWork, call: callRes.call })
      }
      // Partial fan-out: merge the repeated input into each duplicate's existing execution
      // under the same rules as a full duplicate, so nothing is silently dropped.
      const kickTargets = []
      for (const dup of duplicates) {
        const existing = dup.existing
        if (existing === undefined || existing.roomId === room.id) continue
        if (typeof goalText !== 'string' || goalText.trim() === '') continue
        const merge = mergeDuplicateRevision(handle, {
          existing,
          callerBotId,
          roomId: room.id,
          roomName: room.name,
          text: stripLeadingMentions(String(goalText), roster).trim(),
          dedupKey: `room-revise:${randomUUID()}`,
          senderAddress: `room:${room.id}:${callerBotId}`,
          senderBotId: callerBotId,
          senderName: callerBot?.name ?? 'teammate',
        })
        dup.merged = merge.merged === true
        dup.mergeSkipped = merge.skipped
        if (merge.merged === true) kickTargets.push({ botId: dup.peer.id, workId: existing.workId })
      }
      return { cycle: false, parentWork, children, duplicates, kickTargets }
    })
    // The transaction has committed, so merged revisions are durable: wake each callee's
    // scheduler so an idle/queued/waiting existing execution picks its revision up promptly.
    for (const target of outcome?.kickTargets ?? []) {
      void rt.kickScheduler?.({ botId: target.botId, workId: target.workId })?.catch?.(() => {})
    }
    return outcome
  }

  // The same admission dedup for Bot-authored `invite` posts (`post_to_group` with an
  // explicit `@mention` routes as `invite`, not as a `call`, so it never passed through
  // `openRoomCall` — and a private delegation plus a group `@Bot` repeat woke the same Bot
  // twice, #2551): a member already executing this exact task or overlapping claims is
  // removed from the speakers it would wake, and the input merges into that single existing
  // execution under exactly the rules of `openRoomCall` (never into a group `room_work`,
  // never into a paused work, never across caller/room boundaries, nothing merged for a
  // duplicate inside the same room where the post already stands in the room log).
  const dedupeInviteSpeakers = (room, callerBotId, speakers, goalText, { priorDuplicates, excludeExchangeId, fullText, files } = {}) => {
    // A post already deduped at admission (a queued cold-round post) never scans or merges
    // again: the admission-time outcome is the single point of decision, so the input is
    // merged exactly once and the same speakers stay excluded however long the post waits.
    if (priorDuplicates !== undefined) {
      const duplicateIds = new Set(priorDuplicates.map(item => item.peer?.id ?? item).filter(Boolean))
      if (duplicateIds.size === 0) return { speakers, duplicates: [] }
      return { speakers: speakers.filter(peer => !duplicateIds.has(peer.id)), duplicates: priorDuplicates }
    }
    const handle = writableDb()
    if (handle === null || !callerBotId || speakers.length === 0 || typeof rt.scanDuplicateAdmission !== 'function') {
      return { speakers, duplicates: [] }
    }
    const callerBot = rt.botOf(callerBotId)
    const roster = Object.values(rt.state?.bots ?? {})
    const keySource = typeof fullText === 'string' && fullText.trim() !== '' ? fullText : String(goalText ?? '')
    const goalKey = normalizeGoalKey(stripLeadingMentions(keySource, roster))
    const claimKeys = extractClaimKeys(keySource)
    if (goalKey === undefined && claimKeys.length === 0) return { speakers, duplicates: [] }
    const outcome = handle.transaction(() => {
      const duplicates = []
      const admitted = []
      for (const peer of speakers) {
        const scan = rt.scanDuplicateAdmission(handle, { calleeBotId: peer.id, goalKey, claimKeys, callerBotId, excludeExchangeId })
        if (scan.collision !== undefined) {
          duplicates.push({ peer, existing: scan.collision.work, collision: scan.collision })
        } else {
          admitted.push(peer)
        }
      }
      const kickTargets = []
      for (const dup of duplicates) {
        const existing = dup.existing
        if (existing === undefined || existing.roomId === room.id) continue
        if (typeof goalText !== 'string' || goalText.trim() === '') continue
        const merge = mergeDuplicateRevision(handle, {
          existing,
          callerBotId,
          roomId: room.id,
          roomName: room.name,
          text: stripLeadingMentions(String(goalText), roster).trim(),
          dedupKey: `room-revise:${randomUUID()}`,
          senderAddress: `room:${room.id}:${callerBotId}`,
          senderBotId: callerBotId,
          senderName: callerBot?.name ?? 'teammate',
          ...(Array.isArray(files) && files.length > 0 ? { extraPayload: { files } } : {}),
        })
        dup.merged = merge.merged === true
        dup.mergeSkipped = merge.skipped
        if (merge.merged === true && !(existing.kind === 'task' && existing.status === 'idle')) {
          kickTargets.push({ botId: dup.peer.id, workId: existing.workId })
        }
      }
      return { admitted, duplicates, kickTargets }
    })
    for (const target of outcome?.kickTargets ?? []) {
      void rt.kickScheduler?.({ botId: target.botId, workId: target.workId })?.catch?.(() => {})
    }
    return { speakers: outcome?.admitted ?? speakers, duplicates: outcome?.duplicates ?? [] }
  }

  // ---------------------------------------------------------------------------
  // Group-invite visibility for admission dedup (the reverse direction of #2551): an
  // invite wakes its Bot without any work row of its own, so work scans alone would never
  // see that the callee already executes the task in the group. Every state a mention
  // passes through is covered:
  //  - `queued`: the post sits in `rt.roomInbox` / `laterPosts`, not yet consumed by a round
  //    (queued user posts live only there; Bot posts additionally register at admission so
  //    nothing depends on how the relay pipeline carries them).
  //  - `active`: the round armed the member's slot — registered when the invite calls the
  //    member in, retired when the member's turn consuming it ends or the round closes.
  // Entries are process-local like the rounds they mirror; a restart re-derives state from
  // the durable side of the pipeline.
  /** @type {Map<string, Array<{roomId:string, botId:string, posterId?:string, text:string, round?:object, consumedAt?:number}>>} */
  const activeInvites = new Map()
  const registerInvites = (roomId, botIds, { posterId, text, round } = {}) => {
    if (typeof text !== 'string' || text.trim() === '') return
    for (const botId of botIds) {
      if (typeof botId !== 'string' || botId === '') continue
      const entry = { roomId, botId, posterId, text, round }
      const list = activeInvites.get(botId) ?? []
      // The dedup key is the (round, room, text) triple: two mentions of the same words in
      // DIFFERENT rounds are two separate executions (each arms its own turn), so an entry
      // of a newer round must never be folded into an older round's entry — otherwise the
      // older round's end-of-round cleanup would erase the newer execution's visibility.
      if (!list.some(item => item.roomId === roomId && item.text === text && item.round === round && item.consumedAt === undefined)) {
        list.push(entry)
        activeInvites.set(botId, list)
      }
    }
  }
  // Snapshots the member's unconsumed invites in a room: the input one turn is about to
  // take up. Anything arriving after the snapshot belongs to the NEXT turn, so consumption
  // must be limited to exactly this snapshot — a blanket consume-at-turn-end would retire
  // invites the running turn never saw.
  const inviteSnapshot = (roomId, botId) => new Set(
    (activeInvites.get(botId) ?? []).filter(entry => entry.roomId === roomId && entry.consumedAt === undefined),
  )
  const consumeInvites = (entries) => {
    if (entries === undefined || entries.size === 0) return
    const ts = Date.now()
    for (const entry of entries) {
      if (entry.consumedAt === undefined) entry.consumedAt = ts
    }
  }
  const dropRoundInvites = (round) => {
    // Retire ONLY entries that belong to this exact round object. A round ends only after
    // every turn it armed has finished, so both consumed and unconsumed entries of THIS
    // round are dead either way — while entries of any other round (registered for a round
    // that started or posts that arrived during this round's execution) are keyed by their
    // own round object and are never touched here. The single exception: entries handed to
    // a turn that outlives its round (deferred consumption, see `pendingLateTurnInvites`)
    // are STILL being executed by that turn — they are never dropped here, and retire only
    // when the late turn actually ends.
    for (const [botId, list] of activeInvites) {
      const kept = list.filter(entry => entry.round !== round || inviteProtectedFromRoundClose(entry))
      if (kept.length !== list.length) {
        if (kept.length === 0) activeInvites.delete(botId)
        else activeInvites.set(botId, kept)
      }
    }
  }

  // Invites a member turn snapshotted but must NOT retire yet because the member's turn
  // outlived the round's view of it (the 15s work grace expired, the turn was busy, or the
  // relay yielded): the execution of the invited input is still underway, so consuming the
  // entries here would open the exact duplicate window the tracker exists to close. They
  // are keyed strictly by THIS turn's `exchangeId` (never by sessionId, so an older busy
  // turn ending cannot prematurely consume a newly steered/deferred invite!) and retire
  // when that exact exchange ends (`lateRoomReply` / `lateRoomFailure` / `finishLateRoomExchange`).
  // `endedLateRoomExchanges` records exchanges whose terminal notification landed before
  // `await roomTurn(...)` resumed (e.g. grace timer resolving `{ working: true }` right
  // before `turn/end` aborts), so `deferInvitesForLateTurn` consumes them immediately
  // instead of stranding a zombie invite.
  /** @type {Map<string, Set<object>>} exchangeId -> invites pending true turn end */
  const pendingLateTurnInvites = new Map()
  /** @type {Set<string>} bounded set of room exchanges already terminated before deferral */
  const endedLateRoomExchanges = new Set()
  const rememberEndedLateRoomExchange = (exchangeId) => {
    endedLateRoomExchanges.add(exchangeId)
    if (endedLateRoomExchanges.size > 500) endedLateRoomExchanges.delete(endedLateRoomExchanges.values().next().value)
  }
  const deferInvitesForLateTurn = (exchangeId, entries) => {
    if (typeof exchangeId !== 'string' || exchangeId === '' || entries === undefined || entries.size === 0) return
    if (endedLateRoomExchanges.delete(exchangeId)) {
      consumeInvites(entries)
      return
    }
    pendingLateTurnInvites.set(exchangeId, entries)
    if (pendingLateTurnInvites.size > 500) pendingLateTurnInvites.delete(pendingLateTurnInvites.keys().next().value)
  }
  const consumeLateTurnInvites = (exchangeId) => {
    const entries = pendingLateTurnInvites.get(exchangeId)
    if (entries === undefined) return
    pendingLateTurnInvites.delete(exchangeId)
    consumeInvites(entries)
  }
  const finishLateRoomExchange = (exchangeId) => {
    if (typeof exchangeId !== 'string' || exchangeId === '') return
    if (pendingLateTurnInvites.has(exchangeId)) {
      consumeLateTurnInvites(exchangeId)
    } else {
      rememberEndedLateRoomExchange(exchangeId)
    }
  }
  rt.finishLateRoomExchange = finishLateRoomExchange
  // Entries handed to a turn that is still executing must survive their round's close —
  // dropping them there would retire a live execution's visibility while it still runs.
  const inviteProtectedFromRoundClose = (entry) => {
    for (const entries of pendingLateTurnInvites.values()) {
      if (entries.has(entry)) return true
    }
    return false
  }

  // Posts already dequeued from `rt.roomInbox` (and the Session inbox) but not yet admitted
  // as child works / active invites: the window between `group_relay` taking the queue and
  // the round's synchronous `say` + `callIn` pipeline registering anything durable. Without
  // this lane a concurrent private delegation arriving exactly inside that window scans
  // neither the queue (already emptied) nor SQLite (not yet written) and returns — and
  // persists — the false "result returns in the group" receipt for a parallel execution.
  // Entries are keyed by their owning round and cleared per post the moment the round's
  // opening pipeline has durably decided them (child work, registered invite, or durable
  // dedup outcome); the whole lane is swept when its round closes so nothing can leak.
  /** @type {Map<object, Map<string, object[]>>} round -> roomId -> dequeued posts in flight */
  const inflightDequeuedPosts = new Map()
  const noteDequeuedPosts = (roundKey, roomId, posts) => {
    if (roundKey === undefined || roundKey === null || !Array.isArray(posts) || posts.length === 0) return
    let byRoom = inflightDequeuedPosts.get(roundKey)
    if (byRoom === undefined) inflightDequeuedPosts.set(roundKey, byRoom = new Map())
    const list = byRoom.get(roomId) ?? []
    list.push(...posts)
    byRoom.set(roomId, list)
    if (inflightDequeuedPosts.size > 200) inflightDequeuedPosts.delete(inflightDequeuedPosts.keys().next().value)
  }
  const clearDequeuedPost = (roundKey, roomId, post) => {
    const byRoom = inflightDequeuedPosts.get(roundKey)
    const list = byRoom?.get(roomId)
    if (list === undefined) return
    const at = list.indexOf(post)
    if (at !== -1) list.splice(at, 1)
    if (list.length === 0) byRoom.delete(roomId)
    if (byRoom.size === 0) inflightDequeuedPosts.delete(roundKey)
  }
  const sweepDequeuedPosts = (roundKey) => {
    inflightDequeuedPosts.delete(roundKey)
  }
  // Moves a lane entry from one owner key to the next without a visibility gap: the posts
  // stay scannable under SOME key for the whole hand-off (round holder -> resolved round).
  const rekeyDequeuedPosts = (fromKey, toKey) => {
    if (fromKey === toKey) return
    const lane = inflightDequeuedPosts.get(fromKey)
    if (lane === undefined) return
    inflightDequeuedPosts.delete(fromKey)
    if (toKey === undefined || toKey === null) return
    const existing = inflightDequeuedPosts.get(toKey) ?? new Map()
    for (const [roomId, list] of lane) {
      const merged = existing.get(roomId) ?? []
      merged.push(...list.filter(post => !merged.includes(post)))
      existing.set(roomId, merged)
    }
    inflightDequeuedPosts.set(toKey, existing)
  }

  // The invite input a Bot is executing or about to execute in groups, for
  // `scanDuplicateAdmission`: unconsumed registered entries plus the posts still waiting
  // for their round. Admission-deduped speakers are not invited at all, so a post carrying
  // its admission result never counts as inviting them.
  const scanGroupInvites = (botId, { excludeExchangeId } = {}) => {
    if (typeof botId !== 'string' || botId === '') return []
    const out = []
    const push = (roomId, posterId, text) => {
      if (typeof text !== 'string' || text.trim() === '') return
      if (out.some(item => item.roomId === roomId && item.text === text)) return
      out.push({ roomId, posterId, text })
    }
    for (const entry of activeInvites.get(botId) ?? []) {
      if (entry.consumedAt !== undefined) continue
      if (rt.roomOf(entry.roomId) === undefined) continue
      push(entry.roomId, entry.posterId, entry.text)
    }
    const everyone = new Map()
    const membersOf = (room) => {
      if (!everyone.has(room.id)) everyone.set(room.id, room.members.map(rt.botOf).filter(Boolean))
      return everyone.get(room.id)
    }
    const postInvitesBot = (room, post) => {
      if (post.logged !== undefined || isStoppedRelay(post)) return false
      if (post.botId === botId) return false
      if (post.kickoff === true || post.goal !== undefined) return false
      // Genuine non-delegation progress/status notices never carry an assignment, so they
      // are skipped — but an explicit group delegation (`delegate_work` in a group) IS the
      // assignment: `callInGroup` posts it with `progress: true` because the posting Bot is
      // mid-turn, and skipping it here left the queued delegation invisible to admission
      // dedup, so a repeat cold-round delegation escaped the duplicate receipt.
      if ((post.progress === true && post.explicitDelegate !== true) || post.late === true || post.quiet === true) return false
      if (post.failed !== undefined || post.resumed === true || post.stopped === true || post.done === true) return false
      if (post.resumedPause === true) return false
      if ((post.dedupDuplicateIds ?? []).includes(botId)) return false
      const members = membersOf(room)
      let opened
      if (post.botId === undefined) {
        const invite = resolveUserInvite({ members, adminId: room.admin, mode: room.mode, mentions: mentionsIn(String(post.text ?? ''), members) })
        opened = { speakers: addressedMembers(invite, members), kind: 'invite' }
      } else {
        opened = openingCall(room, { ...post, botId: post.botId })
      }
      if (opened.kind !== 'invite' && opened.kind !== 'call') return false
      return opened.speakers.some(peer => peer.id === botId)
    }
    const scanPosts = (roomId, posts) => {
      const room = rt.roomOf(roomId)
      if (room === undefined) return
      for (const post of posts ?? []) {
        // The post being deduped right now is never evidence against itself: admission
        // passes its exchange identity so the scan only sees OTHER executions.
        if (excludeExchangeId !== undefined && post.exchangeId === excludeExchangeId) continue
        const text = String(post.fullText ?? post.text ?? '')
        if (text.trim() === '') continue
        if (postInvitesBot(room, post)) push(roomId, post.botId, text)
      }
    }
    for (const [roomId, posts] of rt.roomInbox ?? []) scanPosts(roomId, posts)
    for (const [roomId, posts] of laterPosts) scanPosts(roomId, posts)
    // Posts mid-flight between queue removal and durable admission (see above) must count
    // exactly as if they still sat in their queue: zero visibility gap.
    for (const byRoom of inflightDequeuedPosts.values()) {
      for (const [roomId, posts] of byRoom) scanPosts(roomId, posts)
    }
    // Posts actually queue in the group Session's own inbox: they only reach `roomInbox`
    // once the Session takes them up, which can be arbitrarily late while the Session is
    // busy. Scan both lanes so the whole queued window is visible to admission dedup.
    for (const room of Object.values(rt.state?.rooms ?? {})) {
      if (!Array.isArray(room.members) || !room.members.includes(botId)) continue
      const sessionId = rt.sessionOfRoom?.(room)
      if (typeof sessionId !== 'string' || sessionId === '') continue
      const agent = rt.ctx?.get?.('agents')?.get?.(sessionId)
      for (const lane of [agent?.inbox?.nextTurn, agent?.inbox?.nextStep]) {
        for (const msg of Array.isArray(lane) ? lane : []) {
          const src = msg?.source
          if (excludeExchangeId !== undefined && src?.exchangeId === excludeExchangeId) continue
          if (src?.kind === SOURCE_KIND && src.role === 'post') {
            if ((src.dedupDuplicateIds ?? []).includes(botId)) continue
            const raw = typeof src.fullText === 'string' && src.fullText.trim() !== ''
              ? src.fullText
              : textOf(msg.content).replace(/^\[Group post from (?:[^\r\n]*\]\r?\n|[^\]\r\n]*\])/, '')
            if (raw.trim() === '') continue
            if (postInvitesBot(room, { ...src, botId: src.senderSessionId, text: raw })) push(room.id, src.senderSessionId, raw)
          } else if (src?.kind === 'user') {
            const text = textOf(msg.content)
            if (text.trim() === '') continue
            if (postInvitesBot(room, { botId: undefined, text })) push(room.id, undefined, text)
          }
        }
      }
    }
    return out
  }
  rt.scanGroupInvites = scanGroupInvites

  const recordParentResult = (parentWorkId, { botId, name, seq, worked = false }) => {
    const handle = writableDb()
    if (handle === null || !parentWorkId) return
    const work = handle.getWork(parentWorkId)
    if (!work || TERMINAL_STATUSES.has(work.status)) return
    handle.updateApiMeta(parentWorkId, (prev) => {
      const done = Array.isArray(prev.done) ? [...prev.done] : []
      const doneIds = Array.isArray(prev.doneIds) ? [...prev.doneIds] : []
      const results = Array.isArray(prev.results) ? [...prev.results] : []
      if (name && !done.includes(name)) done.push(name)
      if (botId && !doneIds.includes(botId)) doneIds.push(botId)
      if (Number.isInteger(seq) && !results.some(item => item.seq === seq)) {
        results.push({ name: name ?? rt.botOf(botId)?.name ?? 'Bot', botId, seq })
      }
      return {
        ...prev,
        done,
        doneIds,
        results,
        worked: prev.worked === true || worked === true,
      }
    })
  }

  const wakeSnapshotOfParent = (parentWorkId) => {
    const handle = existingDb()
    if (handle === null || handle.isClosed?.() || !parentWorkId) return undefined
    const work = handle.getWork(parentWorkId)
    if (!work) return undefined
    const state = work.apiMeta ?? {}
    const names = Array.isArray(state.done) ? state.done : []
    const results = Array.isArray(state.results) ? state.results : []
    if (names.length === 0 && results.length === 0) return undefined
    return { names: [...names], results: [...results], worked: state.worked === true }
  }

  const checkProgressStagnation = (room, workId, { callerId, calleeId, text = '', changes, failure } = {}) => {
    const handle = writableDb()
    if (handle === null || !workId) return { paused: false }
    const work = handle.getWork(workId)
    if (!work || TERMINAL_STATUSES.has(work.status)) return { paused: false }
    const root = handle.getWork(work.rootWorkId ?? work.workId) ?? work
    const workspaceDigest = changes !== undefined
      ? `changes:${digestOf(JSON.stringify(changes))}`
      : 'no-file-changes'
    const outputDigest = digestOf(String(text ?? '').trim().replace(/\s+/g, ' '))
    const errorSignature = failure?.code ?? ''
    const check = handle.recordProgressCheck({
      workId,
      unresolvedKey: `room:${room.id}:${callerId ?? 'user'}->${calleeId ?? work.botId}`,
      workspaceDigest,
      outputDigest,
      errorSignature,
      revision: root.revision,
      pauseOnStagnation: true,
    })
    if (check.paused) {
      const fromBot = callerId ? rt.botOf(callerId) : undefined
      const toBot = calleeId ? rt.botOf(calleeId) : rt.botOf(work.botId)
      say(room, {
        who: 'DS Bot',
        kind: 'notice',
        reason: 'paused',
        cause: 'no_progress',
        from: fromBot?.name ?? toBot?.name ?? 'Bot',
        about: fromBot?.id ?? toBot?.id,
        count: check.count,
        limit: check.threshold,
        names: toBot ? [toBot.name] : [],
      })
      saveSoon()
    }
    return check
  }

  // Members explicitly delegated via `delegate_work` during a group turn, keyed by exchangeId.
  const explicitCallsByExchange = new Map()
  const rememberExplicitCall = (exchangeId, targetId) => {
    if (typeof exchangeId !== 'string' || exchangeId === '' || typeof targetId !== 'string' || targetId === '') return
    let set = explicitCallsByExchange.get(exchangeId)
    if (set === undefined) {
      set = new Set()
      explicitCallsByExchange.set(exchangeId, set)
      if (explicitCallsByExchange.size > 200) explicitCallsByExchange.delete(explicitCallsByExchange.keys().next().value)
    }
    set.add(targetId)
  }
  rt.markExplicitRoomCall = rememberExplicitCall
  // Who this exchange already woke through `delegate_work`: a body @ for one of them is not a
  // dropped request, so the unwoken-@ hint stays quiet about it.
  const explicitCallsOf = exchangeId => (typeof exchangeId === 'string' && exchangeId !== ''
    ? explicitCallsByExchange.get(exchangeId) ?? rt.roomWaiters?.get(exchangeId)?.explicitCalls
    : undefined)

  // #2659: when the last unwoken-@ hint went to a room/Bot, so one room tells one Bot at most
  // once a minute instead of once per post.
  const atHintAt = new Map()
  const AT_HINT_GAP_MS = 60_000

  const missedExchanges = new Set()
  const rememberMissedExchange = (exchangeId) => {
    if (typeof exchangeId !== 'string' || exchangeId === '') return
    missedExchanges.add(exchangeId)
    if (missedExchanges.size > 200) missedExchanges.delete(missedExchanges.values().next().value)
  }

  const activeWorkIdForSession = (sessionId, info) => {
    const explicit = info?.workId ?? info?.work ?? info?.batchKey
    if (typeof explicit === 'string' && explicit !== '') return explicit
    if (info?.role === 'secret') return undefined
    const owner = rt.groupOwners.get(sessionId)
    if (owner === undefined) return undefined
    const waiter = info?.role === 'room' ? rt.roomWaiters.get(info.exchangeId) : undefined
    if (waiter?.slot?.workId !== undefined) return waiter.slot.workId
    // An ordinary user-invited room turn (`askedBy === undefined`) has no `room_call` work;
    // never steal an unrelated steered `room_call` queued for the next turn, but DO preserve
    // an open top-level `rw_caller_*` this member opened via `delegate_work` during this turn.
    if (info?.role === 'room' && info.askedBy === undefined) {
      const works = listActiveRoomWorks(owner.roomId, { botId: owner.botId })
      return works.find(w => isCallerWork(w) && openChildWaitsOf(w.workId).length > 0)?.workId
    }
    const works = listActiveRoomWorks(owner.roomId, { botId: owner.botId })
    return works.find(isCallWork)?.workId ?? works[0]?.workId
  }
  rt.activeRoomBatchKey = activeWorkIdForSession

  // Queued out-of-round child `delegate_work` relays whose `callIn()` has not opened a SQLite
  // child work yet; prevents `lateRoomReply` from settling the parent work prematurely.
  /** @type {Map<string, Set<string>>} parentWorkId -> Set<exchangeId> */
  const pendingQueuedChildRelays = new Map()
  const notePendingChildRelay = (parentWorkId, exchangeId) => {
    if (!parentWorkId || !exchangeId) return
    let set = pendingQueuedChildRelays.get(parentWorkId)
    if (set === undefined) pendingQueuedChildRelays.set(parentWorkId, set = new Set())
    set.add(exchangeId)
  }
  // Works whose END-OF-TURN evaluation already ran and decided to park: only then may a
  // relay resolution release the work, because the final reply is already written and no
  // further delegations can come out of that turn. A caller work is `waiting` from the
  // moment it is created, so its status alone cannot tell a parked finished turn from one
  // still executing. Bounded FIFO: an entry evicted before its relay resolves falls back
  // to the pre-fix behavior, never to a wrong release — every release re-checks live state.
  const turnEndParkedCallers = new Map()
  const noteTurnEndParked = (workId, detail = {}) => {
    if (typeof workId !== 'string' || workId === '') return
    turnEndParkedCallers.delete(workId)
    turnEndParkedCallers.set(workId, detail)
    if (turnEndParkedCallers.size > 500) turnEndParkedCallers.delete(turnEndParkedCallers.keys().next().value)
  }
  const clearPendingChildRelay = (parentWorkId, exchangeId) => {
    if (!parentWorkId) return
    const set = pendingQueuedChildRelays.get(parentWorkId)
    if (set === undefined) return
    if (exchangeId === undefined) {
      pendingQueuedChildRelays.delete(parentWorkId)
      releaseOrphanedCallerWork(parentWorkId)
      return
    }
    set.delete(exchangeId)
    if (set.size === 0) {
      pendingQueuedChildRelays.delete(parentWorkId)
      // A cold-round relay resolving to NOTHING (every target deduplicated: no child work,
      // no wait, no result) must not leave the parent parked on an obligation that never
      // existed — re-evaluate right here, because the end-of-turn evaluation that parked it
      // only re-runs on events that will never come for a childless caller.
      releaseOrphanedCallerWork(parentWorkId)
    }
  }
  // Releases a caller work whose delegating turn has ENDED (it was parked by its
  // end-of-turn evaluation) and which nothing keeps open anymore: no open child calls or
  // waits, no other queued child relays. Without obligations a passive collector must not
  // outlive its turn — it settles cleanly instead of stranding in `waiting` forever.
  // Mid-turn parents are never touched: their own end-of-turn evaluation re-reads the
  // state and decides correctly when the turn actually finishes.
  function releaseOrphanedCallerWork(parentWorkId) {
    if (!turnEndParkedCallers.has(parentWorkId)) return
    const handle = writableDb()
    if (handle === null) return
    const work = handle.getWork(parentWorkId)
    if (work === undefined || (!isCallerWork(work) && !isCallWork(work))) return
    if (work.status !== 'waiting' && !(work.status === 'queued' && roomClarification(parentWorkId, 'answer') !== undefined)) return
    const parked = turnEndParkedCallers.get(parentWorkId) ?? {}
    turnEndParkedCallers.delete(parentWorkId)
    if (openChildWaitsOf(parentWorkId).length > 0 || handle.listWaits({ workId: parentWorkId, status: 'open' }).length > 0) return
    if ((pendingQueuedChildRelays.get(parentWorkId)?.size ?? 0) > 0) return
    const room = rt.roomOf(work.roomId)
    if (room === undefined) return
    const member = rt.botOf(work.botId)
    const answer = resumeRoomClarificationAnswer(parentWorkId)
    if (answer !== undefined) {
      void answer
      return
    }
    if (unreadChildResultsOf(parentWorkId).length > 0) {
      void resumeParentWithUnreadResults(room, member, work).catch(error => rt.warn('ds-bot: resuming a released group parent failed: %s', error))
      return
    }
    void settleRoomCallWork(room, parentWorkId, parked.outcome ?? 'done', {
      member,
      ...(typeof parked.text === 'string' && parked.text !== '' ? { text: parked.text } : {}),
      ...(typeof parked.seq === 'number' ? { seq: parked.seq } : {}),
      ...(parked.worked === true ? { worked: true } : {}),
      ...(parked.error !== undefined ? { error: parked.error } : {}),
    })
      .catch(error => rt.warn('ds-bot: settling an orphaned group caller failed: %s', error))
  }
  // Bounded dedup set of delivered top-level `roomResult` parentWorkIds so replaying a queued
  // result relay after the batch closed cannot wake its caller a second time. Read and mark are
  // split so a closed/aborted round or unscheduled slot never burns the wake token (#2695).
  const deliveredResultWakes = new Set()
  const hasDeliveredResultWake = (resultWorkId) => {
    if (typeof resultWorkId !== 'string' || resultWorkId === '') return false
    return deliveredResultWakes.has(resultWorkId)
  }
  const markResultWakeDelivered = (resultWorkId) => {
    if (typeof resultWorkId !== 'string' || resultWorkId === '') return true
    if (deliveredResultWakes.has(resultWorkId)) return false
    deliveredResultWakes.add(resultWorkId)
    if (deliveredResultWakes.size > 500) deliveredResultWakes.delete(deliveredResultWakes.values().next().value)
    return true
  }

  const hasPendingChildWork = (workId) => {
    if (!workId) return false
    if ((pendingQueuedChildRelays.get(workId)?.size ?? 0) > 0) return true
    return openChildWaitsOf(workId).length > 0
  }

  const unreadChildResultsOf = (workId) => {
    const handle = existingDb()
    if (handle === null || handle.isClosed?.() || !workId) return []
    return handle.listInbox(workId, { unreadOnly: true, includeNotes: false })
      .filter(msg => msg.kind === 'result')
  }

  // Tracks the highest unread child `result` inbox seq for which this process has ALREADY
  // claimed/dispatched a synthesis wake for a nested `room_call` parent work.
  // Guarantees:
  // 1. Same-generation duplicate wakes are suppressed across concurrent await windows (`rt.save`,
  //    `postToRoom`, `turnChanges`, `memberTurn`, `watchAdoptedRoomTurn`, `settleRoomBatches`).
  // 2. When a newer generation (higher inbox seq) arrives while a synthesis slot is still `waiting`,
  //    its wake snapshot and `throughSeq` are MERGED directly into that waiting slot (1 wake, 0 loss).
  // 3. When a synthesis slot is already `speaking`, consumption is strictly bounded by its captured
  //    `slot.throughSeq`, preserving newer (`seq > throughSeq`) unread results + apiMeta for Generation 2.
  const synthesisWakeSeq = new Map()

  const maxUnreadResultSeq = (workId) => unreadChildResultsOf(workId).reduce((m, r) => Math.max(m, r.seq), 0)

  const findWaitingSynthesisSlot = (workId) => {
    if (!workId) return undefined
    for (const round of rt.roomProgress.values()) {
      if (round.closed) continue
      const slot = round.slots.findLast(s => s.workId === workId && s.resumedUpstream === true && s.status === 'waiting')
      if (slot !== undefined) return slot
    }
    return undefined
  }

  const mergeWakeIntoSlot = (slot, wake, throughSeq = 0) => {
    if (slot === undefined) return
    if (wake !== undefined) {
      if (slot.finished === undefined) {
        slot.finished = {
          names: [...(wake.names ?? [])],
          results: [...(wake.results ?? [])],
          worked: wake.worked === true,
        }
      } else {
        const mergedResults = [...new Map(
          [...(slot.finished.results ?? []), ...(wake.results ?? [])].map(r => [`${r.botId ?? ''}:${r.seq ?? ''}:${r.name ?? ''}`, r]),
        ).values()]
        slot.finished = {
          names: [...new Set([...(slot.finished.names ?? []), ...(wake.names ?? [])])],
          results: mergedResults,
          worked: slot.finished.worked === true || wake.worked === true,
        }
      }
      if (slot.finished.names.length > 0) slot.note = finishedNote(slot.finished.names)
    }
    if (Number.isInteger(throughSeq) && throughSeq > (slot.throughSeq ?? 0)) {
      slot.throughSeq = throughSeq
    }
    // Keep any queued close-race carry-over post aligned with the merged wake snapshot and generation.
    if (Array.isArray(slot.pendingResultPosts) && slot.pendingResultPosts.length > 0 && slot.workId !== undefined) {
      for (const pending of slot.pendingResultPosts) {
        if (pending.resumeWorkId === slot.workId || pending.parentWorkId === slot.workId) {
          if (slot.finished !== undefined) pending.wakeSnapshot = slot.finished
          if (Number.isInteger(slot.throughSeq) && slot.throughSeq > 0) pending.throughSeq = slot.throughSeq
        }
      }
    }
  }

  const claimSynthesisWake = (workId, maxSeq, { wake } = {}) => {
    if (!workId || !(maxSeq > 0)) return { action: 'skip' }
    if ((synthesisWakeSeq.get(workId) ?? 0) >= maxSeq) return { action: 'skip' }
    const waitingSlot = findWaitingSynthesisSlot(workId)
    if (waitingSlot !== undefined) {
      mergeWakeIntoSlot(waitingSlot, wake, maxSeq)
      synthesisWakeSeq.set(workId, maxSeq)
      return { action: 'merged' }
    }
    synthesisWakeSeq.set(workId, maxSeq)
    return { action: 'wake' }
  }

  const releaseSynthesisWake = (workId, maxSeq) => {
    if (workId && synthesisWakeSeq.get(workId) === maxSeq) synthesisWakeSeq.delete(workId)
  }

  const consumeParentResults = (workId, maxSeq, consumedFinished) => {
    const handle = writableDb()
    if (handle === null || !workId || !(maxSeq > 0)) return
    if ((synthesisWakeSeq.get(workId) ?? 0) <= maxSeq) synthesisWakeSeq.delete(workId)
    try {
      handle.ackInbox(workId, maxSeq)
      const remainingUnread = unreadChildResultsOf(workId)
      if (remainingUnread.length === 0) {
        handle.updateApiMeta(workId, prev => ({
          ...prev,
          done: [],
          doneIds: [],
          results: [],
          worked: false,
        }))
      } else {
        const remainingDoneUnread = remainingUnread.filter(r => r.payload?.outcome === 'done')
        const consumedSeqs = new Set((consumedFinished?.results ?? []).map(r => r.seq).filter(Number.isInteger))
        const remainingDoneBotIds = new Set(remainingDoneUnread.map(r => r.senderBotId).filter(Boolean))
        handle.updateApiMeta(workId, (prev) => {
          const prevResults = Array.isArray(prev.results) ? prev.results : []
          const keptResults = prevResults.filter(r => !consumedSeqs.has(r.seq) && remainingDoneBotIds.has(r.botId))
          const keptIds = [...new Set([...remainingDoneBotIds, ...keptResults.map(r => r.botId).filter(Boolean)])]
          const keptNames = [...new Set(keptIds.map(id => rt.botOf(id)?.name).filter(Boolean))]
          return {
            ...prev,
            done: keptNames,
            doneIds: keptIds,
            results: keptResults,
            worked: keptResults.length > 0 ? prev.worked === true : false,
          }
        })
      }
    } catch { /* best-effort */ }
  }

  // Wakes a nested `room_call` parent whose fast child(ren) already finished and wrote unread
  // `result` inbox messages while the parent was still running (or across a restart).
  // Strictly idempotent per unread-result generation: always re-reads live SQLite state and
  // enforces `claimSynthesisWake` before mutating status or posting.
  async function resumeParentWithUnreadResults(room, member, work, { round, signal } = {}) {
    const handle = writableDb()
    if (handle === null || !work?.workId) return false
    const latest = handle.getWork(work.workId)
    if (!latest || TERMINAL_STATUSES.has(latest.status) || isHeldRoomStatus(latest.status)) {
      return false
    }
    if (openChildWaitsOf(latest.workId).length > 0 || handle.listWaits({ workId: latest.workId, status: 'open' }).length > 0) {
      return false
    }
    const answer = roomClarification(latest.workId, 'answer')
    if (answer !== undefined) {
      await wakeRoomClarification(latest.workId, 'answer', answer)
      return true
    }
    const unreadResults = unreadChildResultsOf(latest.workId)
    if (unreadResults.length === 0) return false
    const maxSeq = unreadResults.reduce((m, r) => Math.max(m, r.seq), 0)
    const wake = wakeSnapshotOfParent(latest.workId)
    if (wake === undefined || member === undefined || !room.members.includes(member.id)) {
      synthesisWakeSeq.delete(latest.workId)
      if (maxSeq > 0) {
        try { handle.ackInbox(latest.workId, maxSeq) } catch { /* best-effort */ }
      }
      const anyFailed = unreadResults.some(r => r.payload?.outcome === 'failed')
      await settleRoomCallWork(room, latest.workId, anyFailed ? 'failed' : 'stopped', { round, signal, member })
      return true
    }
    const claimed = claimSynthesisWake(latest.workId, maxSeq, { wake })
    if (claimed.action === 'skip') return false
    if (claimed.action === 'merged') {
      if (latest.status === 'queued') handle.claimReady({ workId: latest.workId, owner: 'groups:round' })
      return true
    }
    if (latest.status === 'running') handle.parkWaiting(latest.workId)
    if (latest.status === 'queued') handle.claimReady({ workId: latest.workId, owner: 'groups:round' })
    const activeRound = (round !== undefined && !round.closed && !round.abort?.signal.aborted)
      ? round
      : runningRound(room.id)
    const carrier = rt.botOf(wake.results.at(-1)?.botId ?? unreadResults.at(-1)?.senderBotId) ?? member
    const pendingPost = {
      botId: carrier.id,
      name: carrier.name,
      text: '',
      late: true,
      done: true,
      logged: wake.results.at(-1)?.seq ?? room.seq,
      askedBy: member.id,
      batch: latest.workId,
      route: roomResult(member.id, latest.workId),
      parentWorkId: latest.workId,
      wakeSnapshot: wake,
      throughSeq: maxSeq,
      resumeWorkId: latest.workId,
      resumeBy: latest.meta?.callerBotId,
    }
    if (activeRound !== undefined && !activeRound.closed && !activeRound.abort?.signal.aborted) {
      callIn(activeRound, [member], finishedNote(wake.names), undefined, {
        resumeWorkId: latest.workId,
        resumeBy: latest.meta?.callerBotId,
      })
      giveResults(activeRound, member.id, wake, latest.workId, maxSeq)
      const attached = attachResultWake(activeRound, member.id, {
        workId: latest.workId,
        pendingPost,
      })
      if (attached && !activeRound.closed && !activeRound.abort?.signal.aborted) return true
    }
    await postToRoom(room, carrier, '', {
      late: true,
      done: true,
      askedBy: member.id,
      batch: latest.workId,
      route: roomResult(member.id, latest.workId),
      parentWorkId: latest.workId,
      wakeSnapshot: wake,
      throughSeq: maxSeq,
      resumeWorkId: latest.workId,
      resumeBy: latest.meta?.callerBotId,
    }).catch((err) => {
      if (!err?.delivered) releaseSynthesisWake(latest.workId, maxSeq)
      rt.warn('ds-bot: waking group parent %s with unread child results failed: %s', latest.workId, err)
    })
    return true
  }

  const workingIn = room => room.members.flatMap((id) => {
    const sessionId = room.sessions?.[id]
    const entry = rt.live.get(sessionId)
    const bot = rt.botOf(id)
    if (bot === undefined) return []
    if (entry?.turn !== undefined) return [{ bot, since: entry.since ?? Date.now() }]
    if ((sessionId !== undefined && rt.hasSubagents?.(sessionId)) || rt.hasRoomTasks?.(room.id, id) === true) {
      const workSince = rt.roomWorkView?.()?.[room.id]?.find(item => item.botId === id)?.since
      return [{ bot, since: workSince ?? Date.now() }]
    }
    return []
  })

  const activeInRoom = (room, botId, ignoreTaskId) => {
    if (room === undefined || !room.members.includes(botId)) return false
    const sessionId = room.sessions?.[botId]
    if (sessionId !== undefined) {
      const liveEntry = rt.live.get(sessionId)
      if (liveEntry?.turn !== undefined || liveEntry?.pending !== undefined) return true
      if (rt.hasSubagents?.(sessionId) === true) return true
    }
    if (rt.hasRoomTasks?.(room.id, botId, ignoreTaskId) === true) return true
    if (sessionId !== undefined && (rt.unreadOf?.(sessionId) ?? []).some(args => !missedExchanges.has(args.exchangeId))) return true
    if ([...rt.roomProgress.values()].some(round => round.roomId === room.id
      && round.slots.some(slot => slot.id === botId && (slot.status === 'waiting' || slot.status === 'speaking')))) return true
    return false
  }

  // A user retry starts a fresh turn in the member's group Session. The failed
  // work and its waiter have already settled, so do not reuse their exchange.
  const retryingRoomSessions = new Set()

  const isRoomMemberActive = (roomId, botId) => {
    const room = rt.roomOf(roomId)
    if (room === undefined || !room.members.includes(botId)) return false
    const memberSid = room.sessions?.[botId]
    if (memberSid !== undefined && retryingRoomSessions.has(memberSid)) return true
    if ((activeGroupDeliveries.get(`${room.id}:${botId}`) ?? 0) > 0) return true
    if ((pendingRoomPosts.get(room.id) ?? 0) > 0) return true
    if (finalizing.has(room.id)) return true
    if ((rt.roomInbox?.get(room.id)?.length ?? 0) > 0 || (laterPosts.get(room.id)?.length ?? 0) > 0) return true
    for (const byRoom of inflightDequeuedPosts.values()) {
      if ((byRoom.get(room.id)?.length ?? 0) > 0) return true
    }
    const roomSid = rt.sessionOfRoom?.(room)
    if (typeof roomSid === 'string' && roomSid !== '') {
      if (rt.live.get(roomSid)?.turn !== undefined) return true
      const roomAgent = ctx.get?.('agents')?.get?.(roomSid)
      if ((roomAgent?.status !== undefined && roomAgent.status !== 'idle')
        || (roomAgent?.inbox?.nextTurn?.length ?? 0) > 0
        || (roomAgent?.inbox?.nextStep?.length ?? 0) > 0) {
        return true
      }
    }
    if ([...rt.roomProgress.values()].some(round => round.roomId === room.id && round.starting === true)) return true
    if (activeInRoom(room, botId)) return true
    for (const waiter of rt.roomWaiters.values()) {
      if (waiter.roomId === room.id && waiter.botId === botId) return true
    }
    const handle = existingDb()
    if (handle === null) {
      if (rt.hasExistingCoordDb?.() === true || rt.coordDbError?.() != null) {
        // Fail closed when a coordination DB exists on disk (or failed to open) so we
        // never rotate a member whose active group work could not be verified.
        rt.warn('ds-bot: coordination database unavailable while checking active group work for %s in %s', botId, room.id)
        return true
      }
    } else {
      try {
        const works = handle.listWorks({ botId, kind: 'room_work', roomId: room.id, activeOnly: true, limit: null })
        if (works.some(work => isDelegationWork(work) && !isHeldRoomStatus(work.status))) {
          return true
        }
      } catch (error) {
        // Fail closed on unexpected coordination DB errors so we never rotate a member
        // whose active group work status could not be verified.
        rt.warn('ds-bot: could not check active group work for %s in %s: %s', botId, room.id, error)
        return true
      }
    }
    return false
  }
  rt.isRoomMemberActive = isRoomMemberActive

  async function retryRoomMember(room, member, sessionId) {
    const canRetry = () => rt.roomOf(room.id) === room && !rt.deletingRooms?.has(room.id)
      && room.members.includes(member.id) && room.sessions?.[member.id] === sessionId
      && !activeInRoom(room, member.id) && rt.isSwitchingPart?.(sessionId) !== true
      && rt.isGroupNewPartActive?.(room.id, member.id) !== true
    if (retryingRoomSessions.has(sessionId) || !canRetry()) return
    retryingRoomSessions.add(sessionId)
    try {
      rt.clearRunawayGuard?.(sessionId)
      rt.clearAutoSwitchChain?.(sessionId)
      rt.clearToolHistoryRecovery?.(sessionId)
      await rt.deliver({
        toId: member.id, sessionId, roomId: room.id, role: 'room', userOriginated: true,
        note: 'the user retried your failed turn',
        text: 'Continue from the group conversation.',
        shouldEnqueue: canRetry,
      })
    } finally {
      retryingRoomSessions.delete(sessionId)
    }
  }
  rt.retryRoomMember = retryRoomMember

  const unreadCount = (room, botId) => unseenLines(room, botId).length
  const minutesSince = at => Math.max(1, Math.round((Date.now() - at) / 60000))
  const nextRoomSeq = room => (typeof room?.seq === 'number' ? room.seq + 1 : 1)

  // Settles a child `room_work` in SQLite and wakes its caller ONCE when all required waits drop to 0.
  // Enforces two root invariants synchronously before any `await`:
  // 1. Held works (`paused` / `needs_verification` / `stopping`) are NEVER overwritten unless `allowPaused: true` (explicit member exit).
  // 2. A `room_call` work with open child waits or unread child `result` inbox rows is NEVER settled `done`.
  async function settleRoomCallWork(room, workId, outcome, {
    round,
    signal,
    member,
    text = '',
    seq,
    worked = false,
    error,
    firstPost,
    allowPaused = false,
  } = {}) {
    const handle = writableDb()
    if (handle === null || !workId) return { wokenCount: 0, usedFirstPost: false }
    const work = handle.getWork(workId)
    if (!work || TERMINAL_STATUSES.has(work.status)) return { wokenCount: 0, usedFirstPost: false }
    if (!allowPaused && isHeldRoomStatus(work.status)) return { wokenCount: 0, usedFirstPost: false }
    if (outcome === 'done') {
      if (openChildWaitsOf(workId).length > 0 || handle.listWaits({ workId, status: 'open' }).length > 0) {
        handle.parkWaiting(workId)
        return { wokenCount: 0, usedFirstPost: false }
      }
      const unreadResults = unreadChildResultsOf(workId)
      if (unreadResults.length > 0) {
        await resumeParentWithUnreadResults(room, member ?? rt.botOf(work.botId), work, { round, signal, unreadResults })
        return { wokenCount: 0, usedFirstPost: false }
      }
    }
    const parentWorkId = work.parentWorkId ?? work.meta?.parentWorkId
    const callerBotId = work.meta?.callerBotId
    if (outcome === 'done' && parentWorkId) {
      // Optimistic, like the book itself: the result is recorded here (same order as dev8),
      // and a write that never lands rolls it back below. Nothing here awaits, so settling a
      // child stays synchronous and the parent never misses an unread result.
      // Known limit: a wake that already carried this entry cannot be recalled; the rollback
      // only promises the stored state holds no seq the book refused.
      recordParentResult(parentWorkId, {
        botId: member?.id ?? work.botId,
        name: member?.name ?? rt.botOf(work.botId)?.name,
        seq,
        worked,
      })
      const target = seq
      const store = handle
      // The write to watch is the one THIS result's line queued, named when it was appended.
      // `written(book)` is the tail, which by now may be an unrelated line: hanging the undo
      // there would roll back a target nobody recorded and never undo the one that was lost.
      // No write handle (no line of its own, or a partial facade) means nothing to undo.
      const watched = Number.isInteger(target) ? lineWrites.get(lineWriteKey(room, target)) : undefined
      void watched?.catch((error) => {
        rt.warn('ds-bot: rolling back a result whose line was not saved in %s: %s', room.name, error?.message ?? error)
        try {
          // Withdrawing a phantom entry is correcting a false record, not changing a state:
          // a terminal work is trustworthy only while it holds no result the book never kept.
          const kept = store.getWork(parentWorkId)
          if (!kept) return
          store.updateApiMeta(parentWorkId, (prev) => {
            const results = Array.isArray(prev?.results) ? prev.results : []
            return { ...prev, results: results.filter(item => item.seq !== target) }
          })
        } catch (rollbackError) {
          rt.warn('ds-bot: rolling back %s failed: %s', parentWorkId, rollbackError?.message ?? rollbackError)
        }
      })
    }
    const res = handle.settleWork({
      workId,
      outcome,
      force: true,
      summary: text || undefined,
      resultRef: Number.isInteger(seq) ? `G${seq}` : undefined,
      ...(error !== undefined ? { error } : {}),
    })
    if (res.alreadyTerminal) return { wokenCount: 0, usedFirstPost: false }
    if (outcome === 'stopped') rt.cancelStoppedGroupSecretRequests?.(room.id, work.botId)
    if (!disposed && rt.roomOf(room.id) === room && !signal?.aborted && !round?.abort?.signal.aborted) {
      for (const asker of res.wokenAskers ?? []) await wakeRoomClarification(asker, 'answer')
    }
    if (!disposed && rt.roomOf(room.id) === room) {
      void rt.goalSettled?.(room).catch(err => rt.warn('ds-bot: goal settle in %s failed: %s', room.name, err))
    }

    const stopped = disposed || rt.roomOf(room.id) !== room || signal?.aborted === true || round?.abort?.signal.aborted === true
    const parentWoken = res.wokenParents?.includes(parentWorkId) === true
    const parentSatisfiedWhileRunning = !parentWoken && res.satisfiedParents?.includes(parentWorkId) === true
    if (stopped && parentWorkId && !disposed) {
      const pWork = handle.getWork(parentWorkId)
      if (pWork && isCallerWork(pWork) && !TERMINAL_STATUSES.has(pWork.status) && openChildWaitsOf(parentWorkId).length === 0) {
        const lastSeq = handle.listInbox(parentWorkId, { unreadOnly: true }).at(-1)?.seq
        handle.settleWork({ workId: parentWorkId, outcome: 'stopped', force: true, ...(lastSeq !== undefined ? { ackThroughSeq: lastSeq } : {}), summary: 'Group round stopped' })
      }
      return { wokenCount: 0, usedFirstPost: false }
    }
    if (stopped || !parentWorkId) {
      return { wokenCount: 0, usedFirstPost: false }
    }

    const parentWork = handle.getWork(parentWorkId)
    if (!parentWork || TERMINAL_STATUSES.has(parentWork.status)) return { wokenCount: 0, usedFirstPost: false }
    const caller = rt.botOf(parentWork.botId ?? callerBotId)
    // A synthesis wake acknowledges the result prefix, which can include the unread answer.
    const answer = roomClarification(parentWorkId, 'answer')
    if (answer !== undefined && caller !== undefined && room.members.includes(caller.id)) {
      const ready = parentWork.status !== 'running' && !isHeldRoomStatus(parentWork.status)
        && !hasPendingChildWork(parentWorkId)
        && !handle.listWaits({ workId: parentWorkId, status: 'open' }).some(wait => wait.required)
      if (ready) await wakeRoomClarification(parentWorkId, 'answer', answer)
      return { wokenCount: ready ? 1 : 0, usedFirstPost: false }
    }
    if (!parentWoken && !parentSatisfiedWhileRunning) return { wokenCount: 0, usedFirstPost: false }
    const wake = wakeSnapshotOfParent(parentWorkId)
    const inRound = round !== undefined && !round.closed && !round.abort?.signal.aborted
    const isNestedUpstream = isCallWork(parentWork)

    // Fast child finished while its nested parent is STILL running Turn 1:
    // - Inside an active round, queue the resumed Turn 2 slot right away (held by `startable` until Turn 1 finishes).
    // - Outside a round (or if no peer succeeded), leave the unread `result` inbox row for the parent's
    //   end-of-turn handler (`watchAdoptedRoomTurn` / `memberTurn`) so we never unwind a running turn mid-flight.
    if (parentSatisfiedWhileRunning) {
      if (parentWork.status === 'running' && inRound && wake !== undefined && caller !== undefined && room.members.includes(caller.id)) {
        const wakeSeq = isNestedUpstream ? maxUnreadResultSeq(parentWorkId) : 0
        if (isNestedUpstream && wakeSeq > 0) {
          const claimed = claimSynthesisWake(parentWorkId, wakeSeq, { wake })
          if (claimed.action === 'skip') return { wokenCount: 0, usedFirstPost: false }
          if (claimed.action === 'merged') {
            expandScopedReports(room.id, member?.id ?? work.botId, [caller])
            return { wokenCount: 0, usedFirstPost: false }
          }
        }
        expandScopedReports(room.id, member?.id ?? work.botId, [caller])
        callIn(round, [caller], finishedNote(wake.names), undefined, isNestedUpstream
          ? { resumeWorkId: parentWorkId, resumeBy: parentWork.meta?.callerBotId }
          : { resultOnly: true })
        giveResults(round, caller.id, wake, isNestedUpstream ? parentWorkId : undefined, wakeSeq)
        attachResultWake(round, caller.id, {
          resultWorkId: !isNestedUpstream ? parentWorkId : undefined,
          workId: isNestedUpstream ? parentWorkId : undefined,
          pendingPost: {
            botId: (member ?? rt.botOf(work.botId))?.id,
            name: (member ?? rt.botOf(work.botId))?.name,
            text: '',
            late: true,
            done: true,
            logged: Number.isInteger(seq) ? seq : room.seq,
            askedBy: caller.id,
            batch: parentWorkId,
            route: roomResult(caller.id, parentWorkId),
            parentWorkId,
            wakeSnapshot: wake,
            ...(isNestedUpstream && wakeSeq > 0 ? { throughSeq: wakeSeq } : {}),
            ...(isNestedUpstream ? { resumeWorkId: parentWorkId, resumeBy: parentWork.meta?.callerBotId } : { resultOnly: true }),
          },
        })
        return { wokenCount: 1, usedFirstPost: false }
      }
      return { wokenCount: 0, usedFirstPost: false }
    }

    // No peer succeeded (all failed/stopped/passed): unwind nested upstream calls without waking caller for empty results.
    if (wake === undefined || caller === undefined || !room.members.includes(caller.id)) {
      if (isCallWork(parentWork)) {
        return settleRoomCallWork(room, parentWorkId, outcome === 'failed' ? 'failed' : 'stopped', { round, signal, member: caller })
      }
      handle.stopWork(parentWorkId, { reason: 'All child room calls ended without results' })
      return { wokenCount: 0, usedFirstPost: false }
    }

    const wakeSeq = isNestedUpstream ? maxUnreadResultSeq(parentWorkId) : 0
    if (!isNestedUpstream) {
      // Top-level fan-out parent has collected all results; settle it and ack its inbox so
      // `unreadOf` / `activeInRoom` never see stale unread results on the terminal work.
      const lastSeq = handle.listInbox(parentWorkId, { unreadOnly: true }).at(-1)?.seq
      handle.settleWork({
        workId: parentWorkId,
        outcome: 'done',
        force: true,
        ...(lastSeq !== undefined ? { ackThroughSeq: lastSeq } : {}),
        summary: `Collected ${wake.names.join(', ')}`,
      })
    } else {
      // Consume the SQLite `ready` token for the nested `room_work` since the group round
      // drives its synthesis turn directly (prevents `dsh-adapter.js` double-dispatch).
      handle.claimReady({ workId: parentWorkId, owner: 'groups:round' })
      if (wakeSeq > 0) {
        const claimed = claimSynthesisWake(parentWorkId, wakeSeq, { wake })
        if (claimed.action === 'skip') return { wokenCount: 0, usedFirstPost: false }
        if (claimed.action === 'merged') {
          if (inRound) expandScopedReports(room.id, member?.id ?? work.botId, [caller])
          return { wokenCount: 0, usedFirstPost: false }
        }
      }
    }

    if (inRound) {
      expandScopedReports(room.id, member?.id ?? work.botId, [caller])
      callIn(round, [caller], finishedNote(wake.names), undefined, isNestedUpstream
        ? { resumeWorkId: parentWorkId, resumeBy: parentWork.meta?.callerBotId }
        : { resultOnly: true })
      giveResults(round, caller.id, wake, isNestedUpstream ? parentWorkId : undefined, wakeSeq)
      attachResultWake(round, caller.id, {
        resultWorkId: !isNestedUpstream ? parentWorkId : undefined,
        workId: isNestedUpstream ? parentWorkId : undefined,
        pendingPost: {
          botId: (member ?? rt.botOf(work.botId))?.id,
          name: (member ?? rt.botOf(work.botId))?.name,
          text: '',
          late: true,
          done: true,
          logged: Number.isInteger(seq) ? seq : room.seq,
          askedBy: caller.id,
          batch: parentWorkId,
          route: roomResult(caller.id, parentWorkId),
          parentWorkId,
          wakeSnapshot: wake,
          ...(isNestedUpstream && wakeSeq > 0 ? { throughSeq: wakeSeq } : {}),
          ...(isNestedUpstream ? { resumeWorkId: parentWorkId, resumeBy: parentWork.meta?.callerBotId } : { resultOnly: true }),
        },
      })
      return { wokenCount: 1, usedFirstPost: false }
    }

    const custom = typeof firstPost === 'function' ? firstPost(parentWork) : undefined
    const carrier = custom !== undefined
      ? (member ?? rt.botOf(work.botId))
      : (rt.botOf(work.botId) ?? member)
    if (carrier === undefined) {
      if (isNestedUpstream && wakeSeq > 0) releaseSynthesisWake(parentWorkId, wakeSeq)
      return { wokenCount: 0, usedFirstPost: false }
    }
    const body = custom?.text ?? ''
    const extra = {
      ...(custom?.extra ?? { late: true, done: true }),
      askedBy: caller.id,
      batch: parentWorkId,
      route: roomResult(caller.id, parentWorkId),
      parentWorkId,
      wakeSnapshot: wake,
      ...(isNestedUpstream && wakeSeq > 0 ? { throughSeq: wakeSeq } : {}),
      ...(isNestedUpstream ? { resumeWorkId: parentWorkId, resumeBy: parentWork.meta?.callerBotId } : { resultOnly: true }),
    }
    await postToRoom(room, carrier, body, extra)
      .catch((err) => {
        if (isNestedUpstream && wakeSeq > 0 && !err?.delivered) releaseSynthesisWake(parentWorkId, wakeSeq)
        rt.warn('ds-bot: waking group caller in %s failed: %s', room.name, err)
      })
    return { wokenCount: 1, usedFirstPost: custom !== undefined }
  }

  async function exitMemberRoomCalls(room, botId, { round, signal, member = rt.botOf(botId), outcome = 'stopped', firstPost } = {}) {
    const works = listActiveRoomWorks(room.id, { botId }).filter(isCallWork)
    let wokenCount = 0
    let usedFirstPost = false
    for (let i = 0; i < works.length; i += 1) {
      const res = await settleRoomCallWork(room, works[i].workId, outcome, {
        round,
        signal,
        member,
        firstPost: i === 0 ? firstPost : undefined,
        allowPaused: true,
      })
      wokenCount += res.wokenCount
      usedFirstPost ||= res.usedFirstPost
    }
    return { wokenCount, usedFirstPost }
  }

  const roomReports = createRoomReports(rt, {
    hasActiveRoomCalls,
    exitMemberRoomCalls: (room, botId) => exitMemberRoomCalls(room, botId),
    activeInRoom,
    runningRound: roomId => runningRound(roomId),
    isFinalizing: roomId => finalizing.has(roomId),
    isDisposed: () => disposed,
    laterPostsOf: roomId => laterPosts.get(roomId) ?? [],
    bookOf,
    ensureRoomLog,
    rowOf,
    saveSoon,
    nextRoomSeq,
  })
  const {
    rememberStoppedRelay,
    isStoppedRelay,
    isBotPendingPost,
    noteRoomRelayQueued,
    roomRelayTaken,
    enterLate,
    leaveLate,
    dropRoomReport,
    noteRoomUserOrigin,
    applyIncomingOrigin,
    snapshotOriginState,
    restoreOriginState,
    registerQueuedReport,
    trackRoundReport,
    trackScopedReport,
    settleQueuedReportInRound,
    expandScopedReports,
    recordRoundOnReports,
    settleRoomReports,
    stopRoomReports,
  } = roomReports

  // Dedicated group-owned adoption monitors for `queued` / `running` room_work deliveries
  // recovered across restarts. Never registers into `dsh-adapter`'s generic `activeClaims`
  // so group completion/yield ALWAYS flows through `settleRoomCallWork` / `needs_verification`.
  const adoptedRoomMonitors = new Map()
  const matchesKey = (source, key) => Boolean(
    source && typeof source === 'object' && key
    && (source.idempotencyKey === key || source.rpcId === key || source.exchangeId === key),
  )

  function findParkedRoomDelivery(agent, key) {
    const nextStep = agent.inbox?.nextStep?.find(message => matchesKey(message.source, key))
    if (nextStep !== undefined) return { parked: nextStep, target: 'next-step' }
    const nextTurn = agent.inbox?.nextTurn?.find(message => matchesKey(message.source, key))
    if (nextTurn !== undefined) return { parked: nextTurn, target: 'next-turn' }
    return undefined
  }

  async function wakeParkedRoomDelivery(agent, key, { parked, target }) {
    const msg = createUserMessage({ content: parked.content, source: parked.source })
    const caps = rt.dshCapabilities?.(agent)
    if (caps?.idempotency && typeof agent.send === 'function') {
      agent.send(msg, target, true, { idempotencyKey: key })
    } else {
      agent.inbox?.remove?.(parked.id)
      if (target === 'next-step' && typeof agent.steer === 'function') agent.steer(msg)
      else agent.followup(msg)
    }
    await ctx.sessions?.flush?.(agent.session)
  }

  // Reasoning markup some OpenAI-compatible gateways inline into the text stream never
  // reaches the room: recovery paths publish this text verbatim, so strip it at extraction.
  const assistantTextOf = (content) => {
    if (typeof content === 'string') return stripReasoning(content)
    if (!Array.isArray(content)) return ''
    return stripReasoning(content.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join(''))
  }

  function pendingRoomClarification(handle, workId) {
    return {
      asking: handle.listWaits({ workId, kind: 'ask', status: 'open', limit: 1 }).length > 0,
      answer: roomClarification(workId, 'answer'),
    }
  }

  function currentRoomDelivery(handle, work) {
    const latest = handle.getWork(work.workId)
    return !disposed && latest && !TERMINAL_STATUSES.has(latest.status) && !isHeldRoomStatus(latest.status)
      && latest.activeDeliveryKey === work.activeDeliveryKey
      && (work.activeDeliveryKey || latest.activeTurn === work.activeTurn)
  }

  async function applyRoomDeliveryStatus(room, member, work, sessionId, deliveryStatus, wokenThisPass) {
    const handle = writableDb()
    if (handle === null) return true
    if (!currentRoomDelivery(handle, work)) return true
    const status = deliveryStatus?.status
    // Adopt queued or running work first. Only a non-live turn can be replaced by its saved answer.
    if (status === 'queued' || status === 'running') return false
    const canResume = status === undefined || status === 'not_found' || status === 'completed'
      || status === 'yielded' || (status === 'aborted' && deliveryStatus.consumed === true)
    if (canResume) {
      const { asking, answer } = pendingRoomClarification(handle, work.workId)
      const consumedAnswer = answer !== undefined && deliveryStatus?.consumed === true
        && work.activeDeliveryKey === roomClarificationKey(work.workId, answer.seq)
      if (consumedAnswer) handle.ackInboxSeq(work.workId, answer.seq)
      if (asking || (answer !== undefined && !consumedAnswer)) {
        const progress = stripOwnName(member.name, stripReasoning(String(deliveryStatus?.assistantText ?? '').trim()))
        if (progress && !isPass(progress)) say(room, { who: member.name, botId: member.id, text: progress, route: roomVisible() })
        if (asking) handle.parkWaiting(work.workId)
        else {
          wokenThisPass?.add(work.workId)
          await resumeRoomClarificationAnswer(work.workId)
        }
        return true
      }
    }
    const hasOpenWaits = handle.listWaits({ workId: work.workId, status: 'open' }).length > 0
    if (deliveryStatus?.status === 'yielded' || deliveryStatus?.yielded === true
      || (deliveryStatus?.status === 'completed' && hasOpenWaits)) {
      // Never settle a yielded turn (or one with open waits) as `done`: it paused for approval, ask_back, or sub-work.
      handle.pauseWork(work.workId, {
        status: 'needs_verification',
        reason: 'yielded_before_restart',
        detail: {
          sessionId,
          turn: deliveryStatus.turn ?? null,
          hasOpenWaits,
          assistantText: String(deliveryStatus.assistantText ?? '').slice(0, 300),
        },
      })
      return true
    }
    const unreadResults = hasOpenWaits ? [] : unreadChildResultsOf(work.workId)
    if (deliveryStatus?.status === 'completed' && unreadResults.length > 0) {
      const recoveredText = stripOwnName(member.name, stripReasoning(String(deliveryStatus.assistantText ?? '').trim()))
      if (recoveredText && !isPass(recoveredText)) {
        say(room, { who: member.name, botId: member.id, text: recoveredText, route: roomVisible() })
      }
      wokenThisPass?.add(work.workId)
      await resumeParentWithUnreadResults(room, member, work, { unreadResults })
      return true
    }
    if (deliveryStatus?.status === 'completed') {
      const recoveredText = stripOwnName(member.name, stripReasoning(String(deliveryStatus.assistantText ?? '').trim()))
      const record = recoveredText && !isPass(recoveredText)
        ? say(room, { who: member.name, botId: member.id, text: recoveredText })
        : undefined
      const res = await settleRoomCallWork(room, work.workId, 'done', {
        member,
        text: recoveredText,
        seq: record?.seq,
        worked: (deliveryStatus.toolCalls ?? 0) > 0,
      })
      if (res.wokenCount > 0 && work.parentWorkId) wokenThisPass?.add(work.parentWorkId)
      return true
    }
    if (deliveryStatus?.status === 'claimed'
      || (deliveryStatus?.status === 'aborted' && deliveryStatus.consumed !== true && deliveryStatus.turn !== undefined)) {
      // Crash occurred after `inbox.claim()` inside `turn/start` before `user/message` committed:
      // fail closed to `needs_verification` instead of silently marking the delegation `stopped`.
      handle.pauseWork(work.workId, {
        status: 'needs_verification',
        reason: 'claimed_before_restart',
        detail: {
          sessionId,
          deliveryStatus: deliveryStatus.status,
          turn: deliveryStatus.turn ?? null,
        },
      })
      return true
    }
    if (deliveryStatus?.status === 'aborted' && deliveryStatus.consumed === true) {
      handle.pauseWork(work.workId, {
        status: 'needs_verification',
        reason: Array.isArray(deliveryStatus.interruptedTools) && deliveryStatus.interruptedTools.length > 0
          ? 'interrupted_tools'
          : 'interrupted_turn',
        detail: {
          sessionId,
          interruptedTools: deliveryStatus.interruptedTools ?? [],
          turn: deliveryStatus.turn ?? null,
        },
      })
      return true
    }
    if (deliveryStatus?.status === 'failed') {
      await settleRoomCallWork(room, work.workId, 'failed', {
        member,
        error: { code: 'room/delivery-failed', message: deliveryStatus.error ?? 'Group member turn failed before restart' },
      })
      return true
    }
    return false
  }

  function watchAdoptedRoomTurn(room, member, work, sessionId, deliveryKey, initialTurn) {
    if (adoptedRoomMonitors.has(work.workId)) return
    let matchedTurn = Number.isInteger(initialTurn) ? initialTurn : undefined
    let openTurn
    let lastText = ''
    let worked = false
    let settled = false
    let handledByLiveTurn = false

    const cleanup = () => {
      const off = adoptedRoomMonitors.get(work.workId)
      if (off) {
        adoptedRoomMonitors.delete(work.workId)
        try { off() } catch { /* ignore */ }
      }
    }

    const off = ctx.on('session/event', (session, event) => {
      if (settled || disposed || session?.id !== sessionId) return
      if (event.type === 'turn/start') {
        openTurn = event.data?.turn
        if (matchedTurn !== undefined && openTurn === matchedTurn) {
          lastText = ''
          worked = false
        }
        return
      }
      if (event.type === 'user/message') {
        const source = event.data?.source
        if ((matchedTurn === undefined || matchedTurn === openTurn) && matchesKey(source, deliveryKey)) {
          matchedTurn = openTurn
          lastText = ''
          worked = false
          handledByLiveTurn = source.kind === SOURCE_KIND && source.role === 'answer'
            && source.coordWorkId === work.workId && Number.isInteger(source.coordExactSeq)
          if (Number.isInteger(matchedTurn)) {
            try { writableDb()?.recordActiveTurn?.(work.workId, matchedTurn) } catch { /* best-effort */ }
          }
        }
        return
      }
      if (matchedTurn === undefined || openTurn !== matchedTurn) return
      if (event.type === 'tool/call' || event.type === 'tool/ptc-dispatch-start') {
        if (isWorkTool(String(event.data?.name ?? ''))) worked = true
        return
      }
      if (event.type === 'assistant/message') {
        const text = assistantTextOf(event.data?.message?.content).trim()
        if (text !== '') lastText = text
        return
      }
      if (event.type === 'turn/end' && event.data?.turn === matchedTurn) {
        settled = true
        cleanup()
        const reason = event.data?.reason
        // A clarification consumed after adoption has a live turn; let lateRoomReply own completion.
        if (handledByLiveTurn && (reason?.kind === 'completed' || reason?.kind === 'yielded')) return
        const handle = writableDb()
        if (handle === null) return
        const latest = handle.getWork(work.workId)
        if (!latest || TERMINAL_STATUSES.has(latest.status) || isHeldRoomStatus(latest.status)) return
        if (reason?.kind === 'yielded' || rt.wasFallbackYielded?.(sessionId, matchedTurn)) {
          if (reason?.reason === 'waiting_ask_back' || rt.live.get(sessionId)?.lastAskedBackWork === work.workId) return
          handle.pauseWork(work.workId, {
            status: 'needs_verification',
            reason: 'yielded_after_restart',
            detail: { sessionId, turn: matchedTurn },
          })
          return
        }
        if (reason?.kind === 'error' || reason?.kind === 'blocked') {
          void settleRoomCallWork(room, work.workId, 'failed', {
            member,
            error: {
              code: reason.error?.code ?? 'room/delivery-failed',
              message: reason.error?.message ?? 'Adopted group member turn failed',
            },
          }).catch(err => rt.warn?.('ds-bot: settling failed adopted room work %s failed: %s', work.workId, err))
          return
        }
        if (reason?.kind === 'aborted' || reason?.kind === 'interrupted') {
          handle.pauseWork(work.workId, {
            status: 'needs_verification',
            reason: 'interrupted_turn',
            detail: { sessionId, turn: matchedTurn, cancelCause: reason.reason?.kind ?? null },
          })
          return
        }
        const recoveredText = stripOwnName(member.name, lastText)
        const hasPendingChild = hasPendingChildWork(work.workId)
          || handle.listWaits({ workId: work.workId, status: 'open' }).length > 0
        if (hasPendingChild) {
          // Adopted member delegated nested child work or opened a wait during this turn:
          // record any visible progress text, park the work in `waiting`, and NEVER settle `done` early.
          if (recoveredText && !isPass(recoveredText)) {
            say(room, { who: member.name, botId: member.id, text: recoveredText, route: roomVisible() })
          }
          handle.parkWaiting?.(work.workId)
          return
        }
        const unreadResults = unreadChildResultsOf(work.workId)
        if (unreadResults.length > 0) {
          // Fast child(ren) already settled while this adopted turn was still running:
          // record visible progress and wake this parent for its synthesis turn instead of settling `done`!
          if (recoveredText && !isPass(recoveredText)) {
            say(room, { who: member.name, botId: member.id, text: recoveredText, route: roomVisible() })
          }
          void resumeParentWithUnreadResults(room, member, work, { unreadResults })
            .catch(err => rt.warn?.('ds-bot: resuming adopted room work %s with fast child results failed: %s', work.workId, err))
          return
        }
        const record = recoveredText && !isPass(recoveredText)
          ? say(room, { who: member.name, botId: member.id, text: recoveredText })
          : undefined
        void settleRoomCallWork(room, work.workId, 'done', {
          member,
          text: recoveredText,
          seq: record?.seq,
          worked,
        }).catch(err => rt.warn?.('ds-bot: settling adopted room work %s failed: %s', work.workId, err))
      }
    })
    adoptedRoomMonitors.set(work.workId, off)
  }

  async function adoptGroupRoomDelivery(room, member, work, sessionId, query, deliveryStatus) {
    const handle = writableDb()
    if (handle === null || !currentRoomDelivery(handle, work)) return
    let agent
    try {
      await rt.ensureCapabilities?.(sessionId)
      if (!currentRoomDelivery(handle, work)) return
      agent = await rt.resolveAgent(sessionId)
    } catch (error) {
      if (!currentRoomDelivery(handle, work)) return
      rt.warn?.('ds-bot: adopting group room work %s on %s failed: %s', work.workId, sessionId, error?.message ?? error)
      handle.pauseWork(work.workId, {
        status: 'needs_verification',
        reason: 'delivery_adoption_failed',
        detail: { sessionId, error: String(error?.message ?? error).slice(0, 300) },
      })
      return
    }
    if (!currentRoomDelivery(handle, work)) return

    if (deliveryStatus?.status === 'queued') {
      const key = work.activeDeliveryKey
      const queued = findParkedRoomDelivery(agent, key)
      if (queued !== undefined) {
        // Attach the group-owned observer BEFORE waking the parked message so its `turn/end`
        // settles strictly through `settleRoomCallWork` (never generic `dsh-adapter` `activeClaims`).
        watchAdoptedRoomTurn(room, member, work, sessionId, key, undefined)
        await wakeParkedRoomDelivery(agent, key, queued)
        return
      }
      // Message left inbox between cold D2 check and hydration: re-query D2 and apply group rules.
      let rechecked
      try {
        rechecked = await rt.queryDeliveryStatus(sessionId, query)
      } catch (error) {
        if (!currentRoomDelivery(handle, work)) return
        handle.pauseWork(work.workId, {
          status: 'needs_verification',
          reason: 'delivery_status_unreadable',
          detail: { sessionId, error: String(error?.message ?? error).slice(0, 300) },
        })
        return
      }
      if (await applyRoomDeliveryStatus(room, member, work, sessionId, rechecked) || !currentRoomDelivery(handle, work)) return
      if (rechecked?.status === 'running' && agent.status === 'running') {
        rt.seedAdoptedLiveTurnEvidence?.(sessionId, key, rechecked)
        watchAdoptedRoomTurn(room, member, work, sessionId, key, rechecked.turn)
        return
      }
      handle.pauseWork(work.workId, {
        status: 'needs_verification',
        reason: 'delivery_state_ambiguous',
        detail: { sessionId, status: rechecked?.status ?? null },
      })
      return
    }

    if (deliveryStatus?.status === 'running') {
      if (agent.status === 'running') {
        rt.seedAdoptedLiveTurnEvidence?.(sessionId, work.activeDeliveryKey, deliveryStatus)
        watchAdoptedRoomTurn(room, member, work, sessionId, work.activeDeliveryKey, deliveryStatus.turn)
        return
      }
      // Agent is idle after restart: re-check cold D2 with liveStatus='idle' to classify cleanly.
      let rechecked
      try {
        rechecked = await rt.queryDeliveryStatus(sessionId, query, { liveStatus: 'idle' })
      } catch (error) {
        if (!currentRoomDelivery(handle, work)) return
        handle.pauseWork(work.workId, {
          status: 'needs_verification',
          reason: 'delivery_status_unreadable',
          detail: { sessionId, error: String(error?.message ?? error).slice(0, 300) },
        })
        return
      }
      if (await applyRoomDeliveryStatus(room, member, work, sessionId, rechecked) || !currentRoomDelivery(handle, work)) return
      handle.pauseWork(work.workId, {
        status: 'needs_verification',
        reason: 'interrupted_turn',
        detail: { sessionId, turn: rechecked?.turn ?? deliveryStatus.turn ?? null },
      })
    }
  }

  // Startup reconciliation of persisted `room_work` call rows in `coordination.sqlite`.
  // Uses cold DSH D2 `queryDeliveryStatus` whenever a durable delivery key was recorded so
  // restarts recover completed results, adopt queued/running turns via group-owned observers,
  // or visibly pause yielded/interrupted work as `needs_verification` instead of blindly stopping.
  rt.settleRoomBatches = async () => {
    const resumedSecrets = await rt.recoverGroupSecretAnswers?.()
    if (typeof rt.hasExistingCoordDb === 'function' && !rt.hasExistingCoordDb()) return
    const handle = writableDb()
    if (handle === null) return
    const active = handle.listWorks({ kind: 'room_work', activeOnly: true, limit: 500 }).filter(isDelegationWork)
    // Reconcile leaf `room_call` works before nested parents and top-level callers so a child
    // recovered in this pass can wake its waiting parent before the parent is inspected.
    active.sort((a, b) => {
      const rank = (w) => {
        if (isCallerWork(w)) return 2
        return openChildWaitsOf(w.workId).length > 0 ? 1 : 0
      }
      return rank(a) - rank(b)
    })
    const wokenThisPass = new Set()
    for (const snapshot of active) {
      if (resumedSecrets?.has(snapshot.workId)) continue
      const work = handle.getWork(snapshot.workId)
      if (!work || TERMINAL_STATUSES.has(work.status)) continue
      if (isHeldRoomStatus(work.status)) continue
      if (handle.listWaits({ workId: work.workId, kind: 'secret', status: 'open', limit: 1 }).length > 0) continue
      const room = rt.roomOf(work.roomId)
      const member = rt.botOf(work.botId)
      if (room === undefined || member === undefined) {
        handle.stopWork(work.workId, { reason: 'Group or member no longer exists' })
        continue
      }
      if (isCallWork(work)) {
        if (!room.members.includes(work.botId)) {
          await settleRoomCallWork(room, work.workId, 'stopped', { member, allowPaused: true })
          continue
        }
        const memberSession = work.sessionId ?? room.sessions?.[work.botId]
        const liveBusy = (memberSession !== undefined && (rt.live.get(memberSession)?.turn !== undefined || rt.hasSubagents?.(memberSession) === true || rt.waitsForApproval?.(memberSession) === true))
          || rt.hasRoomTasks?.(room.id, work.botId) === true
        if (liveBusy || adoptedRoomMonitors.has(work.workId) || wokenThisPass.has(work.workId)) continue
        const { asking, answer } = pendingRoomClarification(handle, work.workId)
        const clarifying = asking || answer !== undefined
        const unreadBeforeProbe = unreadChildResultsOf(work.workId)
        if (!clarifying && openChildWaitsOf(work.workId).length === 0 && unreadBeforeProbe.length > 0) {
          wokenThisPass.add(work.workId)
          await resumeParentWithUnreadResults(room, member, work, { unreadResults: unreadBeforeProbe })
          continue
        }
        if (!clarifying && activeInRoom(room, work.botId)) continue
        const sessionId = memberSession
        const query = work.activeDeliveryKey
          ? { idempotencyKey: work.activeDeliveryKey }
          : (Number.isInteger(work.activeTurn) ? { turn: work.activeTurn } : undefined)
        let deliveryStatus
        if (sessionId && query && typeof rt.queryDeliveryStatus === 'function') {
          try {
            deliveryStatus = await rt.queryDeliveryStatus(sessionId, query)
          } catch (error) {
            if (!currentRoomDelivery(handle, work)) continue
            rt.warn?.('ds-bot: room work %s cold delivery status unreadable: %s', work.workId, error?.message ?? error)
            handle.pauseWork(work.workId, {
              status: 'needs_verification',
              reason: 'delivery_status_unreadable',
              detail: {
                sessionId,
                error: String(error?.message ?? error).slice(0, 300),
              },
            })
            continue
          }
          if (!currentRoomDelivery(handle, work)) continue
          if (deliveryStatus?.status === 'queued' || deliveryStatus?.status === 'running') {
            await adoptGroupRoomDelivery(room, member, work, sessionId, query, deliveryStatus)
            continue
          }
        }
        if (await applyRoomDeliveryStatus(room, member, work, sessionId, deliveryStatus, wokenThisPass)) continue
        // A nested `room_call` work that parked in `waiting` after delegating child work
        // (or already received unread child results before/during restart) has no active delivery
        // key/turn because it is waiting on its children or ready to run its synthesis turn.
        if (openChildWaitsOf(work.workId).length > 0) {
          if (work.status === 'running') handle.parkWaiting(work.workId)
          continue
        }
        const unreadResults = unreadChildResultsOf(work.workId)
        if (unreadResults.length > 0) {
          wokenThisPass.add(work.workId)
          await resumeParentWithUnreadResults(room, member, work, { unreadResults })
          continue
        }
        await settleRoomCallWork(room, work.workId, 'stopped', { member })
      } else if (isCallerWork(work) && openChildWaitsOf(work.workId).length === 0) {
        handle.stopWork(work.workId, { reason: 'Orphaned caller room work after restart' })
      }
    }
    const activeIds = new Set(active.map(work => work.workId))
    const askWaitsByCaller = new Map()
    for (const wait of handle.listWaits({ kind: 'ask', status: 'open', limit: Infinity })) {
      if (!activeIds.has(wait.targetWorkId)) continue
      if (!askWaitsByCaller.has(wait.targetWorkId)) askWaitsByCaller.set(wait.targetWorkId, new Set())
      askWaitsByCaller.get(wait.targetWorkId).add(wait.waitId)
    }
    for (const [workId, waits] of askWaitsByCaller) {
      for (const message of handle.listInbox(workId, { includeNotes: false, limit: Infinity })) {
        if (message.kind === 'ask' && waits.has(message.waitId)) await wakeRoomClarification(workId, 'ask', message, { recover: true })
      }
    }
  }

  const finishedNote = names => `${names.join(' and ')} finished the work you asked for`
  const giveResults = (round, botId, wake, workId, throughSeq = 0) => {
    const slot = (workId !== undefined
      ? round.slots.findLast(other => other.id === botId && other.status === 'waiting' && other.workId === workId)
      : undefined)
      ?? round.slots.findLast(other => other.id === botId && other.status === 'waiting')
    if (slot === undefined) return
    mergeWakeIntoSlot(slot, wake, throughSeq)
  }
  const attachResultWake = (round, botId, { resultWorkId, workId, pendingPost } = {}) => {
    const slot = (workId !== undefined
      ? round.slots.findLast(other => other.id === botId && other.status === 'waiting' && other.workId === workId)
      : undefined)
      ?? round.slots.findLast(other => other.id === botId && other.status === 'waiting')
    if (slot === undefined) return false
    if (typeof resultWorkId === 'string' && resultWorkId !== '') {
      if (slot.resultWorkIds === undefined) slot.resultWorkIds = new Set()
      slot.resultWorkIds.add(resultWorkId)
    }
    if (pendingPost !== undefined) {
      if (slot.pendingResultPosts === undefined) slot.pendingResultPosts = []
      slot.pendingResultPosts.push(pendingPost)
    }
    return true
  }

  // ---------------------------------------------------------------------------
  // Prompt building & round execution.

  async function roomPrompt(room, member, round, slot, finished = { results: [], quiet: [] }, sessionId) {
    const { results, quiet } = finished
    const peers = room.members.filter(id => id !== member.id).map(rt.botOf).filter(Boolean)
      .map(bot => `${bot.name}${rt.isAdminOf(room, bot.id) ? ' (admin)' : ''}`)
    const leads = rt.isAdminOf(room, member.id)
    const { all: allUnseen, lines } = unseenWindow(room, member.id)
    const droppedByDelta = Math.max(0, allUnseen.length - lines.length)
    const earlierAll = lines.filter(line => line.seq < round.startSeq)
    const earlier = earlierAll.slice(-ROOM_EARLIER_MAX)
    const droppedByEarlier = Math.max(0, earlierAll.length - earlier.length)
    const omittedCount = droppedByDelta + droppedByEarlier
    const current = lines.filter(line => line.seq >= round.startSeq)
    const owed = results.filter(result => ![...earlier, ...current].some(line => line.seq === result.seq))
    const spokeThisRound = (room.seen[member.id] ?? 0) >= round.startSeq
    const overrideInstructions = slot.resultOnly
      ? `These are results of a finished request. Your reply is for the group; names in it do not call anyone. For a distinct next task use delegate_work with follow_up_to "${slot.resultRef}".`
      : slot.workId !== undefined
        ? 'This is a delegated request. Your final answer goes back to its caller. Names in your progress or answer do not call other members; use delegate_work to assign a separate task.'
        : undefined
    const instructions = overrideInstructions ?? ROOM_CALLS
    const membersList = `Members: the user${peers.length ? `, ${peers.join(', ')}` : ''} and you${leads ? ' (admin)' : ''}.`
    const members = `${membersList} ${instructions}`
    const noticeText = room.notice ?? ''
    const notice = noticeText ? `Group notice (shared instructions for every member):\n${noticeText}` : ''
    const adminText = leads ? adminNote(room) : ''
    if (round.kickoff) return { text: [members, notice, adminText, roomKickoff(rt.uiLanguage?.())].filter(Boolean).join('\n\n'), images: [], files: [], meta: undefined }

    // Group rules, members list, notice, and admin role are delivered in full once
    // per context epoch (opening turn and after any compaction). Subsequent turns in
    // the same epoch send only a delta when group metadata changes plus a compact footer.
    const epoch = sessionId !== undefined ? (rt.contextRuntime?.epochOf?.(sessionId) ?? 0) : 0
    const prevMeta = sessionId !== undefined ? rt.contextRuntime?.groupMetaOf?.(sessionId) : undefined
    const metaPayload = { membersList, notice: noticeText, adminText }
    const metaHash = createHash('sha256').update(JSON.stringify(metaPayload)).digest('hex').slice(0, 16)
    const hasSnapshot = prevMeta !== undefined && prevMeta.epoch === epoch && prevMeta.full === true
    const hasCallRules = prevMeta?.hasCallRules === true
    const needsCallRules = overrideInstructions === undefined && !hasCallRules
    let headerBlocks
    let footer
    let nextMeta
    if (!hasSnapshot) {
      headerBlocks = [members, notice, adminText]
      footer = ROOM_REPLY
      nextMeta = sessionId !== undefined
        ? { hash: metaHash, epoch, full: true, hasCallRules: overrideInstructions === undefined, ...metaPayload }
        : undefined
    } else if (prevMeta.hash === metaHash) {
      headerBlocks = [overrideInstructions ?? (needsCallRules ? ROOM_CALLS : '')]
      footer = ROOM_REPLY_COMPACT
      nextMeta = needsCallRules
        ? { hash: metaHash, epoch, full: true, hasCallRules: true, ...metaPayload }
        : undefined
    } else {
      const deltas = []
      if (prevMeta.membersList !== membersList) deltas.push(`Updated group members: ${membersList}`)
      if (prevMeta.notice !== noticeText) {
        deltas.push(noticeText ? `Updated group notice (shared instructions for every member):\n${noticeText}` : 'Group notice was cleared.')
      }
      if (prevMeta.adminText !== adminText) {
        deltas.push(adminText ? `Updated group role: ${adminText}` : 'You are no longer this group\'s admin.')
      }
      if (overrideInstructions !== undefined) deltas.push(overrideInstructions)
      else if (needsCallRules) deltas.push(ROOM_CALLS)
      headerBlocks = deltas
      footer = ROOM_REPLY_COMPACT
      nextMeta = { hash: metaHash, epoch, full: true, hasCallRules: hasCallRules || overrideInstructions === undefined, ...metaPayload }
    }

    const goal = rt.goalBlock?.(room, member, { nudge: round.goalNudge === true, resume: round.goalResume === true }) ?? ''
    const answering = new Set(round.slots.filter(other => other.status === 'speaking').map(other => other.id))
    const working = workingIn(room).filter(item => item.bot.id !== member.id && !answering.has(item.bot.id))
      .map(item => ({ ...item, unread: unreadCount(room, item.bot.id) }))
    const omittedNotice = omittedCount > 0
      ? `(${omittedCount} earlier unread group message${omittedCount === 1 ? '' : 's'} not shown here; use read_group_chat to read them.)`
      : ''
    const text = [
      ...headerBlocks,
      goal,
      earlier.length
        ? `Earlier in the group, before this round (context only):\n${omittedNotice ? `${omittedNotice}\n` : ''}${transcript(earlier, memberText(room), line => projectRoomLine(room, line))}`
        : omittedNotice,
      owed.length ? `Results of the work you asked for that the lines here leave out (oldest first):\n${owed.map(result => (result.line
        ? transcript([result.line], memberText(room), line => projectRoomLine(room, line))
        : `[${result.name}'s result, message #${result.seq}, is not available here; read_group_chat with seq ${result.seq} reads it]`)).join('\n')}` : '',
      quiet.length ? `Finished without a closing message: ${quiet.join(' and ')}. What they said while they worked is their result; read_group_chat reads it.` : '',
      current.length
        ? `This round so far${spokeThisRound ? ', since your last message' : ', starting with the new message'} (oldest first):\n${transcript(current, memberText(room), line => projectRoomLine(room, line))}`
        : 'Nothing new in this round since your last message.',
      round.shown?.includes(member.id) ? '' : referenceNote(round.references),
      working.length > 0 ? `Still at work on what they were asked; each posts here when done: ${working.map(item => `${item.bot.name} (${minutesSince(item.since)} min${item.unread > 0 ? `, with ${item.unread} group message(s) it has not read yet` : ''})`).join(', ')}.` : '',
      ...placeLines(round, slot),
      footer,
    ].filter(Boolean).join('\n\n')
    const shown = [...earlier, ...owed.flatMap(result => result.line ?? []), ...current]
    const files = []
    for (const line of shown) {
      for (const linked of line.files ?? []) {
        const overflow = lineOverflow(line) ?? roomOverflow(room, linked.attachmentId)
        if (overflow === undefined) {
          files.push(linked)
          continue
        }
        try {
          const file = await rt.projectRoomOverflow(overflow)
          if (file === undefined || file.withheld) continue
          const ref = file.changed
            ? await ctx.get?.('attachments')?.saveFile({ name: file.name, data: file.bytes })
            : overflow
          if (ref !== undefined) files.push(ref)
        } catch {
          // The original attachment must not be relayed when a safe copy is unavailable.
        }
      }
    }
    return { text, images: shown.flatMap(line => line.images ?? []), files, meta: nextMeta }
  }

  async function finishedLines(room, slot) {
    if (slot.finished === undefined) return { results: [], quiet: [] }
    const results = [...new Map((slot.finished.results ?? []).map(result => [result.seq, result])).values()].sort((a, b) => a.seq - b.seq)
    const inLog = new Map(room.log.map(line => [line.seq, line]))
    return {
      results: await Promise.all(results.map(async ({ name, seq }) => ({ name, seq, line: inLog.get(seq) ?? await rt.groupLine(room.id, seq).catch(() => undefined) }))),
      quiet: [...new Set(slot.finished.names ?? [])].filter(name => !results.some(result => result.name === name)),
    }
  }

  function placeLines(round, slot) {
    const lines = []
    if (slot.ordered) {
      const order = round.slots.filter(other => other.ordered)
      const index = order.indexOf(slot)
      const after = order.length - index - 1
      lines.push(`Members answer this message one at a time: ${order.map(other => slotLabel(other, slot)).join(' → ')}.`,
        `You are number ${index + 1} of ${order.length}. ${index === 0 ? 'Nobody spoke before you' : `${index} went before you`}${after === 0 ? ', and you are the last.' : `; ${after} after you will see your message.`}`)
    } else {
      const together = round.slots.filter(other => other !== slot && other.batch === slot.batch && other.id !== slot.id)
      if (together.length > 0) lines.push(`Called together with you: ${together.map(other => other.name).join(', ')}. You answer at the same time and do not see each other's replies until they post.`)
    }
    const latest = new Map()
    for (const other of round.slots) if (other.id !== slot.id && !(slot.ordered && other.ordered)) latest.set(other.id, other)
    if (latest.size > 0) lines.push(`Also in this round: ${[...latest.values()].map(other => slotLabel(other, slot)).join(', ')}.`)
    return lines
  }

  // A member's line inside an open round. Number and draw are both synchronous here (callers
  // read `postedSeq` straight away), because this is the member-prompt path: the line must be
  // in `room.log` for the next member's prompt even if the book later refuses it. Only the
  // three gated paths below wait for the write before drawing.
  const postInRound = (room, member, text, duration, claims, changes, route = roomVisible(), files = [], called) => {
    say(room, { who: member.name, botId: member.id, text, route, ...(duration === undefined ? {} : { duration }), ...(claims === undefined ? {} : { claims }), ...(changes === undefined ? {} : { changes }), ...(files.length > 0 ? { presented: files } : {}) }, undefined, { called })
    saveSoon()
    return room.seq
  }

  const claimsOf = (session, text, worked, calledPeer = false) => {
    if (session === undefined) return undefined
    const owner = rt.groupOwners.get(session.id)
    const hasBg = rt.hasSubagents?.(session.id) === true
      || (owner !== undefined && rt.hasRoomTasks?.(owner.roomId, owner.botId) === true)
    return claimsFor({
      text,
      base: rt.sessionFolder?.(session),
      worked,
      subagents: hasBg,
      runningJobs: rt.runningJobs?.(session.id)?.length ?? null,
      calledPeer,
    })
  }

  async function roomTurn(room, member, sessionId, { text, images = [], files = [], meta }, note, signal, round, slot, said = [], heard = () => {}, onWork = () => {}, onTurn = () => {}, onDelivered = () => {}) {
    const by = slot.by
    if (signal.aborted) return null
    const exchangeId = randomUUID()
    const explicitCalls = new Set()
    explicitCallsByExchange.set(exchangeId, explicitCalls)
    if (explicitCallsByExchange.size > 200) explicitCallsByExchange.delete(explicitCallsByExchange.keys().next().value)
    slot.exchangeId = exchangeId
    slot.explicitCalls = explicitCalls
    const turn = { botId: member.id, sessionId, exchangeId }
    const activity = {
      roomId: room.id, seq: slot.activitySeq ?? round.startSeq, workId: slot.workId,
      goal: rt.redactGroupVault?.(sessionId, slot.activityGoal ?? ((round.goalNudge || round.goalResume) ? room.goal?.title : undefined), { storage: true }),
    }
    const { started } = round
    started.push(turn)
    const seenAt = room.seq
    const busy = rt.live.get(sessionId)?.turn !== undefined || rt.hasSubagents?.(sessionId) === true
    let deliveryKey
    if (slot.workId !== undefined) {
      deliveryKey = `room-call:${slot.workId}:${exchangeId}`
      const handle = writableDb()
      if (handle !== null) {
        try {
          handle.recordDirectDeliveryAttempt({
            workId: slot.workId,
            idempotencyKey: deliveryKey,
            sessionId,
            ...(Number.isInteger(slot.throughSeq) ? { throughSeq: slot.throughSeq } : {}),
          })
        } catch (error) {
          if (error?.code === 'coordination/work_paused') {
            // Preserve the original `paused` / `needs_verification` status and reason untouched.
            const idx = started.indexOf(turn)
            if (idx !== -1) started.splice(idx, 1)
            return null
          }
          // Fail closed: never deliver into DSH without a durable delivery key in SQLite.
          rt.warn?.('ds-bot: persisting delivery attempt for room work %s failed: %s', slot.workId, error?.message ?? error)
          try {
            handle.pauseWork(slot.workId, {
              status: 'needs_verification',
              reason: 'delivery_attempt_unpersisted',
              detail: { sessionId, error: String(error?.message ?? error).slice(0, 300) },
            })
          } catch { /* best-effort */ }
          const idx = started.indexOf(turn)
          if (idx !== -1) started.splice(idx, 1)
          return { failure: { code: 'COORDINATION', message: String(error?.message ?? error).slice(0, 300) } }
        }
      }
    }
    const done = new Promise((resolve) => {
      let timer
      let grace
      const onAbort = () => finish(null)
      const finish = (value) => {
        clearTimeout(timer)
        clearTimeout(grace)
        signal.removeEventListener('abort', onAbort)
        rt.roomWaiters.delete(exchangeId)
        if (value?.missed === true) rememberMissedExchange(exchangeId)
        resolve(value)
      }
      const touch = () => {
        clearTimeout(timer)
        timer = setTimeout(() => finish({ missed: true }), ROOM_REPLY_TIMEOUT_MS)
      }
      const touchWorkGrace = (tool) => {
        if (!INSTANT_WORK_TOOLS.has(tool)) grace ??= setTimeout(() => finish({ working: true }), ROOM_WORK_GRACE_MS)
      }
      const work = (tool) => {
        onWork()
        touchWorkGrace(tool)
      }
      const onStepSay = (raw) => {
        const step = stripOwnName(member.name, raw)
        if (isPass(step)) return
        said.push(step)
        heard(step)
      }
      touch()
      rt.roomWaiters.set(exchangeId, {
        sessionId, botId: member.id, roomId: room.id, slot,
        explicitCalls: slot.explicitCalls,
        resolve: finish,
        fail: failure => finish({ failure }),
        recordActivity: (turnNumber) => {
          if (!Number.isInteger(turnNumber)) return
          const key = `${sessionId}:${turnNumber}`
          if (activityContexts.has(key)) return
          activityContexts.set(key, activity)
          if (activityContexts.size > 100) activityContexts.delete(activityContexts.keys().next().value)
        },
        setTurn: (turnNumber) => {
          if (Number.isInteger(turnNumber)) {
            if (slot.workId !== undefined) {
              try { writableDb()?.recordActiveTurn?.(slot.workId, turnNumber) } catch { /* best-effort */ }
            }
            onTurn(turnNumber)
          }
        },
        touch, touchWorkGrace, work, say: onStepSay,
        approval: () => finish({ approval: true }),
      })
      signal.addEventListener('abort', onAbort, { once: true })
    })
    try {
      await rt.deliver({
        fromId: undefined,
        toId: member.id,
        sessionId,
        role: 'room',
        roomId: room.id,
        exchangeId,
        ...(deliveryKey ? { idempotencyKey: deliveryKey } : {}),
        note,
        text,
        images,
        files,
        steer: busy,
        ...(by ? { askedBy: by } : {}),
        ...(slot.resultRef ? { resultRef: slot.resultRef } : {}),
        ...(slot.workId ? { work: slot.workId, batchKey: slot.workId } : {}),
        ...(slot.resumedUpstream ? { resumedUpstream: true } : {}),
        ...(slot.userOriginated ? { userOriginated: true } : {}),
      })
      // An in-flight delivery can finish flushing after a clean part advances the cursor.
      room.seen[member.id] = Math.max(room.seen[member.id] ?? 0, seenAt)
      if (meta !== undefined) rt.contextRuntime?.setGroupMeta?.(sessionId, meta, { persist: false })
      onDelivered()
      if (rt.state.questions[sessionId] !== undefined || rt.state.views[sessionId] !== undefined) rt.roomWaiters.get(exchangeId)?.resolve({ answer: true })
      else if (rt.waitsForApproval?.(sessionId)) rt.roomWaiters.get(exchangeId)?.approval()
      else if (busy) rt.roomWaiters.get(exchangeId)?.resolve({ working: true })
    } catch (error) {
      rt.warn('ds-bot: group delivery to %s failed: %s', member.name, error)
      const lost = lostSession(error)
      if (lost && room.sessions?.[member.id] === sessionId) {
        rt.retireGroupSession(room, member.id)
        saveSoon()
      }
      rt.roomWaiters.get(exchangeId)?.fail({ code: lost ? 'SESSION_RESET' : 'SESSION', message: String(error?.message ?? error).slice(0, 300) })
    }
    const reply = await done
    const liveSid = room.sessions?.[member.id] ?? sessionId
    if ((typeof reply === 'string' || reply?.failure !== undefined || reply?.left === true) && !rt.hasSubagents?.(liveSid) && !rt.hasRoomTasks?.(room.id, member.id)) {
      const idx = started.indexOf(turn)
      if (idx !== -1) started.splice(idx, 1)
    }
    if (reply === null || typeof reply === 'object') return reply
    return stripOwnName(member.name, String(reply ?? '').trim())
  }

  const waitersOf = (sessionId) => {
    const owner = rt.groupOwners.get(sessionId)
    return [...rt.roomWaiters.values()].filter(waiter => waiter.sessionId === sessionId
      || (owner !== undefined && waiter.botId === owner.botId && waiter.roomId === owner.roomId))
  }
  rt.touchRoomTurn = (sessionId) => { for (const waiter of waitersOf(sessionId)) waiter.touch() }
  rt.abortRoomWaiters = (sessionId, result = { left: true }) => {
    const waiters = waitersOf(sessionId)
    for (const waiter of waiters) waiter.resolve(result)
    return waiters.length > 0
  }
  rt.failRoomTurn = (sessionId, failure) => {
    const waiters = waitersOf(sessionId)
    for (const waiter of waiters) waiter.fail(failure)
    return waiters.length > 0
  }
  rt.settleUnadmittedRoomCall = (sessionId, source, failure) => {
    if (typeof source.work !== 'string' || typeof source.idempotencyKey !== 'string') return false
    const owner = rt.groupOwners.get(sessionId)
    const room = owner === undefined ? undefined : rt.roomOf(owner.roomId)
    if (room === undefined) return false
    const work = writableDb()?.getWork(source.work)
    if (work?.sessionId !== sessionId || work.activeDeliveryKey !== source.idempotencyKey) return false
    void settleRoomCallWork(room, work.workId, failure === undefined ? 'stopped' : 'failed', { error: failure })
      .catch(error => rt.warn('ds-bot: group recovery for %s failed to settle: %s', work.workId, error))
    return true
  }
  rt.yieldRoomTurn = (sessionId) => { for (const waiter of waitersOf(sessionId)) waiter.approval() }
  // Starting a slow work tool arms the 15s grace timer without clearing idle streaks;
  // only a successful tool result (`workRoomTurn`) proves real progress.
  rt.touchRoomWorkGrace = (sessionId, tool) => {
    if (!isWorkTool(tool)) return
    for (const waiter of waitersOf(sessionId)) waiter.touchWorkGrace?.(tool)
  }
  // Any substantive work tool (`isWorkTool`) that completed without error records real
  // progress and clears idle streaks; instantaneous meta mutations skip the 15s grace timer.
  rt.workRoomTurn = (sessionId, tool) => {
    if (!isWorkTool(tool)) return
    const waiters = waitersOf(sessionId)
    for (const waiter of waiters) waiter.work(tool)
  }
  rt.nudgeRoom = (roomId) => {
    for (const round of rt.roomProgress.values()) {
      if (round.roomId === roomId) setImmediate(() => round.nudge?.())
    }
  }

  // Schedules speakers into a running round:
  // - `invite` (user / kickoff / goal): `by === undefined`, creates NO SQLite `call`.
  // - `call` (explicit Bot delegation): `by !== undefined`, creates SQLite `room_work + calls + waits`.
  // - `result` (waking caller after all waits resolved): `resultOnly: true` or `resumeWorkId`, creates NO new `call`.
  function callIn(round, callees, note, by, {
    ordered = false,
    resultOnly = false,
    parentWorkId,
    callerExchangeId,
    follows,
    returnAddress,
    resumeWorkId,
    resumeBy,
    existingChildren,
    goalText,
    inviteText,
    activitySeq,
    invitePosterId,
    dedupExcludeExchangeId,
    userOriginated = false,
  } = {}) {
    if (callees.length === 0) return { ok: true }
    // An invite (no explicit delegation call, no result, no resume) wakes its members
    // without any work row: register the input it carries when the round arms the slots,
    // so admission dedup sees the execution starting here (`scanGroupInvites`) however the
    // invite arrived — a user post, or a Bot-authored mention dequeued from a cold or warm
    // round. `invitePosterId` keeps the strict privacy filter honest: a private Bot's
    // invite matches only for the poster that caused it.
    if (by === undefined && !resultOnly && resumeWorkId === undefined && typeof inviteText === 'string' && inviteText.trim() !== '') {
      registerInvites(round.roomId, callees.map(peer => peer.id), { posterId: invitePosterId, text: inviteText, round })
    }
    const room = rt.roomOf(round.roomId)
    let childWorkByBot = existingChildren
    let duplicates = []
    if (by !== undefined && !resultOnly && resumeWorkId === undefined && childWorkByBot === undefined && room !== undefined) {
      const opened = openRoomCall(room, by, callees, { parentWorkId, callerExchangeId, follows, returnAddress, goalText, dedupExcludeExchangeId })
      if (opened?.cycle === true) {
        return { cycle: true, target: opened.target }
      }
      duplicates = opened?.duplicates ?? []
      if (opened?.duplicate === true) {
        return { ok: true, duplicate: true, duplicates }
      }
      if (opened?.children) {
        childWorkByBot = new Map(opened.children.map(item => [item.peer.id, item.work.workId]))
      }
    }
    // A callee already executing this exact task is never scheduled again (#2551):
    // its input was merged into the existing execution as a revision inside `openRoomCall`.
    const duplicateIds = new Set(duplicates.map(item => item.peer?.id).filter(Boolean))
    const speakers = childWorkByBot !== undefined && duplicateIds.size > 0
      ? callees.filter(peer => !duplicateIds.has(peer.id))
      : callees
    if (speakers.length === 0) return { ok: true, duplicate: true, duplicates }
    round.batches = (round.batches ?? 0) + 1
    const effectiveBy = resumeWorkId !== undefined ? resumeBy : by
    let last
    for (const peer of speakers) {
      const workId = resumeWorkId ?? childWorkByBot?.get(peer.id)
      const waiting = round.slots.findIndex(slot => slot.id === peer.id
        && slot.status === 'waiting'
        && (workId === undefined || slot.workId === undefined || slot.workId === workId))
      if (resultOnly && waiting !== -1) continue
      const moves = waiting === -1 || (ordered && round.slots[waiting].ordered === true)
      const slot = waiting === -1 ? { id: peer.id, name: peer.name, status: 'waiting' } : round.slots[waiting]
      if (resumeWorkId !== undefined) {
        delete slot.resultOnly
        slot.resumedUpstream = true
      } else if (!resultOnly) {
        delete slot.resultOnly
      } else if (waiting === -1) {
        slot.resultOnly = true
      }
      if (moves && waiting !== -1) round.slots.splice(waiting, 1)
      slot.note = note
      slot.activityGoal = goalText
      slot.activitySeq = activitySeq
      slot.batch = round.batches
      if (userOriginated === true) slot.userOriginated = true
      if (workId !== undefined) slot.workId = workId
      if (effectiveBy === undefined) delete slot.by
      else slot.by = effectiveBy
      if (!moves) slot.ordered = false
      else if (!ordered) round.slots.push(slot)
      else {
        slot.ordered = true
        const queue = round.slots.findIndex(other => other.ordered && other.status === 'waiting')
        round.slots.splice(last ? round.slots.indexOf(last) + 1 : queue === -1 ? round.slots.length : queue, 0, slot)
        last = slot
      }
    }
    round.nudge?.()
    return duplicates.length > 0 ? { ok: true, duplicates } : { ok: true }
  }

  const startable = (round, slot) => {
    if (slot.status !== 'waiting' || round.slots.some(other => other.id === slot.id && other.status === 'speaking')) return false
    if (!slot.ordered) return true
    const at = round.slots.indexOf(slot)
    return round.slots.every((other, index) => !other.ordered || other === slot || (other.status !== 'speaking' && !(other.status === 'waiting' && index < at)))
  }

  // Defense-in-depth store for resumed work IDs across group_relay turns.
  const pendingResumedRoomWorks = new Map()
  const takePendingResumedWorks = (exchangeId) => {
    if (typeof exchangeId !== 'string' || exchangeId === '') return undefined
    const ids = pendingResumedRoomWorks.get(exchangeId)
    if (ids !== undefined) pendingResumedRoomWorks.delete(exchangeId)
    return ids
  }

  // Resumes any paused `room_work` rows (including the room's chain anchor) in SQLite when
  // the user writes a message or clicks Continue. Always consumes `ready` tokens so
  // `dsh-adapter.js` never dispatches a group delegation outside `group_relay`.
  const resumePausedRoomWorks = (room, round, { reason = 'user_resume', workId } = {}) => {
    const handle = writableDb()
    if (handle === null || room === undefined) return 0
    const paused = handle.listWorks({ kind: 'room_work', roomId: room.id, statuses: ['paused', 'needs_verification'], limit: 200 })
      .filter(work => (isDelegationWork(work) || isChainWork(work)) && (workId === undefined || work.workId === workId))
    if (paused.length === 0) {
      if (reason === 'user_message' || reason === 'goal_resume') resetRoomChainProgress(room)
      return 0
    }
    let resumedCount = 0
    const resumedCalls = []
    const claimedIds = new Set()
    for (const work of paused) {
      const res = handle.resumeWork(work.workId, { resumeChain: true, resetProgress: true, reason })
      if (!res.resumed) continue
      resumedCount += 1
      for (const qId of res.queuedWorkIds ?? []) {
        if (claimedIds.has(qId)) continue
        claimedIds.add(qId)
        const queuedWork = handle.getWork(qId)
        if (!queuedWork || isReportWork(queuedWork)) continue
        if (isChainWork(queuedWork)) {
          parkChainWorkIdle(handle, qId)
        } else if (isCallWork(queuedWork)) {
          handle.claimReady({ workId: qId, owner: 'groups:round' })
          resumedCalls.push(queuedWork)
        } else if (isCallerWork(queuedWork)) {
          handle.settleWork({ workId: qId, outcome: 'done', force: true, summary: 'Resumed after pause' })
        }
      }
    }
    if (round !== undefined && resumedCalls.length > 0) {
      for (const work of resumedCalls) {
        const peer = rt.botOf(work.botId)
        if (peer === undefined || !room.members.includes(peer.id)) continue
        callIn(round, [peer], 'the user continued after a pause', work.meta?.callerBotId, {
          existingChildren: new Map([[peer.id, work.workId]]),
          userOriginated: true,
        })
      }
    }
    return resumedCount
  }

  // Kept for `goals.js` compatibility (resets stagnation on active room works when goal resumes).
  rt.clearRoomIdleStreak = (roomId) => {
    const room = rt.roomOf(roomId)
    if (room === undefined) return
    resumePausedRoomWorks(room, runningRound(room.id), { reason: 'goal_resume' })
  }

  async function resumeRoomPause(roomId, { workId } = {}) {
    await rt.load()
    const room = rt.roomOf(roomId)
    if (room === undefined) return false
    const handle = writableDb()
    if (handle === null) return false
    const paused = handle.listWorks({ kind: 'room_work', roomId: room.id, statuses: ['paused', 'needs_verification'], limit: 200 })
      .filter(work => (isDelegationWork(work) || isChainWork(work)) && (workId === undefined || work.workId === workId))
    const hadIdlePause = room.idlePaused !== undefined
    if (paused.length === 0 && !hadIdlePause) return false
    if (hadIdlePause) {
      delete room.idlePaused
      delete room.idleRelays
      delete room.idleEdges
      await rt.save()
    }
    if (paused.length === 0) return true
    const running = runningRound(room.id)
    if (running !== undefined && !running.starting && !running.closed) {
      resumePausedRoomWorks(room, running, { reason: 'user_continue', workId })
      running.nudge?.()
      return true
    }
    const resumedCalls = paused.filter(isCallWork)
    resumePausedRoomWorks(room, undefined, { reason: 'user_continue', workId })
    if (resumedCalls.length > 0) {
      const exchangeId = randomUUID()
      const resumedWorkIds = resumedCalls.map(w => w.workId)
      pendingResumedRoomWorks.set(exchangeId, resumedWorkIds)
      if (pendingResumedRoomWorks.size > 200) pendingResumedRoomWorks.delete(pendingResumedRoomWorks.keys().next().value)
      const agent = await rt.resolveAgent(rt.sessionOfRoom(room))
      agent.followup(createUserMessage({
        content: [{ type: 'text', text: '[Group chat · user continued paused calls]' }],
        source: {
          kind: SOURCE_KIND,
          form: 'relay',
          role: 'post',
          exchangeId,
          roomId: room.id,
          resumedPause: true,
          resumedWorkIds,
        },
      }))
      await ctx.sessions.flush(agent.session)
    }
    return true
  }
  rt.resumeRoomPause = resumeRoomPause

  const waitingLines = (agent) => {
    const lines = []
    for (const list of ['nextStep', 'nextTurn']) {
      for (const message of agent?.inbox?.[list] ?? []) {
        if (message.source?.kind !== 'user') return lines
        // API Runs bind to DSH's user/message event. Leave those prompts queued
        // for their own turn instead of consuming them in an unrelated round.
        if (typeof message.source.rpcId === 'string' && message.source.rpcId.startsWith('api:')) return lines
        const content = Array.isArray(message.content) ? message.content : []
        const text = textOf(content)
        if (text === '' || content.some(block => block?.type !== 'text') || text.includes('dsh-session:')) return lines
        lines.push({
          id: message.id, text, source: message.source,
          ...(typeof message.messageId === 'string' ? { messageId: message.messageId } : {}),
          ...(Number.isInteger(message.eventSeq) ? { eventSeq: message.eventSeq } : {}),
          ...(typeof message.eventSession === 'string' ? { eventSession: message.eventSession } : {}),
          ...(viaOf(message.source) ? { via: viaOf(message.source) } : {}),
        })
      }
    }
    return lines
  }

  function drainRoomInbox(room, round, agent) {
    if (round.kickoff) return
    const lines = waitingLines(agent).filter(line => agent.inbox.remove(line.id))
    if (lines.length === 0) return
    const roomSid = rt.sessionOfRoom(room)
    round.userMessage = true
    rt.goalUserMessage?.(room.id)
    const members = room.members.map(rt.botOf).filter(Boolean)
    for (const line of lines) {
      const classified = rt.classifyRoomUserSource?.(roomSid, line.source)
      if (classified?.ignored !== true) {
        const origin = classified !== undefined ? classified.origin : (viaIsIm(line.via) ? rt.captureImOrigin?.(roomSid) : undefined)
        noteRoomUserOrigin(room, origin)
      }
      say(room, { who: 'User', text: line.text, ...(line.via ? { via: line.via } : {}), ...(line.eventSeq !== undefined ? { eventSeq: line.eventSeq } : {}), ...(line.eventSession !== undefined ? { eventSession: line.eventSession } : {}), ...(line.messageId !== undefined ? { messageId: line.messageId } : {}) })
      const mentions = mentionsIn(line.text, members)
      const invite = resolveUserInvite({ members, adminId: room.admin, mode: room.mode, mentions })
      const speakers = addressedMembers(invite, members)
      const note = mentions.all || mentions.found.length > 0 ? 'the user mentioned you' : 'new message from the user'
      callIn(round, speakers, note, undefined, { ordered: invite.ordered === true, inviteText: line.text ?? '', userOriginated: true })
    }
    resumePausedRoomWorks(room, round, { reason: 'user_message' })
    saveSoon()
  }

  async function runRound(room, round, signal, agent) {
    const turns = new Set()
    let due = true
    let wake = () => {}
    round.nudge = () => { due = true; wake() }
    const onAbort = () => round.nudge?.()
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      while (!signal.aborted) {
        if (!due) await new Promise((resolve) => { wake = resolve })
        due = false
        if (signal.aborted) break
        drainRoomInbox(room, round, agent)
        for (const slot of round.slots) {
          if (!startable(round, slot)) continue
          const turn = memberTurn(room, round, slot, signal)
            .catch(error => rt.warn('ds-bot: group turn of %s in %s failed: %s', slot.name, room.name, error))
            .finally(() => { turns.delete(turn); round.nudge() })
          turns.add(turn)
        }
        if (turns.size === 0 && !round.slots.some(slot => slot.status === 'waiting') && (round.kickoff || waitingLines(agent).length === 0)) break
      }
      round.closed = true
      await Promise.allSettled([...turns])
    } finally {
      signal.removeEventListener('abort', onAbort)
      delete round.nudge
    }
    const alone = round.soleAdmin !== undefined && round.slots.find(slot => slot.id === round.soleAdmin.id)?.status === 'passed'
    const answered = round.slots.some(slot => slot.waitingSecret || ['posted', 'working', 'waiting-approval', 'waiting-answer'].includes(slot.status))
    if (alone && !answered) {
      say(room, { who: 'DS Bot', kind: 'notice', reason: 'admin-passed', names: [round.soleAdmin.name], about: round.soleAdmin.id })
      await rt.save()
    }
  }

  async function memberTurn(room, round, slot, signal) {
    const member = rt.botOf(slot.id)
    if (member === undefined || !room.members.includes(slot.id)) {
      slot.status = 'left'
      await exitMemberRoomCalls(room, slot.id, { round, signal })
      return
    }
    const releaseActiveMember = enterActiveGroupMember(room.id, member.id)
    try {
      slot.status = 'speaking'
      let session
      try {
        session = await groupSessionFor(room, member)
      } catch (error) {
        rt.warn('ds-bot: group Session for %s in %s failed: %s', member.name, room.name, error)
        slot.status = 'failed'
        if (slot.workId !== undefined) {
          await settleRoomCallWork(room, slot.workId, 'failed', { round, signal, member, error: { code: 'SESSION', message: String(error?.message ?? error).slice(0, 300) } })
        }
        round.failed.push(member.name)
        noteFailure(room, member, { code: 'SESSION', message: String(error?.message ?? error).slice(0, 300) })
        return
      }
      if (session === undefined) {
        slot.status = 'left'
        await exitMemberRoomCalls(room, member.id, { round, signal })
        return
      }
      if (slot.resultOnly) slot.resultRef = `G${slot.finished?.results?.at(-1)?.seq ?? room.seq}`
      // Bind consumption strictly to the generation presented in `slot.finished` (`slot.throughSeq`)
      // so newer child results arriving after this slot started `speaking` are NEVER prematurely acked.
      const isSynthesisSlot = slot.workId !== undefined && (slot.resumedUpstream === true || slot.finished !== undefined)
      let consumedResultSeq = 0
      if (isSynthesisSlot) {
        if (Number.isInteger(slot.throughSeq) && slot.throughSeq > 0) {
          consumedResultSeq = slot.throughSeq
        } else {
          const liveWake = wakeSnapshotOfParent(slot.workId)
          if (liveWake !== undefined) mergeWakeIntoSlot(slot, liveWake)
          consumedResultSeq = maxUnreadResultSeq(slot.workId)
        }
      }
      const consumedFinished = slot.finished
        ? { names: [...(slot.finished.names ?? [])], results: [...(slot.finished.results ?? [])] }
        : undefined
      const prompt = await roomPrompt(room, member, round, slot, await finishedLines(room, slot), session.id)
      round.shown?.push(member.id)
      const text = session.brief === undefined ? prompt.text : `${session.brief}\n\n${prompt.text}`
      const said = []
      const posted = []
      const startedAt = Date.now()
      const priorSecretRequests = new Set((rt.state.secretRequests?.[member.id] ?? []).map(request => request.id))
      let worked = false
      const onWork = () => {
        worked = true
        slot.worked = true
      }
      let finishedTurn
      // Strictly zero-echo publishing: a Bot's speech body NEVER spawns new `call` edges
      // from `@Name` text. Delegations only enter via explicit `delegate_work` / `post_to_group`.
      const publish = (body, completedSession, changes, { interim = false, presented = [] } = {}) => {
        const holdsResult = interim || hasPendingChildWork(slot.workId) || unreadChildResultsOf(slot.workId).length > 0
        const route = holdsResult
          ? roomVisible()
          : classifyBotGroupSpeech({ resultRef: slot.resultRef, activeCallId: slot.workId, askedBy: slot.by })
        const claims = body !== '' && completedSession ? claimsOf(completedSession, body, worked, (slot.explicitCalls?.size ?? 0) > 0) : undefined
        posted.push(postInRound(room, member, body, Date.now() - startedAt, claims, changes, route, presented, slot.explicitCalls))
      }
      // Snapshot the invites THIS turn is taking up before it starts: exactly these entries
      // retire when the turn ends. Invites posted during the turn arm the next turn, which
      // has not consumed them yet, so they must keep their visibility until then.
      const turnInvites = inviteSnapshot(room.id, member.id)
      const reply = await roomTurn(
        room, member, session.id, { text, images: prompt.images, files: prompt.files, meta: prompt.meta }, slot.note ?? 'your turn', signal, round, slot, said,
        line => publish(line, undefined, undefined, { interim: true }),
        onWork,
        (turnNumber) => { finishedTurn = turnNumber },
        () => {
          slot.deliveredResultWake = true
          consumeParentResults(slot.workId, consumedResultSeq, consumedFinished)
          if (slot.workId !== undefined && consumedResultSeq > 0) {
            rt.markWorkDeliveredPairs?.(slot.workId, consumedResultSeq, session.id)
          }
          if (slot.resultWorkIds !== undefined) {
            const handle = existingDb()
            for (const rwId of slot.resultWorkIds) {
              markResultWakeDelivered(rwId)
              const maxSeq = handle && !handle.isClosed?.()
                ? (handle.listInbox(rwId, { unreadOnly: false, includeNotes: false, limit: 500 }).at(-1)?.seq ?? 0)
                : 0
              if (maxSeq > 0) rt.markWorkDeliveredPairs?.(rwId, maxSeq, session.id)
            }
          }
          if (slot.pendingResultPosts !== undefined) slot.pendingResultPosts = []
        },
      )
    // The turn took up every input queued for it: the invites it consumed no longer count
    // as pending executions — BUT only once the turn actually finished. When the reply is
    // `{ working: true }` (the 15s work grace expired, the turn was steered onto a busy
    // member, or the relay yielded early) the member's turn is still executing the invited
    // input: consuming the entries here would reopen the duplicate window for the whole
    // rest of the turn, so they defer to the true turn end (`lateRoomReply` /
    // `lateRoomFailure`, keyed by this exchange) instead.
    if (reply?.working === true) {
      deferInvitesForLateTurn(slot.exchangeId, turnInvites)
    } else {
      consumeInvites(turnInvites)
    }
    if (reply?.left === true) {
      clearPresented(room.id, member.id)
      if (slot.exchangeId !== undefined) explicitCallsByExchange.delete(slot.exchangeId)
      slot.status = 'left'
      await exitMemberRoomCalls(room, member.id, { round, signal })
      return
    }
    const activeSid = room.sessions?.[member.id] ?? session.id
    slot.waitingSecret = typeof reply === 'string' && (rt.state.secretRequests?.[member.id] ?? []).some(request =>
      request.roomId === room.id && request.sessionId === activeSid && request.status === 'pending' && !priorSecretRequests.has(request.id))
    const liveSession = ctx.get?.('agents')?.get(activeSid)?.session ?? { id: activeSid }
    const final = typeof reply === 'string' && !isPass(reply) ? reply : undefined
    const changes = await rt.turnChanges?.(activeSid, finishedTurn)
    const files = typeof reply === 'string' || reply?.answer === true ? await takePresented(room.id, member.id) : []
    const bgRunning = rt.hasSubagents?.(activeSid) === true || rt.hasRoomTasks?.(room.id, member.id) === true
    if (reply?.failure !== undefined) {
      clearPresented(room.id, member.id)
      // Not a pass: the user sees why the member is silent, and the round goes on.
      slot.status = 'failed'
      round.failed.push(member.name)
      noteFailure(room, member, reply.failure)
    } else if (reply?.answer) {
      const answerText = typeof reply.text === 'string' && !isPass(reply.text) ? reply.text : ''
      if (answerText !== '' || files.length > 0) {
        posted.push(postInRound(room, member, answerText, Date.now() - startedAt, undefined, changes, roomVisible(), files, slot.explicitCalls))
      }
      slot.status = 'waiting-answer'
    } else if (reply?.approval) {
      slot.status = 'waiting-approval'
      say(room, { who: member.name, botId: member.id, kind: 'approval' })
    } else if (reply?.working) {
      slot.status = 'working'
      say(room, { who: member.name, botId: member.id, kind: 'working' })
    } else if (bgRunning) {
      worked = true
      slot.worked = true
      if (final !== undefined || files.length > 0) {
        publish(final ?? '', liveSession, changes, { interim: true, presented: files })
      }
      slot.status = 'working'
      say(room, { who: member.name, botId: member.id, kind: 'working' })
    } else if (changes !== undefined && final === undefined && files.length === 0 && typeof reply === 'string') {
      slot.status = 'posted'
      say(room, { who: member.name, botId: member.id, kind: 'done', text: '', changes })
      posted.push(room.seq)
    } else if (final !== undefined || (typeof reply === 'string' && (said.length > 0 || files.length > 0))) {
      slot.status = 'posted'
      if ((final !== undefined && final.trim() !== '') || files.length > 0) {
        publish(final !== undefined && final.trim() !== '' ? final : '', liveSession, changes, { presented: files })
      } else if (changes !== undefined) {
        say(room, { who: member.name, botId: member.id, kind: 'done', text: '', changes })
      }
    } else {
      if (reply === null) clearPresented(room.id, member.id)
      slot.status = reply === null ? 'cancelled' : typeof reply === 'string' ? 'passed' : 'missed'
      round.passed.push(member.name)
      if (changes !== undefined) say(room, { who: member.name, botId: member.id, kind: 'done', text: '', changes })
      if (reply?.missed) {
        say(room, { who: 'DS Bot', kind: 'notice', reason: 'missed', names: [member.name], about: member.id, minutes: Math.round(ROOM_REPLY_TIMEOUT_MS / 60000) })
      }
    }
    // A result the admin asked for reports its goal task; a failed model call puts it back.
    if (slot.status === 'posted' && slot.by === room.admin && (final !== undefined || files.length > 0)) rt.goalTaskReported?.(room.id, member.id)
    if (reply?.failure !== undefined) rt.goalTaskReset?.(room.id, member.id, 'Could not finish: its model call failed')

    // Hard-signal progress check on Bot-to-Bot calls (no round caps, no text heuristics).
    if (slot.workId !== undefined && slot.status === 'posted' && !hasPendingChildWork(slot.workId) && unreadChildResultsOf(slot.workId).length === 0) {
      const prog = checkProgressStagnation(room, slot.workId, {
        callerId: slot.by,
        calleeId: member.id,
        worked,
        text: final ?? '',
        changes,
      })
      if (prog.paused) {
        if (slot.exchangeId !== undefined) explicitCallsByExchange.delete(slot.exchangeId)
        return
      }
    }

    if (['posted', 'passed', 'failed', 'left', 'cancelled'].includes(slot.status)) {
      if (slot.exchangeId !== undefined) explicitCallsByExchange.delete(slot.exchangeId)
      if (slot.status === 'left') {
        await exitMemberRoomCalls(room, member.id, { round, signal })
      } else if (slot.workId !== undefined) {
        const handle = writableDb()
        const persisted = handle?.getWork(slot.workId)
        if (persisted && !isHeldRoomStatus(persisted.status) && !TERMINAL_STATUSES.has(persisted.status)) {
          const pendingChildren = hasPendingChildWork(slot.workId) || handle.listWaits({ workId: slot.workId, status: 'open' }).length > 0
          const answer = pendingChildren ? undefined : resumeRoomClarificationAnswer(slot.workId)
          const alreadyQueuedResume = round.slots.some(s => s !== slot && s.id === member.id && s.status === 'waiting' && s.workId === slot.workId && s.resumedUpstream === true)
          const unreadResults = (pendingChildren || alreadyQueuedResume) ? [] : unreadChildResultsOf(slot.workId)
          if (answer !== undefined) {
            await answer
          } else if (pendingChildren || alreadyQueuedResume) {
            // The delegating turn has ENDED and the work is parked on its pending
            // obligations: only now may a relay that resolves to nothing release it —
            // see `releaseOrphanedCallerWork`.
            noteTurnEndParked(slot.workId, {
              outcome: slot.status === 'posted' ? 'done' : slot.status === 'failed' ? 'failed' : 'stopped',
              text: final ?? '',
              seq: posted.at(-1),
              worked,
              ...(reply?.failure ? { error: reply.failure } : {}),
            })
            handle.parkWaiting?.(slot.workId)
          } else if (unreadResults.length > 0) {
            await resumeParentWithUnreadResults(room, member, persisted, { round, signal, unreadResults })
          } else {
            const outcome = slot.status === 'posted' ? 'done' : slot.status === 'failed' ? 'failed' : 'stopped'
            await settleRoomCallWork(room, slot.workId, outcome, {
              round,
              signal,
              member,
              text: final ?? '',
              seq: posted.at(-1),
              worked,
              ...(reply?.failure ? { error: reply.failure } : {}),
            })
          }
        }
      }
    } else if (slot.status === 'missed' && (!room.members.includes(member.id) || !activeInRoom(room, member.id))) {
      if (slot.exchangeId !== undefined) explicitCallsByExchange.delete(slot.exchangeId)
      if (slot.workId !== undefined) await settleRoomCallWork(room, slot.workId, 'stopped', { round, signal, member })
    }
    } finally {
      releaseActiveMember()
    }
  }

  const laterPosts = new Map()
  const finalizing = new Set()
  let disposed = false
  rt.roomActive = roomId => runningRound(roomId) !== undefined || finalizing.has(roomId)
  const roundRuns = new Map()
  rt.roomRounds = roomId => [...(roundRuns.get(roomId) ?? [])]
  const runningRound = roomId => [...rt.roomProgress.values()].find(round => round.roomId === roomId)
  // A post whose line landed after its round closed waits here for the next round, which
  // opens right away when nothing else is running. The line is already on the book, so the
  // post carries `logged` and the relay says it without numbering it again.
  const holdForNextRound = async (room, posts) => {
    laterPosts.set(room.id, [...(laterPosts.get(room.id) ?? []), ...posts])
    const open = [...rt.roomProgress.values()].find(other => other.roomId === room.id
      && other.closed !== true && other.abort?.signal.aborted !== true)
    if (open !== undefined || typeof rt.resolveAgent !== 'function') return
    // Resolve the agent before taking the queue: a post that lands while the lookup runs
    // would otherwise see an empty queue and open a second round of its own.
    const resolved = await rt.resolveAgent(rt.sessionOfRoom(room)).catch(() => undefined)
    if (resolved === undefined) return
    const later = laterPosts.get(room.id) ?? []
    if (later.length === 0 || finalizing.has(room.id)) return
    const claimed = [...rt.roomProgress.values()].some(other => other.roomId === room.id
      && other.closed !== true && other.abort?.signal.aborted !== true)
    if (claimed) return
    laterPosts.delete(room.id)
    startRound(room, later, resolved)
  }
  const stoppedFinishing = new Set()
  rt.stopRoomRound = (roomId) => {
    const round = runningRound(roomId)
    round?.abort.abort()
    if (finalizing.has(roomId)) stoppedFinishing.add(roomId)
    return round !== undefined || finalizing.has(roomId)
  }

  // Computes who an opening post addresses under the 3-way protocol:
  // - User message / kickoff / goal -> `invite`
  // - Explicit Bot `call`/`request` -> `call`
  // - Settled `result` -> wakes fixed caller ONLY
  // - `visible`/`note` / `quiet` / plain Bot message without explicit call -> `[]` (0 wakes)
  function openingCall(room, opener) {
    const everyone = room.members.map(rt.botOf).filter(Boolean)
    const members = everyone.filter(bot => bot.id !== opener.botId)
    const admin = members.find(bot => rt.isAdminOf(room, bot.id))
    const at = (speakers, kind = 'invite', ordered = false) => ({ speakers, kind, ordered })
    if (opener.kickoff) return at(admin ? [admin] : [], 'invite')
    if (opener.quiet) return at([], 'visible')
    if (opener.route) {
      if (isVisibleRoute(opener.route)) return at([], 'visible')
      if (isResultRoute(opener.route)) return at(addressedMembers(opener.route, everyone, opener.botId), 'result')
      if (isCallRoute(opener.route)) return at(explicitCallees(opener.route, everyone, opener.botId), opener.externalPost ? 'invite' : 'call', opener.route.ordered === true)
      if (isInviteRoute(opener.route)) return at(addressedMembers(opener.route, everyone, opener.botId), 'invite', opener.route.ordered === true)
    }
    if (opener.done || opener.stopped || opener.failed) {
      return at(members.filter(bot => bot.id === opener.askedBy), 'result')
    }
    if (opener.goal !== undefined) return at(admin ? [admin] : [], 'invite')

    // Bot-authored post without an explicit `call` or `result` envelope:
    // Only `post_to_group` carrying explicit `mentions` (non-notice request) can open work;
    // ordinary Bot replies / progress / late posts never parse body `@Name` into new wakes.
    if (opener.botId !== undefined) {
      if (opener.late || opener.progress) {
        return at(opener.askedBy ? members.filter(bot => bot.id === opener.askedBy) : [], opener.askedBy ? 'result' : 'visible')
      }
      const saved = mentionsOf(opener, everyone)
      if (saved !== undefined) {
        const postKind = opener.externalPost ? 'invite' : 'call'
        const found = saved.found.filter(bot => bot.id !== opener.botId)
        if (found.length > 0 && !saved.all) return at(found, postKind)
        if (saved.all && !opener.member) return at(members, postKind)
        if (opener.member) return at(found, postKind)
        if (room.mode === 'admin' && admin) return at([admin], postKind)
        const ordered = admin ? [admin, ...members.filter(bot => bot !== admin)] : members
        return at(ordered, postKind, ordered.length > 1)
      }
      return at([], 'visible')
    }

    // User message -> `invite`.
    const mentions = mentionsIn(opener.text ?? '', everyone, opener.references)
    const invite = resolveUserInvite({ members: everyone, adminId: room.admin, mode: room.mode, mentions })
    return at(addressedMembers(invite, everyone), 'invite', invite.ordered === true)
  }
  const openingSpeakers = (room, opener) => openingCall(room, opener).speakers

  function callPost(room, round, sender, text, extra) {
    if (round === undefined || round.closed || round.abort?.signal.aborted) {
      rt.warn?.('ds-bot: group %s callPost skipped for closed/aborted round (kind=%s)', room?.id, extra?.route?.kind ?? 'none')
      return 'closed'
    }
    if (isVisibleRoute(extra.route) && extra.route !== undefined) return false
    if (extra.failed !== undefined && !extra.askedBy) return false
    if (extra.resumed || (extra.stopped && !extra.askedBy)) return false
    const post = { ...extra, botId: sender.id, name: sender.name, text }
    const opened = openingCall(room, post)
    const { kind, ordered } = opened
    // A post deduped at admission carries its final speaker outcome: its deduped members
    // are never woken, even if the post queued into a running round, and nothing scans or
    // merges a second time.
    const admissionDuplicateIds = post.dedupAdmitted === true ? new Set((post.dedupDuplicateIds ?? []).filter(Boolean)) : undefined
    const speakers = admissionDuplicateIds === undefined
      ? opened.speakers
      : opened.speakers.filter(peer => !admissionDuplicateIds.has(peer.id))
    if (speakers.length === 0) {
      // Even with zero surviving speakers the relay resolved — clear its marker so a parent
      // parked on it re-evaluates instead of stranding (every target deduplicated: no child
      // work, no wait, no result will ever come from this relay).
      if (kind === 'call') clearPendingChildRelay(extra.parentWorkId ?? extra.parentBatchKey, extra.exchangeId)
      return admissionDuplicateIds !== undefined && admissionDuplicateIds.size > 0 ? 'duplicate' : false
    }
    if (kind === 'result') {
      const resultWorkId = extra.parentWorkId ?? extra.batch ?? extra.route?.callId ?? extra.route?.batch
      const resultWork = resultWorkId ? db()?.getWork(resultWorkId) : undefined
      const isNested = extra.resumeWorkId !== undefined || isCallWork(resultWork)
      if (!isNested && resultWorkId !== undefined && hasDeliveredResultWake(resultWorkId)) {
        return false
      }
      const resumeWorkId = extra.resumeWorkId ?? (isNested ? resultWorkId : undefined)
      const resumeBy = extra.resumeBy ?? (isNested ? resultWork?.meta?.callerBotId : undefined)
      const wake = extra.wakeSnapshot ?? wakeSnapshotOfParent(resultWorkId)
      const note = wake ? finishedNote(wake.names) : (extra.done ? `${sender.name} finished the work you asked for` : undefined)
      let scheduled = false
      for (const peer of speakers) {
        callIn(round, [peer], note, undefined, resumeWorkId !== undefined
          ? { ordered, resumeWorkId, resumeBy, activitySeq: extra.logged }
          : { ordered, resultOnly: true, activitySeq: extra.logged })
        if (wake !== undefined) giveResults(round, peer.id, wake, resumeWorkId, extra.throughSeq)
        if (attachResultWake(round, peer.id, {
          resultWorkId: !isNested ? resultWorkId : undefined,
          workId: resumeWorkId,
          pendingPost: {
            ...post,
            askedBy: peer.id,
            route: roomResult(peer.id, resultWorkId),
            ...(typeof extra.logged === 'number' ? { logged: extra.logged } : {}),
          },
        })) {
          scheduled = true
        }
      }
      if (!scheduled || round.closed || round.abort?.signal.aborted) {
        rt.warn?.('ds-bot: group %s result wake for %s was not scheduled on an open round', room?.id, resultWorkId ?? 'unknown')
        return 'closed'
      }
      expandScopedReports(room.id, sender.id, speakers)
      return true
    }
    if (kind === 'call') {
      const result = callIn(round, speakers, `${sender.name} delegated a task to you`, sender.id, {
        ordered,
        parentWorkId: extra.parentWorkId ?? extra.parentBatchKey,
        callerExchangeId: extra.callerExchangeId,
        follows: extra.route?.follows,
        returnAddress: extra.returnAddress,
        goalText: text,
        activitySeq: extra.logged,
        dedupExcludeExchangeId: extra.exchangeId,
      })
      // The relay resolved — after `callIn`'s transaction committed any real children, so
      // the orphan re-check can never beat child creation. Idempotent with the cold path.
      clearPendingChildRelay(extra.parentWorkId ?? extra.parentBatchKey, extra.exchangeId)
      if (result.cycle) return 'cycle'
      if (result.duplicate === true) return 'duplicate'
      // Only actually-admitted peers get report tracking, goal accounting and scoped-report
      // expansion: a duplicate peer already has its execution elsewhere and counts in neither.
      const duplicateIds = new Set((result.duplicates ?? []).map(item => item.peer?.id).filter(Boolean))
      const admittedSpeakers = duplicateIds.size === 0 ? speakers : speakers.filter(peer => !duplicateIds.has(peer.id))
      expandScopedReports(room.id, sender.id, admittedSpeakers)
      if (rt.isAdminOf(room, sender.id)) for (const peer of admittedSpeakers) rt.goalTaskWorking?.(room.id, peer.id)
      if (extra.reportBack) trackScopedReport(room, sender, extra, admittedSpeakers.map(peer => peer.id))
      return true
    }
    // `invite`: a Bot-authored post that names members still asks for their work, so the
    // same-task admission dedup applies before anyone is woken (#2551: a private delegation
    // plus a group `@Bot` repeat started the same Bot twice). A member already executing
    // this exact task is not woken; its input merged into that single execution inside
    // `dedupeInviteSpeakers`. Duplicates count in neither goal accounting nor scoped-report
    // expansion, exactly as on the `call` path. A post deduped at admission reuses that
    // single outcome instead of scanning and merging again.
    const deduped = admissionDuplicateIds !== undefined
      ? { speakers, duplicates: [] }
      : dedupeInviteSpeakers(room, sender.id, speakers, text, { excludeExchangeId: extra.exchangeId, fullText: extra.fullText, files: extra.files })
    const admittedSpeakers = deduped.speakers
    if (admittedSpeakers.length === 0) {
      return deduped.duplicates.length > 0 ? 'duplicate' : true
    }
    // `by` is undefined for an invite even though a Bot posted it: no `openRoomCall` work
    // opens, so the invite registers its input for reverse-direction dedup instead — with
    // the poster's identity, so a private Bot's invite matches only for the poster.
    callIn(round, admittedSpeakers, `${sender.name} invited you to reply`, undefined, { ordered, inviteText: extra.fullText ?? text, invitePosterId: sender.id, activitySeq: extra.logged })
    if (rt.isAdminOf(room, sender.id)) for (const peer of admittedSpeakers) rt.goalTaskWorking?.(room.id, peer.id)
    expandScopedReports(room.id, sender.id, admittedSpeakers)
    if (extra.reportBack) trackScopedReport(room, sender, extra, admittedSpeakers.map(peer => peer.id))
    return deduped.duplicates.length > 0 ? { ok: true, duplicates: deduped.duplicates } : true
  }

  async function joinRound(room, running, posts, agent) {
    // The posts left every scanned queue the moment `group_relay` dequeued them, but the
    // round that decides them admits nothing durable before this function returns: they are
    // visible to admission dedup under the owner key of the round lane the whole way —
    // noted BEFORE the `await` below, so even the wait for a still-starting round (and the
    // save inside this function) never opens a visibility gap.
    noteDequeuedPosts(running, room.id, posts)
    let round
    try {
      round = running.starting ? await running.ready : running
      if (round === undefined) {
        const current = runningRound(room.id)
        if (current !== undefined) {
          // Hand the lane to the round the recursion re-notes it under: no leaked entries
          // under the dead starter key, no visibility gap in between.
          rekeyDequeuedPosts(running, current)
          return joinRound(room, current, posts, agent)
        }
        sweepDequeuedPosts(running)
        if (finalizing.has(room.id)) laterPosts.set(room.id, [...(laterPosts.get(room.id) ?? []), ...posts])
        else startRound(room, posts, agent ?? await rt.resolveAgent(rt.sessionOfRoom(room)))
        return
      }
      if (round.closed || round.abort?.signal.aborted) {
        // Back into a scanned queue: release the dequeue-time lane first so the transfer is
        // never double-counted or invisible.
        sweepDequeuedPosts(running)
        laterPosts.set(room.id, [...(laterPosts.get(room.id) ?? []), ...posts])
        return
      }
      // The lane moves onto the round that owns the posts now; the sweep in this round's
      // finalization retires whatever the loop below never durably decided.
      rekeyDequeuedPosts(running, round)
    } catch (error) {
      sweepDequeuedPosts(running)
      throw error
    }
    try {
    const members = room.members.map(rt.botOf).filter(Boolean)
    for (const post of posts) {
      if (post.logged !== undefined || isStoppedRelay(post)) continue
      const resumedIds = post.resumedWorkIds ?? takePendingResumedWorks(post.exchangeId)
      if (post.resumedPause === true || resumedIds !== undefined) {
        for (const wId of resumedIds ?? []) {
          const work = getRoomWork(wId)
          const peer = work ? rt.botOf(work.botId) : undefined
          if (peer && room.members.includes(peer.id)) {
            callIn(round, [peer], 'the user continued after a pause', work.meta?.callerBotId, {
              existingChildren: new Map([[peer.id, work.workId]]),
              userOriginated: true,
            })
          }
        }
        continue
      }
      const own = round.kickoff || post.kickoff || post.goal !== undefined || post.images !== undefined || (post.references?.length ?? 0) > 0
      if (own) {
        // Back into a scanned queue: leave the in-flight lane before the transfer, so the
        // post is never double-counted (or invisible) while it moves.
        clearDequeuedPost(round, room.id, post)
        laterPosts.set(room.id, [...(laterPosts.get(room.id) ?? []), post])
        continue
      }
      const sender = post.botId === undefined ? undefined : rt.botOf(post.botId)
      if (sender !== undefined) {
        const text = [post.text, ...(post.files ?? []).map(fileLine)].filter(Boolean).join('\n')
        let loggedSeq
        if (post.failed !== undefined) round.failed.push(sender.name)
        else if (post.resumed || post.stopped || post.done) {
          loggedSeq = say(room, { who: sender.name, botId: sender.id, kind: post.done ? 'done' : post.stopped ? 'stopped' : post.again ? 'cut' : 'resumed', text: '', ...(post.changes === undefined ? {} : { changes: post.changes }) })?.seq
        } else {
          const presented = presentedFiles(post.presented)
          loggedSeq = say(room, { who: sender.name, botId: sender.id, text, exchangeId: post.exchangeId, ...(post.route ? { route: post.route } : {}), ...(post.files === undefined ? {} : { files: post.files }), ...(post.externalPost === true && post.fullText !== undefined ? { overflow: true } : {}), ...(presented.length > 0 ? { presented } : {}), ...(post.claims === undefined ? {} : { claims: post.claims }), ...(post.changes === undefined ? {} : { changes: post.changes }), ...(post.duration === undefined ? {} : { duration: post.duration }), session: true, ...(post.late !== true && post.progress !== true ? { openingPost: true } : {}) }, undefined, { externalPost: post.externalPost === true })?.seq
        }
        const postWithSeq = typeof loggedSeq === 'number' ? { ...post, logged: loggedSeq } : post
        const callOutcome = callPost(room, round, sender, post.text ?? '', postWithSeq)
        if (callOutcome === 'closed') {
          clearDequeuedPost(round, room.id, post)
          laterPosts.set(room.id, [...(laterPosts.get(room.id) ?? []), postWithSeq])
          continue
        }
        settleQueuedReportInRound(room, post)
        clearDequeuedPost(round, room.id, post)
        continue
      }
      if (post.botId !== undefined) continue
      noteRoomUserOrigin(room, viaIsIm(post.via) ? rt.captureImOrigin?.(rt.sessionOfRoom(room)) : undefined)
      const text = [post.text, ...(post.files ?? []).map(fileLine)].filter(Boolean).join('\n')
      const record = say(room, { who: 'User', text, ...(post.files === undefined ? {} : { files: post.files }), ...(post.via === undefined ? {} : { via: post.via }), session: true, ...(post.eventSeq !== undefined ? { eventSeq: post.eventSeq } : {}), ...(post.eventSession !== undefined ? { eventSession: post.eventSession } : {}), ...(post.messageId !== undefined ? { messageId: post.messageId } : {}) }, post.references)
      round.userMessage = true
      rt.goalUserMessage?.(room.id)
      const mentions = mentionsIn(post.text ?? '', members)
      const invite = resolveUserInvite({ members, adminId: room.admin, mode: room.mode, mentions })
      callIn(round, addressedMembers(invite, members), mentions.all || mentions.found.length > 0 ? 'the user mentioned you' : 'new message from the user', undefined, { ordered: invite.ordered === true, inviteText: post.text ?? '', userOriginated: true, activitySeq: record?.seq })
      resumePausedRoomWorks(room, round, { reason: 'user_message' })
      clearDequeuedPost(round, room.id, post)
    }
    round.nudge?.()
    await rt.save()
    } finally {
      // Any post still in the lane here was never durably decided (resumed-pause relays,
      // unknown senders, dropped Bot posts): release it — a re-delivery re-enters through
      // the scanned queues on its own.
      sweepDequeuedPosts(round)
    }
  }

  const DISPOSE_ROUND_WAIT_MS = 2_000
  // Rounds stop with the plugin.
  ctx.effect(() => () => {
    disposed = true
    presented.clear()
    explicitCallsByExchange.clear()
    pendingResumedRoomWorks.clear()
    for (const off of adoptedRoomMonitors.values()) {
      try { off() } catch { /* ignore */ }
    }
    adoptedRoomMonitors.clear()
    laterPosts.clear()
    const active = [...roundRuns.values()].flatMap(runs => [...runs])
    for (const round of rt.roomProgress.values()) round.abort?.abort()
    if (active.length === 0) return rt.ledger?.flush?.()
    let timer
    const bounded = Promise.race([
      Promise.allSettled(active),
      new Promise((resolve) => {
        timer = setTimeout(resolve, DISPOSE_ROUND_WAIT_MS)
        timer.unref?.()
      }),
    ]).finally(() => clearTimeout(timer))
    return bounded.then(() => rt.ledger?.flush?.())
  }, 'ds-bot: group rounds')

  // DSH's present tool records the files a member delivers in the member's own group
  // Session, which the group chat does not show (#975). Keyed by (roomId, botId) so
  // files survive a member Session that moves to a fresh part mid-turn. A path named
  // again keeps its last description and locator, as in DSH's own cards.
  const presented = new Map()
  const presentedKey = (roomId, botId) => `${roomId}/${botId}`
  ctx.on('session/event', (session, event) => {
    if (event?.type !== 'deliverables/presented') return
    const owner = rt.groupOwners.get(session?.id)
    if (owner === undefined) return
    const key = presentedKey(owner.roomId, owner.botId)
    const files = new Map((presented.get(key) ?? []).map(file => [file.path, file]))
    const incoming = Array.isArray(event.data?.files) ? event.data.files : []
    for (let index = 0; index < incoming.length; index += 1) {
      const file = incoming[index]
      if (typeof file?.path !== 'string' || file.path.trim() === '') continue
      files.delete(file.path)
      files.set(file.path, {
        path: file.path,
        ...(typeof file.description === 'string' && file.description !== '' ? { description: file.description } : {}),
        ...(typeof session?.id === 'string' && session.id !== '' ? { sessionId: session.id } : {}),
        ...(Number.isInteger(event.seq) ? { seq: event.seq } : {}),
        index,
      })
    }
    if (files.size > 0) presented.set(key, [...files.values()])
  })
  const clearPresented = (roomId, botId) => {
    if (typeof roomId !== 'string' || roomId === '') return
    if (botId !== undefined) {
      presented.delete(presentedKey(roomId, botId))
      return
    }
    const prefix = `${roomId}/`
    for (const key of presented.keys()) {
      if (key.startsWith(prefix)) presented.delete(key)
    }
  }
  rt.clearGroupPresented = (sessionIdOrRoomId, botId) => {
    if (botId !== undefined) { clearPresented(sessionIdOrRoomId, botId); return }
    const owner = rt.groupOwners.get(sessionIdOrRoomId)
    if (owner !== undefined) clearPresented(owner.roomId, owner.botId)
  }
  async function takePresented(roomId, botId) {
    const key = presentedKey(roomId, botId)
    const raw = presented.get(key)
    if (raw === undefined || raw.length === 0) return []
    presented.delete(key)
    const safe = []
    for (const file of raw) {
      const resolved = await (rt.realBeyond?.(file.path) ?? rt.real?.(file.path) ?? Promise.resolve(file.path))
      if (resolved && await rt.inData?.(resolved)) continue
      if (await rt.isPrivatePathBlocked?.(resolved ?? file.path, botId)) continue
      safe.push(file)
    }
    return safe
  }

  function startRound(room, queued, agent, key = randomUUID(), anchor) {
    const controller = new AbortController()
    const holder = { roomId: room.id, slots: [], starting: true, abort: controller, ...(anchor !== undefined ? { anchor } : {}) }
    holder.ready = new Promise((resolve) => { holder.settle = resolve })
    rt.roomProgress.set(key, holder)
    rt.publishFeed?.('live', {})
    const run = runRoundFrom(room, queued, agent, key, controller.signal, holder)
      .catch(error => rt.warn('ds-bot: group round in %s failed: %s', room.name, error))
      .finally(() => {
        // Always release the holder's dequeued-posts lane even if opening steps (e.g.
        // imagesForGroup or the initial `rt.save()`) reject before `runRound`'s try/finally.
        sweepDequeuedPosts(holder)
        holder.settle(undefined)
        if (rt.roomProgress.get(key) === holder) {
          rt.roomProgress.delete(key)
          rt.publishFeed?.('live', {})
        }
      })
    const runs = roundRuns.get(room.id) ?? new Set()
    runs.add(run)
    roundRuns.set(room.id, runs)
    void run.finally(() => {
      runs.delete(run)
      if (runs.size === 0 && roundRuns.get(room.id) === runs) roundRuns.delete(room.id)
    })
    return run
  }

  async function runRoundFrom(room, queued, agent, key, signal, holder) {
    const filtered = queued.filter(post => !isStoppedRelay(post))
    if (queued.length > 0 && filtered.length === 0) return
    const posts = filtered.length > 0 ? filtered : [{ text: '' }]
    // Every post this round took out of the queues is visible to admission dedup from THIS
    // moment — before the first `await` in the opening pipeline — until its child works /
    // invites are durably registered (or the round closes without ever admitting it).
    noteDequeuedPosts(holder, room.id, posts)
    for (const post of [...posts]) {
      if (post.goal === 'nudge' || post.goal === 'resume') {
        if (room.goal?.id !== post.goalId || room.goal.status !== 'active' || (post.goal === 'nudge' && room.goal.idle === true)) posts.splice(posts.indexOf(post), 1)
      } else if (post.goal === 'draft' && (room.goal?.id !== post.goalId || room.goal.status !== 'drafting')) {
        delete post.goal
        delete post.goalId
      }
    }
    const startSeq = Math.min(room.seq + 1, ...posts.map(post => post.logged).filter(seq => typeof seq === 'number'))
    const event = item => item.failed || item.resumed || item.stopped || item.done || item.resumedPause || pendingResumedRoomWorks.has(item.exchangeId) || item.goal === 'nudge' || item.goal === 'resume'
    const userPost = post => post.botId === undefined && post.kickoff !== true && !event(post)
    const stoppedOnly = posts.length > 0 && posts.every(item => event(item) && item.stopped === true && item.askedBy === undefined)

    for (const post of posts.filter(item => !item.kickoff && !event(item) && item.logged === undefined)) {
      const readings = post.images === undefined ? [] : await rt.imagesForGroup(post.images, rt.sessionOfRoom(room))
      const text = [post.text, ...readings, ...(post.files ?? []).map(fileLine)].filter(Boolean).join('\n')
      const who = post.botId ? rt.botOf(post.botId)?.name ?? post.name ?? 'Bot' : 'User'
      const presented = presentedFiles(post.presented)
      say(room, {
        who,
        ...(post.botId ? { botId: post.botId } : {}),
        ...(post.botId && post.exchangeId ? { exchangeId: post.exchangeId } : {}),
        ...(post.route ? { route: post.route } : {}),
        text,
        ...(post.eventSeq === undefined ? {} : { eventSeq: post.eventSeq }),
        ...(post.eventSession === undefined ? {} : { eventSession: post.eventSession }),
        ...(post.images === undefined ? {} : { images: post.images }),
        ...(post.files === undefined ? {} : { files: post.files }),
        ...(post.externalPost === true && post.fullText !== undefined ? { overflow: true } : {}),
        ...(presented.length > 0 ? { presented } : {}),
        ...(post.via === undefined ? {} : { via: post.via }),
        ...(post.claims === undefined ? {} : { claims: post.claims }),
        ...(post.changes === undefined ? {} : { changes: post.changes }),
        ...(post.duration === undefined ? {} : { duration: post.duration }),
        ...(post.goal === 'draft' ? {} : { session: true }),
        ...(post.botId !== undefined && post.late !== true && post.progress !== true ? { openingPost: true } : {}),
      }, post.references, { externalPost: post.externalPost === true })
      post._afterSeq = room.seq + 1
    }
    await rt.save()

    const userPosts = posts.filter(userPost)
    const hasUserPost = userPosts.length > 0
    if (hasUserPost) {
      const roomIm = rt.captureImOrigin?.(rt.sessionOfRoom(room))
      for (const post of userPosts) noteRoomUserOrigin(room, viaIsIm(post.via) ? roomIm : undefined)
      rt.goalUserMessage?.(room.id)
    }

    const open = posts.filter(post => post.called !== true)
    const references = posts.flatMap(post => post.references ?? [])
    const everyone = room.members.map(rt.botOf).filter(Boolean)
    const admin = everyone.find(bot => rt.isAdminOf(room, bot.id))
    const kickoff = !hasUserPost && open.some(post => post.kickoff === true)
    const callsNobody = post => post.member === true && openingSpeakers(room, post).length === 0
    const goalNudge = !hasUserPost && !open.some(post => !event(post) && !callsNobody(post)) && open.some(post => post.goal === 'nudge')
    const goalResume = open.some(post => post.goal === 'resume')

    const round = {
      roomId: room.id,
      members: room.members,
      startSeq,
      goalRevision: room.goal?.revision,
      ...(hasUserPost ? { userMessage: true } : {}),
      ...(kickoff ? { kickoff: true } : {}),
      ...(goalNudge ? { goalNudge: true } : {}),
      ...(goalResume ? { goalResume: true } : {}),
      ...(stoppedOnly ? { stoppedOnly: true } : {}),
      ...(references.length > 0 ? { references, shown: [] } : {}),
      slots: [],
      batches: 0,
      from: startSeq,
      ...(holder.anchor !== undefined ? { anchor: holder.anchor } : {}),
      abort: holder.abort,
      passed: [],
      failed: [],
      started: [],
    }

    const postIsActionable = (post) => {
      if (post.resumedPause === true || pendingResumedRoomWorks.has(post.exchangeId)) return true
      if (isVisibleRoute(post.route) && post.route !== undefined) return post.reportBack === true
      if (post.kickoff) return kickoff
      if (post.goal === 'nudge') return goalNudge
      if (post.goal !== undefined) return true
      if (post.reportBack === true && rt.botOf(post.botId) !== undefined) return true
      if (event(post)) return openingSpeakers(room, post).length > 0
      if (callsNobody(post)) return false
      return openingSpeakers(room, post).length > 0
    }

    const actionable = open.filter(postIsActionable)
    // A relay whose targets all became undeliverable while it queued (the target left the
    // group, its Session died, or the post otherwise lost every speaker) resolves to
    // NOTHING: no slot is ever armed for it, so the actionable loop below never runs for it
    // — and its parent would wait forever on a pending relay that silently vanished. Clear
    // every dropped/filtered zero-target relay right here; NEVER filter out a relay with a
    // `callerWorkId` without clearing its pending entry and re-checking parent settlement.
    for (const post of open) {
      if (actionable.includes(post)) continue
      const poster = post.botId === undefined ? undefined : rt.botOf(post.botId)
      if (poster === undefined) continue
      if (openingCall(room, post).kind !== 'call') continue
      const droppedRelayParent = post.parentWorkId ?? post.parentBatchKey
      if (droppedRelayParent !== undefined) clearPendingChildRelay(droppedRelayParent, post.exchangeId)
    }
    const multiPost = actionable.length > 1
    for (const post of actionable) {
      // The pipeline below decides this post synchronously end to end (no `await` inside
      // the loop): clearing it from the in-flight lane first can never open a visibility
      // gap, and every `continue` inside the loop still drops it exactly once.
      clearDequeuedPost(holder, room.id, post)
      const resumedIds = post.resumedWorkIds ?? takePendingResumedWorks(post.exchangeId)
      if (post.resumedPause === true || resumedIds !== undefined) {
        for (const wId of resumedIds ?? []) {
          const work = getRoomWork(wId)
          const peer = work ? rt.botOf(work.botId) : undefined
          if (peer && room.members.includes(peer.id)) {
            callIn(round, [peer], 'the user continued after a pause', work.meta?.callerBotId, {
              existingChildren: new Map([[peer.id, work.workId]]),
              userOriginated: true,
            })
          }
        }
        continue
      }
      const poster = post.botId === undefined ? undefined : rt.botOf(post.botId)
      const opened = openingCall(room, post)
      const afterSeq = post._afterSeq ?? (typeof post.logged === 'number' ? post.logged + 1 : startSeq)
      const { kind, ordered } = opened
      // A post deduped at admission carries its final speaker outcome: its deduped members
      // are never woken, however long the post queued, and nothing is scanned or merged
      // a second time (the admission-time merge is the single one).
      const admissionDuplicateIds = post.dedupAdmitted === true ? new Set((post.dedupDuplicateIds ?? []).filter(Boolean)) : undefined
      const speakers = admissionDuplicateIds === undefined
        ? opened.speakers
        : opened.speakers.filter(peer => !admissionDuplicateIds.has(peer.id))
      let admittedSpeakersForPost
      // The queued-relay marker clears whether or not any speaker survived: a post whose
      // every target was deduplicated (at admission or in `openRoomCall` below) opens NO
      // child work, and the parent must not keep waiting on a relay that resolved to
      // nothing. Clearing happens AFTER `callIn` — its transaction registers real children
      // first — so the orphan re-check never beats the child creation.
      const relayParentId = kind === 'call' && poster !== undefined ? (post.parentWorkId ?? post.parentBatchKey) : undefined
      if (speakers.length > 0) {
        const postNote = post.kickoff ? 'the group was just created'
          : post.goal === 'draft' ? 'the user wants to set a goal for this group'
          : post.goal === 'nudge' ? 'goal check'
          : post.goal === 'resume' ? 'the user resumed the goal'
          : post.done ? `${post.name ?? 'a member'} finished the work you asked for`
          : undefined
        if (kind === 'result') {
          const resultWorkId = post.parentWorkId ?? post.batch ?? post.route?.callId ?? post.route?.batch
          const resultWork = resultWorkId ? db()?.getWork(resultWorkId) : undefined
          const isNested = post.resumeWorkId !== undefined || isCallWork(resultWork)
          if (!isNested && resultWorkId !== undefined && hasDeliveredResultWake(resultWorkId)) {
            continue
          }
          const resumeWorkId = post.resumeWorkId ?? (isNested ? resultWorkId : undefined)
          const resumeBy = post.resumeBy ?? (isNested ? resultWork?.meta?.callerBotId : undefined)
          const wake = post.wakeSnapshot ?? wakeSnapshotOfParent(resultWorkId)
          const note = wake ? finishedNote(wake.names) : postNote
          for (const member of speakers) {
            callIn(round, [member], note, undefined, resumeWorkId !== undefined
              ? { ordered, resumeWorkId, resumeBy }
              : { ordered, resultOnly: true })
            if (wake !== undefined) giveResults(round, member.id, wake, resumeWorkId, post.throughSeq)
            attachResultWake(round, member.id, {
              resultWorkId: !isNested ? resultWorkId : undefined,
              workId: resumeWorkId,
              pendingPost: {
                ...post,
                askedBy: member.id,
                route: roomResult(member.id, resultWorkId),
                ...(typeof post.logged === 'number'
                  ? { logged: post.logged }
                  : typeof post._afterSeq === 'number'
                    ? { logged: post._afterSeq - 1 }
                    : {}),
              },
            })
          }
        } else if (kind === 'call' && poster !== undefined) {
          const callParentId = post.parentWorkId ?? post.parentBatchKey
          const callResult = callIn(round, speakers, postNote ?? `${poster.name} delegated a task to you`, poster.id, {
            ordered,
            parentWorkId: callParentId,
            callerExchangeId: post.callerExchangeId,
            follows: post.route?.follows,
            returnAddress: post.returnAddress,
            goalText: post.text,
            activitySeq: afterSeq - 1,
            dedupExcludeExchangeId: post.exchangeId,
          })
          if (relayParentId !== undefined) clearPendingChildRelay(relayParentId, post.exchangeId)
          // Only actually-admitted peers count for goal accounting and scoped reports:
          // a duplicate peer's execution lives elsewhere and was never scheduled here.
          const duplicateIds = new Set((callResult?.duplicates ?? []).map(item => item.peer?.id).filter(Boolean))
          admittedSpeakersForPost = duplicateIds.size === 0 ? speakers : speakers.filter(member => !duplicateIds.has(member.id))
          if (rt.isAdminOf(room, poster.id)) for (const member of admittedSpeakersForPost) rt.goalTaskWorking?.(room.id, member.id)
          expandScopedReports(room.id, poster.id, admittedSpeakersForPost)
        } else if (poster !== undefined && admissionDuplicateIds === undefined) {
          // A Bot-authored invite inside a round: dedupe before anyone is woken, exactly as
          // `callPost` does — a post that queued for a cold round carries its admission-time
          // outcome (`dedupAdmitted`), so its speakers are already final and nothing merges twice.
          const deduped = dedupeInviteSpeakers(room, poster.id, speakers, post.text ?? '', { excludeExchangeId: post.exchangeId, fullText: post.fullText, files: post.files })
          // The speakers this invite arms execute the post's task with no work row of their
          // own: register the invite's input (text + poster) so private-DM admission dedup
          // sees the execution while it runs — Bot-authored cold-round posts dequeue exactly
          // here, and without registration a repeat private delegation re-ran the task.
          callIn(round, deduped.speakers, postNote ?? 'new message in the group', undefined, { ordered, inviteText: post.fullText ?? post.text ?? '', invitePosterId: poster.id, activitySeq: afterSeq - 1 })
          if (rt.isAdminOf(room, poster.id)) {
            for (const member of deduped.speakers) rt.goalTaskWorking?.(room.id, member.id)
          }
          expandScopedReports(room.id, poster.id, deduped.speakers)
        } else {
          // The speakers this invite arms — including every SURVIVOR of a partially deduped
          // cold-round post (`dedupAdmitted` arrived here without passing through
          // `dedupeInviteSpeakers` again) — execute the post's task with no work row of
          // their own: register the invite with its poster identity so the original
          // poster's private-DM admission dedup sees the execution while it runs.
          callIn(round, speakers, postNote ?? 'new message in the group', undefined, {
            ordered,
            inviteText: post.fullText ?? post.text ?? '',
            activitySeq: afterSeq - 1,
            ...(poster !== undefined ? { invitePosterId: poster.id } : {}),
            ...(userPost(post) || post.goal === 'draft' || post.goal === 'resume' ? { userOriginated: true } : {}),
          })
          if (poster !== undefined && rt.isAdminOf(room, poster.id)) {
            for (const member of speakers) rt.goalTaskWorking?.(room.id, member.id)
          }
          if (poster !== undefined) expandScopedReports(room.id, poster.id, speakers)
        }
      }
      if (relayParentId !== undefined && speakers.length === 0) clearPendingChildRelay(relayParentId, post.exchangeId)
      if (post.reportBack && poster !== undefined) {
        if (multiPost) trackScopedReport(room, poster, post, (admittedSpeakersForPost ?? speakers).map(member => member.id), afterSeq)
        else trackRoundReport(room, post, afterSeq)
      }
      admittedSpeakersForPost = undefined
    }

    if (hasUserPost) resumePausedRoomWorks(room, round, { reason: 'user_message' })
    if (round.batches === 0) round.batches = 1

    const soleAdmin = room.mode === 'admin' && admin !== undefined
      && !kickoff && !open.some(post => post.goal !== undefined)
      && hasUserPost
      && round.slots.length === 1 && round.slots[0].id === admin.id
      && round.slots[0].by === undefined && round.slots[0].finished === undefined
    if (soleAdmin) round.soleAdmin = { id: admin.id, name: admin.name, color: admin.color }

    for (const post of posts.filter(item => item.failed && item.logged === undefined)) {
      round.failed.push(rt.botOf(post.botId)?.name ?? post.name)
    }
    for (const post of posts.filter(item => (item.resumed || item.stopped || item.done) && item.logged === undefined)) {
      const name = rt.botOf(post.botId)?.name ?? post.name
      const kind = post.done ? 'done' : post.stopped ? 'stopped' : post.again ? 'cut' : 'resumed'
      say(room, { who: name, botId: post.botId, kind, text: '', ...(post.changes === undefined ? {} : { changes: post.changes }) })
    }
    if (posts.some(post => post.resumed || post.stopped || post.done)) await rt.save()

    rt.roomProgress.set(key, round)
    holder.settle(round)
    try {
      await runRound(room, round, signal, agent)
    } catch (error) {
      rt.warn('ds-bot: group round in %s stopped: %s', room.name, error)
    } finally {
      // Invites this round never consumed (a member left, its Session failed, or the round
      // ended before the slot spoke) are no execution at all: their entries retire with the
      // round instead of blocking later admissions forever.
      dropRoundInvites(round)
      // Nothing this round dequeued may outlive it in the scan lane: posts the pipeline
      // dropped before admitting are simply gone (a re-delivery re-enters through
      // `laterPosts` / the queues, which are scanned on their own).
      sweepDequeuedPosts(holder)
      // If a waiting result-wake slot never started before the round closed naturally, carry
      // its post into the next round so the caller wake is never lost on a close race (#2695).
      const carriedSynthesisWorks = new Set()
      if (!signal.aborted && !stoppedFinishing.has(room.id) && !disposed && rt.roomOf(room.id) === room) {
        const undeliveredResults = []
        for (const slot of round.slots) {
          if (slot.status !== 'waiting') continue
          if (!Array.isArray(slot.pendingResultPosts) || slot.pendingResultPosts.length === 0) continue
          for (const pending of slot.pendingResultPosts) {
            const rwId = pending.parentWorkId ?? pending.batch ?? pending.route?.callId ?? pending.route?.batch
            if (pending.resumeWorkId === undefined && rwId !== undefined && hasDeliveredResultWake(rwId)) continue
            if (pending.resumeWorkId !== undefined) carriedSynthesisWorks.add(pending.resumeWorkId)
            undeliveredResults.push(pending)
          }
          slot.pendingResultPosts = []
        }
        if (undeliveredResults.length > 0) {
          laterPosts.set(room.id, [...(laterPosts.get(room.id) ?? []), ...undeliveredResults])
        }
      }
      // Release any un-delivered synthesis wake generation that was NOT carried into `laterPosts`
      // (e.g. aborted round or pre-delivery slot failure), so a later rescan is never suppressed (#2695).
      for (const slot of round.slots) {
        if (slot.resumedUpstream !== true || slot.deliveredResultWake === true) continue
        if (slot.workId === undefined || carriedSynthesisWorks.has(slot.workId)) continue
        if (Number.isInteger(slot.throughSeq) && slot.throughSeq > 0) {
          releaseSynthesisWake(slot.workId, slot.throughSeq)
        }
      }
      finalizing.add(room.id)
      rt.roomProgress.delete(key)
      round.to = room.seq
      rt.ledger.append(bookOf(room.id), { event: 'round', from: round.from, to: round.to, passed: round.passed, failed: round.failed, ...(signal.aborted ? { stopped: true } : {}), time: Date.now() })
    }
    try {
      if (signal.aborted) {
        for (const turn of round.started) {
          void rt.stopRoomTurn?.(room.sessions?.[turn.botId] ?? turn.sessionId, turn.exchangeId)
            ?.catch(error => rt.warn('ds-bot: stopping a turn of the round in %s failed: %s', room.name, error))
        }
      } else if (!disposed && rt.goalDrive !== undefined) {
        // A round that ends with an active goal and nothing running may wake the admin.
        try {
          await rt.goalDrive(room, round)
        } catch (error) {
          rt.warn('ds-bot: goal check in %s failed: %s', room.name, error)
        }
      }
      recordRoundOnReports(room, round, { aborted: signal.aborted })
      await rt.save()
    } finally {
      finalizing.delete(room.id)
      const later = laterPosts.get(room.id) ?? []
      const stopped = stoppedFinishing.delete(room.id)
      if (!signal.aborted && !stopped && !disposed && later.length > 0 && rt.roomOf(room.id) === room) {
        laterPosts.delete(room.id)
        startRound(room, later, agent)
      } else if (!disposed) {
        rt.publishFeed?.('live', {})
        void settleRoomReports(room.id).catch(error => rt.warn('ds-bot: settling reports in %s failed: %s', room.name, error))
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Group tools (`group_relay`, `read_own_chat`, `read_group_chat`).

  rt.teamTools.push(defineTool({
    name: 'group_relay',
    description: 'Group chat relay only. Deliver the latest user message to the Bots it calls in this group chat, and collect their replies.',
    parameters: {
      roundId: { type: 'string', description: 'Unique id of this relay round' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    async execute(_args, exec) {
      await rt.load()
      let room = rt.roomOf(exec.agent?.id)
      if (room === undefined) {
        const past = rt.pastOwners?.get(exec.agent?.id)
        if (past !== undefined && past.botId === undefined && past.roomId !== undefined) {
          room = rt.roomOf(past.roomId)
        }
      }
      if (room === undefined || rt.deletingRooms?.has(room.id)) return JSON.stringify({ error: 'Not a group chat' })
      ensureRoomLog(room)
      const queued = rt.roomInbox.get(room.id) ?? []
      rt.roomInbox.delete(room.id)
      const from = Math.min(room.seq + 1, ...queued.map(post => post.logged).filter(seq => typeof seq === 'number'))
      const anchor = randomUUID()
      rt.ledger.append(bookOf(room.id), { event: 'anchor', id: anchor, from, time: Date.now() })
      const running = runningRound(room.id)
      if (running !== undefined) await joinRound(room, running, queued, exec.agent)
      else if (finalizing.has(room.id)) laterPosts.set(room.id, [...(laterPosts.get(room.id) ?? []), ...queued])
      else {
        const left = laterPosts.get(room.id) ?? []
        laterPosts.delete(room.id)
        startRound(room, [...left, ...queued], exec.agent, exec.callId, anchor)
      }
      if (typeof rt.yieldToolTurn === 'function') rt.yieldToolTurn(exec, 'group_relay')
      else exec.concludeTurn?.()
      return JSON.stringify({ from, anchor })
    },
  }))

  rt.teamTools.push(defineTool({
    name: 'read_own_chat',
    description: 'Explore your own saved history archive (private chat parts, your own background tasks via `task`, or your own earlier parts in a joined group via `group`), including earlier parts and condensed messages. Supports: `view: "overview"` (catalog of all parts, counts, handoff notes, background tasks, and groups), `query` (full-text search across messages and/or tool calls via `scope`), `view: "tools"` or `tool`/`file`/`only_errors` (search past tool calls, file history, and errors to find `call_id`s), `view: "browse"` or `before_seq`/`after_seq` (sequential pagination through any part, optionally with `include_tools: true`), `around` + `offset` (read around an anchor and paginate past long messages), `part` alone (closing handoff note of that part), and `call_id` + `offset` (full saved output of any tool call). In a group chat, looking outside that group is visible to the group, so share only what the group needs.',
    parameters: {
      view: { type: 'string', enum: ['overview', 'browse', 'tools'], description: '"overview": catalog of parts (counts, notes), background tasks, and groups; "browse": paginate sequentially through a part; "tools": search or list past tool calls and outputs' },
      query: { type: 'string', description: 'Words to look for, separated by spaces. Matches all words first, then best partial matches. Omit to read latest messages or list filtered tool calls' },
      scope: { type: 'string', enum: ['messages', 'tools', 'all'], description: 'What `query` searches: "messages" (default), "tools" (tool names, args, file paths, and outputs), or "all" (both)' },
      around: { type: 'string', description: 'An anchor from an earlier result, such as "part 2 #1234": shows that message in full and nearby messages; also pins `call_id` pagination' },
      part: { type: 'integer', description: 'Part number: alone shows that part\'s closing handoff note; combined with `query`, `view`, `before_seq`/`after_seq`, `tool`, `file`, or `only_errors` restricts the query to that part' },
      before_seq: { type: 'integer', description: 'Paginate backwards through a part: read messages before this seq (oldest first)' },
      after_seq: { type: 'integer', description: 'Paginate forwards through a part: read messages after this seq (oldest first); pass -1 to start from the beginning of a part' },
      limit: { type: 'integer', description: 'Maximum results to return for search, browse, or tool queries (1–50, default 20)' },
      include_tools: { type: 'boolean', description: 'With `view: "browse"` (or `before_seq`/`after_seq`), interleave compact tool call markers (with call_id) in chronological order' },
      tool: { type: 'string', description: 'Filter past tool calls by tool name (case-insensitive substring, e.g. "bash", "edit")' },
      file: { type: 'string', description: 'Filter past tool calls by file path or filename (e.g. "parts.js" or "src/host/"); with `scope: "all"` also searches messages' },
      only_errors: { type: 'boolean', description: 'When true, list or search only failed tool calls and their error snippets' },
      call_id: { type: 'string', description: 'Recall the full saved output of an earlier tool call by its call_id (e.g. from tool search, browse, Recent tool activity, or after pruning)' },
      offset: { type: 'integer', description: 'Character offset for reading long messages via `around` or long tool outputs via `call_id`' },
      group: { type: 'string', description: 'Optional group id or name you belong to: query your own conversation parts in that group instead of your private chat' },
      task: { type: 'string', description: 'Optional id of a legacy archived background task (from `view: "overview"`): query that task\'s conversation and tool history' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const id = exec.agent?.id
      const owner = rt.groupOwners.get(id)
      const taskOwner = rt.taskOwners?.get(id)
      const botId = owner?.botId ?? taskOwner?.botId ?? rt.chatOwners.get(id)
      if (botId === undefined) return 'Only Bots on the team can use read_own_chat.'
      const member = rt.botOf(botId)
      const room = rt.roomOf(owner?.roomId ?? taskOwner?.roomId)
      const view = typeof args.view === 'string' ? args.view.trim().toLowerCase() : ''
      const scope = typeof args.scope === 'string' ? args.scope.trim().toLowerCase() : ''
      const query = String(args.query ?? '').trim().slice(0, 160)
      const around = String(args.around ?? '').trim().slice(0, 40)
      const callId = String(args.call_id ?? '').trim().slice(0, 120)
      const toolFilter = String(args.tool ?? '').trim().slice(0, 80)
      const fileFilter = String(args.file ?? '').trim().slice(0, 160)
      const onlyErrors = args.only_errors === true
      const includeTools = args.include_tools === true
      const beforeSeq = Number.isInteger(args.before_seq) ? args.before_seq : undefined
      const afterSeq = Number.isInteger(args.after_seq) ? args.after_seq : undefined
      const limit = Number.isInteger(args.limit) && args.limit > 0 ? Math.min(50, args.limit) : undefined
      const offset = Number.isInteger(args.offset) && args.offset > 0 ? args.offset : 0
      const groupRef = args.group !== undefined && args.group !== null ? String(args.group).trim() : ''
      const taskRef = args.task !== undefined && args.task !== null ? String(args.task).trim() : ''

      let targetRoom
      if (groupRef !== '') {
        const picked = rt.pickRoom(groupRef, botId)
        if (picked.error) return picked.error
        if (!picked.room.members.includes(botId)) {
          return `You are not a member of "${picked.room.name}", so you have no own parts there.`
        }
        targetRoom = picked.room
      }
      let targetTask
      if (taskRef !== '') {
        targetTask = (member?.tasks ?? []).find(item => item?.id === taskRef)
        if (targetTask === undefined) {
          return `You have no background task "${taskRef}". Call read_own_chat with view "overview" to list your tasks.`
        }
        if (targetTask.roomId !== undefined) {
          const taskRoom = rt.roomOf(targetTask.roomId)
          if (taskRoom === undefined || !taskRoom.members.includes(botId)) {
            return `You are no longer a member of the group for task "${taskRef}".`
          }
          if (targetRoom !== undefined && targetRoom.id !== taskRoom.id) {
            return `Task "${taskRef}" belongs to group "${taskRoom.name}", not "${targetRoom.name}".`
          }
        } else if (targetRoom !== undefined) {
          return `Task "${taskRef}" is a private background task, not in group "${targetRoom.name}".`
        }
      }

      const targetRoomId = targetTask === undefined ? targetRoom?.id : undefined
      const targetTaskId = targetTask?.id
      const scopeLabel = targetTask !== undefined
        ? `Background task "${targetTask.title || targetTask.id}" (${targetTask.id})`
        : targetRoom !== undefined
          ? `Your parts in group "${targetRoom.name}"`
          : 'Your own chat'
      const askingSession = targetTaskId !== undefined
        ? (id === targetTask.sessionId ? id : undefined)
        : targetRoomId !== undefined
          ? (owner?.roomId === targetRoomId ? id : undefined)
          : (taskOwner?.roomId !== undefined ? rt.chatOf(botId) : id)
      const parts = targetTaskId !== undefined
        ? (rt.partsOfTask?.(botId, targetTaskId) ?? [])
        : targetRoomId !== undefined
          ? rt.partsOf(botId, targetRoomId)
          : rt.partsOfThread(botId, askingSession)
      const number = Number.isInteger(args.part) ? args.part : undefined
      const lookupRoomId = targetTask?.roomId ?? targetRoomId
      if (room !== undefined && member !== undefined && lookupRoomId !== room.id) {
        const text = callId !== '' ? `call ${callId}`
          : view !== '' ? view
            : query !== '' ? query
              : around !== '' ? `around ${around}`
                : toolFilter !== '' ? `tool ${toolFilter}`
                  : fileFilter !== '' ? 'file'
                    : onlyErrors ? 'errors'
                      : targetTaskId !== undefined ? 'task'
                        : number !== undefined ? `part ${number}` : ''
        say(room, { who: member.name, botId: member.id, kind: 'lookup', text })
        saveSoon()
      }
      const warnSuffix = (failedParts) => (Array.isArray(failedParts) && failedParts.length > 0
        ? `\n(Warning: ${failedParts.length === 1 ? `part ${failedParts[0]}` : `parts ${failedParts.join(', ')}`} could not be read right now, so results from ${failedParts.length === 1 ? 'that part' : 'those parts'} may be incomplete.)`
        : '')
      const partsNote = parts.length > 1 ? `\n\n${scopeLabel} has ${parts.length} parts: ${rt.partIndex(parts)}. Call read_own_chat with part N for the note that closed an earlier part, view "overview" for counts and tasks, or words/filters to search all parts.` : ''
      const scopeOpts = { askingId: askingSession, roomId: targetRoomId, taskId: targetTaskId }
      const extraHint = [
        targetRoomId !== undefined ? `, group: ${JSON.stringify(targetRoom.name)}` : '',
        targetTaskId !== undefined ? `, task: ${JSON.stringify(targetTaskId)}` : '',
      ].join('')

      // 1) Recall full saved tool output by call_id.
      if (callId !== '') {
        const recalled = await rt.recallToolOutput?.(botId, callId, { ...scopeOpts, around, offset })
        const warn = warnSuffix(recalled?.failedParts)
        if (!recalled?.found) return `No saved tool output with call_id "${callId}" was found in ${scopeLabel.toLowerCase()}.${warn}${partsNote}`
        const status = recalled.ok ? 'ok' : 'error'
        const argNote = recalled.args ? ` · ${recalled.args}` : ''
        return `Tool output [${parts.length > 1 ? `part ${recalled.partNumber} ` : ''}#${recalled.seq} · ${rt.clock(recalled.time)}] ${recalled.name} (${recalled.callId}, ${status})${argNote}:\n${recalled.text}${warn}${partsNote}`
      }

      // 2) Structured catalog overview of parts, tasks, and joined groups.
      if (view === 'overview') {
        const summary = await rt.overviewOwnChat(botId, scopeOpts)
        const lines = [`${scopeLabel} overview (${summary.parts.length} ${summary.parts.length === 1 ? 'part' : 'parts'}):`]
        for (const p of summary.parts) {
          const span = `${rt.clock(p.startedAt)} – ${p.endedAt === undefined ? 'now' : rt.clock(p.endedAt)}`
          const counts = p.messages === null
            ? 'unindexed'
            : `${p.messages} msg, ${p.tools} tool${p.tools === 1 ? '' : 's'}${p.errors > 0 ? ` (${p.errors} err)` : ''}`
          const note = p.endedAt === undefined ? 'open' : p.hasNote ? `note: ${p.notePreview}` : 'no note'
          const unread = p.unreadable ? ' [unreadable right now]' : ''
          lines.push(`- part ${p.number} (${span}) · ${counts} · ${note}${unread}`)
        }
        if (summary.tasks.length > 0) {
          lines.push('', `Background tasks (${summary.tasks.length}; pass task: "<id>" to inspect):`)
          for (const item of summary.tasks) {
            const span = `${rt.clock(item.startedAt)} – ${item.endedAt === undefined ? item.status : rt.clock(item.endedAt)}`
            lines.push(`- task "${item.id}" · ${item.title} (${item.status}, ${span}, ${item.parts} ${item.parts === 1 ? 'part' : 'parts'})`)
          }
        }
        if (summary.groups.length > 0) {
          lines.push('', `Groups you belong to (${summary.groups.length}; pass group: "<name>" to inspect your own parts there):`)
          for (const g of summary.groups) {
            lines.push(`- "${g.name}" (${g.parts} ${g.parts === 1 ? 'part' : 'parts'})`)
          }
        }
        lines.push('', 'Tip: pass part N for a closing handoff note, view "browse" (with part / before_seq / after_seq / include_tools) to read sequentially, or view "tools" / scope "all" (with query / tool / file / only_errors) to search tool history.')
        return `${lines.join('\n')}${warnSuffix(summary.failedParts)}`
      }

      // 3) Sequential browsing / pagination through a part.
      if (view === 'browse' || (query === '' && around === '' && (beforeSeq !== undefined || afterSeq !== undefined))) {
        const browsed = await rt.browseOwnChat(botId, { ...scopeOpts, partNumber: number, beforeSeq, afterSeq, limit, includeTools })
        const warn = warnSuffix(browsed.failedParts)
        if (browsed.error) return `${browsed.error}${warn}${partsNote}`
        const partNum = browsed.part?.number ?? number ?? parts.length
        const totalParts = browsed.totalParts ?? parts.length
        const nav = []
        if (browsed.hasEarlier) {
          if (browsed.firstSeq !== undefined) nav.push(`part: ${partNum}, before_seq: ${browsed.firstSeq}`)
          else if (afterSeq !== undefined) nav.push(`part: ${partNum}, before_seq: ${afterSeq + 1}`)
          else nav.push(`view: "browse", part: ${partNum}`)
        } else if (partNum > 1) {
          nav.push(`view: "browse", part: ${partNum - 1} (earlier part)`)
        }
        if (browsed.hasLater) {
          if (browsed.lastSeq !== undefined) nav.push(`part: ${partNum}, after_seq: ${browsed.lastSeq}`)
          else if (beforeSeq !== undefined) nav.push(`part: ${partNum}, after_seq: ${beforeSeq - 1}`)
          else nav.push(`part: ${partNum}, after_seq: -1`)
        } else if (partNum < totalParts) {
          nav.push(`part: ${partNum + 1}, after_seq: -1 (next part)`)
        }
        const capHint = browsed.capped ? '\n(Older entries in this part were outside the log-only scan window; pass before_seq to continue scanning earlier.)' : ''
        const footer = nav.length > 0 ? `\n(Next page: pass ${nav.join(' or ')}${includeTools ? ', include_tools: true' : ''}${extraHint})` : ''
        if (browsed.lines.length === 0) {
          return `No messages in ${scopeLabel.toLowerCase()} part ${partNum} for that range.${capHint}${footer}${warn}${partsNote}`
        }
        return `${scopeLabel}, part ${partNum} (${browsed.lines.length} entries, oldest first):\n${browsed.lines.join('\n')}${capHint}${footer}${warn}${partsNote}`
      }

      // 4) Around an anchor (or paginated continuation of a long message via offset).
      if (query === '' && around !== '') {
        const found = await rt.aroundOwnChat(botId, around, askingSession, { roomId: targetRoomId, taskId: targetTaskId, offset })
        const warn = warnSuffix(found.failedParts)
        if (found.error) return `${found.error}${warn}${partsNote}`
        if (found.lines.length === 0) return `Nothing was said around ${around}.${warn}${partsNote}`
        const heading = found.continued ? `continued from ${around}` : found.exact ? `around ${around}` : `with no message at ${around}; the nearest ones`
        return `${scopeLabel} ${heading} (oldest first):\n${found.lines.join('\n')}${warn}${partsNote}`
      }

      // 5) Tool search / file history / failure inspection, or combined messages + tools search.
      const hasToolFilters = toolFilter !== '' || fileFilter !== '' || onlyErrors
      const wantToolsOnly = view === 'tools' || scope === 'tools' || (scope !== 'all' && hasToolFilters && (toolFilter !== '' || onlyErrors || query === ''))
      const wantCombined = scope === 'all' || (scope !== 'messages' && fileFilter !== '' && query !== '')
      if (wantToolsOnly) {
        const res = await rt.searchToolsOwnChat(botId, {
          ...scopeOpts, query, tool: toolFilter, file: fileFilter, onlyErrors, partNumber: number, limit,
        })
        const warn = warnSuffix(res.failedParts)
        if (res.error) return `${res.error}${warn}${partsNote}`
        if (res.lines.length === 0) {
          const desc = [query ? `"${query}"` : '', toolFilter ? `tool "${toolFilter}"` : '', fileFilter ? `file "${fileFilter}"` : '', onlyErrors ? 'errors' : ''].filter(Boolean).join(', ')
          return `No tool calls in ${scopeLabel.toLowerCase()} matched${desc ? ` (${desc})` : ''}.${warn}${partsNote}`
        }
        const heading = query !== '' && !res.every ? 'tool calls (best partial matches, oldest first)' : 'tool calls (oldest first)'
        return `${scopeLabel}, ${heading}:\n${res.lines.join('\n')}\n(Pass call_id and around to read full output, or around alone for surrounding messages.)${warn}${partsNote}`
      }
      if (wantCombined) {
        const effectiveQuery = query !== '' ? query : fileFilter
        const totalLimit = Math.max(1, Math.min(50, limit ?? 20))
        const [msgRes, toolRes] = await Promise.all([
          effectiveQuery !== '' ? rt.searchOwnChat(botId, effectiveQuery, { ...scopeOpts, partNumber: number, limit: totalLimit }) : Promise.resolve({ lines: [], every: true, failedParts: [] }),
          rt.searchToolsOwnChat(botId, { ...scopeOpts, query, tool: toolFilter, file: fileFilter, onlyErrors, partNumber: number, limit: totalLimit }),
        ])
        const warn = warnSuffix([...new Set([...(msgRes.failedParts ?? []), ...(toolRes.failedParts ?? [])])])
        if (msgRes.error || toolRes.error) return `${msgRes.error ?? toolRes.error}${warn}${partsNote}`
        const desc = [effectiveQuery ? `"${effectiveQuery}"` : '', toolFilter ? `tool "${toolFilter}"` : '', onlyErrors ? 'errors' : ''].filter(Boolean).join(', ')
        const CAP_NOTICE = '(Older messages were not searched.)'
        const hasCapNotice = msgRes.lines.at(-1) === CAP_NOTICE
        let msgLines = hasCapNotice ? msgRes.lines.slice(0, -1) : msgRes.lines
        let toolLines = toolRes.lines
        if (msgLines.length + toolLines.length > totalLimit) {
          const baseMsgQuota = totalLimit === 1 ? 1 : Math.ceil(totalLimit / 2)
          const baseToolQuota = totalLimit - baseMsgQuota
          const msgKeep = Math.min(msgLines.length, baseMsgQuota + Math.max(0, baseToolQuota - toolLines.length))
          const toolKeep = Math.min(toolLines.length, totalLimit - msgKeep)
          msgLines = msgKeep > 0 ? msgLines.slice(-msgKeep) : []
          toolLines = toolKeep > 0 ? toolLines.slice(-toolKeep) : []
        }
        if (msgLines.length === 0 && toolLines.length === 0) {
          return `Nothing in ${scopeLabel.toLowerCase()} matched${desc ? ` ${desc}` : ''}.${hasCapNotice ? `\n${CAP_NOTICE}` : ''}${warn}${partsNote}`
        }
        const sections = []
        if (msgLines.length > 0) sections.push(`Messages (${msgRes.every ? 'exact' : 'partial'}, oldest first):\n${msgLines.join('\n')}${hasCapNotice ? `\n${CAP_NOTICE}` : ''}`)
        if (toolLines.length > 0) sections.push(`Tool calls (oldest first; pass call_id and around to read the matching output):\n${toolLines.join('\n')}`)
        return `${scopeLabel}, combined search${desc ? ` for ${desc}` : ''}:\n\n${sections.join('\n\n')}${warn}${partsNote}`
      }

      // 6) Standalone `part` reads that part's closing handoff note (unchanged behavior).
      if (query === '' && number !== undefined) {
        const part = parts[number - 1]
        if (part === undefined) return `${scopeLabel} has no part ${number}.${partsNote}`
        if (part.endedAt === undefined) {
          return part.sessionId === id
            ? `Part ${number} is the current one; it is in your context.${partsNote}`
            : `Part ${number} is still open and has no closing handoff note yet. Search it with query, browse it with view "browse", or omit query for its latest messages.${partsNote}`
        }
        const note = rt.noteText(part)
        if (note === undefined && Number.isInteger(part.throughSeq)) {
          return `Part ${number} of ${scopeLabel.toLowerCase()} (${rt.clock(part.startedAt)} – ${rt.clock(part.endedAt)}) has no closing handoff note. Search it with query, browse it with view "browse", or omit query for its latest messages.${partsNote}`
        }
        const fallbackNote = targetTask !== undefined && part.number === parts.length && part.fallback === undefined
          ? '(none: this background task finished without a handoff note)'
          : '(none: the part ended on a context overflow)'
        return `Part ${number} of ${scopeLabel.toLowerCase()} (${rt.clock(part.startedAt)} – ${rt.clock(part.endedAt)}). The handoff note that closed it:\n${note ?? fallbackNote}${partsNote}`
      }

      // 7) Empty query: latest messages across the scope.
      if (query === '') {
        const failedParts = []
        const lines = await rt.latestOwnChat(botId, { ...scopeOpts, ...(limit !== undefined ? { limit } : {}), failedParts })
        const warn = warnSuffix(failedParts)
        return lines.length === 0 ? `${scopeLabel} is empty.${warn}${partsNote}` : `${scopeLabel} (oldest first):\n${lines.join('\n')}${warn}${partsNote}`
      }

      // 8) Default message search (with optional part restriction and tool-hit hint on miss).
      const { lines, every, error: partError, failedParts } = await rt.searchOwnChat(botId, query, { ...scopeOpts, partNumber: number, ...(limit !== undefined ? { limit } : {}) })
      const warn = warnSuffix(failedParts)
      if (partError) return `${partError}${warn}${partsNote}`
      if (lines.length === 0) {
        let toolHint = ''
        if (scope !== 'messages') {
          const toolHits = await rt.searchToolsOwnChat(botId, { ...scopeOpts, query, partNumber: number, limit: 3 }).catch(() => ({ lines: [] }))
          if (toolHits.lines.length > 0) {
            toolHint = `\n(${toolHits.lines.length} matching tool call${toolHits.lines.length === 1 ? '' : 's'} found; pass scope: "tools" or view: "tools" to search tool history.)\n${toolHits.lines.join('\n')}`
          }
        }
        return `Nothing in ${scopeLabel.toLowerCase()} mentions "${query}".${toolHint}${warn}${partsNote}`
      }
      const heading = every ? `messages mentioning "${query}"` : `no message has all of "${query}"; messages with the most of these words`
      return `${scopeLabel}, ${heading} (oldest first):\n${lines.join('\n')}${warn}${partsNote}`
    },
  }))

  rt.teamTools.push(defineTool({
    name: 'read_group_chat',
    description: 'Read the latest messages of a group chat, including what you said there. You speak in groups from separate conversations, so your own chat does not show them. Main Bots may read any group; others the groups they are in.',
    parameters: {
      group: GROUP_REF,
      seq: { type: 'integer', description: 'Read one message whole: the seq that a cut message or a memory source names, however old' },
      before_seq: { type: 'integer', description: 'Paginate backwards through the group ledger: read up to 30 earlier messages before this seq (oldest first), with #seq prefixes' },
      query: { type: 'string', description: 'Words to find in everything said in this group, newest first' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const self = rt.selfOf(exec.agent?.id)
      if (rt.botOf(self) === undefined) return 'Only Bots on the team can read group chats.'
      const { room, error } = rt.pickRoom(args.group, self)
      if (error) return error
      ensureRoomLog(room)
      if (args.seq !== undefined) {
        const seq = Number(args.seq)
        const line = room.log.find(entry => entry.seq === seq)
        if (line !== undefined) return lineText(projectRoomLine(room, line), memberText(room)(line))
        let kept = await rt.groupLine(room.id, seq).catch(() => undefined)
        let unrecovered
        if (kept === undefined && Number.isInteger(seq) && seq >= 1 && seq <= room.seq) {
          await backfillGroupLog(room.id, seq - 1).catch((error) => { unrecovered = error })
          kept = await rt.groupLine(room.id, seq).catch(() => undefined)
        }
        // A recovery that failed is not a message that does not exist: a later read may find it.
        if (kept === undefined && unrecovered !== undefined) return `Message ${args.seq} of "${room.name}" could not be recovered just now (${unrecovered?.message ?? unrecovered}). Try again later.`
        return kept === undefined ? `"${room.name}" has no message ${args.seq}.` : lineText(kept, headOf(kept.text ?? '', GROUP_LINE_READ))
      }
      if (typeof args.query === 'string' && args.query.trim() !== '') {
        const terms = args.query.trim().toLowerCase().split(/\s+/).filter(Boolean)
        const matchTerm = (text) => {
          const lower = text.toLowerCase()
          return terms.find(term => lower.includes(term)) ?? terms[0] ?? ''
        }
        const found = await rt.searchGroupLog(room.id, args.query).catch(() => [])
        return found.length === 0 ? `Nothing said in "${room.name}" has "${args.query}".` : `In "${room.name}" (newest first):\n${found.map(line => `#${line.seq} ${lineText(line, excerpt(line.text ?? '', matchTerm(line.text ?? ''), TEXT_KEPT))}`).join('\n')}`
      }
      const short = (line) => {
        line = projectRoomLine(room, line)
        if (line.text === undefined) return ''
        const length = line.length ?? line.text.length
        return length <= TEXT_KEPT ? line.text : `${headOf(line.text, TEXT_KEPT)}… (cut; ${length} characters in all; read_group_chat with seq ${line.seq} reads it whole)`
      }
      if (args.before_seq !== undefined) {
        const before = Number(args.before_seq)
        if (!Number.isInteger(before) || before < 1) return 'before_seq must be a positive integer.'
        const collectBefore = () => {
          const all = rt.ledger.records(bookOf(room.id))
          const collected = []
          for (let i = all.length - 1; i >= 0; i -= 1) {
            const record = all[i]
            if (!memberLine(record) || !Number.isInteger(record.seq) || record.seq >= before) continue
            collected.push(record)
            if (collected.length > ROOM_READ_MAX) break
          }
          return collected
        }
        let collected = collectBefore()
        if (collected.length <= ROOM_READ_MAX && before > 1) {
          try {
            await backfillGroupLog(room.id, 0)
          } catch (error) {
            return `Messages in "${room.name}" before #${before} could not be recovered just now (${error?.message ?? error}). Try again later.`
          }
          collected = collectBefore()
        }
        const hasMore = collected.length > ROOM_READ_MAX
        const page = collected.slice(0, ROOM_READ_MAX).reverse()
        if (page.length === 0) return `No earlier messages in "${room.name}" before #${before}.`
        const body = page.map(line => `#${line.seq} ${lineText(projectRoomLine(room, line), short(line))}`).join('\n')
        const footer = hasMore ? `\n(Older messages exist; pass before_seq: ${page[0].seq} to read earlier.)` : ''
        return `Earlier in "${room.name}" before #${before} (oldest first):\n${body}${footer}`
      }
      const lines = room.log.slice(-ROOM_READ_MAX)
      if (lines.length === 0) return `"${room.name}" has no messages yet.`
      let hasEarlier = false
      if (lines[0].seq > 1) {
        const book = bookOf(room.id)
        const oldestLedgerSeq = rt.ledger.firstSeq(book)
        if (oldestLedgerSeq !== undefined && oldestLedgerSeq > 1) {
          hasEarlier = true
        } else if (oldestLedgerSeq !== undefined && oldestLedgerSeq < lines[0].seq) {
          const { bySeq } = rt.ledger.open(book)
          for (let seq = lines[0].seq - 1; seq >= oldestLedgerSeq; seq -= 1) {
            const record = bySeq.get(seq)
            if (record !== undefined && memberLine(record)) {
              hasEarlier = true
              break
            }
          }
        }
      }
      const footer = hasEarlier ? `\n(Showing messages #${lines[0].seq}–#${lines.at(-1).seq}; pass before_seq: ${lines[0].seq} to read earlier.)` : ''
      return `Latest in "${room.name}" (oldest first):\n${transcript(lines, short, line => projectRoomLine(room, line))}${footer}`
    },
  }))

  // ---------------------------------------------------------------------------
  // Posting into a room, late replies/failures, step flushing, stopping.

  // #2659: a Bot's body `@Name` is display-only (see room-message.js), so a post that names a
  // member and wakes nobody leaves the sender waiting for a reply no one owes. The route stays
  // as it is; the sender just learns why nothing happened. A Bot that ends every reply with an
  // @ would otherwise be told once per post, so one room tells one Bot at most once a minute —
  // that window is what the tests pin down. The body hash in `idempotencyKey` is a second guard
  // for a replay; whether a live Session's note queue dedups it the same way is not checked here.
  function unwokenNames(room, sender, text, references, called) {
    const others = room.members
      .map(id => rt.botOf(id))
      .filter(bot => bot !== undefined && bot.id !== sender.id && called?.has(bot.id) !== true)
    const { all, found } = mentionsIn(text, others, references)
    return [...found.map(bot => `@${bot.name}`), ...(all ? ['@everyone'] : [])]
  }

  // `externalPost` is set by `post_to_group`, the one entry point where the Bot is not speaking
  // in the room itself: that hint belongs in its own chat. Everywhere else the Bot is in a room
  // turn, so the hint goes to its room thread — unless the member has none (see below).
  function hintUnwokenMentions(room, sender, text, extra, { called } = {}) {
    if (String(text ?? '').trim() === '') return
    // A route that calls someone reached them; only a zero-wake route drops the mention.
    if (!isVisibleRoute(extra.route)) return
    // Closing notices report an end, not a request: they carry no one to wait for.
    if (extra.done === true || extra.stopped === true || extra.resumed === true || extra.failed !== undefined) return
    const names = unwokenNames(room, sender, text, extra.references, called)
    if (names.length === 0) return
    const key = `${room.id}:${sender.id}`
    const now = Date.now()
    const last = atHintAt.get(key)
    if (last !== undefined && now - last < AT_HINT_GAP_MS) return
    atHintAt.set(key, now)
    // A Bot speaking in the room is answered in its room thread, which is where that turn reads
    // next. A member the round invited (rather than called) has no room work to queue into, so
    // that case keeps its own chat: a hint in the wrong thread still beats no hint at all.
    const roomThread = extra.externalPost !== true ? roomMemberAddress(room.id, sender.id) : undefined
    const roomWork = roomThread === undefined ? undefined : existingDb()?.getWorkByLogicalAddress?.(roomThread)
    // A work stays bound to the session it opened on. After a part rollover the address still
    // finds the old work, and a note queued there never reaches the part the Bot speaks on now,
    // so only a work bound to that session can carry the hint.
    const roomSession = room.sessions?.[sender.id]
    // A finished work is closed for good: `receiveMessage` answers `archived` and marks the row
    // read at once, so a hint written there is never read again. Only a live work can carry it.
    const inRoom = roomWork !== undefined && roomSession !== undefined
      && roomWork.sessionId === roomSession && !TERMINAL_STATUSES.has(roomWork.status)
    const address = inRoom ? roomThread : foregroundAddress(sender.id)
    const session = inRoom ? room.sessions?.[sender.id] : rt.chatOf(sender.id)
    // A Bot speaking in the room right now is refused by `post_to_group`'s same-room guard, so
    // that way of asking is only offered where it can work.
    const ask = inRoom
      ? 'To ask a member for work, use delegate_work.'
      : 'To ask a member for work, use delegate_work, or post_to_group with intent "request".'
    void rt.deliver({
      fromId: sender.id,
      toId: sender.id,
      ...(session ? { sessionId: session } : {}),
      ...(address ? { logicalAddress: address } : {}),
      roomId: room.id,
      role: 'group-note',
      wake: false,
      recordExchange: false,
      idempotencyKey: `group-at:${room.id}:${sender.id}:${digestOf(text)}`,
      text: `Your post in "${room.name}" mentioned ${names.join(', ')} in the body, but @ in a group reply is display-only: it woke nobody. ${ask}`,
    }).catch(error => rt.warn('ds-bot: @-hint for %s in %s failed: %s', sender.name, room.name, error))
  }

  async function postToRoom(room, sender, text, extra = {}, files = []) {
    text = rt.redactGroupVault?.(rt.sessionOfRoom(room), text, { storage: true }) ?? text
    const { imOrigin, callerOrigin, called, ...postExtra } = extra
    const presented = presentedFiles(postExtra.presented)
    if (presented.length > 0) postExtra.presented = presented
    else delete postExtra.presented
    if (!postExtra.route && (postExtra.done || postExtra.stopped || postExtra.failed || postExtra.resumed)) {
      postExtra.route = postExtra.askedBy && !postExtra.quiet ? roomResult(postExtra.askedBy, postExtra.parentWorkId) : roomVisible()
    }
    if (!postExtra.route && postExtra.mentions && postExtra.quiet !== true) {
      const { speakers, ordered } = openingCall(room, { ...postExtra, botId: sender.id, text })
      postExtra.route = speakers.length
        ? { ...roomCall(speakers.map(bot => bot.id)), ...(ordered ? { ordered: true } : {}) }
        : roomVisible()
    }
    if (!postExtra.route) postExtra.route = roomVisible()

    const postOrigin = imOrigin ?? callerOrigin
    const noticeOnly = postExtra.resumed === true || (postExtra.stopped === true && !postExtra.askedBy) || (postExtra.failed !== undefined && !postExtra.askedBy)
    const running = [...rt.roomProgress.values()].find(round => round.roomId === room.id
      && (noticeOnly
        ? !round.starting && (!round.abort?.signal.aborted || round.slots?.some(slot => slot.id === sender.id))
        : round.nudge !== undefined && !round.closed && !round.abort?.signal.aborted))
    const openingBotPost = postExtra.late !== true && postExtra.progress !== true && !noticeOnly

    if (running !== undefined) {
      const releasePendingPost = enterPendingRoomPost(room.id)
      let loggedSeq
      let callOutcome
      try {
        if (openingBotPost) rt.taintRoomImOrigin?.(room.id, postOrigin)
        const { tainted } = openingBotPost
          ? applyIncomingOrigin(room, postOrigin, { excludeReportId: postExtra.reportId, wasWorking: true })
          : { tainted: false }
        if (postExtra.reportBack === true) {
          registerQueuedReport(room, sender, postExtra, { imOrigin, tainted: imOrigin !== undefined && tainted })
        }
        if (postExtra.failed !== undefined) {
          running.failed.push(sender.name)
        } else if (postExtra.resumed === true || postExtra.stopped === true || postExtra.done === true) {
          const kind = postExtra.done === true ? 'done' : postExtra.stopped === true ? 'stopped' : postExtra.again === true ? 'cut' : 'resumed'
          loggedSeq = say(room, { who: sender.name, botId: sender.id, kind, text: '', ...(postExtra.changes === undefined ? {} : { changes: postExtra.changes }) })?.seq
        } else {
          const line = [text, ...files.map(fileLine)].filter(Boolean).join('\n')
          // The round must not go on as if the book had the line: draw only once it landed.
          // `record.seq` is the number this line took; it is the seq the caller reports, and it
          // is known even when the write later fails (which throws and reports nothing).
          const record = appendLine(room, { who: sender.name, botId: sender.id, text: line, route: postExtra.route, ...(files.length > 0 ? { files } : {}), ...(postExtra.externalPost === true && Number.isInteger(postExtra.length) ? { overflow: true } : {}), ...(presented.length > 0 ? { presented } : {}), ...(postExtra.claims === undefined ? {} : { claims: postExtra.claims }), ...(postExtra.changes === undefined ? {} : { changes: postExtra.changes }), ...(postExtra.duration === undefined ? {} : { duration: postExtra.duration }), ...(postExtra.late !== true && postExtra.progress !== true ? { openingPost: true } : {}) }, undefined, { externalPost: postExtra.externalPost === true, called })
          try {
            await rt.ledger.written?.(bookOf(room.id))
          } catch (error) {
            // The receipt was queued before this write; a line the book did not keep has no
            // delivery to report, so its receipt goes with it.
            if (postExtra.reportId !== undefined) dropRoomReport(postExtra.reportId)
            rt.warn('ds-bot: a line said in %s was not saved: %s', room.name, error?.message ?? error)
            sayUnsaved(room, error)
            throw error
          }
          drawLine(room, record)
          loggedSeq = record.seq
          // The round can close while that write is awaited. `running` is the snapshot found
          // above, so a round that closed meanwhile still reads as open here: ask the live map.
          const live = runningRound(room.id)
          // A stop and a natural close are not the same ending. A stopped round was ended on
          // purpose: the line is drawn and goes no further, because opening the next round here
          // would restart what the user just stopped.
          const aborted = running.abort?.signal.aborted === true || live?.abort?.signal.aborted === true
          if (!noticeOnly && aborted) {
            if (postExtra.resumeWorkId !== undefined && Number.isInteger(postExtra.throughSeq) && postExtra.throughSeq > 0) {
              releaseSynthesisWake(postExtra.resumeWorkId, postExtra.throughSeq)
            }
            try {
              await rt.save()
            } catch (error) {
              // The line is on the book either way, so a failure to keep this state is not a
              // reason to post it again.
              const failure = error && typeof error === 'object' ? error : new Error(String(error))
              failure.delivered = true
              throw failure
            }
            // The round was stopped, so this post opens none. It also reports no seq: the
            // contract is that a returned seq names a delivery the caller may rely on, and this
            // line reached no round to be delivered by.
            return undefined
          }
          if (!noticeOnly && (running.closed || live === undefined || live !== running || live.closed === true)) {
            // A post that would join a round that has ended belongs to the next one, which calls
            // its members at the line: one already closed cannot.
            await holdForNextRound(room, [{
              ...postExtra,
              botId: sender.id,
              name: sender.name,
              text,
              ...(files.length > 0 ? { files } : {}),
              logged: record.seq,
            }])
            try {
              await rt.save()
            } catch (error) {
              // The line is on the book either way, so a failure to keep this state is not a
              // reason to post it again.
              const failure = error && typeof error === 'object' ? error : new Error(String(error))
              failure.delivered = true
              throw failure
            }
            return undefined
          }
        }
        callOutcome = callPost(room, running, sender, text, typeof loggedSeq === 'number' ? { ...postExtra, logged: loggedSeq } : postExtra)
        if (callOutcome === 'closed' && !isVisibleRoute(postExtra.route)) {
          const aborted = running.abort?.signal.aborted === true || runningRound(room.id)?.abort?.signal.aborted === true
          if (aborted) {
            if (postExtra.resumeWorkId !== undefined && Number.isInteger(postExtra.throughSeq) && postExtra.throughSeq > 0) {
              releaseSynthesisWake(postExtra.resumeWorkId, postExtra.throughSeq)
            }
          } else {
            const queuedPost = {
              ...postExtra,
              botId: sender.id,
              name: sender.name,
              text,
              ...(typeof loggedSeq === 'number' ? { logged: loggedSeq } : {}),
              ...(files.length > 0 ? { files } : {}),
            }
            await holdForNextRound(room, [queuedPost])
          }
        }
        settleQueuedReportInRound(room, postExtra)
      } finally {
        releasePendingPost()
      }
      try {
        await rt.save()
      } catch (error) {
        // The members have the line by now, so a caller that reads this as "nothing landed"
        // would post it a second time.
        const failure = error && typeof error === 'object' ? error : new Error(String(error))
        failure.delivered = true
        throw failure
      }
      const outcome = {
        ...(callOutcome === 'cycle' ? { cycle: true } : callOutcome === 'duplicate' ? { duplicate: true } : {}),
        ...(typeof loggedSeq === 'number' ? { seq: loggedSeq } : {}),
      }
      return Object.keys(outcome).length > 0 ? outcome : undefined
    }

    // Pure `visible` (zero-wake) post when no round is running and the room already has an
    // anchor: write directly to the group ledger without waking the group Session.
    const hasAnchor = rt.ledger.records(bookOf(room.id)).some(record => record.event === 'anchor')
    if (hasAnchor && isVisibleRoute(postExtra.route) && postExtra.reportBack !== true && postExtra.late !== true && !noticeOnly && postExtra.done !== true && postExtra.stopped !== true && postExtra.failed === undefined) {
      const line = [text, ...files.map(fileLine)].filter(Boolean).join('\n')
      // Nobody waits on this path, so the line is drawn only once the book has it; a refusal
      // tells the room and stays out of the rows (see rowsView).
      const record = appendLine(room, {
        who: sender.name,
        botId: sender.id,
        text: line,
        route: roomVisible(),
        ...(files.length > 0 ? { files } : {}),
        ...(presented.length > 0 ? { presented } : {}),
        ...(postExtra.claims === undefined ? {} : { claims: postExtra.claims }),
        ...(postExtra.changes === undefined ? {} : { changes: postExtra.changes }),
      }, undefined, { externalPost: postExtra.externalPost === true, called })
      try {
        // `written` is part of the ledger contract; only a partial test facade can lack it.
        await rt.ledger.written?.(bookOf(room.id))
      } catch (error) {
        rt.warn('ds-bot: a line said in %s was not saved: %s', room.name, error?.message ?? error)
        sayUnsaved(room, error)
        return undefined
      }
      drawLine(room, record)
      try {
        await rt.save()
      } catch (error) {
        // The line is on the book and in the room, so a caller that reads this as "nothing
        // landed" would post it a second time.
        const failure = error && typeof error === 'object' ? error : new Error(String(error))
        failure.delivered = true
        throw failure
      }
      return typeof record?.seq === 'number' ? { seq: record.seq } : undefined
    }

    const agent = await rt.resolveAgent(rt.sessionOfRoom(room))
    const exchangeId = randomUUID()

    // Cold-round admission dedup (#2551, both directions): the post will queue for a round
    // that does not exist yet, so the round-time dedup ran too late — `delegate_work`'s
    // receipt was already persisted as "Its result returns in the group", a promise nothing
    // kept when the mention turned out a duplicate, and a `request_id` replay repeated it.
    // The scan runs NOW, inside admission: duplicate speakers are fixed for this post
    // (`dedupAdmitted`/`dedupDuplicateIds` travel with it and the round never re-scans or
    // re-merges), their content merges into the existing executions exactly once, and the
    // entry caller learns synchronously whether the post woke anybody at all.
    let coldDuplicate = false
    if (!noticeOnly) {
      const opening = openingCall(room, { ...postExtra, botId: sender.id, name: sender.name, text })
      if ((opening.kind === 'call' || opening.kind === 'invite') && opening.speakers.length > 0) {
        const deduped = dedupeInviteSpeakers(room, sender.id, opening.speakers, text, { excludeExchangeId: exchangeId, fullText: postExtra.fullText, files })
        if (deduped.duplicates.length > 0) {
          postExtra.dedupAdmitted = true
          postExtra.dedupDuplicateIds = deduped.duplicates.map(item => item.peer?.id).filter(Boolean)
          coldDuplicate = deduped.speakers.length === 0
        }
      }
    }

    const tracksRelay = postExtra.reportBack === true
      || (!noticeOnly && (text !== '' || files.length > 0 || presented.length > 0 || openingSpeakers(room, { ...postExtra, botId: sender.id, name: sender.name, text }).length > 0))
    const snapshot = openingBotPost ? snapshotOriginState(room.id) : undefined
    const originUpdate = openingBotPost
      ? applyIncomingOrigin(room, postOrigin, { excludeReportId: postExtra.reportId })
      : { tainted: false, version: undefined }
    if (postExtra.reportBack === true) {
      registerQueuedReport(room, sender, postExtra, { imOrigin, tainted: imOrigin !== undefined && originUpdate.tainted })
    }
    const tracksChildParent = !coldDuplicate && typeof postExtra.parentWorkId === 'string' && postExtra.parentWorkId !== '' && isCallRoute(postExtra.route)
    if (tracksChildParent) notePendingChildRelay(postExtra.parentWorkId, exchangeId)
    if (tracksRelay) noteRoomRelayQueued(room.id, exchangeId, postExtra.reportId)
    let enqueued = false
    try {
      const msg = createUserMessage({
        content: [{ type: 'text', text: `[Group post from ${sender.name}]\n${text}` }, ...files.map(attachment => ({ type: 'file', attachment }))],
        source: { kind: SOURCE_KIND, form: 'relay', role: 'post', exchangeId, senderName: sender.name, senderSessionId: sender.id, roomId: room.id, ...(openingBotPost ? { openingPost: true } : {}), ...postExtra },
      })
      agent.followup(msg)
      enqueued = true
      await ctx.sessions.flush(agent.session)
    } catch (error) {
      let withdrawn = !enqueued
      if (!withdrawn && typeof agent.inbox?.remove === 'function') {
        rt.beginWithdrawingRelay?.(exchangeId)
        try {
          for (const lane of [agent.inbox.nextStep, agent.inbox.nextTurn]) {
            for (const item of Array.from(lane ?? [])) {
              if (item?.source?.exchangeId === exchangeId && agent.inbox.remove(item.id) === true) {
                withdrawn = true
              }
            }
          }
        } finally {
          rt.endWithdrawingRelay?.(exchangeId)
        }
      }
      if (withdrawn) {
        if (tracksChildParent) clearPendingChildRelay(postExtra.parentWorkId, exchangeId)
        if (tracksRelay) roomRelayTaken(room.id, exchangeId)
        if (postExtra.reportId !== undefined) dropRoomReport(postExtra.reportId)
        if (snapshot !== undefined) restoreOriginState(room.id, snapshot, originUpdate.version)
        if (tracksRelay || postExtra.reportId !== undefined || snapshot !== undefined) {
          void settleRoomReports(room.id).catch(err => rt.warn('ds-bot: settling reports after withdrawn post failed: %s', err))
        }
      } else if (error && typeof error === 'object') {
        error.delivered = true
      }
      throw error
    }
    // The admission scan already knows the outcome: a fully duplicate post wakes nobody and
    // no result can ever come back from it, so the entry caller (and the request receipt it
    // persists) must say exactly that instead of the false promise "Its result returns in
    // the group" that a cold round used to write before dedup even ran.
    return coldDuplicate ? { duplicate: true } : undefined
  }
  rt.postToRoom = postToRoom

  async function lateRoomReply(sessionId, info, reply, { shown = false, toolCount = 0, turn, duration, steps = '' } = {}) {
    const owner = rt.groupOwners.get(sessionId)
    const room = rt.roomOf(owner?.roomId ?? info.roomId)
    const member = rt.botOf(owner?.botId)
    if (room === undefined || member === undefined || !room.members.includes(member.id)) return
    enterLate(room.id)
    let keepExplicit = false
    try {
      // Held step narration publishes strictly BEFORE the final reply (#2731): the flush
      // is awaited here, so a ledger-gated step line is drawn (and relayed to IM/mobile)
      // before the answer exists, and a cold room enqueues the step's relay ahead of the
      // reply's instead of the other way around. A refused step write must not eat the
      // reply, so a failure is told and the turn goes on.
      if (steps !== '') {
        try {
          await postStep(sessionId, info, steps)
        } catch (error) {
          rt.warn('ds-bot: step lines of %s not posted before the reply: %s', member.name, error?.message ?? error)
        }
      }
      const text = stripOwnName(member.name, reply)
      const files = await takePresented(room.id, member.id)
      const hasFiles = files.length > 0
      const delivered = hasFiles ? { presented: files } : {}
      const explicitCalls = explicitCallsOf(info?.exchangeId)
      if (rt.state.questions[sessionId] !== undefined || rt.state.views[sessionId] !== undefined) {
        keepExplicit = true
        if (!isPass(text) || hasFiles) {
          await postToRoom(room, member, isPass(text) ? '' : text, { progress: true, quiet: true, route: roomVisible(), called: explicitCalls, ...delivered })
            .catch(error => rt.warn('ds-bot: question lead-in from %s failed: %s', member.name, error))
        }
        return
      }
      const workId = activeWorkIdForSession(sessionId, info)
      const handle = writableDb()
      const hasBg = rt.hasSubagents?.(sessionId) === true || rt.hasRoomTasks?.(room.id, member.id) === true
      const hasChildrenAtEntry = hasPendingChildWork(workId)
        || (workId !== undefined && (handle?.listWaits({ workId, status: 'open' }).length ?? 0) > 0)
      if (hasBg || hasChildrenAtEntry) {
        let progressSeq
        if (!isPass(text) || hasFiles) {
          const postedProgress = await postToRoom(room, member, isPass(text) ? '' : text, { progress: true, quiet: true, route: roomVisible(), called: explicitCalls, ...delivered })
            .catch(error => { rt.warn('ds-bot: background progress from %s failed: %s', member.name, error); return undefined })
          progressSeq = typeof postedProgress?.seq === 'number' ? postedProgress.seq : undefined
        }
        if (hasBg || workId === undefined || handle === null) return
        // Re-read SQLite AFTER `await postToRoom` (no TOCTOU): a fast child may have closed its wait
        // and written unread `result` rows during the await window.
        const latestAfterProgress = handle.getWork(workId)
        if (!latestAfterProgress || TERMINAL_STATUSES.has(latestAfterProgress.status) || isHeldRoomStatus(latestAfterProgress.status)) {
          return
        }
        const stillHasChildren = hasPendingChildWork(workId) || handle.listWaits({ workId, status: 'open' }).length > 0
        if (stillHasChildren) {
          noteTurnEndParked(workId, {
            outcome: (!isPass(text) || hasFiles) ? 'done' : 'stopped',
            text: isPass(text) ? '' : text,
            ...(progressSeq !== undefined ? { seq: progressSeq } : {}),
            worked: toolCount > 0,
          })
          handle.parkWaiting(workId)
          return
        }
        const answer = resumeRoomClarificationAnswer(workId)
        if (answer !== undefined) {
          await answer
          return
        }
        const unreadAfterProgress = unreadChildResultsOf(workId)
        if (unreadAfterProgress.length > 0) {
          await resumeParentWithUnreadResults(room, member, latestAfterProgress, { unreadResults: unreadAfterProgress })
          return
        }
        await settleRoomCallWork(room, workId, (!isPass(text) || hasFiles) ? 'done' : 'stopped', {
          member,
          text: isPass(text) ? '' : text,
          ...(progressSeq !== undefined ? { seq: progressSeq } : {}),
          worked: toolCount > 0,
        })
        return
      }
      // Perform all async reads BEFORE entering the synchronous SQLite decision + settlement critical section.
      const session = await rt.resolveAgent(sessionId).then(agent => agent?.session, () => undefined)
      const claims = isPass(text) ? undefined : claimsOf(session, text, toolCount > 0, (explicitCalls?.size ?? 0) > 0)
      const changes = await rt.turnChanges?.(sessionId, turn)

      // Zero-await synchronous critical section: re-read SQLite work status, open waits, and unread child results
      // right before deciding whether to park, resume synthesis, or settle `done`.
      const work = workId !== undefined ? (handle?.getWork(workId) ?? getRoomWork(workId)) : undefined
      if (work !== undefined && (TERMINAL_STATUSES.has(work.status) || isHeldRoomStatus(work.status))) {
        return
      }
      const pendingNow = workId !== undefined
        && (hasPendingChildWork(workId) || (handle?.listWaits({ workId, status: 'open' }).length ?? 0) > 0)
      const unreadNow = (workId !== undefined && !pendingNow) ? unreadChildResultsOf(workId) : []
      const answer = work !== undefined && !pendingNow ? roomClarification(workId, 'answer') : undefined
      if (work !== undefined && (pendingNow || unreadNow.length > 0 || answer !== undefined)) {
        let parkedSeq
        if (!isPass(text) || hasFiles) {
          // Draw only once the book kept the line; a refusal tells the room and stops the turn.
          const record = appendLine(room, {
            who: member.name,
            botId: member.id,
            text: isPass(text) ? '' : text,
            route: roomVisible(),
            ...(hasFiles ? { presented: files } : {}),
            ...(claims === undefined ? {} : { claims }),
            ...(changes === undefined ? {} : { changes }),
          }, undefined, { called: explicitCalls })
          try {
            await rt.ledger.written?.(bookOf(room.id))
          } catch (error) {
            // The line is not on the book, but the turn is over either way: whatever this reply
            // was going to advance must still happen, or a work is left with no one to wake it.
            // The state is read again here because the refused write is an await: a child may
            // have settled, or a wait closed, while this reply was in flight.
            try {
              const afterFailure = handle?.getWork(workId)
              if (afterFailure !== undefined && !TERMINAL_STATUSES.has(afterFailure.status) && !isHeldRoomStatus(afterFailure.status)) {
                // One of the two ways forward, never both: if something is still pending the
                // work parks, and `resumeParentWithUnreadResults` re-reads the work and refuses
                // to resume while an open wait exists, so the arms cannot both fire.
                const pendingAfter = hasPendingChildWork(workId)
                  || (handle?.listWaits({ workId, status: 'open' }).length ?? 0) > 0
                if (pendingAfter) {
                  // Same order as the success path: record that this turn ended before parking,
                  // so `releaseOrphanedCallerWork` is allowed to release the parent once a queued
                  // relay resolves empty. Without the note it returns at its first line and the
                  // parent waits forever. The refused line has no seq, so none is passed.
                  noteTurnEndParked(workId, {
                    outcome: (!isPass(text) || hasFiles) ? 'done' : 'stopped',
                    text: isPass(text) ? '' : text,
                    worked: toolCount > 0,
                  })
                  handle?.parkWaiting?.(workId)
                }
                await rt.save()
                // It re-reads the work and its unread results itself, so the state read before
                // the refused write is never what decides this.
                if (!pendingAfter) await resumeParentWithUnreadResults(room, member, afterFailure)
              }
            } catch (stateError) {
              rt.warn('ds-bot: advancing %s after a refused line in %s failed: %s', workId, room.name, stateError?.message ?? stateError)
            }
            rt.warn('ds-bot: a line said in %s was not saved: %s', room.name, error?.message ?? error)
            sayUnsaved(room, error)
            throw error
          }
          drawLine(room, record)
          parkedSeq = record.seq
        }
        if (answer !== undefined) {
          await resumeRoomClarificationAnswer(workId)
        } else if (pendingNow) {
          noteTurnEndParked(workId, {
            outcome: (!isPass(text) || hasFiles) ? 'done' : 'stopped',
            text: isPass(text) ? '' : text,
            ...(parkedSeq !== undefined ? { seq: parkedSeq } : {}),
            worked: toolCount > 0,
          })
          handle?.parkWaiting?.(workId)
          await rt.save()
          // Only recover if a child settled during `rt.save()` without an already-claimed
          // synthesis wake (idempotently gated inside `resumeParentWithUnreadResults`).
          const afterSave = handle?.getWork(workId)
          if (afterSave && !TERMINAL_STATUSES.has(afterSave.status) && !isHeldRoomStatus(afterSave.status)
            && !hasPendingChildWork(workId) && (handle?.listWaits({ workId, status: 'open' }).length ?? 0) === 0) {
            await resumeParentWithUnreadResults(room, member, afterSave)
          }
        } else {
          await rt.save()
          await resumeParentWithUnreadResults(room, member, work)
        }
        return
      }

      const askedBy = info.role === 'room' ? info.askedBy : (info.askedBy ?? work?.meta?.callerBotId)
      if (askedBy === room.admin && (!isPass(text) || shown || hasFiles)) rt.goalTaskReported?.(room.id, member.id)
      if (workId !== undefined && work !== undefined) {
        let postedSeq
        if (!isPass(text) || hasFiles) {
          const line = say(room, {
            who: member.name,
            botId: member.id,
            text: isPass(text) ? '' : text,
            route: classifyBotGroupSpeech({ resultRef: info.resultRef, activeCallId: workId, askedBy }),
            ...(hasFiles ? { presented: files } : {}),
            ...(claims === undefined ? {} : { claims }),
            ...(changes === undefined ? {} : { changes }),
            ...(duration === undefined ? {} : { duration }),
          }, undefined, { called: explicitCalls })
          postedSeq = line.seq
        } else if (changes !== undefined) {
          const line = say(room, { who: member.name, botId: member.id, kind: 'done', text: '', changes })
          postedSeq = line.seq
        }
        if (!isPass(text) || shown || hasFiles) {
          const prog = checkProgressStagnation(room, workId, {
            callerId: askedBy,
            calleeId: member.id,
            worked: toolCount > 0,
            text,
            changes,
          })
          if (prog.paused) {
            await rt.save()
            return
          }
        }
        const outcome = (!isPass(text) || shown || hasFiles || changes !== undefined) ? 'done' : 'stopped'
        // No `await` has occurred since re-reading `work` above; `settleRoomCallWork` commits SQLite
        // synchronously before its first `await`.
        await settleRoomCallWork(room, workId, outcome, {
          member,
          text: isPass(text) ? '' : text,
          seq: postedSeq,
          worked: toolCount > 0,
        })
        if (postedSeq !== undefined) await rt.save()
      } else if (!isPass(text) || hasFiles) {
        await postToRoom(room, member, isPass(text) ? '' : text, {
          late: true,
          called: explicitCalls,
          route: askedBy ? roomResult(askedBy) : roomVisible(),
          ...(askedBy ? { askedBy } : {}),
          ...delivered,
          ...(claims === undefined ? {} : { claims }),
          ...(changes === undefined ? {} : { changes }),
          ...(duration === undefined ? {} : { duration }),
        })
      } else if (changes !== undefined) {
        await postToRoom(room, member, '', {
          late: true,
          done: true,
          quiet: true,
          route: roomVisible(),
          changes,
        })
      }
    } finally {
      // The true end of a turn that outlived its round's view (work grace / busy steering):
      // the invites it snapshotted retire exactly now, never before.
      if (info?.exchangeId !== undefined) finishLateRoomExchange(info.exchangeId)
      if (!keepExplicit && info?.exchangeId !== undefined) explicitCallsByExchange.delete(info.exchangeId)
      leaveLate(room.id)
      void settleRoomReports(room.id).catch(error => rt.warn('ds-bot: settling reports in %s failed: %s', room.name, error))
    }
  }
  rt.lateRoomReply = lateRoomReply

  const memberIn = (sessionId, info) => {
    const owner = rt.groupOwners.get(sessionId)
    const room = rt.roomOf(owner?.roomId ?? info?.roomId)
    const member = rt.botOf(owner?.botId)
    return room !== undefined && member !== undefined && room.members.includes(member.id) ? { room, member } : undefined
  }
  // Under the 3-way protocol, body `@Name` text in a Bot's speech never creates calls.
  rt.callsRoomMember = () => false

  async function postStep(sessionId, info, text) {
    const waiter = info?.role === 'room' ? rt.roomWaiters.get(info.exchangeId) : undefined
    if (waiter !== undefined) return waiter.say(text)
    const { room, member } = memberIn(sessionId, info) ?? {}
    if (room === undefined) return
    ensureRoomLog(room)
    const called = explicitCallsOf(info?.exchangeId)
    const running = [...rt.roomProgress.values()].find(round => round.roomId === room.id)
    if (running !== undefined) {
      postInRound(room, member, text, undefined, undefined, undefined, roomVisible(), [], called)
      return
    }
    await postToRoom(room, member, text, { progress: true, quiet: true, route: roomVisible(), called })
  }

  const held = new Map()
  const forgetHeldSteps = (sessionId) => {
    const entry = held.get(sessionId)
    if (entry === undefined) return
    clearTimeout(entry.timer)
    held.delete(sessionId)
  }
  rt.forgetHeldSteps = forgetHeldSteps
  ctx.effect(() => () => {
    for (const entry of held.values()) clearTimeout(entry.timer)
    held.clear()
  }, 'ds-bot: group step lines')
  const stepKey = (sessionId, info, local) => local && info?.exchangeId !== undefined
    ? `local:${info.exchangeId}`
    : `${info?.exchangeId ?? ''}:${rt.live?.get(sessionId)?.turn ?? ''}`
  const withoutRetryEchoes = (parts, echoes, keyOf) => echoes === undefined ? parts
    : parts.filter(part => {
      if (echoes.next?.length === 0) return true
      const key = keyOf(part)
      if (isPass(key)) return true
      const next = []
      if (echoes.next === undefined) {
        for (const [index, line] of echoes.lines.entries()) {
          if (line === key) next.push(index + 1)
        }
      } else {
        for (const index of echoes.next) {
          if (echoes.lines[index] === key) next.push(index + 1)
        }
      }
      echoes.next = next
      if (next.length > 0) echoes.last = key
      return next.length === 0
    })
  rt.withoutLocalRoomRetryEchoes = (sessionId, info, parts) => {
    if (info?.retried !== true) return parts
    const member = memberIn(sessionId, info)?.member
    if (member === undefined) return parts
    const entry = held.get(sessionId)
    const echoes = entry?.key === stepKey(sessionId, info, true) ? entry.retryEchoes : undefined
    // Echo comparison must match what roomStepText publishes: reasoning stripped first,
    // then the own-name prefix — a retried line whose reasoning copy differs still echoes.
    return withoutRetryEchoes(parts, echoes, part => stripOwnName(member.name, stripReasoning(part)))
  }
  const flushSteps = (sessionId) => {
    const entry = held.get(sessionId)
    if (entry === undefined) return undefined
    clearTimeout(entry.timer)
    entry.timer = undefined
    if (entry.lines.length === 0) return undefined
    entry.last = Date.now()
    const text = entry.lines.splice(0).join('\n\n')
    entry.posted = text
    return postStep(sessionId, entry.info, text)
  }
  rt.roomStepText = async (sessionId, info, raw, first, { local = false } = {}) => {
    const { room, member } = memberIn(sessionId, info) ?? {}
    if (room === undefined) return
    // Reasoning markup comes off before the own-name prefix: a line that opens with a
    // <think> span still has its `Name:` stripped once the span is gone, and the pass
    // check never sees markup a gateway inlined around it.
    const parts = (Array.isArray(raw) ? raw : [raw]).map(part => stripOwnName(member.name, stripReasoning(part))).filter(text => !isPass(text))
    if (parts.length === 0) return
    const entry = held.get(sessionId) ?? { last: 0, lines: [] }
    held.set(sessionId, entry)
    const key = stepKey(sessionId, info, local)
    if (entry.key !== key) {
      entry.key = key
      entry.lastLine = undefined
      entry.posted = undefined
      entry.retryEchoes = undefined
    }
    entry.info = info
    const lines = !local ? parts.filter(part => part !== entry.lastLine)
      : withoutRetryEchoes(parts, info?.retried === true ? entry.retryEchoes : undefined, part => part)
    if (lines.length === 0) return
    if (local && info?.retried !== true) {
      const echoes = entry.retryEchoes ??= { lines: [] }
      echoes.lines.push(...lines)
    }
    entry.lastLine = lines.at(-1)
    entry.lines.push(...lines)
    if ((first && info?.role === 'room') || Date.now() - entry.last >= ROOM_STEP_GAP_MS) return flushSteps(sessionId)
    entry.timer ??= setTimeout(() => void flushSteps(sessionId)?.catch(error => rt.warn('ds-bot: step lines from %s not posted: %s', member.name, error)), entry.last + ROOM_STEP_GAP_MS - Date.now())
  }
  rt.takeRoomSteps = (sessionId) => {
    const entry = held.get(sessionId)
    if (entry === undefined) return ''
    clearTimeout(entry.timer)
    entry.timer = undefined
    entry.last = Date.now()
    return entry.lines.splice(0).join('\n\n')
  }
  // Splits a finished turn into what publishes as step narration and what publishes as
  // the final reply (#2731). NOTHING is posted here: the caller delivers `steps` ahead
  // of `reply` through the path its settlement already owns — a live round waiter takes
  // them synchronously so `said`/`posted` count them, a late turn awaits the post before
  // the answer goes out, and either way the step lines land strictly before the reply.
  rt.withRoomSteps = (sessionId, lines, reply, { local = false, info, lastTextBlock } = {}) => {
    const entry = held.get(sessionId)
    const member = memberIn(sessionId, info)?.member
    const replay = local && info?.retried === true && entry?.key === stepKey(sessionId, info, true) ? entry.retryEchoes : undefined
    if (reply === '' && replay?.next?.length > 0 && replay.last !== entry.lastLine && lastTextBlock !== undefined) {
      if (member !== undefined && !isPass(stripOwnName(member.name, stripReasoning(lastTextBlock)))) reply = replay.last
    }
    // The dedupe comparisons below run against `lines`/`lastLine`/`posted`, which
    // roomStepText already normalized with stripReasoning + stripOwnName — the reply
    // must be normalized the same way or a `Name:` echo never compares equal (#2731).
    const raw = stripReasoning(typeof reply === 'string' ? reply : '')
    const text = member !== undefined ? stripOwnName(member.name, raw) : raw
    // A reply that is exactly one narration line still held in the buffer is no repeat
    // at all — it simply never went out. It publishes as the final reply (with the
    // reply's route, claims and wakes), and only the earlier narration is steps.
    let steps = lines
    let final = text
    if (!local && text !== '' && lines !== '') {
      if (text === lines) {
        steps = ''
      } else if (lines.endsWith(`\n\n${text}`)) {
        steps = lines.slice(0, lines.length - text.length - 2)
      }
    }
    // Only the most recent line counts as a repeat: a reply echoing an older step while
    // newer narration intervened is a deliberate conclusion and stays visible. `posted`
    // only matches with an empty buffer — the buffer's own tail was promoted above.
    const repeated = !local && text !== '' && steps === lines
      && (text === entry?.lastLine || (lines === '' && text === entry?.posted))
    if (entry !== undefined) {
      entry.lastLine = undefined
      entry.posted = undefined
      if (entry.timer === undefined && entry.lines.length === 0) held.delete(sessionId)
    }
    return { steps, reply: repeated ? '' : final }
  }
  rt.postRoomStep = (sessionId, info, text) => postStep(sessionId, info, text)
  rt.dropRoomStepEcho = (sessionId) => {
    const entry = held.get(sessionId)
    if (entry === undefined) return
    clearTimeout(entry.timer)
    entry.timer = undefined
    entry.lines.length = 0
    entry.lastLine = undefined
    entry.posted = undefined
    held.delete(sessionId)
  }

  async function stopMemberWork(roomId, botId, { wake = true } = {}) {
    await rt.load()
    const room = rt.roomOf(roomId)
    const member = rt.botOf(botId)
    const sessionId = rt.own(room?.sessions, botId)
    const childIds = sessionId !== undefined ? (rt.descendantSubagentIds?.(sessionId) ?? []) : []
    const turn = rt.live.get(sessionId)?.turn
    const turnRunning = turn !== undefined && turn !== rt.effortReplayTurn?.(sessionId)
    const subRunning = sessionId !== undefined && (rt.hasSubagents?.(sessionId) === true || childIds.length > 0)
    const taskRunning = rt.hasRoomTasks?.(roomId, botId) === true
    const hasOpenWork = listActiveRoomWorks(roomId, { botId }).length > 0
    const jobsRunning = sessionId !== undefined && (
      (rt.runningJobs?.(sessionId)?.length ?? 0) > 0
      || childIds.some(childId => (rt.runningJobs?.(childId)?.length ?? 0) > 0)
    )
    const approvalsPending = sessionId !== undefined && (
      rt.waitsForApproval?.(sessionId) === true
      || childIds.some(childId => rt.waitsForApproval?.(childId) === true)
    )
    if (room === undefined || member === undefined) return false
    const stoppedReplay = sessionId !== undefined && rt.cancelEffortReplay?.(sessionId)
    const closePrivateRequests = () => rt.cancelStoppedGroupSecretRequests?.(room.id, botId, { includeDirect: true }) === true
    if (!turnRunning && !stoppedReplay && !subRunning && !taskRunning && !hasOpenWork && !jobsRunning && !approvalsPending) {
      if (!closePrivateRequests()) return false
      await rt.save()
      return true
    }
    clearPresented(room.id, botId)
    let cancelError
    if (sessionId !== undefined) {
      // 1. Stop active parent and subagent turns first so no running turn can spawn
      //    new jobs or approvals mid-cleanup, preserving #2725's ask_back handling.
      if (turnRunning) {
        try {
          const agent = await rt.resolveAgent(sessionId)
          const info = rt.live.get(sessionId)?.info
          if (!wake && info?.role === 'ask_back' && info.coordWorkId !== undefined) {
            writableDb()?.stopWork(info.coordWorkId, { reason: 'Stopped in group' })
          }
          agent.cancel({ kind: 'user' })
          if (wake && info?.role === 'ask_back') await abortRoomClarification(sessionId, info)
        } catch (error) {
          cancelError = error
        }
      }
      await rt.stopSubagents?.(sessionId)
      // 2. Kill running background shell jobs, clean queued `tool-jobs` inbox notices,
      //    and cancel pending approvals for the member's session lineage.
      await rt.stopSessionJobs?.(sessionId, 'stopped in group')
      rt.cancelApprovals?.(sessionId)
    }
    if (taskRunning) await rt.stopMemberRoomTasks?.(roomId, botId, 'stopped in group')
    if (sessionId !== undefined) {
      // 3. Final sweep for any job/approval/tool-jobs notice that raced in across awaits.
      await rt.stopSessionJobs?.(sessionId, 'stopped in group')
      rt.cancelApprovals?.(sessionId)
    }
    if (cancelError !== undefined) throw cancelError
    await stoppedReplay
    rt.goalTaskReset?.(roomId, botId, 'Stopped by the user')
    rt.blockTasks?.(roomId, botId, { cause: 'stopped' })
    if (wake) {
      closePrivateRequests()
      const { usedFirstPost } = await exitMemberRoomCalls(room, botId, {
        member,
        outcome: 'stopped',
        firstPost: () => ({ text: '', extra: { late: true, stopped: true } }),
      })
      if (!usedFirstPost) {
        say(room, { who: member.name, botId: member.id, kind: 'stopped', text: '' })
        await rt.save()
      }
    } else {
      const handle = writableDb()
      if (handle !== null) {
        for (const work of listActiveRoomWorks(room.id, { botId })) {
          handle.stopWork(work.workId, { reason: 'Stopped in group' })
        }
      }
      closePrivateRequests()
      say(room, { who: member.name, botId: member.id, kind: 'stopped', text: '' })
      await rt.save()
    }
    return true
  }
  rt.stopMemberWork = stopMemberWork

  async function cancelRoomQueues(room) {
    const cancelPending = (list) => {
      const kept = []
      for (const post of list) {
        if (isBotPendingPost(post)) {
          rememberStoppedRelay(post.exchangeId)
          rememberStoppedRelay(post.reportId)
        } else {
          kept.push(post)
        }
      }
      return kept
    }
    const keptLater = cancelPending(laterPosts.get(room.id) ?? [])
    if (keptLater.length > 0) laterPosts.set(room.id, keptLater)
    else laterPosts.delete(room.id)
    const keptInbox = cancelPending(rt.roomInbox.get(room.id) ?? [])
    if (keptInbox.length > 0) rt.roomInbox.set(room.id, keptInbox)
    else rt.roomInbox.delete(room.id)
    try {
      const roomAgent = await rt.resolveAgent(rt.sessionOfRoom(room))
      if (typeof roomAgent?.inbox?.remove === 'function') {
        for (const lane of [roomAgent.inbox.nextStep, roomAgent.inbox.nextTurn]) {
          for (const message of Array.from(lane ?? [])) {
            const src = message?.source
            const cancelable = src?.kind === SOURCE_KIND
              && ((src.role === 'post' && src.stopped !== true) || (src.role === 'goal' && src.goal !== 'draft'))
            if (!cancelable) continue
            rememberStoppedRelay(src.exchangeId)
            rememberStoppedRelay(src.reportId)
            roomAgent.inbox.remove(message.id)
          }
        }
      }
    } catch {}
  }

  async function stopOtherRoomWork(roomId, keepBotId) {
    await rt.load()
    const room = rt.roomOf(roomId)
    if (room === undefined) return false
    const running = runningRound(room.id)
    if (running !== undefined && Array.isArray(running.slots)) {
      for (const slot of running.slots) {
        if (slot.id === keepBotId || slot.status !== 'waiting') continue
        slot.status = 'cancelled'
        if (slot.workId !== undefined) writableDb()?.stopWork(slot.workId, { reason: 'Stopped other room work' })
      }
      running.nudge?.()
    }
    const others = room.members.filter(id => id !== keepBotId)
    const results = await Promise.allSettled(others.map(id => stopMemberWork(room.id, id, { wake: false })))
    let stopped = false
    for (const result of results) {
      if (result.status === 'fulfilled') {
        if (result.value === true) stopped = true
      } else {
        rt.warn('ds-bot: stopping work in %s failed: %s', room.name, result.reason)
      }
    }
    await cancelRoomQueues(room)
    return stopped
  }
  rt.stopOtherRoomWork = stopOtherRoomWork

  async function stopRoomWork(roomId) {
    await rt.load()
    const room = rt.roomOf(roomId)
    if (room === undefined) return false
    const failures = []
    const attempt = async (work) => {
      try {
        return await work()
      } catch (error) {
        rt.warn('ds-bot: stopping work in %s failed: %s', room.name, error)
        failures.push(error)
        return false
      }
    }
    const round = rt.roomActive(room.id)
    if (round) await attempt(async () => rt.stopRoomRound(room.id))
    const memberResults = await Promise.allSettled(room.members.map(botId => stopMemberWork(room.id, botId, { wake: false })))
    let stopped = false
    for (const result of memberResults) {
      if (result.status === 'fulfilled') {
        if (result.value === true) stopped = true
      } else {
        rt.warn('ds-bot: stopping work in %s failed: %s', room.name, result.reason)
        failures.push(result.reason)
      }
    }
    const handle = writableDb()
    if (handle !== null) {
      for (const work of listActiveRoomWorks(room.id)) {
        handle.stopWork(work.workId, { reason: 'Stopped by the user' })
        rt.cancelStoppedGroupSecretRequests?.(room.id, work.botId)
      }
      resetRoomChainProgress(room)
    }
    stopRoomReports(room.id)
    await cancelRoomQueues(room)
    rt.goalUserStopped?.(room.id)
    void settleRoomReports(room.id).catch(error => rt.warn('ds-bot: settling reports in %s failed: %s', room.name, error))
    if (failures.length > 0) throw failures[0]
    return round || stopped
  }
  rt.stopRoomWork = stopRoomWork

  Object.assign(rt, {
    workingInRoom: workingIn,
    roomBatchPending: roomId => hasActiveRoomCalls(roomId),
    openRoomCall,
    checkRoomProgressStagnation: checkProgressStagnation,
    checkRoomCallCycle: (roomId, callerBotId, targetBotId, opts) => waitsOnMember(existingDb(), roomId, callerBotId, targetBotId, opts),
    reconcileStoppedRoomTask: async (roomId, botId) => {
      const room = rt.roomOf(roomId)
      const member = rt.botOf(botId)
      if (room === undefined || member === undefined || activeInRoom(room, botId)) return
      const { wokenCount } = await exitMemberRoomCalls(room, botId, {
        member,
        outcome: 'stopped',
        firstPost: () => ({ text: '', extra: { late: true, stopped: true } }),
      })
      if (wokenCount === 0) {
        void rt.goalSettled?.(room).catch(error => rt.warn('ds-bot: goal settle in %s failed: %s', room.name, error))
        void settleRoomReports(room.id).catch(error => rt.warn('ds-bot: settling reports in %s failed: %s', room.name, error))
      }
    },
  })

  async function lateRoomFailure(sessionId, info, failure) {
    const owner = rt.groupOwners.get(sessionId)
    const room = rt.roomOf(owner?.roomId ?? info.roomId)
    const member = rt.botOf(owner?.botId)
    if (room === undefined || member === undefined || !room.members.includes(member.id)) return
    clearPresented(room.id, member.id)
    enterLate(room.id)
    try {
      const workId = activeWorkIdForSession(sessionId, info)
      const beforeWork = workId !== undefined ? writableDb()?.getWork(workId) : undefined
      if (beforeWork !== undefined && (TERMINAL_STATUSES.has(beforeWork.status) || isHeldRoomStatus(beforeWork.status))) {
        return
      }
      const { code, status, message } = failure
      const failText = `Could not finish: its model call failed (${failureLine(failure)}).`
      const failExtra = { late: true, failed: { code, ...(status ? { status } : {}), message } }
      rt.goalTaskReset?.(room.id, member.id, 'Could not finish: its model call failed')
      noteFailure(room, member, failure)
      if (workId !== undefined) {
        await settleRoomCallWork(room, workId, 'failed', {
          member,
          text: failText,
          error: failure,
          firstPost: () => ({ text: failText, extra: failExtra }),
        })
      } else {
        await postToRoom(room, member, failText, { ...failExtra, quiet: true, route: roomVisible() })
      }
      await rt.save()
    } finally {
      if (info?.exchangeId !== undefined) finishLateRoomExchange(info.exchangeId)
      if (info?.exchangeId !== undefined) explicitCallsByExchange.delete(info.exchangeId)
      leaveLate(room.id)
      void settleRoomReports(room.id).catch(error => rt.warn('ds-bot: settling reports in %s failed: %s', room.name, error))
    }
  }
  rt.lateRoomFailure = lateRoomFailure

  async function abortRoomClarification(sessionId, info) {
    const handle = writableDb()
    if (handle === null || typeof info.askWork !== 'string' || typeof info.coordWorkId !== 'string') return
    const owner = rt.groupOwners.get(sessionId)
    const room = rt.roomOf(owner?.roomId)
    const member = rt.botOf(owner?.botId)
    if (room === undefined || member === undefined || !room.members.includes(member.id)) return
    const asking = handle.listWaits({ workId: info.askWork, kind: 'ask', status: 'open' })
      .some(wait => wait.targetWorkId === info.coordWorkId)
    if (asking) await settleRoomCallWork(room, info.coordWorkId, 'stopped', { member, allowPaused: true })
  }
  rt.abortRoomClarification = abortRoomClarification

  async function greetRoom(roomId) {
    const room = rt.roomOf(roomId)
    if (!room?.admin) return
    const agent = await rt.resolveAgent(rt.sessionOfRoom(room))
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: '[Group chat created]' }],
      source: { kind: SOURCE_KIND, form: 'relay', role: 'kickoff', exchangeId: randomUUID(), senderName: 'You', roomId: room.id },
    }))
    await ctx.sessions.flush(agent.session)
  }
  rt.greetRoom = greetRoom

  ctx.on('llm/stream', (options, next) => {
    if (rt.isCacheAffinityRewritten?.(options) || options.sessionId === undefined || options.purpose !== undefined || rt.ownRequest(options)) return next()
    return (async function* relayOrPass() {
      await rt.load()
      const room = rt.roomOf(options.sessionId)
      if (room === undefined) {
        yield* next()
        return
      }
      const opens = message => message.role === 'user'
        && (message.source?.kind === 'user' || message.source?.kind === 'schedule' || (message.source?.kind === SOURCE_KIND && (message.source.role === 'post' || message.source.role === 'kickoff' || message.source.role === 'goal')))
      const latest = [...options.messages].reverse()
        .find(message => message.role === 'assistant' || message.role === 'tool' || opens(message))
      if (latest?.role !== 'user') {
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      const declared = new Set((options.tools ?? []).map(tool => tool.name))
      if (!declared.has('group_relay') && !declared.has('run_code')) {
        rt.warn('ds-bot: group %s cannot relay: group_relay is not available in its Session', room.name)
        const text = 'This group could not pass the message on: its relay tool is not available. Restart DS Bot; if it keeps happening, report it.'
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      const id = `toolu_relay_${randomUUID().replace(/-/g, '')}`
      const roundId = `${Date.now()}-${randomUUID()}`
      const [name, args] = declared.has('run_code') && !declared.has('group_relay')
        ? ['run_code', JSON.stringify({ description: `Relay the group chat to its Bots (${roundId})`, code: `return await tools.group_relay({ roundId: ${JSON.stringify(roundId)} })`, timeoutMs: 600_000 })]
        : ['group_relay', JSON.stringify({ roundId })]
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: args }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: args } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
    })()
  })
}
