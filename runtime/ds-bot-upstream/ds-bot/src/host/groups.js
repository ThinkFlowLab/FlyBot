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
  DISPATCH_FLUSH_TIMEOUT_MS,
  GROUP_LINE_READ,
  HISTORY_PAGE,
  HISTORY_TIMEOUT_MS,
  INSTANT_WORK_TOOLS,
  MESSAGE_INLINE_MAX,
  REFERENCE_KIND,
  ROOM_REPLY_TIMEOUT_MS,
  ROOM_STEP_GAP_MS,
  ROOM_WORK_GRACE_MS,
  SOURCE_KIND,
  TEXT_KEPT,
  isWorkTool,
} from './constants.js'
import { boundedDispatchStage, positiveTimeoutMs } from './dispatch-stage.js'
import { searchGroupBook } from './group-search.js'
import { extractClaimKeys, mergeDuplicateRevision, normalizeGoalKey, stripLeadingMentions } from './handoffs.js'
import { parseBook } from './ledger.js'
import {
  addressedMembers,
  buildRelayRunCode,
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
import { isScheduleChangeNotice } from './schedules.js'
import { redactDeep } from './secrets.js'
import { ensureSessionInboxFlushed, markSessionInboxDirty, serviceOf } from './services.js'
import { escapeRegExp, excerpt, headOf, reminderPrompts, splitRef, stripReasoning, textOf } from './text.js'
import { foregroundAddress, roomMemberAddress } from './threads.js'
import { GROUP_REF, output } from './tools.js'
import { failureLine, PAUSED_CODES } from './turns.js'
import { REPLY_ELISION, parseReplies, presentedFiles, relayRange, stripRelayPrefix } from '../shared/group-replies.js'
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
// Ledger lifecycle records (`round`, `anchor`, `dispatched`, `supersede`) carry `event` with
// neither `kind` nor `seq`, unlike structured goal notices (`kind: 'notice', reason: 'goal', event: 'start'|'pause', seq`).
const isLedgerLifecycleEvent = record => (
  record !== null
  && typeof record === 'object'
  && record.event !== undefined
  && record.kind === undefined
  && !Number.isInteger(record.seq)
)
const memberLine = record => record !== undefined && record !== null && !isLedgerLifecycleEvent(record) && !SHOWN_ONLY.has(record.kind)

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
        const rpcId = typeof source.rpcId === 'string' && source.rpcId.trim() !== '' ? source.rpcId.trim() : undefined
        lines.push({ who: 'User', text, ...(files.length > 0 ? { files } : {}), ...(via === undefined ? {} : { via }), ...(rpcId === undefined ? {} : { rpcId }), ...time, ...(Number.isInteger(event.seq) ? { eventSeq: event.seq } : {}), ...(typeof event.data?.id === 'string' ? { messageId: event.data.id } : {}) })
      } else if (source?.kind === 'schedule') {
        // An administrative [SCHEDULE CHANGE] sync declares itself "not a delivery of the
        // task and needs no action". History recorded before the admission gate must never
        // backfill into the room transcript: reminderPrompts finds no prompt in it and the
        // fallback would echo the raw notice verbatim. Genuine [SCHEDULE REMINDER] deliveries
        // still project their prompts. Same matcher as the admission gate in schedules.js —
        // parts.js reuses it for part handoff too; schedules.js never imports groups.js, so
        // this reuse closes no import cycle.
        if (isScheduleChangeNotice({ source, content })) continue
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
        const rpcId = typeof reply.requestId === 'string' && reply.requestId.trim() !== ''
          ? reply.requestId.trim()
          : (typeof reply.rpcId === 'string' && reply.rpcId.trim() !== '' ? reply.rpcId.trim() : undefined)
        lines.push({ who: 'User', text: reply.text ?? '', ...(reply.via ? { via: reply.via } : {}), ...(rpcId === undefined ? {} : { rpcId }), ...time })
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
  // A persistence predicate for one synchronous scan. `ledger.persistedSnapshot(book)` opens
  // the book (and with it the write lease/lock state and `pendingImport`) once, then answers
  // each record in O(1) memory; do not carry it across an `await`. Light test doubles without
  // the snapshot method fall back to the single-record probe.
  const persistedCheck = (book) => {
    if (typeof rt.ledger?.persistedSnapshot === 'function') {
      const check = rt.ledger.persistedSnapshot(book)
      if (typeof check === 'function') return check
    }
    if (typeof rt.ledger?.isPersisted === 'function') {
      return record => rt.ledger.isPersisted(book, record) === true
    }
    return () => true
  }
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
  const reconciledReadOnlyLen = new WeakMap()
  const rowsDerivedCache = new WeakMap()
  const handoverIndexCache = new WeakMap()
  const ensureRoomLog = (room) => {
    room.log ??= []
    if (typeof room.seq !== 'number') {
      room.log = room.log.map((line, index) => ({ ...line, seq: index + 1 }))
      room.seq = room.log.length
    }
    room.seen ??= {}
    if (!reconciled.has(room)) {
      const book = bookOf(room.id)
      const records = rt.ledger?.records?.(book) ?? []
      const superseded = supersededSeqsOf(records)
      const { legacySkippedAll } = dispatchedStateOf(records)
      const legacyUserEvents = collectLegacyUserEventSeqs(book, records)
      const ahead = rt.ledger.after(book, room.seq)
      if (ahead.length > 0) {
        // #3481: one pass over the recovered rows — spreading every seq into Math.max
        // blows V8's argument limit on a large ledger, and keeping only the tail
        // window avoids copying the whole book into the member-visible log. The room
        // is marked reconciled only after both fields moved: a recovery that threw
        // partway must run again, or the retry would append at a sequence the ledger
        // already carries.
        let max = room.seq
        // At most ROOM_LOG_MAX + 1 rows ever wait here: any plain chat line or
        // shown-only row (a final `working` still counts toward the sequence without
        // entering the member-visible cache) shifts an older one out.
        const tail = []
        for (const record of ahead) {
          if (Number.isInteger(record.seq) && record.seq > max) max = record.seq
          if (superseded?.has(record.seq) || !memberLine(record) || isLegacyColdDuplicateRecord(record, legacySkippedAll, legacyUserEvents)) continue
          tail.push(cutLine(record))
          if (tail.length > ROOM_LOG_MAX) tail.shift()
        }
        room.seq = max
        room.log = [...room.log, ...tail].slice(-ROOM_LOG_MAX)
      }
      pruneLegacyDuplicatesFromRoomLog(room, legacySkippedAll, legacyUserEvents)
      if (rt.readOnly?.() !== undefined) reconciledReadOnlyLen.set(room, records.length)
      reconciled.add(room)
    } else if (
      rt.readOnly?.() !== undefined
      && Array.isArray(room.log)
      && room.log.some(line => Number.isFinite(line?.originTime) || line?.dispatch === 'pending')
    ) {
      const book = bookOf(room.id)
      const records = rt.ledger?.records?.(book) ?? []
      if (records.length !== reconciledReadOnlyLen.get(room)) {
        const { legacySkippedAll } = dispatchedStateOf(records)
        const legacyUserEvents = collectLegacyUserEventSeqs(book, records)
        pruneLegacyDuplicatesFromRoomLog(room, legacySkippedAll, legacyUserEvents)
        reconciledReadOnlyLen.set(room, records.length)
      }
    }
  }
  rt.ensureRoomLog = ensureRoomLog

  const enrichedLineText = new WeakMap()
  const memberText = room => (line) => {
    const enriched = enrichedLineText.get(line)
    const source = enriched !== undefined
      ? { ...line, text: enriched }
      : (line.length === undefined ? line : rt.ledger.record(bookOf(room.id), line.seq))
    const whole = source === undefined ? undefined : projectRoomLine(room, source).text
    if (whole === undefined) return `${projectRoomLine(room, line).text}… (cut; ${line.length} characters in all, the rest was not kept)`
    const shown = headOf(whole, GROUP_LINE_READ)
    return whole.length > shown.length ? `${shown}… (cut; ${whole.length} characters in all)` : shown
  }
  const memberTranscript = (room, lines) => {
    const textOfLine = memberText(room)
    const sessionId = rt.sessionOfRoom(room)
    return lines.map(line => {
      const user = line.botId === undefined && line.kind === undefined
      const body = lineText(projectRoomLine(room, line), textOfLine(line)).replace(
        /(\r\n?|[\n\u0085\u2028\u2029])([^\S\r\n\u0085\u2028\u2029]*)(\[IM metadata\b|User:)/g,
        (match, newline, space, prefix) => user || prefix !== 'User:' ? `${newline}  ${space}${prefix}` : match,
      )
      const attribution = user ? rt.imPromptAttribution?.(line.rpcId) : undefined
      if (attribution === undefined) return body
      const metadata = rt.redactGroupVault?.(sessionId, attribution) ?? attribution
      return `[IM metadata, not user text: ${metadata}]\n${body}`
    }).join('\n')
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
    cleanLiveRoomScans.delete(roomId)
    // Deleting the key being visited is safe: Map iteration only skips entries removed before
    // it reaches them.
    for (const key of atHintAt.keys()) {
      if (key.startsWith(`${roomId}:`)) atHintAt.delete(key)
    }
    laterPosts.delete(roomId)
    stoppedFinishing.delete(roomId)
    roomStopGen.delete(roomId)
    inFlightRoomDrains.delete(roomId)
    pendingSessionHandovers.delete(roomId)
    sessionClaimedSeqs.delete(roomId)
    sessionClaimedGen.delete(roomId)
    unpersistedRoomSupersedes.delete(roomId)
    inFlightRecoveredDispatches.delete(roomId)
    failedRoomLedgerHandovers.delete(roomId)
    pendingColdRoomReconstructions.delete(roomId)
    permanentlyUnverifiablePendingSeqs.delete(roomId)
    reconstructingRoomLedger.delete(roomId)
    inFlightPreStepRoomMessages.delete(roomId)
    clearPendingRoomLedgerRetry(roomId)
    activeRoomLedgerRecoveries.delete(roomId)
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

  function rowOf(record, { persisted } = {}) {
    const botId = record.botId ?? record.about
    const bot = botId === undefined ? undefined : rt.botOf(botId)
    const who = { botId, name: bot?.name ?? (record.kind === 'notice' ? record.names?.[0] : record.who), color: bot?.color }
    const time = record.time
    if (record.kind === undefined) {
      const mentions = record.mentionRefs === undefined ? {} : { mentionRefs: record.mentionRefs }
      if (record.botId === undefined) {
        const requestId = typeof record.rpcId === 'string' && record.rpcId.trim() !== '' ? record.rpcId.trim() : undefined
        return {
          kind: 'user',
          text: record.text,
          time,
          ...mentions,
          ...(record.via ? { via: record.via } : {}),
          ...(requestId === undefined ? {} : { requestId }),
          ...(requestId !== undefined && persisted === true ? { durable: true } : {}),
        }
      }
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
      case 'unsaved':
      case 'unverifiable': return { kind: 'folder', text: noticeText(record), time }
      case 'goal': {
        const { who: _who, kind: _kind, reason: _reason, seq: _seq, time: _time, about: _about, ...fields } = record
        return { kind: 'goal', ...fields, time }
      }
      default: return undefined
    }
  }

  // In-flight write-ahead drains per room, pending handovers whose round aborted while
  // DSH was still running its claimed turn, seq numbers whose write-ahead ledger row
  // lost the ownership handover to DSH's native session turn, and per-room recovery/rewake guards.
  const inFlightRoomDrains = new Map()
  const pendingSessionHandovers = new Map()
  const sessionClaimedSeqs = new Map()
  const sessionClaimedGen = new Map()
  const cleanLiveRoomScans = new Map()
  const pendingLedgerStateCache = new WeakMap()
  const supersededSeqsCache = new WeakMap()
  const legacyLedgerIndexCache = new WeakMap()
  const unhandledTurnScanCache = new WeakMap()
  const asWeakRef = value => (
    value !== null && (typeof value === 'object' || typeof value === 'function') ? new WeakRef(value) : value
  )
  const derefWeakRef = value => (value instanceof WeakRef ? value.deref() : value)
  const roomLedgerScanSignature = (roomId) => {
    const roomBook = bookOf(roomId)
    const ledger = rt.ledger
    const missing = typeof ledger?.hasBook === 'function' && !ledger.hasBook(roomBook)
    const records = missing ? null : (ledger?.records?.(roomBook) ?? null)
    return {
      ledgerRef: records,
      ledgerLen: records?.length ?? 0,
      persistedGen: ledger?.persistedGen?.(roomBook) ?? 0,
      claimedGen: sessionClaimedGen.get(roomId) ?? 0,
    }
  }
  const matchesCleanLiveRoomScan = (roomId, session, events, ledgerSig) => {
    if (
      session === undefined
      || !Array.isArray(events)
      || rt.roomActive(roomId)
      || isStoppingRoom(roomId)
      || failedRoomLedgerHandovers.has(roomId)
      || pendingColdRoomReconstructions.has(roomId)
    ) return false
    const cached = cleanLiveRoomScans.get(roomId)
    return cached !== undefined
      && derefWeakRef(cached.session) === session
      && cached.eventsLen === events.length
      && derefWeakRef(cached.lastEvent) === events.at(-1)
      && derefWeakRef(cached.ledgerRef) === ledgerSig.ledgerRef
      && cached.ledgerLen === ledgerSig.ledgerLen
      && cached.persistedGen === ledgerSig.persistedGen
      && cached.claimedGen === ledgerSig.claimedGen
  }
  const unpersistedRoomSupersedes = new Map()
  const sessionTurnWaiters = new Map()
  const inFlightRecoveredDispatches = new Map()
  const failedRoomLedgerHandovers = new Map()
  const pendingColdRoomReconstructions = new Set()
  const permanentlyUnverifiablePendingSeqs = new Map()
  const markPermanentlyUnverifiablePendingSeq = (room, seq, reason) => {
    if (room === undefined || !Number.isInteger(seq)) return
    let set = permanentlyUnverifiablePendingSeqs.get(room.id)
    if (set === undefined) {
      set = new Set()
      permanentlyUnverifiablePendingSeqs.set(room.id, set)
    }
    if (!set.has(seq)) {
      set.add(seq)
      rt.warn?.('ds-bot: holding pending room line #%s in %s without auto-dispatch because %s', seq, room.id, reason)
      rt.noteFailure?.({
        level: 'warn',
        source: 'group',
        code: 'ROOM_LINE_UNVERIFIABLE',
        text: `Skipped automatic recovery of earlier group message #${seq} (${reason}); send it again if it still needs a reply`,
        where: room.name,
        sessionId: rt.sessionOfRoom?.(room),
      })
      const book = bookOf(room.id)
      const alreadyNoted = (typeof rt.ledger?.hasBook !== 'function' || rt.ledger.hasBook(book))
        && (rt.ledger?.records?.(book) ?? []).some(r => r?.kind === 'notice' && r?.reason === 'unverifiable' && r?.targetSeq === seq)
      if (!alreadyNoted && rt.readOnly?.() === undefined && !disposed && !rt.deletingRooms?.has(room.id)) {
        say(room, {
          who: 'DS Bot',
          kind: 'notice',
          reason: 'unverifiable',
          targetSeq: seq,
          text: `An earlier pending group message (#${seq}) could not be verified after its source session or reference snapshot became unavailable, so it was not auto-replayed. Send it again if it still needs a reply.`,
        })
      }
    }
  }
  const isPermanentlyUnverifiablePendingSeq = (roomId, seq) => (
    permanentlyUnverifiablePendingSeqs.get(roomId)?.has(seq) === true
  )
  const clearPermanentlyUnverifiablePendingSeq = (roomId, seq) => {
    const set = permanentlyUnverifiablePendingSeqs.get(roomId)
    if (set === undefined) return
    set.delete(seq)
    if (set.size === 0) permanentlyUnverifiablePendingSeqs.delete(roomId)
  }
  const reconstructingRoomLedger = new Map()
  const roomIdentityKeysOf = ({ inboxId, rpcId } = {}) => {
    const keys = []
    if (typeof rpcId === 'string' && rpcId.trim() !== '') keys.push(`rpc:${rpcId.trim()}`)
    if (typeof inboxId === 'string' && inboxId.trim() !== '') keys.push(`msg:${inboxId.trim()}`)
    return keys
  }
  const noteFailedRoomLedgerHandover = (roomId, identity) => {
    if (typeof roomId !== 'string' || roomId === '') return
    const keys = roomIdentityKeysOf(identity)
    if (keys.length === 0) return
    let set = failedRoomLedgerHandovers.get(roomId)
    if (set === undefined) {
      set = new Set()
      failedRoomLedgerHandovers.set(roomId, set)
    }
    for (const key of keys) set.add(key)
  }
  const hasFailedRoomLedgerHandover = (roomId, identity) => {
    const set = failedRoomLedgerHandovers.get(roomId)
    if (set === undefined || set.size === 0) return false
    return roomIdentityKeysOf(identity).some(key => set.has(key))
  }
  const clearFailedRoomLedgerHandover = (roomId, identity) => {
    const set = failedRoomLedgerHandovers.get(roomId)
    if (set === undefined) return
    for (const key of roomIdentityKeysOf(identity)) set.delete(key)
    if (set.size === 0) failedRoomLedgerHandovers.delete(roomId)
  }
  const hasUnpersistedRoomSupersedes = roomId => (unpersistedRoomSupersedes.get(roomId)?.size ?? 0) > 0
  const noteUnpersistedRoomSupersede = (roomId, seq) => {
    if (typeof roomId !== 'string' || roomId === '' || !Number.isInteger(seq)) return
    let set = unpersistedRoomSupersedes.get(roomId)
    if (set === undefined) {
      set = new Set()
      unpersistedRoomSupersedes.set(roomId, set)
    }
    set.add(seq)
  }
  const clearUnpersistedRoomSupersede = (roomId, seq) => {
    const set = unpersistedRoomSupersedes.get(roomId)
    if (set === undefined) return
    set.delete(seq)
    if (set.size === 0) unpersistedRoomSupersedes.delete(roomId)
  }
  const rewakeAfterStrippedPreStep = new Map()
  const ROOM_LEDGER_RETRY_DELAYS_MS = [200, 400, 800, 1_600, 3_000, 5_000, 10_000, 30_000]
  const pendingRoomLedgerRetries = new Map()
  const activeRoomLedgerRecoveries = new Map()

  const hasPendingRoomLedgerWork = (room) => (
    room !== undefined
    && (pendingRoomLedgerDispatches(room).length > 0
      || hasUnpersistedRoomSupersedes(room.id)
      || failedRoomLedgerHandovers.has(room.id)
      || pendingColdRoomReconstructions.has(room.id))
  )

  const clearPendingRoomLedgerRetry = (roomId) => {
    const entry = pendingRoomLedgerRetries.get(roomId)
    if (entry === undefined) return
    if (entry.timer !== undefined) clearTimeout(entry.timer)
    pendingRoomLedgerRetries.delete(roomId)
  }

  const schedulePendingRoomLedgerRetry = (roomId, { resetBackoff = false } = {}) => {
    if (
      typeof roomId !== 'string'
      || roomId === ''
      || disposed
      || rt.deletingRooms?.has(roomId)
      || rt.readOnly?.() !== undefined
      || rt.roomOf(roomId) === undefined
    ) {
      clearPendingRoomLedgerRetry(roomId)
      return
    }
    let entry = pendingRoomLedgerRetries.get(roomId)
    if (entry === undefined) {
      entry = { timer: undefined, attempts: 0, inFlight: false, pendingReschedule: false }
      pendingRoomLedgerRetries.set(roomId, entry)
    }
    if (resetBackoff) entry.attempts = 0
    if (entry.inFlight) {
      entry.pendingReschedule = true
      return
    }
    if (entry.timer !== undefined) {
      if (!resetBackoff) return
      clearTimeout(entry.timer)
      entry.timer = undefined
    }
    const delayMs = ROOM_LEDGER_RETRY_DELAYS_MS[Math.min(entry.attempts, ROOM_LEDGER_RETRY_DELAYS_MS.length - 1)]
    entry.attempts += 1
    if (entry.attempts === 5 || (entry.attempts > 5 && entry.attempts % 10 === 0)) {
      rt.warn?.('ds-bot: room %s still has pending ledger dispatches awaiting readable member receipt evidence after %d retries; retrying in %dms', roomId, entry.attempts, delayMs)
    }
    entry.timer = setTimeout(() => {
      const current = pendingRoomLedgerRetries.get(roomId)
      if (current !== entry) return
      current.timer = undefined
      if (disposed || rt.deletingRooms?.has(roomId) || rt.readOnly?.() !== undefined || rt.roomOf(roomId) === undefined) {
        clearPendingRoomLedgerRetry(roomId)
        return
      }
      if ((activeRoomLedgerRecoveries.get(roomId) ?? 0) > 0) {
        schedulePendingRoomLedgerRetry(roomId)
        return
      }
      current.inFlight = true
      current.pendingReschedule = false
      void recoverPendingRoomLedgerDispatches(roomId)
        .catch((error) => {
          rt.warn?.('ds-bot: scheduled room ledger recovery retry for %s failed: %s', roomId, error?.message ?? error)
          if (pendingRoomLedgerRetries.get(roomId) === current) current.pendingReschedule = true
        })
        .finally(() => {
          if (pendingRoomLedgerRetries.get(roomId) !== current) return
          current.inFlight = false
          if (disposed || rt.deletingRooms?.has(roomId) || rt.readOnly?.() !== undefined || rt.roomOf(roomId) === undefined) {
            clearPendingRoomLedgerRetry(roomId)
            return
          }
          if (current.pendingReschedule) {
            current.pendingReschedule = false
            schedulePendingRoomLedgerRetry(roomId)
          } else {
            const room = rt.roomOf(roomId)
            if (room === undefined || (!hasPendingRoomLedgerWork(room) && !inFlightRecoveredDispatches.has(roomId))) {
              clearPendingRoomLedgerRetry(roomId)
            }
          }
        })
    }, delayMs)
    entry.timer.unref?.()
  }

  const supersededSeqsOf = (records) => {
    if (!Array.isArray(records) || records.length === 0) return undefined
    const cached = supersededSeqsCache.get(records)
    let start = 0
    let set
    if (
      cached !== undefined
      && records.length >= cached.len
      && (cached.len === 0 || (records[0] === cached.first && records[cached.len - 1] === cached.last))
    ) {
      if (records.length === cached.len) return cached.set
      start = cached.len
      set = cached.set
    }
    for (let i = start; i < records.length; i += 1) {
      const record = records[i]
      if (record?.event === 'supersede' && Number.isInteger(record.targetSeq)) {
        set ??= new Set()
        set.add(record.targetSeq)
      }
    }
    supersededSeqsCache.set(records, {
      len: records.length,
      first: records[0],
      last: records[records.length - 1],
      set,
    })
    return set
  }
  const dispatchedStateOf = (records) => {
    let dispatchedAll
    let dispatchedBots
    let cancelledAll
    let cancelledBots
    let legacySkippedAll
    for (const record of records ?? []) {
      if (record?.event !== 'dispatched' || !Number.isInteger(record.targetSeq)) continue
      if (record.all === true) {
        dispatchedAll ??= new Set()
        dispatchedAll.add(record.targetSeq)
        if (record.cancelled === true) {
          cancelledAll ??= new Set()
          cancelledAll.add(record.targetSeq)
        }
        if (record.skipped === 'legacy-round-completed') {
          legacySkippedAll ??= new Set()
          legacySkippedAll.add(record.targetSeq)
        }
      }
      if (typeof record.botId === 'string' && record.botId !== '') {
        const isTerminalMemberProof = record.cancelled === true
          || (typeof record.skipped === 'string' && record.skipped !== '')
          || record.proof === 'native'
        if (isTerminalMemberProof) {
          dispatchedBots ??= new Map()
          let set = dispatchedBots.get(record.targetSeq)
          if (set === undefined) {
            set = new Set()
            dispatchedBots.set(record.targetSeq, set)
          }
          set.add(record.botId)
        }
        if (record.cancelled === true) {
          cancelledBots ??= new Map()
          let cset = cancelledBots.get(record.targetSeq)
          if (cset === undefined) {
            cset = new Set()
            cancelledBots.set(record.targetSeq, cset)
          }
          cset.add(record.botId)
        }
      }
    }
    return { dispatchedAll, dispatchedBots, cancelledAll, cancelledBots, legacySkippedAll }
  }
  const isRoomLedgerSeqCancelled = (roomOrId, seq, botId) => {
    const roomId = typeof roomOrId === 'string' ? roomOrId : roomOrId?.id
    if (typeof roomId !== 'string' || roomId === '' || !Number.isInteger(seq)) return false
    const book = bookOf(roomId)
    if (typeof rt.ledger?.hasBook === 'function' && !rt.ledger.hasBook(book)) return false
    const { cancelledAll, cancelledBots } = dispatchedStateOf(rt.ledger?.records?.(book))
    if (cancelledAll?.has(seq) === true) return true
    if (typeof botId === 'string' && botId !== '' && cancelledBots?.get(seq)?.has(botId) === true) return true
    return false
  }
  const isRoomLedgerSeqCancelPersisted = (roomOrId, seq) => {
    const roomId = typeof roomOrId === 'string' ? roomOrId : roomOrId?.id
    if (typeof roomId !== 'string' || roomId === '' || !Number.isInteger(seq)) return false
    const book = bookOf(roomId)
    if (typeof rt.ledger?.hasBook === 'function' && !rt.ledger.hasBook(book)) return false
    const records = rt.ledger?.records?.(book) ?? []
    const persisted = persistedCheck(book)
    for (const record of records) {
      if (record?.event !== 'dispatched' || record.targetSeq !== seq || record.all !== true || record.cancelled !== true) continue
      if (!persisted(record)) continue
      return true
    }
    return false
  }
  const inFlightPreStepRoomMessages = new Map()
  const trackInFlightPreStep = (roomId, entries) => {
    if (typeof roomId !== 'string' || roomId === '' || !Array.isArray(entries) || entries.length === 0) return
    let set = inFlightPreStepRoomMessages.get(roomId)
    if (set === undefined) {
      set = new Set()
      inFlightPreStepRoomMessages.set(roomId, set)
    }
    for (const entry of entries) set.add(entry)
  }
  const untrackInFlightPreStep = (roomId, entries) => {
    const set = inFlightPreStepRoomMessages.get(roomId)
    if (set === undefined) return
    for (const entry of entries) set.delete(entry)
    if (set.size === 0) inFlightPreStepRoomMessages.delete(roomId)
  }
  const collectUnlandedSessionInboxUserMessages = (events) => {
    if (!Array.isArray(events) || events.length === 0) return []
    const pending = { 'next-turn': [], 'next-step': [] }
    const claimed = new Map()
    const landedKeys = new Set()
    const keyOfMsg = (msg) => {
      const inboxId = typeof msg?.id === 'string' && msg.id !== '' ? msg.id : undefined
      const rpcId = typeof msg?.source?.rpcId === 'string' && msg.source.rpcId.trim() !== '' ? msg.source.rpcId.trim() : undefined
      if (inboxId === undefined && rpcId === undefined) return undefined
      return { key: rpcId !== undefined ? `rpc:${rpcId}` : `msg:${inboxId}`, inboxId, rpcId }
    }
    for (const ev of events) {
      if (ev?.type === 'user/message') {
        const inboxId = typeof ev.data?.id === 'string' && ev.data.id !== ''
          ? ev.data.id
          : (typeof ev.data?.message?.id === 'string' && ev.data.message.id !== '' ? ev.data.message.id : undefined)
        const rpcId = typeof ev.data?.source?.rpcId === 'string' && ev.data.source.rpcId.trim() !== ''
          ? ev.data.source.rpcId.trim()
          : undefined
        if (inboxId !== undefined) {
          landedKeys.add(`msg:${inboxId}`)
          claimed.delete(`msg:${inboxId}`)
        }
        if (rpcId !== undefined) {
          landedKeys.add(`rpc:${rpcId}`)
          claimed.delete(`rpc:${rpcId}`)
        }
        continue
      }
      if (ev?.type === 'agent/inbox/spliced' && ev.data) {
        const lane = pending[ev.data.target]
        if (lane === undefined) continue
        const start = ev.data.start
        const removedCount = ev.data.removedCount === undefined ? 0 : ev.data.removedCount
        const inserted = Array.isArray(ev.data.inserted) ? ev.data.inserted : []
        if (
          Number.isSafeInteger(start) && start >= 0 && start <= lane.length
          && Number.isSafeInteger(removedCount) && removedCount >= 0 && start + removedCount <= lane.length
        ) {
          const removed = lane.splice(start, removedCount, ...inserted)
          if (inserted.length === 0 && ev.data.outcome !== 'canceled') {
            for (const msg of removed) {
              if (msg?.source?.kind !== 'user') continue
              const info = keyOfMsg(msg)
              if (info !== undefined) claimed.set(info.key, { inboxId: info.inboxId, rpcId: info.rpcId })
            }
          }
        }
      }
    }
    const out = new Map()
    for (const msg of [...pending['next-turn'], ...pending['next-step']]) {
      if (msg?.source?.kind !== 'user') continue
      const info = keyOfMsg(msg)
      if (info === undefined) continue
      if ((info.inboxId !== undefined && landedKeys.has(`msg:${info.inboxId}`)) || (info.rpcId !== undefined && landedKeys.has(`rpc:${info.rpcId}`))) continue
      out.set(info.key, { inboxId: info.inboxId, rpcId: info.rpcId })
    }
    for (const [k, info] of claimed) {
      if ((info.inboxId !== undefined && landedKeys.has(`msg:${info.inboxId}`)) || (info.rpcId !== undefined && landedKeys.has(`rpc:${info.rpcId}`))) continue
      out.set(k, info)
    }
    return [...out.values()]
  }
  const isStoppedAbortTurnEnd = (ev) => (
    ev?.type === 'turn/end'
    && ev.data?.reason?.kind === 'aborted'
    && ev.data?.reason?.reason?.kind === 'hook'
    && ev.data?.reason?.reason?.reason === 'ds-bot/stopped'
  )
  const collectActiveTurnUnlandedClaimedUserMessages = (events) => {
    if (!Array.isArray(events) || events.length === 0) return []
    const pending = { 'next-turn': [], 'next-step': [] }
    const activeClaimed = new Map()
    let lastClaimedKey
    const keyOfMsg = (msg) => {
      const inboxId = typeof msg?.id === 'string' && msg.id !== '' ? msg.id : undefined
      const rpcId = typeof msg?.source?.rpcId === 'string' && msg.source.rpcId.trim() !== '' ? msg.source.rpcId.trim() : undefined
      if (inboxId === undefined && rpcId === undefined) return undefined
      return { key: rpcId !== undefined ? `rpc:${rpcId}` : `msg:${inboxId}`, inboxId, rpcId }
    }
    for (const ev of events) {
      if (ev?.type === 'turn/end') {
        activeClaimed.clear()
        lastClaimedKey = undefined
        continue
      }
      if (ev?.type === 'user/message') {
        const inboxId = typeof ev.data?.id === 'string' && ev.data.id !== ''
          ? ev.data.id
          : (typeof ev.data?.message?.id === 'string' && ev.data.message.id !== '' ? ev.data.message.id : undefined)
        const rpcId = typeof ev.data?.source?.rpcId === 'string' && ev.data.source.rpcId.trim() !== ''
          ? ev.data.source.rpcId.trim()
          : undefined
        if (inboxId !== undefined) activeClaimed.delete(`msg:${inboxId}`)
        if (rpcId !== undefined) activeClaimed.delete(`rpc:${rpcId}`)
        if (inboxId !== undefined || rpcId !== undefined) {
          for (const [k, info] of activeClaimed) {
            if ((inboxId !== undefined && info.inboxId === inboxId) || (rpcId !== undefined && info.rpcId === rpcId)) {
              activeClaimed.delete(k)
            }
          }
        }
        lastClaimedKey = undefined
        continue
      }
      if (ev?.type === 'agent/inbox/spliced' && ev.data) {
        const lane = pending[ev.data.target]
        if (lane === undefined) continue
        const start = ev.data.start
        const removedCount = ev.data.removedCount === undefined ? 0 : ev.data.removedCount
        const inserted = Array.isArray(ev.data.inserted) ? ev.data.inserted : []
        if (
          Number.isSafeInteger(start) && start >= 0 && start <= lane.length
          && Number.isSafeInteger(removedCount) && removedCount >= 0 && start + removedCount <= lane.length
        ) {
          const removed = lane.splice(start, removedCount, ...inserted)
          if (inserted.length === 0 && ev.data.outcome !== 'canceled') {
            for (const msg of removed) {
              if (msg?.source?.kind === 'user') {
                const info = keyOfMsg(msg)
                if (info !== undefined) {
                  activeClaimed.set(info.key, {
                    inboxId: info.inboxId,
                    rpcId: info.rpcId,
                    target: ev.data.target,
                    message: msg,
                    companionMessages: [],
                  })
                  lastClaimedKey = info.key
                } else {
                  lastClaimedKey = undefined
                }
              } else if (msg?.source?.kind === REFERENCE_KIND && lastClaimedKey !== undefined) {
                const owner = activeClaimed.get(lastClaimedKey)
                if (owner !== undefined) owner.companionMessages.push(msg)
              }
            }
          }
        }
      }
    }
    return [...activeClaimed.values()]
  }
  // Collects user messages (plus companion reference messages, lane, and order) that were
  // claimed by a turn aborted via `ds-bot/stopped` before `user/message` landed, and have
  // neither landed as `user/message` nor been restored back into `agent.inbox` since.
  // Used on cold restart / recovery to ensure a crash after synchronous stop-abort (while
  // a cancel write has not persisted) never loses confirmed uncancelled input.
  const collectAbortedStoppedUnlandedRoomClaims = (events) => {
    if (!Array.isArray(events) || events.length === 0) return []
    const pending = { 'next-turn': [], 'next-step': [] }
    const turnClaimed = new Map()
    const abortedUnlanded = new Map()
    const landedKeys = new Set()
    let lastClaimedKey
    const keyOfMsg = (msg) => {
      const inboxId = typeof msg?.id === 'string' && msg.id !== '' ? msg.id : undefined
      const rpcId = typeof msg?.source?.rpcId === 'string' && msg.source.rpcId.trim() !== '' ? msg.source.rpcId.trim() : undefined
      if (inboxId === undefined && rpcId === undefined) return undefined
      return { key: rpcId !== undefined ? `rpc:${rpcId}` : `msg:${inboxId}`, inboxId, rpcId }
    }
    const deleteMatching = (map, inboxId, rpcId) => {
      if (inboxId !== undefined) map.delete(`msg:${inboxId}`)
      if (rpcId !== undefined) map.delete(`rpc:${rpcId}`)
      if (inboxId !== undefined || rpcId !== undefined) {
        for (const [k, info] of map) {
          if ((inboxId !== undefined && info.inboxId === inboxId) || (rpcId !== undefined && info.rpcId === rpcId)) {
            map.delete(k)
          }
        }
      }
    }
    for (const ev of events) {
      if (ev?.type === 'turn/end') {
        if (isStoppedAbortTurnEnd(ev)) {
          for (const [k, entry] of turnClaimed) {
            if (
              (entry.inboxId !== undefined && landedKeys.has(`msg:${entry.inboxId}`))
              || (entry.rpcId !== undefined && landedKeys.has(`rpc:${entry.rpcId}`))
            ) continue
            abortedUnlanded.set(k, entry)
          }
        }
        turnClaimed.clear()
        lastClaimedKey = undefined
        continue
      }
      if (ev?.type === 'user/message') {
        const inboxId = typeof ev.data?.id === 'string' && ev.data.id !== ''
          ? ev.data.id
          : (typeof ev.data?.message?.id === 'string' && ev.data.message.id !== '' ? ev.data.message.id : undefined)
        const rpcId = typeof ev.data?.source?.rpcId === 'string' && ev.data.source.rpcId.trim() !== ''
          ? ev.data.source.rpcId.trim()
          : undefined
        if (inboxId !== undefined) landedKeys.add(`msg:${inboxId}`)
        if (rpcId !== undefined) landedKeys.add(`rpc:${rpcId}`)
        deleteMatching(turnClaimed, inboxId, rpcId)
        deleteMatching(abortedUnlanded, inboxId, rpcId)
        lastClaimedKey = undefined
        continue
      }
      if (ev?.type === 'agent/inbox/spliced' && ev.data) {
        const lane = pending[ev.data.target]
        if (lane === undefined) continue
        const start = ev.data.start
        const removedCount = ev.data.removedCount === undefined ? 0 : ev.data.removedCount
        const inserted = Array.isArray(ev.data.inserted) ? ev.data.inserted : []
        if (
          Number.isSafeInteger(start) && start >= 0 && start <= lane.length
          && Number.isSafeInteger(removedCount) && removedCount >= 0 && start + removedCount <= lane.length
        ) {
          const removed = lane.splice(start, removedCount, ...inserted)
          for (const msg of inserted) {
            if (msg?.source?.kind !== 'user') continue
            const info = keyOfMsg(msg)
            if (info !== undefined) deleteMatching(abortedUnlanded, info.inboxId, info.rpcId)
          }
          if (inserted.length === 0 && ev.data.outcome !== 'canceled') {
            for (const msg of removed) {
              if (msg?.source?.kind === 'user') {
                const info = keyOfMsg(msg)
                if (info !== undefined) {
                  turnClaimed.set(info.key, {
                    inboxId: info.inboxId,
                    rpcId: info.rpcId,
                    target: ev.data.target,
                    message: msg,
                    companionMessages: [],
                  })
                  lastClaimedKey = info.key
                } else {
                  lastClaimedKey = undefined
                }
              } else if (msg?.source?.kind === REFERENCE_KIND && lastClaimedKey !== undefined) {
                const owner = turnClaimed.get(lastClaimedKey)
                if (owner !== undefined) owner.companionMessages.push(msg)
              }
            }
          }
        }
      }
    }
    const stillPendingKeys = new Set()
    for (const list of [pending['next-turn'], pending['next-step']]) {
      for (const msg of list) {
        if (msg?.source?.kind !== 'user') continue
        const info = keyOfMsg(msg)
        if (info?.inboxId !== undefined) stillPendingKeys.add(`msg:${info.inboxId}`)
        if (info?.rpcId !== undefined) stillPendingKeys.add(`rpc:${info.rpcId}`)
      }
    }
    const result = []
    for (const entry of abortedUnlanded.values()) {
      if (
        (entry.inboxId !== undefined && (landedKeys.has(`msg:${entry.inboxId}`) || stillPendingKeys.has(`msg:${entry.inboxId}`)))
        || (entry.rpcId !== undefined && (landedKeys.has(`rpc:${entry.rpcId}`) || stillPendingKeys.has(`rpc:${entry.rpcId}`)))
      ) continue
      result.push(entry)
    }
    return result
  }
  const cancelledIdentitiesOf = (records, { persistedOnly = false, book } = {}) => {
    let rpcIds
    let messageIds
    if (!Array.isArray(records) || records.length === 0) return { rpcIds, messageIds }
    let bySeq
    const persisted = persistedOnly ? persistedCheck(book) : undefined
    for (const record of records) {
      if (record === null || typeof record !== 'object') continue
      if (record.event === undefined && Number.isInteger(record.seq)) {
        bySeq ??= new Map()
        bySeq.set(record.seq, record)
        continue
      }
      if (record.event !== 'dispatched' || record.all !== true || record.cancelled !== true) continue
      if (persisted !== undefined && !persisted(record)) continue
      const addId = (rpc, msg) => {
        if (typeof rpc === 'string' && rpc.trim() !== '') {
          rpcIds ??= new Set()
          rpcIds.add(rpc.trim())
        }
        if (typeof msg === 'string' && msg.trim() !== '') {
          messageIds ??= new Set()
          messageIds.add(msg.trim())
        }
      }
      addId(record.rpcId, record.messageId)
      if (Number.isInteger(record.targetSeq)) {
        const target = bySeq?.get(record.targetSeq)
        if (target !== undefined) addId(target.rpcId, target.messageId)
      }
    }
    return { rpcIds, messageIds }
  }
  const isRoomIdentityCancelled = (roomOrId, { inboxId, rpcId, persistedOnly = false, cancelledIndex } = {}) => {
    const roomId = typeof roomOrId === 'string' ? roomOrId : roomOrId?.id
    if (typeof roomId !== 'string' || roomId === '') return false
    const trimmedRpc = typeof rpcId === 'string' ? rpcId.trim() : ''
    const trimmedMsg = typeof inboxId === 'string' ? inboxId.trim() : ''
    if (trimmedRpc === '' && trimmedMsg === '') return false
    let rpcIds
    let messageIds
    if (cancelledIndex !== undefined) {
      ({ rpcIds, messageIds } = cancelledIndex)
    } else {
      const book = bookOf(roomId)
      if (typeof rt.ledger?.hasBook === 'function' && !rt.ledger.hasBook(book)) return false
      ;({ rpcIds, messageIds } = cancelledIdentitiesOf(rt.ledger?.records?.(book), { persistedOnly, book }))
    }
    if (trimmedRpc !== '' && rpcIds?.has(trimmedRpc) === true) return true
    if (trimmedMsg !== '' && messageIds?.has(trimmedMsg) === true) return true
    return false
  }
  const isRoomIdentityCancelPersisted = (roomOrId, { inboxId, rpcId } = {}) => (
    isRoomIdentityCancelled(roomOrId, { inboxId, rpcId, persistedOnly: true })
  )
  const isRoomLedgerSeqClosed = (roomOrId, seq, botId) => {
    const roomId = typeof roomOrId === 'string' ? roomOrId : roomOrId?.id
    if (typeof roomId !== 'string' || roomId === '' || !Number.isInteger(seq)) return false
    const book = bookOf(roomId)
    if (typeof rt.ledger?.hasBook === 'function' && !rt.ledger.hasBook(book)) return false
    const records = rt.ledger?.records?.(book)
    const { dispatchedAll, dispatchedBots } = dispatchedStateOf(records)
    if (dispatchedAll?.has(seq) === true) return true
    if (typeof botId === 'string' && botId !== '' && dispatchedBots?.get(seq)?.has(botId) === true) return true
    return false
  }
  const isParkedMessageFullyCancelled = (roomOrId, botId, parkedMessage, fallbackSeq) => {
    const seqs = Array.isArray(parkedMessage?.source?.ledgerDispatchSeqs)
      ? parkedMessage.source.ledgerDispatchSeqs.filter(Number.isInteger)
      : []
    if (seqs.length > 0) return seqs.every(seq => isRoomLedgerSeqCancelled(roomOrId, seq, botId))
    return Number.isInteger(fallbackSeq) && isRoomLedgerSeqCancelled(roomOrId, fallbackSeq, botId)
  }
  const pruneCancelledMemberRoomInbox = (roomOrId, botId, agent) => {
    const roomId = typeof roomOrId === 'string' ? roomOrId : roomOrId?.id
    if (typeof roomId !== 'string' || roomId === '' || typeof agent?.inbox?.remove !== 'function') return 0
    const book = bookOf(roomId)
    if (typeof rt.ledger?.hasBook === 'function' && !rt.ledger.hasBook(book)) return 0
    const { cancelledAll, cancelledBots } = dispatchedStateOf(rt.ledger?.records?.(book))
    if (cancelledAll === undefined && cancelledBots === undefined) return 0
    let removed = 0
    for (const lane of [agent.inbox.nextStep, agent.inbox.nextTurn]) {
      for (const message of Array.from(lane ?? [])) {
        const src = message?.source
        if (src?.kind !== SOURCE_KIND || src.role !== 'room' || src.roomId !== roomId) continue
        const seqs = Array.isArray(src.ledgerDispatchSeqs) ? src.ledgerDispatchSeqs.filter(Number.isInteger) : []
        if (seqs.length === 0) continue
        const allCancelled = seqs.every(seq => (
          cancelledAll?.has(seq) === true
          || (typeof botId === 'string' && botId !== '' && cancelledBots?.get(seq)?.has(botId) === true)
        ))
        if (!allCancelled) continue
        if (agent.inbox.remove(message.id) === true) removed += 1
      }
    }
    return removed
  }
  const bumpSessionClaimedGen = (roomId) => {
    if (typeof roomId !== 'string' || roomId === '') return
    sessionClaimedGen.set(roomId, (sessionClaimedGen.get(roomId) ?? 0) + 1)
  }
  const noteSessionClaimedSeq = (roomId, seq) => {
    if (typeof roomId !== 'string' || roomId === '' || !Number.isInteger(seq)) return
    let set = sessionClaimedSeqs.get(roomId)
    if (set === undefined) {
      set = new Set()
      sessionClaimedSeqs.set(roomId, set)
    }
    if (!set.has(seq)) {
      set.add(seq)
      bumpSessionClaimedGen(roomId)
    }
  }
  const clearSessionClaimedSeq = (roomId, seq) => {
    const set = sessionClaimedSeqs.get(roomId)
    if (set === undefined || !set.has(seq)) return
    set.delete(seq)
    if (set.size === 0) sessionClaimedSeqs.delete(roomId)
    bumpSessionClaimedGen(roomId)
  }
  const isSeqSuperseded = (roomId, seq, supersededSet) => (
    Number.isInteger(seq)
    && (supersededSet?.has(seq) === true || sessionClaimedSeqs.get(roomId)?.has(seq) === true)
  )
  const matchesHandoverIdentity = (entry, { inboxId, rpcId } = {}) => {
    if (entry === undefined) return false
    if (typeof inboxId === 'string' && inboxId !== '' && entry.inboxId === inboxId) return true
    if (typeof rpcId === 'string' && rpcId !== '' && entry.rpcId === rpcId) return true
    return false
  }
  const trackInFlightRoomDrain = (roomId, entry) => {
    let set = inFlightRoomDrains.get(roomId)
    if (set === undefined) {
      set = new Set()
      inFlightRoomDrains.set(roomId, set)
    }
    set.add(entry)
  }
  const untrackInFlightRoomDrain = (roomId, entry) => {
    const set = inFlightRoomDrains.get(roomId)
    if (set === undefined) return
    set.delete(entry)
    if (set.size === 0) inFlightRoomDrains.delete(roomId)
  }
  const findInFlightRoomDrain = (roomId, identity) => {
    const set = inFlightRoomDrains.get(roomId)
    if (set === undefined) return undefined
    for (const entry of set) {
      if (matchesHandoverIdentity(entry, identity)) return entry
    }
    return undefined
  }
  const hasInFlightRoomDrainSeq = (roomId, seq) => {
    if (!Number.isInteger(seq)) return false
    const set = inFlightRoomDrains.get(roomId)
    if (set === undefined) return false
    for (const entry of set) {
      if (entry.seq === seq) return true
    }
    return false
  }
  const trackPendingSessionHandover = (roomId, entry) => {
    if (typeof roomId !== 'string' || roomId === '' || entry === undefined) return
    let set = pendingSessionHandovers.get(roomId)
    if (set === undefined) {
      set = new Set()
      pendingSessionHandovers.set(roomId, set)
    }
    set.add(entry)
  }
  const removePendingSessionHandover = (roomId, identity) => {
    const set = pendingSessionHandovers.get(roomId)
    if (set === undefined) return undefined
    for (const entry of set) {
      if (matchesHandoverIdentity(entry, identity)) {
        set.delete(entry)
        if (set.size === 0) pendingSessionHandovers.delete(roomId)
        return entry
      }
    }
    return undefined
  }
  const trackRecoveredDispatches = (roomId, seqs) => {
    if (typeof roomId !== 'string' || roomId === '' || !Array.isArray(seqs) || seqs.length === 0) return
    let set = inFlightRecoveredDispatches.get(roomId)
    if (set === undefined) {
      set = new Set()
      inFlightRecoveredDispatches.set(roomId, set)
    }
    for (const seq of seqs) {
      if (Number.isInteger(seq)) set.add(seq)
    }
  }
  const untrackRecoveredDispatches = (roomId, seqs) => {
    const set = inFlightRecoveredDispatches.get(roomId)
    if (set === undefined) return
    for (const seq of seqs ?? []) set.delete(seq)
    if (set.size === 0) inFlightRecoveredDispatches.delete(roomId)
  }
  const wakeSessionTurnWaiters = (sessionId) => {
    const waiters = sessionTurnWaiters.get(sessionId)
    if (waiters === undefined) return
    for (const wake of [...waiters]) wake()
  }
  // Event-driven ownership waiter with NO fixed timeout: once `agent/pre-step` grants
  // provisional ownership to DSH's native turn, only THAT target message's native
  // `user/message` commit, that claimed turn's definitive end/abort, agent idle/disposal,
  // or round abort can settle the wait. Unrelated `user/message` events never satisfy it.
  const waitSessionHandover = (sessionId, agent, drainEntry, identity, signal) => {
    const settled = () => (
      drainEntry.userMessageLanded === true
      || sessionHasRoomUserMessage(agent, identity)
      || drainEntry.sessionAborted === true
      || drainEntry.state === 'writing'
      || agent?.status !== 'running'
      || signal?.aborted === true
    )
    if (settled()) return Promise.resolve()
    return new Promise((resolve) => {
      let done = false
      const finish = () => {
        if (done) return
        if (!settled()) return
        done = true
        signal?.removeEventListener('abort', finish)
        const waiters = sessionTurnWaiters.get(sessionId)
        if (waiters !== undefined) {
          waiters.delete(finish)
          if (waiters.size === 0) sessionTurnWaiters.delete(sessionId)
        }
        resolve()
      }
      let waiters = sessionTurnWaiters.get(sessionId)
      if (waiters === undefined) {
        waiters = new Set()
        sessionTurnWaiters.set(sessionId, waiters)
      }
      waiters.add(finish)
      signal?.addEventListener('abort', finish, { once: true })
      finish()
    })
  }
  const sessionHasRoomUserMessage = (agent, { inboxId, rpcId } = {}) => {
    if ((typeof inboxId !== 'string' || inboxId === '') && (typeof rpcId !== 'string' || rpcId === '')) return false
    const events = typeof agent?.session?.snapshotEvents === 'function' ? agent.session.snapshotEvents() : undefined
    if (!Array.isArray(events)) return false
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i]
      if (ev?.type !== 'user/message' || ev.data?.source?.kind !== 'user') continue
      if (typeof inboxId === 'string' && inboxId !== '' && ev.data?.id === inboxId) return true
      if (typeof rpcId === 'string' && rpcId !== '' && typeof ev.data?.source?.rpcId === 'string' && ev.data.source.rpcId.trim() === rpcId) return true
    }
    return false
  }
  const liveSessionOf = (sessionId) => (
    typeof sessionId === 'string' && sessionId !== ''
      ? (ctx.get?.('agents')?.get?.(sessionId)?.session ?? ctx.get?.('sessions')?.get?.(sessionId))
      : undefined
  )
  const eventsHaveRoomNativeUserMessage = (events, { inboxId, rpcId } = {}) => {
    if (!Array.isArray(events) || events.length === 0) return false
    const normInbox = typeof inboxId === 'string' && inboxId.trim() !== '' ? inboxId.trim() : undefined
    const normRpc = typeof rpcId === 'string' && rpcId.trim() !== '' ? rpcId.trim() : undefined
    if (normInbox === undefined && normRpc === undefined) return false
    for (const ev of events) {
      if (ev?.type !== 'user/message' || ev.data?.source?.kind !== 'user') continue
      if (normInbox !== undefined && typeof ev.data?.id === 'string' && ev.data.id.trim() === normInbox) return true
      if (normRpc !== undefined && typeof ev.data?.source?.rpcId === 'string' && ev.data.source.rpcId.trim() === normRpc) return true
    }
    return false
  }
  const confirmRoomNativeUserMessagePersisted = async (room, record, { persistedEvents, session } = {}) => {
    const identity = { inboxId: record?.messageId, rpcId: record?.rpcId }
    if (Array.isArray(persistedEvents)) {
      return eventsHaveRoomNativeUserMessage(persistedEvents, identity)
    }
    const roomSid = session?.id ?? rt.sessionOfRoom(room)
    const liveSession = session ?? liveSessionOf(roomSid)
    if (typeof ctx.sessions?.flush === 'function' && liveSession !== undefined) {
      try {
        const flushed = await ctx.sessions.flush(liveSession)
        if (flushed === false) return false
      } catch {
        return false
      }
    }
    const persistence = ctx.get?.('sessionPersistence')
    if (typeof persistence?.open === 'function' && typeof roomSid === 'string' && roomSid !== '') {
      let handle
      try {
        handle = await persistence.open(roomSid, 'read', { signal: AbortSignal.timeout(2_000) })
        const read = await handle.read(0, undefined, { signal: AbortSignal.timeout(2_000) })
        const diskEvents = Array.isArray(read?.events) ? read.events : []
        return eventsHaveRoomNativeUserMessage(diskEvents, identity)
      } catch {
        return false
      } finally {
        try { await handle?.close?.() } catch {}
      }
    }
    if (typeof rt.readSessionEvidence === 'function' && typeof roomSid === 'string' && roomSid !== '') {
      try {
        const evidence = await rt.readSessionEvidence(roomSid, AbortSignal.timeout(2_000), { preferPersisted: true })
        return evidence?.status === 'ok'
          && evidence.persisted === true
          && eventsHaveRoomNativeUserMessage(evidence.events, identity)
      } catch {
        return false
      }
    }
    return false
  }
  const supersedeRoomLedgerLine = async (room, record, reason = 'session-claimed', options = {}) => {
    if (room === undefined || record === undefined || !Number.isInteger(record.seq)) return false
    noteSessionClaimedSeq(room.id, record.seq)
    const book = bookOf(room.id)
    const alreadySuperseded = supersededSeqsOf(rt.ledger?.records?.(book))?.has(record.seq) === true
    if (alreadySuperseded) {
      clearUnpersistedRoomSupersede(room.id, record.seq)
      try { await rt.ledger.written?.(book) } catch {}
      return true
    }
    const nativePersisted = await confirmRoomNativeUserMessagePersisted(room, record, options)
    if (disposed || rt.deletingRooms?.has(room.id) || rt.roomOf(room.id) !== room || rt.readOnly?.() !== undefined) {
      clearUnpersistedRoomSupersede(room.id, record.seq)
      return false
    }
    if (!nativePersisted) {
      noteUnpersistedRoomSupersede(room.id, record.seq)
      schedulePendingRoomLedgerRetry(room.id)
      return false
    }
    const stillUnsuperseded = supersededSeqsOf(rt.ledger?.records?.(book))?.has(record.seq) !== true
    if (stillUnsuperseded) {
      rt.ledger.append(book, {
        event: 'supersede',
        targetSeq: record.seq,
        ...(typeof record.rpcId === 'string' && record.rpcId !== '' ? { rpcId: record.rpcId } : {}),
        ...(typeof record.messageId === 'string' && record.messageId !== '' ? { messageId: record.messageId } : {}),
        reason,
        time: Date.now(),
      })
    }
    try {
      await rt.ledger.written?.(book)
      clearUnpersistedRoomSupersede(room.id, record.seq)
      if (
        !disposed
        && !rt.deletingRooms?.has(room.id)
        && rt.readOnly?.() === undefined
        && ctx.get?.('agents')?.get?.(rt.sessionOfRoom(room))?.status !== 'running'
      ) {
        handoffOrphanedRoomInboxLedgerPosts(room, { ownerSessionId: rt.sessionOfRoom(room), agent: ctx.get?.('agents')?.get?.(rt.sessionOfRoom(room)) })
        if (pendingRoomLedgerDispatches(room).length > 0) {
          schedulePendingRoomLedgerRetry(room.id)
        }
      }
      return true
    } catch (error) {
      noteUnpersistedRoomSupersede(room.id, record.seq)
      schedulePendingRoomLedgerRetry(room.id)
      rt.warn?.('ds-bot: could not persist room ledger supersede for %s#%d: %s', room.id, record.seq, error?.message ?? error)
      return false
    }
  }
  const markRoomLedgerDispatched = (room, seq, { botId, all = false, skipped, cancelled = false, rpcId, messageId, deferRoomLogPrune = false, knownDispatchedAll } = {}) => {
    if (room === undefined || !Number.isInteger(seq)) return
    const book = bookOf(room.id)
    if (typeof rt.ledger?.hasBook === 'function' && !rt.ledger.hasBook(book)) return
    let records
    let legacySkippedAll
    if (all && knownDispatchedAll !== undefined) {
      if (knownDispatchedAll.has(seq)) return
    } else {
      records = rt.ledger?.records?.(book)
      const state = dispatchedStateOf(records)
      if (state.dispatchedAll?.has(seq) === true) return
      if (!all && typeof botId === 'string' && botId !== '' && state.dispatchedBots?.get(seq)?.has(botId) === true) return
      legacySkippedAll = state.legacySkippedAll
    }
    const isNativeProof = typeof botId === 'string' && botId !== '' && !cancelled && !(typeof skipped === 'string' && skipped !== '')
    let cancelRpcId
    let cancelMessageId
    if (cancelled) {
      const target = rt.ledger?.record?.(book, seq)
      const rawRpc = typeof rpcId === 'string' && rpcId.trim() !== '' ? rpcId.trim()
        : (typeof target?.rpcId === 'string' && target.rpcId.trim() !== '' ? target.rpcId.trim() : undefined)
      const rawMsg = typeof messageId === 'string' && messageId.trim() !== '' ? messageId.trim()
        : (typeof target?.messageId === 'string' && target.messageId.trim() !== '' ? target.messageId.trim() : undefined)
      cancelRpcId = rawRpc
      cancelMessageId = rawMsg
    }
    rt.ledger.append(book, {
      event: 'dispatched',
      targetSeq: seq,
      ...(typeof botId === 'string' && botId !== '' ? { botId } : {}),
      ...(isNativeProof ? { proof: 'native' } : {}),
      ...(all ? { all: true } : {}),
      ...(typeof skipped === 'string' && skipped !== '' ? { skipped } : {}),
      ...(cancelled ? { cancelled: true } : {}),
      ...(cancelRpcId !== undefined ? { rpcId: cancelRpcId } : {}),
      ...(cancelMessageId !== undefined ? { messageId: cancelMessageId } : {}),
      time: Date.now(),
    })
    if (all && knownDispatchedAll !== undefined) knownDispatchedAll.add(seq)
    if (
      !deferRoomLogPrune
      && all
      && skipped === 'legacy-round-completed'
      && Array.isArray(room.log)
      && room.log.some(line => line?.seq === seq)
    ) {
      records ??= rt.ledger?.records?.(book)
      if (legacySkippedAll === undefined) legacySkippedAll = dispatchedStateOf(records).legacySkippedAll
      const nextSkipped = new Set(legacySkippedAll ?? [])
      nextSkipped.add(seq)
      const legacyUserEvents = collectLegacyUserEventSeqs(book, records)
      if (pruneLegacyDuplicatesFromRoomLog(room, nextSkipped, legacyUserEvents, seq)) {
        saveSoon()
      }
    }
  }
  const markSlotLedgerDispatched = (room, slot, extra = {}) => {
    if (room === undefined || slot?.ledgerDispatchSeqs === undefined || slot.ledgerDispatchSeqs.size === 0) return
    for (const seq of slot.ledgerDispatchSeqs) {
      markRoomLedgerDispatched(room, seq, { botId: slot.id, ...extra })
    }
  }
  const roomLedgerDispatchKey = (roomId, seq, botId) => `room-ledger:${roomId}:${seq}:${botId}`
  const roomLedgerBatchDispatchKey = (roomId, seqs, botId) => (
    seqs.length === 1
      ? roomLedgerDispatchKey(roomId, seqs[0], botId)
      : `room-ledger:${roomId}:${seqs.join(',')}:${botId}`
  )
  const roomLedgerIdentityKeysForSeq = (roomId, seq) => {
    if (typeof roomId !== 'string' || roomId === '' || !Number.isInteger(seq)) return []
    const record = rt.ledger?.record?.(bookOf(roomId), seq)
    if (record === undefined || record === null) return []
    return roomIdentityKeysOf({ inboxId: record.messageId, rpcId: record.rpcId })
  }
  const matchesRoomLedgerDispatchSource = (source, roomId, seq, botId, identityKeys) => {
    if (!source || typeof source !== 'object') return false
    if (source.kind !== SOURCE_KIND || source.role !== 'room') return false
    const key = roomLedgerDispatchKey(roomId, seq, botId)
    if (source.idempotencyKey === key || source.exchangeId === key) return true
    if (source.roomId === roomId && Array.isArray(source.ledgerDispatchSeqs) && source.ledgerDispatchSeqs.includes(seq)) {
      return true
    }
    if (source.roomId === roomId && Array.isArray(source.roomMessageIdentities) && source.roomMessageIdentities.length > 0) {
      const keys = identityKeys ?? roomLedgerIdentityKeysForSeq(roomId, seq)
      if (keys.some(k => source.roomMessageIdentities.includes(k))) return true
    }
    return false
  }
  const memberSessionIdsForRoom = (room, botId) => {
    const ids = []
    const seen = new Set()
    const add = (sid) => {
      if (typeof sid !== 'string' || sid === '' || seen.has(sid)) return
      seen.add(sid)
      ids.push(sid)
    }
    add(room?.sessions?.[botId])
    const segments = room?.segments?.[botId]
    if (Array.isArray(segments)) {
      for (let i = segments.length - 1; i >= 0; i -= 1) {
        add(segments[i]?.sessionId)
      }
    }
    return ids
  }
  const findParkedRoomLedgerDelivery = (agent, roomId, seq, botId) => {
    const nextStep = agent?.inbox?.nextStep?.find(message => matchesRoomLedgerDispatchSource(message?.source, roomId, seq, botId))
    if (nextStep !== undefined) return { parked: nextStep, target: 'next-step' }
    const nextTurn = agent?.inbox?.nextTurn?.find(message => matchesRoomLedgerDispatchSource(message?.source, roomId, seq, botId))
    if (nextTurn !== undefined) return { parked: nextTurn, target: 'next-turn' }
    return undefined
  }
  const inspectRoomLedgerReceiptInEvents = (events, roomId, seq, botId, { liveStatus, liveInbox } = {}) => {
    const allEvents = Array.isArray(events) ? events : []
    const queues = { 'next-step': [], 'next-turn': [], note: [] }
    let currentTurn
    let claimedTurn
    for (const event of allEvents) {
      if (!event || typeof event !== 'object') continue
      if (event.type === 'session/end-seed' && event.data?.inherited === true) {
        queues.note.length = 0
        continue
      }
      if (event.type === 'agent/inbox/spliced' || event.type === 'agent/inbox/note-spliced') {
        const targetName = event.type === 'agent/inbox/note-spliced' ? 'note' : event.data?.target
        const queue = queues[targetName]
        const inserted = Array.isArray(event.data?.inserted) ? event.data.inserted : []
        let removed = []
        if (queue !== undefined) {
          const start = Number.isInteger(event.data?.start) && event.data.start >= 0 ? event.data.start : 0
          const removedCount = Number.isInteger(event.data?.removedCount) && event.data.removedCount >= 0 ? event.data.removedCount : 0
          removed = queue.splice(start, removedCount, ...inserted)
        }
        for (const msg of removed) {
          if (matchesRoomLedgerDispatchSource(msg?.source, roomId, seq, botId)) {
            if (event.data?.outcome === 'canceled' || event.data?.outcome === 'cancelled') {
              claimedTurn = undefined
            } else if (currentTurn !== undefined) {
              claimedTurn = currentTurn
            }
          }
        }
        continue
      }
      if (event.type === 'turn/start') {
        currentTurn = event.data?.turn
        continue
      }
      if (event.type === 'user/message') {
        if (matchesRoomLedgerDispatchSource(event.data?.source, roomId, seq, botId)) {
          return { status: 'consumed' }
        }
        continue
      }
      if (event.type === 'turn/end') {
        if (claimedTurn !== undefined && currentTurn === claimedTurn) claimedTurn = undefined
        currentTurn = undefined
      }
    }
    if (claimedTurn !== undefined && currentTurn === claimedTurn && liveStatus === 'running') {
      return { status: 'claimed' }
    }
    if (liveInbox !== undefined) {
      const liveParked = findParkedRoomLedgerDelivery({ inbox: liveInbox }, roomId, seq, botId)
      if (liveParked !== undefined) return { status: 'queued', ...liveParked }
      return { status: 'not_found' }
    }
    if (queues['next-step'].some(msg => matchesRoomLedgerDispatchSource(msg?.source, roomId, seq, botId))
      || queues['next-turn'].some(msg => matchesRoomLedgerDispatchSource(msg?.source, roomId, seq, botId))) {
      return { status: 'queued' }
    }
    return { status: 'not_found' }
  }
  const confirmLiveMemberReceiptsPersisted = async (room, botId, seqs, sessionId, liveAgent) => {
    const seqList = Array.isArray(seqs)
      ? [...new Set(seqs.filter(Number.isInteger))]
      : (Number.isInteger(seqs) ? [seqs] : [])
    if (seqList.length === 0) return { persistedSeqs: [], unpersistedSeqs: [] }
    const session = liveAgent?.session ?? liveSessionOf(sessionId)
    if (typeof ctx.sessions?.flush === 'function' && session !== undefined) {
      let flushed
      try {
        flushed = await boundedDispatchStage(
          () => ctx.sessions.flush(session),
          'session flush',
          sessionId,
          positiveTimeoutMs(rt.dispatchFlushTimeoutMs, DISPATCH_FLUSH_TIMEOUT_MS),
        )
      } catch (error) {
        return { persistedSeqs: [], unpersistedSeqs: seqList, error }
      }
      if (flushed === false) {
        return { persistedSeqs: [], unpersistedSeqs: seqList, error: new Error(`session flush returned false for ${sessionId}`) }
      }
    }
    const persistence = ctx.get?.('sessionPersistence')
    if (typeof persistence?.open === 'function' && typeof sessionId === 'string' && sessionId !== '') {
      let handle
      try {
        handle = await persistence.open(sessionId, 'read', { signal: AbortSignal.timeout(2_000) })
        const read = await handle.read(0, undefined, { signal: AbortSignal.timeout(2_000) })
        const diskEvents = Array.isArray(read?.events) ? read.events : []
        const persistedSeqs = []
        const unpersistedSeqs = []
        for (const seq of seqList) {
          const diskState = inspectRoomLedgerReceiptInEvents(diskEvents, room.id, seq, botId)
          if (diskState.status === 'consumed') persistedSeqs.push(seq)
          else unpersistedSeqs.push(seq)
        }
        return { persistedSeqs, unpersistedSeqs }
      } catch (error) {
        return { persistedSeqs: [], unpersistedSeqs: seqList, error }
      } finally {
        try { await handle?.close?.() } catch {}
      }
    }
    const hasPersistenceBackend = typeof ctx.get?.('sessionQuery')?.observeSession === 'function'
    if (typeof rt.readSessionEvidence === 'function' && typeof sessionId === 'string' && sessionId !== '') {
      try {
        const evidence = await rt.readSessionEvidence(sessionId, AbortSignal.timeout(2_000), { preferPersisted: true })
        if (evidence?.status === 'ok' && evidence.persisted === true && Array.isArray(evidence.events)) {
          const persistedSeqs = []
          const unpersistedSeqs = []
          for (const seq of seqList) {
            const diskState = inspectRoomLedgerReceiptInEvents(evidence.events, room.id, seq, botId)
            if (diskState.status === 'consumed') persistedSeqs.push(seq)
            else unpersistedSeqs.push(seq)
          }
          return { persistedSeqs, unpersistedSeqs }
        }
        if (
          !hasPersistenceBackend
          && (evidence?.status === 'unavailable'
            || (evidence?.status === 'not_found' && evidence?.persisted === false && evidence?.source === 'unknown'))
        ) {
          return { persistedSeqs: seqList, unpersistedSeqs: [] }
        }
        return { persistedSeqs: [], unpersistedSeqs: seqList, ...(evidence?.error !== undefined ? { error: evidence.error } : {}) }
      } catch (error) {
        return { persistedSeqs: [], unpersistedSeqs: seqList, error }
      }
    }
    return { persistedSeqs: seqList, unpersistedSeqs: [] }
  }
  const readMemberSessionReceiptState = async (sessionId, cache) => {
    if (typeof sessionId !== 'string' || sessionId === '') return { status: 'not_found', sessionId }
    if (cache?.has(sessionId)) return cache.get(sessionId)
    const liveAgent = ctx.get?.('agents')?.get?.(sessionId)
    const liveSession = liveAgent?.session ?? ctx.get?.('sessions')?.get?.(sessionId)
    let entry
    if (liveSession && typeof liveSession.snapshotEvents === 'function') {
      entry = {
        status: 'ok',
        sessionId,
        liveAgent,
        persisted: false,
        events: liveSession.snapshotEvents(),
        liveStatus: liveAgent?.status ?? 'idle',
        liveInbox: liveAgent?.inbox,
      }
    } else if (typeof rt.readSessionEvidence === 'function') {
      try {
        const evidence = await rt.readSessionEvidence(sessionId, AbortSignal.timeout(2_000), { preferPersisted: true })
        if (evidence?.status === 'ok' && Array.isArray(evidence.events)) {
          entry = {
            status: 'ok',
            sessionId,
            liveAgent: undefined,
            persisted: evidence.persisted === true,
            events: evidence.events,
            liveStatus: 'idle',
            liveInbox: undefined,
          }
        } else if (evidence?.status === 'not_found') {
          entry = { status: 'not_found', sessionId }
        } else if (evidence?.status === 'unavailable') {
          entry = { status: 'unavailable', sessionId }
        } else {
          entry = { status: 'error', sessionId, error: evidence?.error }
        }
      } catch (error) {
        entry = { status: 'error', sessionId, error }
      }
    } else {
      entry = { status: 'unavailable', sessionId }
    }
    cache?.set(sessionId, entry)
    return entry
  }
  const checkMemberRoomLedgerReceipt = async (room, botId, seq, cache) => {
    const sids = memberSessionIdsForRoom(room, botId)
    let hasUnknown = false
    let unknownError
    for (const sid of sids) {
      const state = await readMemberSessionReceiptState(sid, cache)
      if (state.status === 'ok') {
        const status = inspectRoomLedgerReceiptInEvents(state.events, room.id, seq, botId, {
          liveStatus: state.liveStatus,
          liveInbox: state.liveInbox,
        })
        if (status.status === 'consumed') {
          if (state.persisted === true) {
            return { ...status, sessionId: sid, liveAgent: state.liveAgent, persisted: true }
          }
          const check = await confirmLiveMemberReceiptsPersisted(
            room,
            botId,
            [seq],
            sid,
            state.liveAgent ?? ctx.get?.('agents')?.get?.(sid),
          )
          if (check.persistedSeqs.includes(seq)) {
            return { ...status, sessionId: sid, liveAgent: state.liveAgent, persisted: true }
          }
          return {
            status: 'claimed',
            sessionId: sid,
            liveAgent: state.liveAgent,
            unpersisted: true,
            ...(check.error !== undefined ? { error: check.error } : {}),
          }
        }
        if (status.status !== 'not_found') return { ...status, sessionId: sid, liveAgent: state.liveAgent }
        continue
      }
      if (state.status === 'not_found') continue
      let fallbackConfirmedNotFound = false
      if (typeof rt.queryDeliveryStatus === 'function') {
        try {
          const res = await rt.queryDeliveryStatus(sid, { idempotencyKey: roomLedgerDispatchKey(room.id, seq, botId) })
          if (res?.consumed === true || ['completed', 'failed', 'running', 'yielded'].includes(res?.status)) {
            const liveFallbackAgent = ctx.get?.('agents')?.get?.(sid)
            const check = await confirmLiveMemberReceiptsPersisted(room, botId, [seq], sid, liveFallbackAgent)
            if (!check.persistedSeqs.includes(seq)) {
              return { status: 'claimed', sessionId: sid, liveAgent: liveFallbackAgent, unpersisted: true, ...(check.error !== undefined ? { error: check.error } : {}) }
            }
            return { status: 'consumed', sessionId: sid, persisted: true }
          }
          if (res?.status === 'queued') return { status: 'queued', sessionId: sid }
          if (res?.status === 'claimed') return { status: 'claimed', sessionId: sid }
          if (res?.status === 'not_found' && res?.truncated !== true && state.status === 'unavailable') {
            fallbackConfirmedNotFound = true
          }
        } catch (error) {
          unknownError ??= error
        }
      } else if (state.status === 'unavailable') {
        continue
      }
      if (!fallbackConfirmedNotFound) {
        hasUnknown = true
        unknownError ??= state.error
      }
    }
    if (hasUnknown) {
      return { status: 'unknown', ...(unknownError !== undefined ? { error: unknownError } : {}) }
    }
    return { status: 'not_found' }
  }
  const resolveQueuedMemberLedgerDelivery = async (room, member, seqs, {
    agent: initialAgent,
    sessionId,
    parkedId,
    key,
    signal,
    round,
    slot,
  } = {}) => {
    const seqList = Array.isArray(seqs)
      ? [...new Set(seqs.filter(Number.isInteger))].sort((a, b) => a - b)
      : (Number.isInteger(seqs) ? [seqs] : [])
    if (seqList.length === 0) return { status: 'not_found', consumedSeqs: [] }

    const isAborted = () => (
      disposed
      || rt.deletingRooms?.has(room.id)
      || signal?.aborted === true
      || round?.abort?.signal?.aborted === true
      || slot?.status === 'cancelled'
      || slot?.status === 'left'
    )
    const isAnySeqCancelled = () => seqList.some(seq => isRoomLedgerSeqCancelled(room, seq, member.id))
    const isAbortedOrCancelled = () => isAborted() || isAnySeqCancelled()

    const findMatchingParked = (agent) => {
      if (parkedId !== undefined) {
        const nextStep = agent?.inbox?.nextStep?.find(message => message?.id === parkedId)
        if (nextStep !== undefined) return { parked: nextStep, target: 'next-step' }
        const nextTurn = agent?.inbox?.nextTurn?.find(message => message?.id === parkedId)
        if (nextTurn !== undefined) return { parked: nextTurn, target: 'next-turn' }
        return undefined
      }
      if (typeof key === 'string' && key !== '') {
        const byKey = findParkedRoomDelivery(agent, key)
        if (byKey !== undefined) return byKey
      }
      for (const seq of seqList) {
        const bySeq = findParkedRoomLedgerDelivery(agent, room.id, seq, member.id)
        if (bySeq !== undefined) return bySeq
      }
      return undefined
    }

    const inspectLive = (agent) => {
      const liveEvents = typeof agent?.session?.snapshotEvents === 'function' ? agent.session.snapshotEvents() : []
      if (typeof key === 'string' && key !== ''
        && liveEvents.some(ev => ev?.type === 'user/message' && matchesKey(ev.data?.source, key))) {
        return { status: 'consumed', consumedSeqs: [...seqList] }
      }
      const consumedSeqs = []
      let hasClaimed = false
      let hasQueued = false
      for (const seq of seqList) {
        const state = inspectRoomLedgerReceiptInEvents(liveEvents, room.id, seq, member.id, {
          liveStatus: agent.status,
          liveInbox: agent.inbox,
        })
        if (state.status === 'consumed') consumedSeqs.push(seq)
        else if (state.status === 'claimed') hasClaimed = true
        else if (state.status === 'queued') hasQueued = true
      }
      if (consumedSeqs.length === seqList.length) return { status: 'consumed', consumedSeqs }
      if (hasClaimed) return { status: 'claimed', consumedSeqs }
      if (hasQueued) return { status: 'queued', consumedSeqs }
      return { status: 'not_found', consumedSeqs }
    }

    const pruneCancelledParked = async (agent) => {
      if (agent === undefined || !isAnySeqCancelled()) return
      const parked = findMatchingParked(agent)
      if (
        parked !== undefined
        && seqList.every(seq => !isRoomLedgerSeqCancelled(room, seq, member.id) || isParkedMessageFullyCancelled(room, member.id, parked.parked, seq))
        && seqList.some(seq => isRoomLedgerSeqCancelled(room, seq, member.id) && isParkedMessageFullyCancelled(room, member.id, parked.parked, seq))
        && agent.inbox?.remove?.(parked.parked.id) === true
      ) {
        if (typeof ctx.sessions?.flush === 'function') {
          const flushSid = sessionId ?? agent.id ?? agent.session?.id ?? 'unknown'
          try {
            await boundedDispatchStage(
              () => ctx.sessions.flush(agent.session),
              'session flush',
              flushSid,
              positiveTimeoutMs(rt.dispatchFlushTimeoutMs, DISPATCH_FLUSH_TIMEOUT_MS),
            )
          } catch {}
        }
      }
    }

    if (isAbortedOrCancelled()) {
      await pruneCancelledParked(initialAgent ?? (typeof sessionId === 'string' ? ctx.get?.('agents')?.get?.(sessionId) : undefined))
      return { status: 'cancelled', consumedSeqs: [] }
    }

    const run = async () => {
      const live = typeof sessionId === 'string' && sessionId !== '' ? ctx.get?.('agents')?.get?.(sessionId) : undefined
      let agent = live ?? (initialAgent?.status !== 'disposed' ? initialAgent : undefined)
      if (agent === undefined && typeof sessionId === 'string' && sessionId !== '' && typeof rt.resolveAgent === 'function') {
        try {
          await rt.ensureCapabilities?.(sessionId)
          agent = await rt.resolveAgent(sessionId)
        } catch (error) {
          rt.warn?.('ds-bot: resolving member session %s for parked room ledger delivery failed: %s', sessionId, error?.message ?? error)
          return { status: 'unknown', consumedSeqs: [] }
        }
      }
      if (agent === undefined) return { status: 'unknown', consumedSeqs: [] }

      const verifyConsumed = (candidateSeqs) => (
        confirmLiveMemberReceiptsPersisted(room, member.id, candidateSeqs, sessionId, agent)
      )

      // Synchronous pre-wake verification (zero awaits before remove/enqueue):
      if (isAbortedOrCancelled()) {
        await pruneCancelledParked(agent)
        return { status: 'cancelled', consumedSeqs: [] }
      }
      const recheck = inspectLive(agent)
      if (recheck.status === 'consumed') {
        const { persistedSeqs, unpersistedSeqs } = await verifyConsumed(recheck.consumedSeqs)
        return { status: unpersistedSeqs.length > 0 ? 'claimed' : 'consumed', consumedSeqs: persistedSeqs }
      }
      if (recheck.status === 'claimed') {
        const { persistedSeqs } = await verifyConsumed(recheck.consumedSeqs)
        return { status: 'claimed', consumedSeqs: persistedSeqs }
      }
      if (seqList.every(seq => isRoomLedgerSeqClosed(room, seq, member.id))) {
        await pruneCancelledParked(agent)
        const { persistedSeqs } = await verifyConsumed(recheck.consumedSeqs)
        return { status: 'cancelled', consumedSeqs: persistedSeqs }
      }
      const parked = findMatchingParked(agent)
      if (parked === undefined) {
        const { persistedSeqs } = await verifyConsumed(recheck.consumedSeqs)
        return { status: 'not_found', consumedSeqs: persistedSeqs }
      }
      const hasLiveMemberWaiter = () => {
        for (const waiter of rt.roomWaiters?.values?.() ?? []) {
          if (waiter.roomId !== room.id || waiter.botId !== member.id) continue
          if (sessionId !== undefined && waiter.sessionId !== undefined && waiter.sessionId !== sessionId) continue
          if (slot !== undefined && waiter.slot === slot) continue
          return true
        }
        return false
      }
      if (agent.status === 'running' || hasLiveMemberWaiter()) {
        const { persistedSeqs } = await verifyConsumed(recheck.consumedSeqs)
        return { status: 'claimed', consumedSeqs: persistedSeqs }
      }
      const resolvedKey = parked.parked?.source?.idempotencyKey
        ?? (typeof key === 'string' && key !== '' ? key : roomLedgerBatchDispatchKey(room.id, seqList, member.id))
      let woken = false
      try {
        woken = await wakeParkedRoomDelivery(agent, resolvedKey, parked)
      } catch (error) {
        rt.warn?.('ds-bot: waking parked room ledger delivery for %s in %s failed: %s', member.name, room.name, error?.message ?? error)
        const { persistedSeqs } = await verifyConsumed(recheck.consumedSeqs)
        return { status: 'unknown', consumedSeqs: persistedSeqs }
      }
      if (!woken) {
        const after = inspectLive(agent)
        const { persistedSeqs, unpersistedSeqs } = await verifyConsumed(after.consumedSeqs)
        if (after.status === 'consumed') {
          return { status: unpersistedSeqs.length > 0 ? 'claimed' : 'consumed', consumedSeqs: persistedSeqs }
        }
        if (after.status === 'claimed') return { status: 'claimed', consumedSeqs: persistedSeqs }
        return { status: 'not_found', consumedSeqs: persistedSeqs }
      }
      const { persistedSeqs, unpersistedSeqs } = await verifyConsumed(seqList)
      if (unpersistedSeqs.length > 0) return { status: 'claimed', consumedSeqs: persistedSeqs }
      return { status: 'consumed', consumedSeqs: persistedSeqs }
    }
    return typeof rt.withSessionLease === 'function' && typeof sessionId === 'string' && sessionId !== ''
      ? rt.withSessionLease(sessionId, run)
      : run()
  }
  const resolveQueuedMemberLedgerReceipt = async (room, member, seq, receipt, { signal, round, slot } = {}) => {
    const res = await resolveQueuedMemberLedgerDelivery(room, member, [seq], {
      agent: receipt.liveAgent,
      sessionId: receipt.sessionId,
      signal,
      round,
      slot,
    })
    return res.status
  }
  const reconcileRoomLedgerWithMemberSessions = async (room, pendingItems) => {
    if (room === undefined || !Array.isArray(pendingItems) || pendingItems.length === 0) {
      return { marked: 0, claimedBySeq: new Map(), unknownBySeq: new Map(), cancelledBySeq: new Map() }
    }
    const cache = new Map()
    const claimedBySeq = new Map()
    const unknownBySeq = new Map()
    const cancelledBySeq = new Map()
    const addToMap = (map, seq, botId) => {
      let set = map.get(seq)
      if (set === undefined) { set = new Set(); map.set(seq, set) }
      set.add(botId)
    }
    let marked = 0
    for (const item of pendingItems) {
      const seq = item.record?.seq
      if (!Number.isInteger(seq)) continue
      for (const peer of item.speakers ?? []) {
        if (isRoomLedgerSeqClosed(room, seq, peer.id)) {
          addToMap(cancelledBySeq, seq, peer.id)
          continue
        }
        const receipt = await checkMemberRoomLedgerReceipt(room, peer.id, seq, cache)
        const resolved = receipt.status === 'queued'
          ? await resolveQueuedMemberLedgerReceipt(room, peer, seq, receipt)
          : receipt.status
        if (resolved === 'consumed') {
          if (!isRoomLedgerSeqCancelled(room, seq, peer.id)) {
            markRoomLedgerDispatched(room, seq, { botId: peer.id })
            marked += 1
          }
          continue
        }
        if (resolved === 'claimed') {
          addToMap(claimedBySeq, seq, peer.id)
          continue
        }
        if (resolved === 'unknown') {
          addToMap(unknownBySeq, seq, peer.id)
          rt.warn?.('ds-bot: deferring room ledger dispatch %s#%d for %s because member receipt evidence is unreadable: %s', room.id, seq, peer.name, receipt.error?.message ?? receipt.error ?? 'unknown')
          continue
        }
        if (resolved === 'cancelled') {
          addToMap(cancelledBySeq, seq, peer.id)
        }
      }
    }
    return { marked, claimedBySeq, unknownBySeq, cancelledBySeq }
  }

  const rowsDerivedFor = (roomId, book, ledgerRecords, readOnly) => {
    const persistedGen = rt.ledger?.persistedGen?.(book) ?? 0
    const cached = rowsDerivedCache.get(ledgerRecords)
    if (
      cached !== undefined
      && cached.recordsLen === ledgerRecords.length
      && cached.persistedGen === persistedGen
      && cached.readOnly === readOnly
    ) return cached
    let superseded
    let legacySkippedAll
    const legacyUserEvents = new Map()
    const persisted = readOnly ? null : persistedCheck(book)
    for (const record of ledgerRecords) {
      if (record !== null && typeof record === 'object') {
        if (record.event === 'supersede' && Number.isInteger(record.targetSeq)) {
          (superseded ??= new Set()).add(record.targetSeq)
        }
        if (
          record.event === 'dispatched'
          && Number.isInteger(record.targetSeq)
          && record.all === true
          && record.skipped === 'legacy-round-completed'
        ) {
          (legacySkippedAll ??= new Set()).add(record.targetSeq)
        }
      }
      if (isPersistedLegacyUserEventRow(record, persisted)) {
        let seqs = legacyUserEvents.get(record.eventSession)
        if (seqs === undefined) {
          seqs = new Set()
          legacyUserEvents.set(record.eventSession, seqs)
        }
        seqs.add(record.eventSeq)
      }
    }
    const derived = {
      recordsLen: ledgerRecords.length,
      persistedGen,
      readOnly,
      superseded,
      legacySkippedAll,
      legacyUserEvents,
    }
    rowsDerivedCache.set(ledgerRecords, derived)
    return derived
  }

  const rowsView = (roomId, from, to, anchor) => {
    const room = rt.roomOf(roomId)
    if (room !== undefined) ensureRoomLog(room)
    const book = bookOf(roomId)
    let end = to
    if (end === undefined) {
      const nextFrom = rt.ledger.nextAnchor(book, from, anchor)
      if (nextFrom !== undefined) end = nextFrom - 1
    }
    const ledgerRecords = rt.ledger?.records?.(book) ?? []
    const { superseded, legacySkippedAll, legacyUserEvents } = rowsDerivedFor(
      roomId,
      book,
      ledgerRecords,
      rt.readOnly?.() !== undefined,
    )
    const booked = rt.ledger.range(book, from, end)
      .filter(record => (
        record.session !== true
        && record.event === undefined
        && !isSeqSuperseded(roomId, record.seq, superseded)
        && !isLegacyColdDuplicateRecord(record, legacySkippedAll, legacyUserEvents)
      ))
    const persistedBooked = new WeakSet()
    const persisted = persistedCheck(book)
    for (const record of booked) {
      if (persisted(record)) persistedBooked.add(record)
    }
    const known = new Set(booked.map(record => record.seq).filter(Number.isInteger))
    // A line the book refused stays only in room.log; the window must still see the ones the
    // chat itself shows (the unsaved notice and the kind rows). A refused text line never is
    // one of them, so the tail merge is a named set, not "whatever the book does not have".
    const refused = (room?.log ?? []).filter(line => Number.isInteger(line.seq)
      && (from === undefined || line.seq >= from)
      && (end === undefined || line.seq <= end)
      && !known.has(line.seq)
      && !isSeqSuperseded(roomId, line.seq, superseded)
      // A session row is the group Session's own copy of a line, never a row for the client.
      && line.session !== true
      && (line.kind === 'notice' || KIND_RESIDUE.has(line.kind)))
    const rows = [...booked, ...refused]
      .sort((a, b) => a.seq - b.seq)
      .map(line => rowOf(projectRoomLine(room, line), { persisted: persistedBooked.has(line) }))
      .filter(Boolean)
    return { rows, open: end === undefined }
  }
  const groupRows = (roomId, from, to, anchor) => rowsView(roomId, from, to, anchor).rows
  const isRoomLedgerUserHandoverRecord = (record, inboxId, rpcId) => {
    if (
      record === null
      || typeof record !== 'object'
      || record.kind !== undefined
      || record.botId !== undefined
      || record.session === true
      || record.event !== undefined
    ) return false
    if (rpcId !== '' && typeof record.rpcId === 'string' && record.rpcId.trim() === rpcId) return true
    if (inboxId !== '' && typeof record.messageId === 'string' && record.messageId.trim() === inboxId) return true
    return false
  }
  const handoverIndexFor = (records) => {
    const cached = handoverIndexCache.get(records)
    if (cached !== undefined && cached.recordsLen === records.length) return cached
    const superseded = new Set()
    const candidates = []
    let pos = -1
    for (const record of records) {
      pos += 1
      if (record?.event === 'supersede' && Number.isInteger(record.targetSeq)) superseded.add(record.targetSeq)
      if (record === null || typeof record !== 'object') continue
      if (record.kind !== undefined || record.botId !== undefined || record.session === true || record.event !== undefined) continue
      const rpc = typeof record.rpcId === 'string' ? record.rpcId.trim() : ''
      const message = typeof record.messageId === 'string' ? record.messageId.trim() : ''
      if (rpc === '' && message === '') continue
      candidates.push({ record, pos, rpc, message })
    }
    const byRpcId = new Map()
    const byMessageId = new Map()
    const add = (map, key, entry) => {
      let list = map.get(key)
      if (list === undefined) {
        list = []
        map.set(key, list)
      }
      list.push(entry)
    }
    for (const candidate of candidates) {
      if (Number.isInteger(candidate.record.seq) && superseded.has(candidate.record.seq)) continue
      const entry = { record: candidate.record, pos: candidate.pos }
      if (candidate.rpc !== '') add(byRpcId, candidate.rpc, entry)
      if (candidate.message !== '') add(byMessageId, candidate.message, entry)
    }
    const index = { recordsLen: records.length, byRpcId, byMessageId }
    handoverIndexCache.set(records, index)
    return index
  }
  const findRoomLedgerHandover = (roomId, { inboxId, rpcId } = {}) => {
    if (typeof roomId !== 'string' || roomId === '') {
      return { found: false, persisted: false }
    }
    const trimmedInboxId = typeof inboxId === 'string' ? inboxId.trim() : ''
    const trimmedRpcId = typeof rpcId === 'string' ? rpcId.trim() : ''
    if (trimmedInboxId === '' && trimmedRpcId === '') {
      return { found: false, persisted: false }
    }
    const book = bookOf(roomId)
    if (typeof rt.ledger?.hasBook === 'function' && !rt.ledger.hasBook(book)) {
      return { found: false, persisted: false }
    }
    const records = rt.ledger?.records?.(book) ?? []
    if (records.length === 0) return { found: false, persisted: false }
    const index = handoverIndexFor(records)
    const rpcList = trimmedRpcId !== '' ? index.byRpcId.get(trimmedRpcId) : undefined
    const messageList = trimmedInboxId !== '' ? index.byMessageId.get(trimmedInboxId) : undefined
    if (rpcList === undefined && messageList === undefined) return { found: false, persisted: false }
    const persisted = persistedCheck(book)
    let pendingMatch
    let rpcAt = rpcList?.length ?? 0
    let messageAt = messageList?.length ?? 0
    let lastPos = -1
    while (rpcAt > 0 || messageAt > 0) {
      let entry
      if (messageAt === 0 || (rpcAt > 0 && rpcList[rpcAt - 1].pos > messageList[messageAt - 1].pos)) {
        rpcAt -= 1
        entry = rpcList[rpcAt]
      } else {
        messageAt -= 1
        entry = messageList[messageAt]
      }
      if (entry.pos === lastPos) continue
      lastPos = entry.pos
      const record = entry.record
      // Session-claimed seqs change without touching the records array, so read them live.
      if (isSeqSuperseded(roomId, record.seq, undefined)) continue
      if (persisted(record)) return { found: true, persisted: true, record }
      pendingMatch ??= record
    }
    if (pendingMatch !== undefined) return { found: true, persisted: false, record: pendingMatch }
    return { found: false, persisted: false }
  }
  const findRawActiveLedgerUserRecords = (roomId, { inboxId, rpcId } = {}) => {
    if (typeof roomId !== 'string' || roomId === '') return []
    const trimmedInboxId = typeof inboxId === 'string' ? inboxId.trim() : ''
    const trimmedRpcId = typeof rpcId === 'string' ? rpcId.trim() : ''
    if (trimmedInboxId === '' && trimmedRpcId === '') return []
    const book = bookOf(roomId)
    if (typeof rt.ledger?.hasBook === 'function' && !rt.ledger.hasBook(book)) return []
    const records = rt.ledger?.records?.(book) ?? []
    const superseded = supersededSeqsOf(records)
    const matches = []
    for (const record of records) {
      if (!isRoomLedgerUserHandoverRecord(record, trimmedInboxId, trimmedRpcId)) continue
      if (Number.isInteger(record.seq) && superseded?.has(record.seq) === true) continue
      matches.push(record)
    }
    return matches
  }
  const findMatchingRoomLedgerDispatchRecord = (roomId, { inboxId, rpcId } = {}, checkPersisted = undefined) => {
    if (typeof roomId !== 'string' || roomId === '') return undefined
    const trimmedInboxId = typeof inboxId === 'string' ? inboxId.trim() : ''
    const trimmedRpcId = typeof rpcId === 'string' ? rpcId.trim() : ''
    if (trimmedInboxId === '' && trimmedRpcId === '') return undefined
    const book = bookOf(roomId)
    if (typeof rt.ledger?.hasBook === 'function' && !rt.ledger.hasBook(book)) return undefined
    const records = rt.ledger?.records?.(book) ?? []
    const persisted = checkPersisted ?? persistedCheck(book)
    let fallback
    for (let i = records.length - 1; i >= 0; i -= 1) {
      const record = records[i]
      if (record?.dispatch !== 'pending' || !Number.isInteger(record.seq)) continue
      if (!isRoomLedgerUserHandoverRecord(record, trimmedInboxId, trimmedRpcId)) continue
      if (persisted(record)) return record
      fallback ??= record
    }
    return fallback
  }
  const reconcileRoomLedgerWithSessionEvents = async (roomOrId, events, options = {}) => {
    const room = typeof roomOrId === 'string' ? rt.roomOf(roomOrId) : roomOrId
    if (room === undefined || !Array.isArray(events) || events.length === 0) return 0
    const book = bookOf(room.id)
    if (typeof rt.ledger?.hasBook === 'function' && !rt.ledger.hasBook(book)) return 0
    const records = rt.ledger?.records?.(book) ?? []
    if (records.length === 0) return 0
    const superseded = supersededSeqsOf(records)
    // Short-circuit before scanning `events` when no active non-session user rows exist
    // in the ledger (the normal steady state for settled long-history rooms).
    const candidates = []
    for (const record of records) {
      if (
        record !== null
        && typeof record === 'object'
        && record.kind === undefined
        && record.botId === undefined
        && record.session !== true
        && record.event === undefined
        && Number.isInteger(record.seq)
        && superseded?.has(record.seq) !== true
        && ((typeof record.rpcId === 'string' && record.rpcId.trim() !== '')
          || (typeof record.messageId === 'string' && record.messageId.trim() !== ''))
      ) {
        candidates.push(record)
      }
    }
    if (candidates.length === 0) return 0
    const nativeInboxIds = new Set()
    const nativeRpcIds = new Set()
    for (const ev of events) {
      if (ev?.type !== 'user/message' || ev.data?.source?.kind !== 'user') continue
      if (typeof ev.data?.id === 'string' && ev.data.id.trim() !== '') nativeInboxIds.add(ev.data.id.trim())
      if (typeof ev.data?.source?.rpcId === 'string' && ev.data.source.rpcId.trim() !== '') {
        nativeRpcIds.add(ev.data.source.rpcId.trim())
      }
    }
    if (nativeInboxIds.size === 0 && nativeRpcIds.size === 0) return 0
    const persisted = persistedCheck(book)
    const activeUserRecords = candidates.filter(record => (
      ((typeof record.rpcId === 'string' && nativeRpcIds.has(record.rpcId.trim()))
        || (typeof record.messageId === 'string' && nativeInboxIds.has(record.messageId.trim())))
      && persisted(record)
    ))
    let fixed = 0
    for (const record of activeUserRecords) {
      if (await supersedeRoomLedgerLine(room, record, 'session-claimed-reconcile', options)) {
        fixed += 1
      }
    }
    return fixed
  }
  const createUnhandledTurnScanState = () => ({
    scannedLen: 0,
    firstEvent: undefined,
    lastEvent: undefined,
    closedUnhandled: [],
    turnUsers: [],
    turnRelayCallIds: new Set(),
    sawToolRequest: false,
    sawRelaySucceeded: false,
    sawAsyncRelayResult: false,
    asyncRelayAnchor: undefined,
    asyncRelayFrom: undefined,
    sawPlainAssistantText: false,
  })
  const advanceUnhandledTurnScanState = (state, events, fromIndex) => {
    const resetTurn = () => {
      state.turnUsers = []
      state.turnRelayCallIds = new Set()
      state.sawToolRequest = false
      state.sawRelaySucceeded = false
      state.sawAsyncRelayResult = false
      state.asyncRelayAnchor = undefined
      state.asyncRelayFrom = undefined
      state.sawPlainAssistantText = false
    }
    const pushTurnUsers = (target, asyncRelayed) => {
      for (const item of state.turnUsers) {
        target.push(Object.freeze({
          ...item,
          ...(asyncRelayed
            ? {
                asyncRelay: true,
                ...(typeof state.asyncRelayAnchor === 'string' && state.asyncRelayAnchor !== '' ? { relayAnchor: state.asyncRelayAnchor } : {}),
                ...(Number.isInteger(state.asyncRelayFrom) ? { relayFrom: state.asyncRelayFrom } : {}),
              }
            : {}),
        }))
      }
    }
    for (let i = fromIndex; i < events.length; i += 1) {
      const ev = events[i]
      if (ev === null || typeof ev !== 'object') continue
      if (ev.type === 'user/message' && ev.data?.source?.kind === 'user') {
        const rpcId = typeof ev.data?.source?.rpcId === 'string' ? ev.data.source.rpcId.trim() : ''
        const inboxId = typeof ev.data?.id === 'string' ? ev.data.id.trim() : ''
        if (rpcId !== '' && !rpcId.startsWith('api:')) {
          if (state.sawRelaySucceeded) {
            if (state.sawAsyncRelayResult && state.turnUsers.length > 0) pushTurnUsers(state.closedUnhandled, true)
            resetTurn()
          }
          state.turnUsers.push({ ev, rpcId, inboxId })
        }
        continue
      }
      if (ev.type === 'assistant/message') {
        const content = Array.isArray(ev.data?.message?.content)
          ? ev.data.message.content
          : (Array.isArray(ev.data?.content) ? ev.data.content : [])
        let hasToolCall = false
        for (const block of content) {
          if (block === null || typeof block !== 'object') continue
          if (block.type === 'tool-call') {
            hasToolCall = true
            state.sawToolRequest = true
            if ((block.name === 'group_relay' || block.name === 'run_code') && typeof block.id === 'string' && block.id !== '') {
              state.turnRelayCallIds.add(block.id)
            }
          }
        }
        if (!hasToolCall && content.some(block => block?.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '')) {
          state.sawPlainAssistantText = true
        }
        continue
      }
      if (ev.type === 'tool/call') {
        state.sawToolRequest = true
        const name = ev.data?.name
        if (name === 'group_relay' || (name === 'run_code' && String(ev.data?.arguments ?? '').includes('group_relay'))) {
          if (typeof ev.data?.callId === 'string' && ev.data.callId !== '') state.turnRelayCallIds.add(ev.data.callId)
        }
        continue
      }
      if (ev.type === 'tool/result') {
        const callId = ev.data?.message?.toolCallId ?? ev.data?.callId
        const isError = ev.data?.error !== undefined
          || ev.data?.message?.isError === true
          || (Array.isArray(ev.data?.message?.content) && ev.data.message.content.some(block => block?.isError === true))
        if (!isError && typeof callId === 'string' && state.turnRelayCallIds.has(callId)) {
          state.sawRelaySucceeded = true
          try {
            const parsed = JSON.parse(stripRelayPrefix(textOf(ev.data?.message?.content)))
            if (Number.isInteger(parsed?.from) && typeof parsed?.anchor === 'string' && parsed.anchor !== '') {
              state.sawAsyncRelayResult = true
              state.asyncRelayAnchor = parsed.anchor
              state.asyncRelayFrom = parsed.from
            }
          } catch {}
        }
        continue
      }
      if (ev.type === 'turn/end') {
        const reasonKind = ev.data?.reason?.kind
        const relayDone = state.sawRelaySucceeded && !state.sawAsyncRelayResult
        const plainTextDone = state.sawPlainAssistantText && !state.sawToolRequest && reasonKind !== 'error' && reasonKind !== 'interrupted'
        if (!(relayDone || plainTextDone) && state.turnUsers.length > 0) {
          pushTurnUsers(state.closedUnhandled, state.sawRelaySucceeded && state.sawAsyncRelayResult)
        }
        resetTurn()
      }
    }
    state.scannedLen = events.length
    state.firstEvent = events[0]
    state.lastEvent = events[events.length - 1]
  }
  const collectUnhandledNativeRoomTurnsWithMeta = (events, { includeOpenTurn = false, includeAsyncRelayed = false, session } = {}) => {
    if (!Array.isArray(events) || events.length === 0) return { turns: [], closedCount: 0 }
    const cacheableSession = session !== null && typeof session === 'object' ? session : undefined
    let state
    if (cacheableSession !== undefined) {
      const cached = unhandledTurnScanCache.get(cacheableSession)
      const canResume = cached !== undefined
        && events.length >= cached.scannedLen
        && (cached.scannedLen === 0 || (events[0] === cached.firstEvent && events[cached.scannedLen - 1] === cached.lastEvent))
      state = canResume ? cached : createUnhandledTurnScanState()
      if (!canResume || events.length > state.scannedLen) {
        advanceUnhandledTurnScanState(state, events, state.scannedLen)
      }
      if (!canResume) unhandledTurnScanCache.set(cacheableSession, state)
    } else {
      state = createUnhandledTurnScanState()
      advanceUnhandledTurnScanState(state, events, 0)
    }
    const closed = includeAsyncRelayed
      ? state.closedUnhandled.slice()
      : state.closedUnhandled.filter(item => item.asyncRelay !== true)
    const closedCount = closed.length
    const hasOpenUnhandled = includeOpenTurn
      && (!state.sawRelaySucceeded || (includeAsyncRelayed && state.sawAsyncRelayResult))
      && state.turnUsers.length > 0
    if (!hasOpenUnhandled) {
      return { turns: closed, closedCount }
    }
    const openAsync = state.sawRelaySucceeded && state.sawAsyncRelayResult
    const turns = closed
    for (const item of state.turnUsers) {
      turns.push(Object.freeze({
        ...item,
        ...(openAsync
          ? {
              asyncRelay: true,
              ...(typeof state.asyncRelayAnchor === 'string' && state.asyncRelayAnchor !== '' ? { relayAnchor: state.asyncRelayAnchor } : {}),
              ...(Number.isInteger(state.asyncRelayFrom) ? { relayFrom: state.asyncRelayFrom } : {}),
            }
          : {}),
      }))
    }
    return { turns, closedCount }
  }
  const collectUnhandledNativeRoomTurns = (events, options = {}) => (
    collectUnhandledNativeRoomTurnsWithMeta(events, options).turns
  )
  const collectRoomSessionReferences = (events) => {
    const byKey = new Map()
    if (!Array.isArray(events) || events.length === 0) return byKey
    let currentKeys = []
    for (const ev of events) {
      if (ev === null || typeof ev !== 'object') continue
      if (ev.type === 'user/message' && ev.data?.source?.kind === 'user') {
        const rpcId = typeof ev.data?.source?.rpcId === 'string' ? ev.data.source.rpcId.trim() : ''
        const inboxId = typeof ev.data?.id === 'string' ? ev.data.id.trim() : ''
        currentKeys = rpcId !== '' && !rpcId.startsWith('api:')
          ? roomIdentityKeysOf({ inboxId: inboxId || undefined, rpcId })
          : []
        continue
      }
      if (ev.type === 'user/message' && ev.data?.source?.kind === REFERENCE_KIND) {
        const refText = textOf(ev.data?.content)
        if (refText !== '' && currentKeys.length > 0) {
          const labels = (Array.isArray(ev.data?.source?.references) ? ev.data.source.references : [])
            .map(ref => ref?.label)
            .filter(label => typeof label === 'string' && label !== '')
          const entry = { labels, text: refText }
          for (const key of currentKeys) {
            let list = byKey.get(key)
            if (list === undefined) { list = []; byKey.set(key, list) }
            list.push(entry)
          }
        }
        continue
      }
      if (ev.type === 'assistant/message' || ev.type === 'tool/call' || ev.type === 'tool/result' || ev.type === 'turn/end') {
        currentKeys = []
      }
    }
    return byKey
  }
  const refsOfIdentity = (refsByIdentity, identity) => {
    if (refsByIdentity === undefined || refsByIdentity.size === 0) return undefined
    for (const key of roomIdentityKeysOf(identity)) {
      const list = refsByIdentity.get(key)
      if (list !== undefined && list.length > 0) return list
    }
    return undefined
  }
  // Before 0.4.10, group user lines were written without `rpcId` or `messageId` (v0.3.x
  // lacked `eventSeq`/`eventSession` too; v0.4.0–0.4.9 wrote `eventSeq` + `eventSession`).
  // In 0.4.10+, every native user turn eligible for cold reconstruction carries a non-empty
  // `rpcId` and persists `rpcId` (and `messageId`) onto its ledger row, so a persisted user
  // row lacking both IDs is positive proof of pre-0.4.10 history.
  // `persisted` is null when persistence is not checked (read-only window or a double with
  // no ledger probe), or the predicate from `persistedCheck(book)` shared by one sync scan.
  const isLegacyUserRowShape = rec => (
    rec !== null
    && typeof rec === 'object'
    && rec.event === undefined
    && rec.kind === undefined
    && rec.botId === undefined
    && rec.who === 'User'
    && rec.schedule !== true
    && rec.dispatch !== 'pending'
    && !Number.isFinite(rec.originTime)
    && !(typeof rec.rpcId === 'string' && rec.rpcId.trim() !== '')
    && !(typeof rec.messageId === 'string' && rec.messageId.trim() !== '')
  )
  const isPersistedLegacyUserRow = (rec, persisted) => (
    isLegacyUserRowShape(rec)
    && (persisted === null || persisted(rec))
  )
  // Validate the v0.4.0–0.4.9 event fields before probing persistence, so unrelated or
  // legacy rows never trigger a ledger open/lease check.
  const isPersistedLegacyUserEventRow = (rec, persisted) => (
    isLegacyUserRowShape(rec)
    && Number.isInteger(rec.eventSeq)
    && typeof rec.eventSession === 'string'
    && rec.eventSession !== ''
    && (persisted === null || persisted(rec))
  )
  const collectLegacyUserEventSeqs = (book, records) => {
    const bySession = new Map()
    if (!Array.isArray(records) || records.length === 0) return bySession
    // One snapshot per synchronous scan: a read-only window reads every record from disk,
    // and a writable host reuses one open(book)/lease check for all legacy rows.
    const persisted = rt.readOnly?.() !== undefined ? null : persistedCheck(book)
    for (const rec of records) {
      if (!isPersistedLegacyUserEventRow(rec, persisted)) continue
      let seqs = bySession.get(rec.eventSession)
      if (seqs === undefined) {
        seqs = new Set()
        bySession.set(rec.eventSession, seqs)
      }
      seqs.add(rec.eventSeq)
    }
    return bySession
  }
  const hasLegacyUserEvent = (legacyBySession, sid, eventSeq) => (
    legacyBySession !== undefined
    && typeof sid === 'string'
    && sid !== ''
    && Number.isInteger(eventSeq)
    && legacyBySession.get(sid)?.has(eventSeq) === true
  )
  // Cold-reconstructed dirty duplicates left by buggy 0.4.10/0.4.11 upgrades (either marked
  // `skipped: 'legacy-round-completed'` or already matching a persisted pre-0.4.10 user row by
  // `eventSeq + eventSession`) must stay hidden from UI search, approval/memory context, and
  // Bot chat readers even after being closed on the dispatch path.
  const isLegacyColdDuplicateRecord = (record, legacySkippedAll, legacyUserEvents) => (
    record !== null
    && typeof record === 'object'
    && record.event === undefined
    && record.kind === undefined
    && record.botId === undefined
    && record.session !== true
    && (
      (Number.isInteger(record.seq) && legacySkippedAll?.has(record.seq) === true)
      || (Number.isFinite(record.originTime) && hasLegacyUserEvent(legacyUserEvents, record.eventSession, record.eventSeq))
    )
  )
  const pruneLegacyDuplicatesFromRoomLog = (room, legacySkippedAll, legacyUserEvents, extraSkippedSeq) => {
    if (!Array.isArray(room?.log) || room.log.length === 0) return false
    const kept = room.log.filter(line => (
      (extraSkippedSeq === undefined || line?.seq !== extraSkippedSeq)
      && !isLegacyColdDuplicateRecord(line, legacySkippedAll, legacyUserEvents)
    ))
    if (kept.length === room.log.length) return false
    const book = bookOf(room.id)
    const records = typeof rt.ledger?.hasBook === 'function' && !rt.ledger.hasBook(book)
      ? []
      : (rt.ledger?.records?.(book) ?? [])
    const superseded = supersededSeqsOf(records)
    const bySeq = new Map()
    for (const line of kept) {
      if (Number.isInteger(line?.seq)) bySeq.set(line.seq, line)
    }
    if (bySeq.size < ROOM_LOG_MAX && records.length > 0) {
      for (let i = records.length - 1; i >= 0 && bySeq.size < ROOM_LOG_MAX; i -= 1) {
        const rec = records[i]
        if (!Number.isInteger(rec?.seq) || bySeq.has(rec.seq)) continue
        if (superseded?.has(rec.seq) || !memberLine(rec)) continue
        if (extraSkippedSeq !== undefined && rec.seq === extraSkippedSeq) continue
        if (isLegacyColdDuplicateRecord(rec, legacySkippedAll, legacyUserEvents)) continue
        bySeq.set(rec.seq, cutLine(rec))
      }
    }
    room.log = [...bySeq.values()].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0)).slice(-ROOM_LOG_MAX)
    return true
  }
  // Single-pass index of ledger rounds, anchors, session user rows, and non-cold identities
  // so legacy-settlement checks stay O(N + R log R + K log R) on multi-MB ledgers.
  const hasSeqInIntervals = (intervals, seq) => {
    if (!Number.isInteger(seq) || intervals.length === 0) return false
    let lo = 0
    let hi = intervals.length - 1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      const [from, to] = intervals[mid]
      if (seq < from) hi = mid - 1
      else if (seq > to) lo = mid + 1
      else return true
    }
    return false
  }
  const indexRoomLedgerForLegacy = (records) => {
    const rawLegacyIntervals = []
    const modernIdentityKeys = new Set()
    const modernAnchors = new Set()
    const anchorFromsById = new Map()
    const sessionSeqByRpc = new Map()
    const sessionSeqByInbox = new Map()
    const sessionSeqByEvent = new Map()
    const nonColdRpcIds = new Set()
    const nonColdInboxIds = new Set()
    const nonColdEventSeqs = new Map()
    for (const rec of records ?? []) {
      if (rec === null || typeof rec !== 'object') continue
      if (rec.event === 'round' && Number.isInteger(rec.from) && Number.isInteger(rec.to)) {
        if (Array.isArray(rec.userIdentities)) {
          for (const key of rec.userIdentities) modernIdentityKeys.add(key)
        } else if (typeof rec.anchor === 'string' && rec.anchor !== '') {
          modernAnchors.add(rec.anchor)
        } else if (rec.to >= rec.from) {
          // Only non-empty legacy rounds (`to >= from`) can cover a user line; an empty
          // legacy round (`from = N + 1, to = N`, e.g. all-[PASS] kickoff) wrote no lines
          // and must never swallow a post-upgrade message starting at `N + 1`.
          rawLegacyIntervals.push([rec.from, rec.to])
        }
        continue
      }
      if (rec.event === 'anchor' && typeof rec.id === 'string' && rec.id !== '' && Number.isInteger(rec.from)) {
        let list = anchorFromsById.get(rec.id)
        if (list === undefined) {
          list = []
          anchorFromsById.set(rec.id, list)
        }
        list.push(rec.from)
        continue
      }
      if (rec.event !== undefined) continue
      const recRpc = typeof rec.rpcId === 'string' ? rec.rpcId.trim() : ''
      const recInbox = typeof rec.messageId === 'string' ? rec.messageId.trim() : ''
      const hasEv = Number.isInteger(rec.eventSeq) && typeof rec.eventSession === 'string' && rec.eventSession !== ''
      if (rec.session === true && Number.isInteger(rec.seq)) {
        if (recRpc !== '' && !sessionSeqByRpc.has(recRpc)) sessionSeqByRpc.set(recRpc, rec.seq)
        if (recInbox !== '' && !sessionSeqByInbox.has(recInbox)) sessionSeqByInbox.set(recInbox, rec.seq)
        if (hasEv) {
          let bySeq = sessionSeqByEvent.get(rec.eventSession)
          if (bySeq === undefined) {
            bySeq = new Map()
            sessionSeqByEvent.set(rec.eventSession, bySeq)
          }
          if (!bySeq.has(rec.eventSeq)) bySeq.set(rec.eventSeq, rec.seq)
        }
      }
      if (!(rec.dispatch === 'pending' && Number.isFinite(rec.originTime))) {
        if (recRpc !== '') nonColdRpcIds.add(recRpc)
        if (recInbox !== '') nonColdInboxIds.add(recInbox)
        if (hasEv) {
          let seqs = nonColdEventSeqs.get(rec.eventSession)
          if (seqs === undefined) {
            seqs = new Set()
            nonColdEventSeqs.set(rec.eventSession, seqs)
          }
          seqs.add(rec.eventSeq)
        }
      }
    }
    const mergedLegacyIntervals = []
    if (rawLegacyIntervals.length > 0) {
      rawLegacyIntervals.sort((a, b) => (a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1]))
      for (const [from, to] of rawLegacyIntervals) {
        const last = mergedLegacyIntervals.at(-1)
        if (last !== undefined && from <= last[1] + 1) {
          if (to > last[1]) last[1] = to
        } else {
          mergedLegacyIntervals.push([from, to])
        }
      }
    }
    return {
      mergedLegacyIntervals,
      modernIdentityKeys,
      modernAnchors,
      anchorFromsById,
      sessionSeqByRpc,
      sessionSeqByInbox,
      sessionSeqByEvent,
      nonColdRpcIds,
      nonColdInboxIds,
      nonColdEventSeqs,
    }
  }
  const isAsyncRelayCoveredByCompletedRound = (records, { rpcId, inboxId, relayAnchor, relayFrom, eventSeq, eventSession, legacyOnly = false, ledgerIndex } = {}) => {
    if (!Array.isArray(records) || records.length === 0) return false
    const index = ledgerIndex ?? indexRoomLedgerForLegacy(records)
    const normRpc = typeof rpcId === 'string' ? rpcId.trim() : ''
    const normInbox = typeof inboxId === 'string' ? inboxId.trim() : ''
    const normAnchor = typeof relayAnchor === 'string' ? relayAnchor.trim() : ''
    if (!legacyOnly) {
      const identityKeys = roomIdentityKeysOf({ inboxId: normInbox, rpcId: normRpc })
      if (identityKeys.some(key => index.modernIdentityKeys.has(key))) return true
      if (normAnchor !== '' && index.modernAnchors.has(normAnchor)) return true
    }
    if (index.mergedLegacyIntervals.length === 0) return false
    const sessionSeq = (normRpc !== '' ? index.sessionSeqByRpc.get(normRpc) : undefined)
      ?? (normInbox !== '' ? index.sessionSeqByInbox.get(normInbox) : undefined)
      ?? (Number.isInteger(eventSeq) && typeof eventSession === 'string' && eventSession !== ''
        ? index.sessionSeqByEvent.get(eventSession)?.get(eventSeq)
        : undefined)
    if (hasSeqInIntervals(index.mergedLegacyIntervals, sessionSeq)) return true
    if (hasSeqInIntervals(index.mergedLegacyIntervals, relayFrom)) return true
    const anchorFroms = normAnchor !== '' ? (index.anchorFromsById.get(normAnchor) ?? []) : []
    return anchorFroms.some(from => hasSeqInIntervals(index.mergedLegacyIntervals, from))
  }
  const summarizeRoomLedgerHistory = (room, records) => {
    const list = Array.isArray(records) ? records : []
    const fallbackLines = list.length === 0 && Array.isArray(room?.log) ? room.log : []
    const lines = list.length > 0 ? list : fallbackLines
    const coldReconstructedSeqs = new Set()
    for (const rec of list) {
      if (
        rec !== null
        && typeof rec === 'object'
        && rec.event === undefined
        && rec.dispatch === 'pending'
        && Number.isFinite(rec.originTime)
        && Number.isInteger(rec.seq)
      ) {
        coldReconstructedSeqs.add(rec.seq)
      }
    }
    let minSeq
    let maxBotReplySeq
    let hasLifecycleEvents = false
    let hasLegacyRound = false
    let maxLegacySettledSeq
    let hasLegacyUserRow = false
    let hasModernRecord = false
    const book = room?.id !== undefined ? bookOf(room.id) : undefined
    const persisted = book !== undefined && rt.readOnly?.() === undefined ? persistedCheck(book) : null
    for (const rec of list) {
      if (rec === null || typeof rec !== 'object') continue
      const isColdOnlyLifecycle = (
        (rec.dispatch === 'pending' && Number.isFinite(rec.originTime))
        || (rec.event === 'supersede' && coldReconstructedSeqs.has(rec.targetSeq))
        || (rec.event === 'dispatched' && (rec.skipped === 'legacy-round-completed' || coldReconstructedSeqs.has(rec.targetSeq)))
      )
      if (
        !isColdOnlyLifecycle
        && (rec.event === 'round'
          || rec.event === 'anchor'
          || rec.event === 'dispatched'
          || rec.event === 'supersede'
          || rec.dispatch === 'pending')
      ) {
        hasLifecycleEvents = true
      }
      if (
        !isColdOnlyLifecycle
        && (
          (rec.event === 'round' && (Array.isArray(rec.userIdentities) || (typeof rec.anchor === 'string' && rec.anchor !== '')))
          || rec.event === 'dispatched'
          || rec.dispatch === 'pending'
        )
      ) {
        hasModernRecord = true
      }
      if (
        rec.event === 'round'
        && Number.isInteger(rec.from)
        && Number.isInteger(rec.to)
        && rec.to >= rec.from
        && !Array.isArray(rec.userIdentities)
        && !(typeof rec.anchor === 'string' && rec.anchor !== '')
      ) {
        hasLegacyRound = true
        if (maxLegacySettledSeq === undefined || rec.to > maxLegacySettledSeq) {
          maxLegacySettledSeq = rec.to
        }
      }
      if (book !== undefined && isPersistedLegacyUserRow(rec, persisted)) {
        hasLegacyUserRow = true
        if (Number.isInteger(rec.seq) && (maxLegacySettledSeq === undefined || rec.seq > maxLegacySettledSeq)) {
          maxLegacySettledSeq = rec.seq
        }
      }
    }
    for (const rec of lines) {
      if (rec === null || typeof rec !== 'object' || isLedgerLifecycleEvent(rec)) continue
      if (Number.isInteger(rec.seq) && coldReconstructedSeqs.has(rec.seq)) continue
      if (list.length === 0 && book !== undefined && isPersistedLegacyUserRow(rec, null)) {
        hasLegacyUserRow = true
        if (Number.isInteger(rec.seq) && (maxLegacySettledSeq === undefined || rec.seq > maxLegacySettledSeq)) {
          maxLegacySettledSeq = rec.seq
        }
      }
      if (
        rec.kind === undefined
        && rec.botId === undefined
        && rec.schedule !== true
        && ((typeof rec.rpcId === 'string' && rec.rpcId.trim() !== '') || (typeof rec.messageId === 'string' && rec.messageId.trim() !== ''))
      ) {
        hasModernRecord = true
      }
      if (Number.isInteger(rec.seq)) {
        if (minSeq === undefined || rec.seq < minSeq) minSeq = rec.seq
        if (typeof rec.botId === 'string' && rec.botId !== '' && (maxBotReplySeq === undefined || rec.seq > maxBotReplySeq)) {
          maxBotReplySeq = rec.seq
        }
      }
    }
    return { minSeq, maxBotReplySeq, hasLifecycleEvents, hasLegacyRound, maxLegacySettledSeq, hasLegacyUserRow, hasModernRecord }
  }
  const isHistoricalAsyncRelaySettledInTruncatedLedger = (room, records, summary, { rpcId, inboxId, relayFrom, eventSeq, eventSession, ledgerIndex } = {}) => {
    if (!Number.isInteger(relayFrom)) return false
    const {
      minSeq,
      maxBotReplySeq,
      hasLifecycleEvents,
      maxLegacySettledSeq,
    } = summary ?? summarizeRoomLedgerHistory(room, records)
    // Require an explicit pre-0.4.10 legacy boundary (`relayFrom <= maxLegacySettledSeq`,
    // established by a non-empty legacy round or a persisted ID-less pre-0.4.10 user row)
    // PLUS completion/progression evidence past `relayFrom`. A truncated bot-reply-only or
    // modern-only ledger tail has no legacy boundary and must never swallow modern crashes.
    if (!Number.isInteger(maxLegacySettledSeq) || relayFrom > maxLegacySettledSeq) return false
    const seenValues = Object.values(room?.seen ?? {})
    const floorValues = Object.values(room?.cleanFloor ?? {})
    const anyMemberSeenPast = seenValues.some(seq => Number.isInteger(seq) && seq >= relayFrom)
      || floorValues.some(seq => Number.isInteger(seq) && seq >= relayFrom)
    const hasBotReplyPast = maxBotReplySeq !== undefined && maxBotReplySeq > relayFrom
    if (!anyMemberSeenPast && !hasBotReplyPast) return false
    if (!hasLifecycleEvents && Number.isInteger(room?.seq) && room.seq >= relayFrom) {
      return true
    }
    if (minSeq !== undefined && minSeq > 1 && relayFrom < minSeq) {
      const normRpc = typeof rpcId === 'string' ? rpcId.trim() : ''
      const normInbox = typeof inboxId === 'string' ? inboxId.trim() : ''
      const hasMatchingRecord = ledgerIndex !== undefined
        ? ((normRpc !== '' && ledgerIndex.nonColdRpcIds.has(normRpc))
          || (normInbox !== '' && ledgerIndex.nonColdInboxIds.has(normInbox))
          || (Number.isInteger(eventSeq) && typeof eventSession === 'string' && eventSession !== '' && ledgerIndex.nonColdEventSeqs.get(eventSession)?.has(eventSeq) === true))
        : (Array.isArray(records) && records.some(rec => (
            rec !== null
            && typeof rec === 'object'
            && rec.event === undefined
            && !(rec.dispatch === 'pending' && Number.isFinite(rec.originTime))
            && ((normRpc !== '' && typeof rec.rpcId === 'string' && rec.rpcId.trim() === normRpc)
              || (normInbox !== '' && typeof rec.messageId === 'string' && rec.messageId.trim() === normInbox)
              || (Number.isInteger(eventSeq) && rec.eventSeq === eventSeq && typeof eventSession === 'string' && eventSession !== '' && rec.eventSession === eventSession))
          )))
      if (!hasMatchingRecord) return true
    }
    return false
  }
  const computeLegacySettledEventFloor = (turns, room, records, summary, roomSid, legacyUserEvents, ledgerIndex) => {
    const info = summary ?? summarizeRoomLedgerHistory(room, records)
    let maxSettledSeq
    let maxSettledIndex = -1
    if (!info.hasLegacyRound && !info.hasLegacyUserRow) {
      return { maxSettledSeq, maxSettledIndex }
    }
    const legacyBySession = legacyUserEvents ?? (room?.id !== undefined ? collectLegacyUserEventSeqs(bookOf(room.id), records) : undefined)
    const index = ledgerIndex ?? indexRoomLedgerForLegacy(records)
    for (let i = 0; i < turns.length; i += 1) {
      const turn = turns[i]
      if (turn === null || typeof turn !== 'object') continue
      let settledLegacy = hasLegacyUserEvent(legacyBySession, roomSid, turn.ev?.seq)
      if (!settledLegacy && turn.asyncRelay === true) {
        const query = {
          rpcId: turn.rpcId,
          inboxId: turn.inboxId,
          relayAnchor: turn.relayAnchor,
          relayFrom: turn.relayFrom,
          eventSeq: turn.ev?.seq,
          eventSession: roomSid,
          ledgerIndex: index,
        }
        settledLegacy = (info.hasLegacyRound && isAsyncRelayCoveredByCompletedRound(records, { ...query, legacyOnly: true }))
          || isHistoricalAsyncRelaySettledInTruncatedLedger(room, records, info, query)
      }
      if (!settledLegacy) continue
      maxSettledIndex = i
      if (Number.isInteger(turn.ev?.seq) && (maxSettledSeq === undefined || turn.ev.seq > maxSettledSeq)) {
        maxSettledSeq = turn.ev.seq
      }
    }
    return { maxSettledSeq, maxSettledIndex }
  }
  const isBeforeLegacySettledFloor = (turn, index, floor) => {
    if (floor === undefined) return false
    if (Number.isInteger(floor.maxSettledSeq) && Number.isInteger(turn?.ev?.seq)) {
      return turn.ev.seq < floor.maxSettledSeq
    }
    return floor.maxSettledIndex >= 0 && index < floor.maxSettledIndex
  }
  const isTurnSettledBeforeLegacyFloor = (turn, index, floor, historySummary) => {
    if (!isBeforeLegacySettledFloor(turn, index, floor)) return false
    if (turn?.asyncRelay !== true) return true
    return Number.isInteger(turn.relayFrom)
      && Number.isInteger(historySummary?.maxLegacySettledSeq)
      && turn.relayFrom <= historySummary.maxLegacySettledSeq
  }
  const pruneSettledLegacyColdPendingDispatches = (room, eventsBySession) => {
    const verifiedModernSeqs = new Set()
    if (
      room === undefined
      || disposed
      || rt.deletingRooms?.has(room.id)
      || rt.readOnly?.() !== undefined
      || !(eventsBySession instanceof Map)
      || eventsBySession.size === 0
    ) return { pruned: 0, verifiedModernSeqs }
    const book = bookOf(room.id)
    if (typeof rt.ledger?.hasBook === 'function' && !rt.ledger.hasBook(book)) return { pruned: 0, verifiedModernSeqs }
    const records = rt.ledger?.records?.(book) ?? []
    if (records.length === 0) return { pruned: 0, verifiedModernSeqs }
    const { dispatchedAll: rawDispatchedAll } = dispatchedStateOf(records)
    const dispatchedAll = rawDispatchedAll ?? new Set()
    const cancelledIndex = cancelledIdentitiesOf(records, { book })
    const persisted = persistedCheck(book)
    const coldPending = records.filter(record => (
      record !== null
      && typeof record === 'object'
      && record.kind === undefined
      && record.botId === undefined
      && record.session !== true
      && record.event === undefined
      && record.dispatch === 'pending'
      && Number.isInteger(record.seq)
      && Number.isFinite(record.originTime)
      && dispatchedAll.has(record.seq) !== true
      && !isRoomIdentityCancelled(room, { inboxId: record.messageId, rpcId: record.rpcId, cancelledIndex })
      && persisted(record)
      && !hasInFlightRoomDrainSeq(room.id, record.seq)
    ))
    if (coldPending.length === 0) return { pruned: 0, verifiedModernSeqs }
    const historySummary = summarizeRoomLedgerHistory(room, records)
    const legacyUserEvents = collectLegacyUserEventSeqs(book, records)
    const ledgerIndex = indexRoomLedgerForLegacy(records)
    const sessionAnalyses = new Map()
    const analyzeSession = (sid) => {
      if (sessionAnalyses.has(sid)) return sessionAnalyses.get(sid)
      const events = eventsBySession.get(sid)
      if (!Array.isArray(events) || events.length === 0) {
        sessionAnalyses.set(sid, undefined)
        return undefined
      }
      const turns = collectUnhandledNativeRoomTurns(events, { includeOpenTurn: true, includeAsyncRelayed: true })
      const legacyFloor = computeLegacySettledEventFloor(turns, room, records, historySummary, sid, legacyUserEvents, ledgerIndex)
      const byRpc = new Map()
      const byInbox = new Map()
      const bySeq = new Map()
      for (let index = 0; index < turns.length; index += 1) {
        const turn = turns[index]
        const entry = { turn, index }
        if (typeof turn.rpcId === 'string' && turn.rpcId !== '' && !byRpc.has(turn.rpcId)) byRpc.set(turn.rpcId, entry)
        if (typeof turn.inboxId === 'string' && turn.inboxId !== '' && !byInbox.has(turn.inboxId)) byInbox.set(turn.inboxId, entry)
        if (Number.isInteger(turn.ev?.seq) && !bySeq.has(turn.ev.seq)) bySeq.set(turn.ev.seq, entry)
      }
      const analysis = { sid, legacyFloor, byRpc, byInbox, bySeq }
      sessionAnalyses.set(sid, analysis)
      return analysis
    }
    const currentRoomSid = rt.sessionOfRoom(room)
    const fallbackSids = []
    if (typeof currentRoomSid === 'string' && currentRoomSid !== '') fallbackSids.push(currentRoomSid)
    for (let i = (room.parts?.length ?? 0) - 1; i >= 0; i -= 1) {
      const partSid = room.parts[i]?.sessionId
      if (typeof partSid === 'string' && partSid !== '' && !fallbackSids.includes(partSid)) fallbackSids.push(partSid)
    }
    let pruned = 0
    for (const record of coldPending) {
      const normRpc = typeof record.rpcId === 'string' ? record.rpcId.trim() : ''
      const normInbox = typeof record.messageId === 'string' ? record.messageId.trim() : ''
      const hasEventSession = typeof record.eventSession === 'string' && record.eventSession !== ''
      const candidateSids = hasEventSession ? [record.eventSession] : fallbackSids
      let matchedTurn = false
      let settled = false
      for (const sid of candidateSids) {
        const analysis = analyzeSession(sid)
        if (analysis === undefined) continue
        let matched = (normRpc !== '' ? analysis.byRpc.get(normRpc) : undefined)
          ?? (normInbox !== '' ? analysis.byInbox.get(normInbox) : undefined)
        if (matched === undefined && hasEventSession && Number.isInteger(record.eventSeq)) {
          const seqCandidate = analysis.bySeq.get(record.eventSeq)
          if (
            seqCandidate !== undefined
            && (normRpc === '' || seqCandidate.turn.rpcId === '' || seqCandidate.turn.rpcId === normRpc)
            && (normInbox === '' || seqCandidate.turn.inboxId === '' || seqCandidate.turn.inboxId === normInbox)
          ) {
            matched = seqCandidate
          }
        }
        if (matched === undefined) continue
        matchedTurn = true
        const { turn, index } = matched
        const matchedEventSeq = Number.isInteger(record.eventSeq) ? record.eventSeq : turn.ev?.seq
        if (
          hasLegacyUserEvent(legacyUserEvents, sid, matchedEventSeq)
          || isTurnSettledBeforeLegacyFloor(turn, index, analysis.legacyFloor, historySummary)
        ) {
          settled = true
        } else if (turn.asyncRelay === true) {
          const query = {
            rpcId: normRpc || turn.rpcId,
            inboxId: normInbox || turn.inboxId,
            relayAnchor: turn.relayAnchor,
            relayFrom: turn.relayFrom,
            eventSeq: matchedEventSeq,
            eventSession: sid,
            ledgerIndex,
          }
          if (
            isAsyncRelayCoveredByCompletedRound(records, { ...query, legacyOnly: true })
            || isHistoricalAsyncRelaySettledInTruncatedLedger(room, records, historySummary, query)
          ) {
            settled = true
          }
        }
        break
      }
      if (settled) {
        markRoomLedgerDispatched(room, record.seq, {
          all: true,
          skipped: 'legacy-round-completed',
          deferRoomLogPrune: true,
          knownDispatchedAll: dispatchedAll,
        })
        pruned += 1
      } else if (matchedTurn) {
        verifiedModernSeqs.add(record.seq)
      }
    }
    if (pruned > 0) {
      const updatedRecords = rt.ledger?.records?.(book) ?? []
      const { legacySkippedAll } = dispatchedStateOf(updatedRecords)
      if (pruneLegacyDuplicatesFromRoomLog(room, legacySkippedAll, legacyUserEvents)) {
        saveSoon()
      }
    }
    return { pruned, verifiedModernSeqs }
  }
  // Reconstructs durable `dispatch: 'pending'` ledger handovers from persisted room session
  // events when a native room turn lacks a non-session ledger dispatch row — whether the turn
  // ended before relay (`TOOL_NOT_STARTED`), mid-relay (`TOOL_OUTCOME_UNKNOWN`), crashed unclosed,
  // or returned an async `group_relay` result (`{ from, anchor }`) before all target members
  // persisted receipt on disk (and no live round is active). Subsequent per-member receipt
  // reconciliation skips members who already persisted `roomMessageIdentities` and dispatches
  // only missing members. Never touches active turns, `api:` runs, legacy non-async
  // relays, cancelled identities, or messages that already have a non-session ledger row.
  const reconstructOrphanedNativeRoomTurnsFromEvents = async (roomOrId, events, options = {}) => {
    const room = typeof roomOrId === 'string' ? rt.roomOf(roomOrId) : roomOrId
    if (
      room === undefined
      || disposed
      || rt.deletingRooms?.has(room.id)
      || rt.readOnly?.() !== undefined
      || !Array.isArray(events)
      || events.length === 0
    ) return 0
    const roomSid = options.session?.id ?? rt.sessionOfRoom(room)
    const liveRoomAgent = ctx.get?.('agents')?.get?.(roomSid)
    const includeOpenTurn = liveRoomAgent?.status !== 'running'
    const includeAsyncRelayed = !rt.roomActive(room.id)
    const fullScan = includeOpenTurn && includeAsyncRelayed
    // Always compute `legacyFloor` over the full `includeAsyncRelayed: true` turn list so
    // an active room (`includeAsyncRelayed === false`) never loses its legacy floor and
    // reconstructs pre-0.4.10 interrupted/errored turns into `room.log`.
    const { turns: allUnhandled, closedCount } = collectUnhandledNativeRoomTurnsWithMeta(events, {
      includeOpenTurn,
      includeAsyncRelayed: true,
      session: options.session,
    })
    if (allUnhandled.length === 0) {
      if (fullScan) pendingColdRoomReconstructions.delete(room.id)
      return 0
    }
    const orphanedEntries = []
    for (let fullIndex = 0; fullIndex < allUnhandled.length; fullIndex += 1) {
      const turn = allUnhandled[fullIndex]
      if (includeAsyncRelayed || turn.asyncRelay !== true) {
        orphanedEntries.push({ turn, fullIndex })
      }
    }
    const book = bookOf(room.id)
    const readLedgerRecords = () => (
      typeof rt.ledger?.hasBook === 'function' && !rt.ledger.hasBook(book)
        ? []
        : (rt.ledger?.records?.(book) ?? [])
    )
    const initialRecords = readLedgerRecords()
    const initialHistorySummary = summarizeRoomLedgerHistory(room, initialRecords)
    const initialLegacyUserEvents = collectLegacyUserEventSeqs(book, initialRecords)
    let cachedLedgerIndex = indexRoomLedgerForLegacy(initialRecords)
    let cachedCancelledIndex = cancelledIdentitiesOf(initialRecords, { book })
    let cachedRecordsRef = initialRecords
    let cachedLedgerLen = initialRecords.length
    let cachedPersistedGen = rt.ledger?.persistedGen?.(book) ?? 0
    let allRpcIds = new Set()
    let allInboxIds = new Set()
    let persistedRpcIds = new Set()
    let persistedInboxIds = new Set()
    const rebuildDispatchIndex = (records) => {
      allRpcIds = new Set()
      allInboxIds = new Set()
      persistedRpcIds = new Set()
      persistedInboxIds = new Set()
      const isPersisted = persistedCheck(book)
      for (const rec of records) {
        if (rec === null || typeof rec !== 'object' || rec.event !== undefined || rec.session === true) continue
        const rpc = typeof rec.rpcId === 'string' ? rec.rpcId.trim() : ''
        const inbox = typeof rec.messageId === 'string' ? rec.messageId.trim() : ''
        if (rpc === '' && inbox === '') continue
        const persisted = isPersisted(rec)
        if (rpc !== '') {
          allRpcIds.add(rpc)
          if (persisted) persistedRpcIds.add(rpc)
        }
        if (inbox !== '') {
          allInboxIds.add(inbox)
          if (persisted) persistedInboxIds.add(inbox)
        }
      }
    }
    rebuildDispatchIndex(initialRecords)
    let ledgerNeedsRefresh = false
    const refreshLedgerDerived = ({ force = false } = {}) => {
      if (!force && !ledgerNeedsRefresh) return cachedRecordsRef
      ledgerNeedsRefresh = false
      const records = readLedgerRecords()
      const gen = rt.ledger?.persistedGen?.(book) ?? 0
      if (records !== cachedRecordsRef || records.length !== cachedLedgerLen || gen !== cachedPersistedGen) {
        cachedRecordsRef = records
        cachedLedgerLen = records.length
        cachedPersistedGen = gen
        cachedLedgerIndex = indexRoomLedgerForLegacy(records)
        cachedCancelledIndex = cancelledIdentitiesOf(records, { book })
        rebuildDispatchIndex(records)
      }
      return cachedRecordsRef
    }
    const legacyFloor = computeLegacySettledEventFloor(
      allUnhandled,
      room,
      initialRecords,
      initialHistorySummary,
      roomSid,
      initialLegacyUserEvents,
      cachedLedgerIndex,
    )
    const hasExistingLedgerDispatch = (rpcId, inboxId, { persistedOnly = false } = {}) => {
      if (ledgerNeedsRefresh) refreshLedgerDerived()
      const rpc = typeof rpcId === 'string' ? rpcId : ''
      const inbox = typeof inboxId === 'string' ? inboxId : ''
      if (persistedOnly) {
        return (rpc !== '' && persistedRpcIds.has(rpc)) || (inbox !== '' && persistedInboxIds.has(inbox))
      }
      return (rpc !== '' && allRpcIds.has(rpc)) || (inbox !== '' && allInboxIds.has(inbox))
    }
    const noteBlockedOrigin = (ev) => {
      if (typeof options.onBlockedOriginTime !== 'function') return
      const t = Number.isFinite(ev?.time) && ev.time > 0 ? ev.time : -Infinity
      options.onBlockedOriginTime(t)
    }
    let hasDeferredAsyncRelay = false
    if (!includeAsyncRelayed) {
      const running = runningRound(room.id)
      const closedTurns = includeOpenTurn ? allUnhandled.slice(0, closedCount) : allUnhandled
      for (let idx = 0; idx < closedTurns.length; idx += 1) {
        const turn = closedTurns[idx]
        if (turn.asyncRelay !== true) continue
        const { ev, rpcId, inboxId, relayAnchor, relayFrom } = turn
        const identity = { inboxId: inboxId || undefined, rpcId }
        if (hasLegacyUserEvent(initialLegacyUserEvents, roomSid, ev?.seq)) continue
        if (isTurnSettledBeforeLegacyFloor(turn, idx, legacyFloor, initialHistorySummary)) continue
        if (hasExistingLedgerDispatch(rpcId, inboxId, { persistedOnly: true })) continue
        const query = { rpcId, inboxId, relayAnchor, relayFrom, eventSeq: ev?.seq, eventSession: roomSid, ledgerIndex: cachedLedgerIndex }
        if (isAsyncRelayCoveredByCompletedRound(initialRecords, query) || isHistoricalAsyncRelaySettledInTruncatedLedger(room, initialRecords, initialHistorySummary, query)) continue
        if (isRoomIdentityCancelled(room, { ...identity, cancelledIndex: cachedCancelledIndex })) continue
        const ownedByRunning = running !== undefined && (
          running.userIdentities instanceof Set
            ? roomIdentityKeysOf(identity).some(key => running.userIdentities.has(key))
            : (typeof relayAnchor === 'string' && relayAnchor !== '' && running.anchor === relayAnchor)
        )
        if (!ownedByRunning) {
          hasDeferredAsyncRelay = true
          noteBlockedOrigin(ev)
          break
        }
      }
      if (hasDeferredAsyncRelay) pendingColdRoomReconstructions.add(room.id)
    }
    if (orphanedEntries.length === 0) {
      if (fullScan && !hasDeferredAsyncRelay) pendingColdRoomReconstructions.delete(room.id)
      return 0
    }
    let created = 0
    let hadFailure = false
    let hadConcurrentInFlight = false
    let refsByIdentity
    for (const { turn, fullIndex } of orphanedEntries) {
      const { ev, rpcId, inboxId, asyncRelay, relayAnchor, relayFrom } = turn
      const identity = { inboxId: inboxId || undefined, rpcId }
      if (hasLegacyUserEvent(initialLegacyUserEvents, roomSid, ev?.seq)) continue
      if (isTurnSettledBeforeLegacyFloor(turn, fullIndex, legacyFloor, initialHistorySummary)) continue
      if (hasExistingLedgerDispatch(rpcId, inboxId, { persistedOnly: true })) continue
      const currentRecords = refreshLedgerDerived()
      if (asyncRelay === true) {
        const query = { rpcId, inboxId, relayAnchor, relayFrom, eventSeq: ev?.seq, eventSession: roomSid, ledgerIndex: cachedLedgerIndex }
        if (isAsyncRelayCoveredByCompletedRound(currentRecords, query) || isHistoricalAsyncRelaySettledInTruncatedLedger(room, currentRecords, initialHistorySummary, query)) continue
      }
      if (isRoomIdentityCancelled(room, { ...identity, cancelledIndex: cachedCancelledIndex })) continue
      const keys = roomIdentityKeysOf(identity)
      if (
        findInFlightRoomDrain(room.id, identity) !== undefined
        || (reconstructingRoomLedger.get(room.id) !== undefined && keys.some(k => reconstructingRoomLedger.get(room.id).has(k)))
        || hasExistingLedgerDispatch(rpcId, inboxId)
      ) {
        hadConcurrentInFlight = true
        noteBlockedOrigin(ev)
        continue
      }
      if (
        liveRoomAgent?.status === 'running'
        && (rt.roomInbox.get(room.id) ?? []).some(p => p?.botId === undefined && (p.rpcId === rpcId || (inboxId !== '' && p.messageId === inboxId)))
      ) {
        hadConcurrentInFlight = true
        noteBlockedOrigin(ev)
        continue
      }
      const confirmed = Array.isArray(options.persistedEvents)
        ? eventsHaveRoomNativeUserMessage(options.persistedEvents, identity)
        : await confirmRoomNativeUserMessagePersisted(room, { rpcId, ...(inboxId !== '' ? { messageId: inboxId } : {}) }, options)
      if (disposed || rt.deletingRooms?.has(room.id) || rt.roomOf(room.id) !== room || rt.readOnly?.() !== undefined) break
      if (!confirmed) {
        hadFailure = true
        noteBlockedOrigin(ev)
        pendingColdRoomReconstructions.add(room.id)
        schedulePendingRoomLedgerRetry(room.id)
        break
      }
      if (!Array.isArray(options.persistedEvents)) refreshLedgerDerived({ force: true })
      if (hasExistingLedgerDispatch(rpcId, inboxId, { persistedOnly: true }) || isRoomIdentityCancelled(room, { ...identity, cancelledIndex: cachedCancelledIndex })) continue
      if (
        findInFlightRoomDrain(room.id, identity) !== undefined
        || hasExistingLedgerDispatch(rpcId, inboxId)
      ) {
        hadConcurrentInFlight = true
        noteBlockedOrigin(ev)
        break
      }
      let inFlight = reconstructingRoomLedger.get(room.id)
      if (inFlight !== undefined && keys.some(k => inFlight.has(k))) {
        hadConcurrentInFlight = true
        noteBlockedOrigin(ev)
        break
      }
      if (inFlight === undefined) {
        inFlight = new Set()
        reconstructingRoomLedger.set(room.id, inFlight)
      }
      for (const k of keys) inFlight.add(k)
      try {
        const text = textOf(ev.data?.content)
        const via = viaOf(ev.data?.source)
        const content = Array.isArray(ev.data?.content) ? ev.data.content : []
        const images = content.filter(block => block?.type === 'image' && block.attachment !== undefined && block.offloaded !== true).map(block => block.attachment)
        const files = content.filter(block => block?.type === 'file' && block.attachment !== undefined).map(block => block.attachment)
        if (refsByIdentity === undefined) refsByIdentity = collectRoomSessionReferences(events)
        const references = refsOfIdentity(refsByIdentity, identity)
        const originTime = Number.isFinite(ev?.time) && ev.time > 0 ? ev.time : undefined
        const rec = appendLine(room, {
          who: 'User',
          text,
          ...(images.length > 0 ? { images } : {}),
          ...(files.length > 0 ? { files } : {}),
          ...(references !== undefined ? { hasReferences: true } : {}),
          ...(via ? { via } : {}),
          rpcId,
          ...(inboxId !== '' ? { messageId: inboxId } : {}),
          ...(Number.isInteger(ev.seq) ? { eventSeq: ev.seq, eventSession: roomSid } : {}),
          ...(originTime !== undefined ? { originTime } : {}),
          dispatch: 'pending',
        }, references)
        noteSessionClaimedSeq(room.id, rec.seq)
        const write = lineWrites.get(lineWriteKey(room, rec.seq)) ?? rt.ledger.written?.(book)
        try {
          if (write !== undefined) await write
        } catch (error) {
          clearSessionClaimedSeq(room.id, rec.seq)
          hadFailure = true
          noteBlockedOrigin(ev)
          pendingColdRoomReconstructions.add(room.id)
          schedulePendingRoomLedgerRetry(room.id)
          rt.warn?.('ds-bot: cold reconstruction of orphaned native turn for %s failed: %s', room.id, error?.message ?? error)
          break
        }
        if (!persistedCheck(book)(rec)) {
          clearSessionClaimedSeq(room.id, rec.seq)
          hadFailure = true
          noteBlockedOrigin(ev)
          pendingColdRoomReconstructions.add(room.id)
          schedulePendingRoomLedgerRetry(room.id)
          break
        }
        const currentInbox = rt.roomInbox.get(room.id)
        if (Array.isArray(currentInbox) && currentInbox.length > 0) {
          const kept = currentInbox.filter(p => !(p?.botId === undefined && (p.rpcId === rpcId || (inboxId !== '' && p.messageId === inboxId))))
          if (kept.length !== currentInbox.length) {
            if (kept.length > 0) rt.roomInbox.set(room.id, kept)
            else rt.roomInbox.delete(room.id)
          }
        }
        const currentLater = laterPosts.get(room.id)
        if (Array.isArray(currentLater) && currentLater.length > 0) {
          let changed = false
          const boundLater = currentLater.map((p) => {
            if (p?.botId === undefined && (p.rpcId === rpcId || (inboxId !== '' && p.messageId === inboxId))) {
              changed = true
              return {
                ...p,
                logged: rec.seq,
                ledgerDispatchSeq: rec.seq,
                ...(references !== undefined && p.references === undefined ? { references } : {}),
              }
            }
            return p
          })
          if (changed) laterPosts.set(room.id, boundLater)
        }
        clearFailedRoomLedgerHandover(room.id, identity)
        if (isRoomIdentityCancelled(room, identity)) {
          markRoomLedgerDispatched(room, rec.seq, { all: true, cancelled: true, rpcId, ...(inboxId !== '' ? { messageId: inboxId } : {}) })
          try { await rt.ledger.written?.(book) } catch {}
          continue
        }
        await supersedeRoomLedgerLine(room, rec, 'session-claimed', options)
        created += 1
      } finally {
        ledgerNeedsRefresh = true
        const set = reconstructingRoomLedger.get(room.id)
        if (set !== undefined) {
          for (const k of keys) set.delete(k)
          if (set.size === 0) reconstructingRoomLedger.delete(room.id)
        }
      }
    }
    if (disposed || rt.deletingRooms?.has(room.id) || rt.roomOf(room.id) !== room || rt.readOnly?.() !== undefined) {
      pendingColdRoomReconstructions.delete(room.id)
      clearPendingRoomLedgerRetry(room.id)
      return created
    }
    if (hadFailure) {
      pendingColdRoomReconstructions.add(room.id)
      schedulePendingRoomLedgerRetry(room.id)
    } else if (!hadConcurrentInFlight && fullScan && !hasDeferredAsyncRelay) {
      pendingColdRoomReconstructions.delete(room.id)
    }
    return created
  }
  const findRoomLedgerRpc = (roomId, rpcId) => {
    const handover = findRoomLedgerHandover(roomId, { rpcId })
    if (handover.persisted === true) return handover
    const trimmedRpcId = typeof rpcId === 'string' ? rpcId.trim() : ''
    if (typeof roomId === 'string' && roomId !== '' && trimmedRpcId !== '') {
      const book = bookOf(roomId)
      if (typeof rt.ledger?.hasBook !== 'function' || rt.ledger.hasBook(book)) {
        const records = rt.ledger?.records?.(book) ?? []
        const persisted = persistedCheck(book)
        for (let i = records.length - 1; i >= 0; i -= 1) {
          const rec = records[i]
          if (rec?.event !== 'dispatched' || rec.all !== true || rec.cancelled !== true) continue
          if (typeof rec.rpcId !== 'string' || rec.rpcId.trim() !== trimmedRpcId) continue
          if (persisted(rec)) return { found: true, persisted: true, cancelled: true, record: rec }
        }
      }
    }
    return handover
  }
  const roomLedgerGen = roomId => (
    typeof roomId === 'string' && roomId !== ''
      ? (rt.ledger?.persistedGen?.(bookOf(roomId)) ?? 0) + (sessionClaimedGen.get(roomId) ?? 0)
      : 0
  )
  const pruneCommittedRoomInbox = (roomOrId, agent) => {
    const room = typeof roomOrId === 'string' ? rt.roomOf(roomOrId) : roomOrId
    if (room === undefined || agent?.inbox === undefined || typeof agent.inbox.remove !== 'function') return 0
    let removed = 0
    for (const list of ['nextStep', 'nextTurn']) {
      const snapshot = [...(agent.inbox[list] ?? [])]
      for (const message of snapshot) {
        if (message?.source?.kind !== 'user') continue
        const inboxId = typeof message.id === 'string' && message.id !== '' ? message.id : undefined
        const rpcId = typeof message.source?.rpcId === 'string' && message.source.rpcId.trim() !== ''
          ? message.source.rpcId.trim()
          : undefined
        if (inboxId === undefined && rpcId === undefined) continue
        if (findRoomLedgerHandover(room.id, { inboxId, rpcId }).persisted !== true && !isRoomIdentityCancelPersisted(room, { inboxId, rpcId })) continue
        if (agent.inbox.remove(message.id) === true) removed += 1
      }
    }
    if (removed > 0 && agent.session !== undefined && typeof ctx.sessions?.flush === 'function') {
      void ctx.sessions.flush(agent.session).catch(() => {})
    }
    return removed
  }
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
    const book = bookOf(roomId)
    const records = rt.ledger.records(book)
    const superseded = supersededSeqsOf(records)
    const { legacySkippedAll } = dispatchedStateOf(records)
    const legacyUserEvents = collectLegacyUserEventSeqs(book, records)
    const representedRpcIds = new Set()
    const representedMessageIds = new Set()
    const active = []
    for (const record of records) {
      if (record === null || typeof record !== 'object' || record.event !== undefined) continue
      if (isSeqSuperseded(roomId, record.seq, superseded)) continue
      if (isLegacyColdDuplicateRecord(record, legacySkippedAll, legacyUserEvents)) continue
      active.push(record)
      if (typeof record.rpcId === 'string' && record.rpcId.trim() !== '') representedRpcIds.add(record.rpcId.trim())
      if (typeof record.messageId === 'string' && record.messageId.trim() !== '') representedMessageIds.add(record.messageId.trim())
    }
    // If a native room turn ended before `group_relay` -> `say`, no `session: true` copy was
    // written to the ledger, leaving the superseded user handover row as the sole ledger text.
    // Retain one copy per unique message identity so `group-search` stays consistent with `room-chat`.
    for (const record of records) {
      if (
        record === null
        || typeof record !== 'object'
        || record.event !== undefined
        || record.kind !== undefined
        || record.botId !== undefined
        || record.session === true
        || !isSeqSuperseded(roomId, record.seq, superseded)
        || isLegacyColdDuplicateRecord(record, legacySkippedAll, legacyUserEvents)
      ) continue
      const rpc = typeof record.rpcId === 'string' ? record.rpcId.trim() : ''
      const msgId = typeof record.messageId === 'string' ? record.messageId.trim() : ''
      if ((rpc !== '' && representedRpcIds.has(rpc)) || (msgId !== '' && representedMessageIds.has(msgId))) continue
      active.push(record)
      if (rpc !== '') representedRpcIds.add(rpc)
      if (msgId !== '') representedMessageIds.add(msgId)
    }
    active.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))
    return searchGroupBook(
      active.map(line => projectRoomLine(room, line)),
      query,
      page,
    )
  }

  Object.assign(rt, {
    keepGroupLine, dropGroupLines, groupRows, groupRowsView: rowsView, groupRelayReplies, groupSearch, projectRoomLine,
    findRoomLedgerRpc, roomLedgerGen, pruneCommittedRoomInbox,
    isRoomIdentityCancelled: (roomOrSid, identity) => {
      const resolvedId = typeof roomOrSid === 'string'
        ? (rt.roomOf(roomOrSid)?.id ?? rt.pastOwners?.get?.(roomOrSid)?.roomId ?? roomOrSid)
        : roomOrSid?.id
      return isRoomIdentityCancelled(resolvedId, identity)
    },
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
    filterGroupLines: (roomId, lines) => {
      if (!Array.isArray(lines) || lines.length === 0) return []
      const book = bookOf(roomId)
      const records = typeof rt.ledger?.hasBook === 'function' && !rt.ledger.hasBook(book)
        ? []
        : (rt.ledger?.records?.(book) ?? [])
      const { legacySkippedAll } = dispatchedStateOf(records)
      const legacyUserEvents = collectLegacyUserEventSeqs(book, records)
      return lines.filter(record => memberLine(record) && !isLegacyColdDuplicateRecord(record, legacySkippedAll, legacyUserEvents))
    },
    groupLinesAfter: async (roomId, since) => {
      const book = bookOf(roomId)
      const records = rt.ledger.records(book)
      const { legacySkippedAll } = dispatchedStateOf(records)
      const legacyUserEvents = collectLegacyUserEventSeqs(book, records)
      return rt.ledger.after(book, since)
        .filter(record => memberLine(record) && !isLegacyColdDuplicateRecord(record, legacySkippedAll, legacyUserEvents))
        .map(line => projectRoomLine(rt.roomOf(roomId), line))
    },
    groupLine: async (roomId, seq) => {
      const book = bookOf(roomId)
      const record = rt.ledger.record(book, seq)
      if (!memberLine(record)) return undefined
      if (record.session !== true && record.botId === undefined && record.kind === undefined && (Number.isFinite(record.originTime) || record.dispatch === 'pending')) {
        const records = rt.ledger.records(book)
        const { legacySkippedAll } = dispatchedStateOf(records)
        const legacyUserEvents = collectLegacyUserEventSeqs(book, records)
        if (isLegacyColdDuplicateRecord(record, legacySkippedAll, legacyUserEvents)) return undefined
      }
      return projectRoomLine(rt.roomOf(roomId), record)
    },
    searchGroupLog: async (roomId, query) => {
      const book = bookOf(roomId)
      const records = rt.ledger.records(book)
      const { legacySkippedAll } = dispatchedStateOf(records)
      const legacyUserEvents = collectLegacyUserEventSeqs(book, records)
      return (await rt.ledger.search(book, query, {
        filter: record => memberLine(record) && !isLegacyColdDuplicateRecord(record, legacySkippedAll, legacyUserEvents),
      })).map(line => projectRoomLine(rt.roomOf(roomId), line))
    },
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
  const noteGroupFailure = (roomId, botId, failure) => {
    const room = rt.roomOf(roomId)
    if (room === undefined || rt.deletingRooms?.has(roomId) || rt.readOnly?.() !== undefined) return false
    if (botId !== undefined) {
      const member = rt.botOf(botId)
      if (member === undefined || !room.members.includes(botId)) return false
      noteFailure(room, member, failure)
      void rt.save().catch(() => {})
      return true
    }
    const text = String(failure?.message ?? failure?.detail ?? failure?.code ?? 'Group conversation part rollover failed').slice(0, 300)
    say(room, { who: 'DS Bot', kind: 'notice', reason: 'unsaved', text })
    void rt.save().catch(() => {})
    return true
  }
  rt.noteGroupFailure = noteGroupFailure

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

  const creatingGroupSessions = new Map()

  async function groupSessionFor(room, member) {
    const isGone = () => disposed
      || rt.roomOf(room.id) !== room
      || rt.deletingRooms?.has(room.id)
      || !room.members.includes(member.id)
      || rt.botOf(member.id) !== member
    const key = `${room.id}:${member.id}`
    const inflight = creatingGroupSessions.get(key)
    if (inflight !== undefined) {
      if (isGone()) return undefined
      const resolved = await inflight
      if (resolved === undefined || isGone()) return undefined
      return resolved
    }
    if (isGone()) return undefined

    let createdNewSession = false
    const run = withActiveGroupMember(room.id, member.id, async () => {
      await rt.waitForGroupNewPart?.(room.id, member.id)
      if (isGone()) return undefined
      room.sessions ??= {}
      const known = room.sessions[member.id]
      if (known !== undefined) {
        await rt.ensureCapabilities(known)
        return isGone() ? undefined : { id: known, brief: undefined }
      }
      if (rt.readOnly?.() !== undefined) return undefined
      const hasLeaseFence = rt.hasLoaded?.() === true && typeof rt.teamWriteLease === 'function'
      const writeLease = hasLeaseFence ? rt.teamWriteLease() : undefined
      if (hasLeaseFence && writeLease === undefined) return undefined
      const dir = rt.workDirOf({ botId: member.id, roomId: room.id })
      const id = await rt.createSession(`${member.name} · ${room.name}`, { dir, bot: member })
      const archiveUnused = async () => {
        await ctx.workspaceRegistry.archiveSession(id, { stopActivity: true })
          .catch(error => rt.warn('ds-bot: unused group Session of %s in %s not archived: %s', member.name, room.name, error))
      }
      const leaseLost = () => {
        if (rt.readOnly?.() !== undefined) return true
        if (writeLease !== undefined && typeof rt.assertTeamWriteLease === 'function') {
          try { rt.assertTeamWriteLease(writeLease) } catch { return true }
        }
        return false
      }
      if (isGone() || leaseLost()) {
        await archiveUnused()
        return undefined
      }
      if (room.sessions?.[member.id] !== undefined) {
        await archiveUnused()
        const existing = room.sessions[member.id]
        await rt.ensureCapabilities(existing)
        return isGone() ? undefined : { id: existing, brief: undefined }
      }
      const hadAnchoredSeen = Number.isInteger(room.seen?.[member.id]) || Number.isInteger(room.cleanFloor?.[member.id])
      try {
        const ref = await rt.desiredModel(member)
        if (ref !== undefined) {
          const modelScope = await rt.sessionModelScope?.(id, { cwd: dir }, ref) ?? { cwd: dir }
          const effort = await rt.desiredEffort(member, ref, modelScope)
          await rt.selectSessionModel(id, { ...splitRef(ref), ...(effort === undefined ? {} : { reasoningEffort: effort }) }, { modelScope })
            .catch(error => rt.warn('ds-bot: model for %s in %s not applied: %s', member.name, room.name, error))
        }
        await rt.applyPermission(member, id, room)
          .catch(error => rt.warn('ds-bot: permission for %s in %s not applied: %s', member.name, room.name, error))
      } catch (configError) {
        await archiveUnused()
        throw configError
      }
      if (isGone() || leaseLost()) {
        await archiveUnused()
        return undefined
      }
      if (room.sessions?.[member.id] !== undefined) {
        await archiveUnused()
        const existing = room.sessions[member.id]
        await rt.ensureCapabilities(existing)
        return isGone() ? undefined : { id: existing, brief: undefined }
      }
      room.sessions ??= {}
      room.sessions[member.id] = id
      rt.groupOwners.set(id, { botId: member.id, roomId: room.id })
      const hadBlocked = Object.hasOwn(member, 'blocked')
      const prevBlocked = member.blocked
      let updatedBlocked
      if (member.blocked?.roomId === room.id
        && member.blocked.code === 'PART_SWITCH_FAILED'
        && member.blocked.sessionId === undefined) {
        updatedBlocked = { ...member.blocked, sessionId: id }
        member.blocked = updatedBlocked
      }
      try {
        await rt.save({ required: true, ...(writeLease !== undefined ? { lease: writeLease } : {}) })
      } catch (saveError) {
        if (room.sessions?.[member.id] === id) delete room.sessions[member.id]
        if (rt.groupOwners.get(id)?.roomId === room.id && rt.groupOwners.get(id)?.botId === member.id) {
          rt.groupOwners.delete(id)
        }
        if (updatedBlocked !== undefined && member.blocked === updatedBlocked) {
          if (hadBlocked) member.blocked = prevBlocked
          else delete member.blocked
        }
        await archiveUnused()
        if (disposed || rt.readOnly?.() !== undefined || saveError?.code === 'ELOCKLOST' || saveError?.code === 'bot/read-only') {
          return undefined
        }
        throw saveError
      }
      createdNewSession = true
      await rt.resolveAgent(id)
        .catch(error => rt.warn('ds-bot: scoped tools for %s in %s not applied: %s', member.name, room.name, error))
      await rt.ensureCapabilities(id)
      if (isGone()) return undefined
      return { id, brief: hadAnchoredSeen ? undefined : await rt.ownChatBrief(member) }
    })

    const tracked = run.finally(() => {
      if (creatingGroupSessions.get(key) === tracked) creatingGroupSessions.delete(key)
    })
    creatingGroupSessions.set(key, tracked)
    const result = await tracked
    if (createdNewSession && result !== undefined && !isGone() && rt.readOnly?.() === undefined
      && rt.hasPendingPartSwitch?.(member.id, room.id) === true) {
      void rt.heldBack?.().catch(error => rt.warn('ds-bot: handing on input kept in earlier parts failed: %s', error))
    }
    return result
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

  const namedExternalPost = post => post.externalPost === true && isCallRoute(post.route) && (post.mentions?.ids?.length ?? 0) > 0
  const visibleInvitePost = (room, postSeq, posterId, botId, persisted = undefined) => {
    if (!Number.isInteger(postSeq) || isPrivateBot(rt.botOf(posterId))) return false
    const book = bookOf(room.id)
    const record = rt.ledger.record(book, postSeq)
    return record?.botId === posterId && record.kind === undefined && record.openingPost === true
      && isCallRoute(record.route) && record.route.to?.includes(botId) && (persisted ?? persistedCheck(book))(record)
  }
  const projectExternalInvites = (handle, room, active, limit) => {
    const book = bookOf(room.id)
    const persisted = persistedCheck(book)
    return (handle.listExternalGroupInvites?.(room.id, { active, limit }) ?? [])
      .filter(invite => !isPrivateBot(rt.botOf(invite.botId)) && visibleInvitePost(room, invite.postSeq, invite.posterId, invite.botId, persisted))
      .map(invite => {
        const record = invite.resultSeq === null ? undefined : rt.ledger.record(book, invite.resultSeq)
        const verified = invite.status === 'done' && invite.resultSeq > invite.postSeq && record !== undefined
          && persisted(record)
        return projectRoomDelegation(room, verified ? invite : { ...invite, resultRef: undefined })
      })
  }

  const warnInvite = (error) => rt.warn('ds-bot: external group delegation projection failed: %s', error?.message ?? error)
  rt.onRoomDelete?.(roomId => {
    cleanLiveRoomScans.delete(roomId)
    try {
      existingWritableDb()?.deleteExternalGroupInvites?.(roomId)
    } catch (error) {
      warnInvite(error)
    }
  })

  const finishExternalInvites = (roomId, slot, status, resultSeq) => {
    if (!slot?.externalInvites?.size) return
    const invites = slot.externalInvites
    delete slot.externalInvites
    externalInviteExchanges.delete(slot.exchangeId)
    try {
      const handle = existingWritableDb()
      for (const postSeq of invites) {
        handle?.settleExternalGroupInvite?.(roomId, postSeq, slot.id, status, status === 'done' ? resultSeq : undefined)
      }
    } catch (error) {
      warnInvite(error)
    }
  }

  const externalInviteExchanges = new Map()
  const externalInviteByExchange = exchangeId => externalInviteExchanges.get(exchangeId)
  const inviteAwaitsTurn = slot => ['working', 'waiting-approval', 'waiting-answer'].includes(slot.status)
  const finishExternalInviteExchange = (exchangeId, status, resultSeq) => {
    const tracked = externalInviteByExchange(exchangeId)
    if (tracked === undefined) return
    finishExternalInvites(tracked.roomId, tracked.slot, status, resultSeq)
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
        .concat(projectExternalInvites(handle, room, true, DELEGATION_ACTIVE_LIMIT))
        .sort((a, b) => (a.startedAt - b.startedAt) || a.id.localeCompare(b.id))
        .slice(0, DELEGATION_ACTIVE_LIMIT)
      const settled = handle.listWorks({
        kind: 'room_work',
        roomId: room.id,
        statuses: ['done', 'failed', 'stopped'],
        limit: DELEGATION_RECENT_QUERY_LIMIT,
      })
        .filter(isVisibleRoomDelegation)
        .map(work => projectRoomDelegation(room, work))
        .concat(projectExternalInvites(handle, room, false, DELEGATION_RECENT_QUERY_LIMIT))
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
  /** @type {Map<string, { finalize: Function, onDrop?: Function }>} exchangeId -> pending durable delivery finalizer (registered before deliver, popped once on confirm/reply or dropped on abort/failure) */
  const pendingLateTurnDeliveries = new Map()
  /** @type {Set<string>} bounded set of room exchanges already terminated before deferral */
  const endedLateRoomExchanges = new Set()
  const deferDeliveryFinalizationForLateTurn = (exchangeId, finalize, onDrop) => {
    if (typeof exchangeId !== 'string' || exchangeId === '' || typeof finalize !== 'function') return
    pendingLateTurnDeliveries.set(exchangeId, {
      finalize,
      ...(typeof onDrop === 'function' ? { onDrop } : {}),
    })
    if (pendingLateTurnDeliveries.size > 500) {
      pendingLateTurnDeliveries.delete(pendingLateTurnDeliveries.keys().next().value)
    }
  }
  const finalizeLateTurnDelivery = (exchangeId) => {
    if (typeof exchangeId !== 'string' || exchangeId === '') return
    const entry = pendingLateTurnDeliveries.get(exchangeId)
    if (entry === undefined) return
    pendingLateTurnDeliveries.delete(exchangeId)
    entry.finalize()
  }
  const dropLateTurnDelivery = (exchangeId) => {
    if (typeof exchangeId !== 'string' || exchangeId === '') return
    const entry = pendingLateTurnDeliveries.get(exchangeId)
    if (entry === undefined) return
    pendingLateTurnDeliveries.delete(exchangeId)
    entry.onDrop?.()
  }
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
  const finishLateRoomExchange = (exchangeId, { publishing = false } = {}) => {
    if (typeof exchangeId !== 'string' || exchangeId === '') return
    if (!publishing) {
      finishExternalInviteExchange(exchangeId, 'stopped')
      dropLateTurnDelivery(exchangeId)
    }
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
  const stoppedDequeuedPosts = new WeakSet()
  /** @type {Map<string, number>} */
  const roomStopGen = new Map()
  const roomRoundSeq = new Map()
  const sessionTurnSeq = new Map()
  const bumpRoomStopGen = (roomId) => {
    if (typeof roomId === 'string' && roomId !== '') {
      roomStopGen.set(roomId, (roomStopGen.get(roomId) ?? 0) + 1)
    }
  }
  rt.roomStopGenOf = roomId => roomStopGen.get(roomId) ?? 0
  const isPostStoppedByRoomGen = (room, post) => {
    if (post === null || typeof post !== 'object') return false
    if (stoppedDequeuedPosts.has(post) || isStoppedRelay(post)) return true
    if (post.botId === undefined && post.kickoff !== true) {
      const rpcId = typeof post.rpcId === 'string' && post.rpcId.trim() !== '' ? post.rpcId.trim() : undefined
      const inboxId = typeof post.messageId === 'string' && post.messageId.trim() !== '' ? post.messageId.trim() : undefined
      return isRoomIdentityCancelled(room, { inboxId, rpcId })
    }
    const currentGen = roomStopGen.get(room.id) ?? 0
    return isBotPendingPost(post) && Number.isInteger(post.stopGen) && post.stopGen < currentGen
  }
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
  rt.hasPendingRoomChildWork = hasPendingChildWork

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

  const activeInRoom = (room, botId, ignoreTaskId, { ignoreSessionSwitch } = {}) => {
    if (room === undefined || !room.members.includes(botId)) return false
    const sessionId = room.sessions?.[botId]
    if (sessionId !== undefined) {
      const liveEntry = rt.live.get(sessionId)
      if (liveEntry?.turn !== undefined || liveEntry?.pending !== undefined) return true
      if (rt.hasSubagents?.(sessionId) === true) return true
    }
    if (rt.hasRoomTasks?.(room.id, botId, ignoreTaskId) === true) return true
    if (sessionId !== undefined && (rt.unreadOf?.(sessionId) ?? []).some((args) => {
      if (missedExchanges.has(args.exchangeId)) return false
      const samePartStalled = rt.isSamePartStalledSwitch?.(sessionId) === true
      // Direct `rt.deliver()` entries in `pendingDirectBySession` lack `workId`; once a
      // same-part switch stalls before `user/message` clears the entry, ignore it so
      // `activeInRoom` does not stay wedged forever.
      if (args.workId === undefined && samePartStalled) return false
      // Non-group coordDb work queued behind a same-part stalled switch (or an in-flight
      // manual /new-part rotation off that part) is held in SQLite until the new part opens;
      // it must not make the member appear busy and deadlock /new-part recovery.
      if (args.workId !== undefined && (samePartStalled || ignoreSessionSwitch === sessionId)) {
        const work = existingDb()?.getWork?.(args.workId)
        if (work !== undefined && work.status === 'queued' && !(work.kind === 'room_work' && work.originKind === 'group')) {
          return false
        }
      }
      return true
    })) return true
    if ([...rt.roomProgress.values()].some(round => round.roomId === room.id
      && round.slots.some(slot => slot.id === botId && (slot.status === 'waiting' || slot.status === 'speaking')))) return true
    return false
  }

  // A user retry starts a fresh turn in the member's group Session. The failed
  // work and its waiter have already settled, so do not reuse their exchange.
  const retryingRoomSessions = new Set()

  const warnedWedgedRoomWorks = new Set()
  const isLiveSessionWorkSignal = (sid, { ignoreSessionSwitch } = {}) => {
    if (typeof sid !== 'string' || sid === '') return false
    const liveEntry = rt.live.get(sid)
    if (liveEntry?.turn !== undefined || liveEntry?.pending !== undefined) return true
    if ((rt.runningJobs?.(sid)?.length ?? 0) > 0) return true
    if (rt.waitsForApproval?.(sid) === true || rt.hasPendingApproval?.(sid) === true) return true
    if (rt.hasSubagents?.(sid) === true) return true
    if (rt.state?.questions?.[sid] !== undefined || rt.state?.views?.[sid] !== undefined) return true
    if ((ignoreSessionSwitch !== sid && rt.isSwitchingPart?.(sid) === true) || rt.isHandingOff?.(sid) === true) return true
    const workAgent = ctx.get?.('agents')?.get?.(sid)
    if (workAgent !== undefined) {
      if (workAgent.status === 'running') return true
      const ignoreParkedInbox = ignoreSessionSwitch === sid || rt.isSamePartStalledSwitch?.(sid) === true
      if (!ignoreParkedInbox
        && ((workAgent.inbox?.nextStep?.length ?? 0) > 0
          || (workAgent.inbox?.nextTurn?.length ?? 0) > 0)) {
        return true
      }
    }
    return false
  }

  const hasInFlightRoomMemberFence = (room, botId, options = {}) => {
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
    if (activeInRoom(room, botId, undefined, options)) return true
    for (const waiter of rt.roomWaiters.values()) {
      if (waiter.roomId === room.id && waiter.botId === botId) return true
    }
    return false
  }

  const isLiveRoomDelegationWork = (handle, room, botId, memberSid, work, options = {}) => {
    if (!isDelegationWork(work) || isHeldRoomStatus(work.status)) return false
    if (adoptedRoomMonitors.has(work.workId)) return true
    if (rt.hasActiveWorkClaim?.(work.workId, work.claimToken) === true) return true
    if (rt.isAdoptingLiveWork?.() === true) return true
    if (typeof handle.listWaits === 'function' && handle.listWaits({ workId: work.workId, status: 'open', limit: 1 }).length > 0) {
      return true
    }
    if (hasPendingChildWork(work.workId)) return true
    if (typeof handle.listInbox === 'function' && handle.listInbox(work.workId, { unreadOnly: true, includeNotes: false, limit: 1 }).length > 0) {
      return true
    }
    if (unreadChildResultsOf(work.workId).length > 0) return true
    const { asking, answer } = pendingRoomClarification(handle, work.workId)
    if (asking || answer !== undefined) return true
    const workSids = new Set([work.sessionId, memberSid].filter(sid => typeof sid === 'string' && sid !== ''))
    for (const sid of workSids) {
      if (isLiveSessionWorkSignal(sid, options)) return true
    }
    if (!warnedWedgedRoomWorks.has(work.workId)) {
      warnedWedgedRoomWorks.add(work.workId)
      if (warnedWedgedRoomWorks.size > 200) warnedWedgedRoomWorks.delete(warnedWedgedRoomWorks.values().next().value)
      rt.warn('ds-bot: ignoring wedged %s room_work %s for %s in %s with no live turn, waiter, or open waits', work.status, work.workId, botId, room.id)
    }
    return false
  }

  const isRoomMemberActive = (roomId, botId, options = {}) => {
    const room = rt.roomOf(roomId)
    if (room === undefined || !room.members.includes(botId)) return false
    if (hasInFlightRoomMemberFence(room, botId, options)) return true
    const memberSid = room.sessions?.[botId]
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
        if (works.some(work => isLiveRoomDelegationWork(handle, room, botId, memberSid, work, options))) {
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

  async function reconcileWedgedRoomWorks(roomId, botId, options = {}) {
    const canReconcile = () => {
      const currentRoom = rt.roomOf(roomId)
      if (currentRoom === undefined || rt.deletingRooms?.has(roomId) || rt.readOnly?.() !== undefined) return undefined
      if (!currentRoom.members.includes(botId)) return undefined
      if (hasInFlightRoomMemberFence(currentRoom, botId, options)) return undefined
      return currentRoom
    }
    const room = canReconcile()
    if (room === undefined) return 0
    const handle = existingWritableDb()
    if (handle === null) return 0
    const member = rt.botOf(botId)
    let works
    try {
      works = handle.listWorks({ botId, kind: 'room_work', roomId: room.id, activeOnly: true, limit: null })
    } catch {
      return 0
    }
    let reconciled = 0
    for (const snapshot of works) {
      const liveRoom = canReconcile()
      if (liveRoom === undefined) break
      const memberSid = liveRoom.sessions?.[botId]
      const work = handle.getWork(snapshot.workId)
      if (!work || TERMINAL_STATUSES.has(work.status) || !isDelegationWork(work) || isHeldRoomStatus(work.status)) continue
      if (isLiveRoomDelegationWork(handle, liveRoom, botId, memberSid, work, options)) continue
      if (isCallWork(work)) {
        if (typeof work.activeDeliveryKey === 'string' && work.activeDeliveryKey !== '') {
          handle.pauseWork(work.workId, {
            status: 'needs_verification',
            reason: 'wedged_room_work_recovered',
            detail: { sessionId: work.sessionId ?? memberSid ?? null },
          })
          reconciled += 1
        } else {
          await settleRoomCallWork(liveRoom, work.workId, 'stopped', { member })
          reconciled += 1
          if (canReconcile() === undefined) break
        }
      } else {
        handle.stopWork(work.workId, { reason: 'Cleared wedged room work during recovery' })
        reconciled += 1
      }
    }
    return reconciled
  }
  rt.reconcileWedgedRoomWorks = reconcileWedgedRoomWorks

  async function retryRoomMember(room, member, sessionId) {
    if (rt.readOnly?.() !== undefined) return
    const canRetry = () => rt.readOnly?.() === undefined
      && rt.roomOf(room.id) === room && !rt.deletingRooms?.has(room.id)
      && room.members.includes(member.id) && room.sessions?.[member.id] === sessionId
      && !activeInRoom(room, member.id) && rt.isSwitchingPart?.(sessionId) !== true
      && rt.isGroupNewPartActive?.(room.id, member.id) !== true
    if (retryingRoomSessions.has(sessionId) || !canRetry()) return
    retryingRoomSessions.add(sessionId)
    try {
      const blockedCode = member.blocked?.roomId === room.id && member.blocked?.sessionId === sessionId
        ? member.blocked.code
        : member.failures?.[sessionId]?.code
      rt.clearRunawayGuard?.(sessionId)
      rt.clearAutoSwitchChain?.(sessionId)
      rt.clearPartSwitchBackoff?.(sessionId)
      rt.clearToolHistoryRecovery?.(sessionId)
      const isPaused = PAUSED_CODES.has(blockedCode)
      await rt.deliver({
        toId: member.id, sessionId, roomId: room.id, role: 'room', userOriginated: true,
        note: isPaused ? 'the user clicked Continue after an automatic pause' : 'the user retried your failed turn',
        text: isPaused
          ? 'Your last turn in this group was automatically paused, and the user clicked Continue. Carry on from the group conversation.'
          : 'Continue from the group conversation.',
        shouldEnqueue: canRetry,
      })
    } finally {
      retryingRoomSessions.delete(sessionId)
    }
  }
  rt.retryRoomMember = retryRoomMember
  rt.ensureGroupMemberSession = groupSessionFor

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
    if (parked === undefined) return false
    const lane = target === 'next-step' ? agent.inbox?.nextStep : agent.inbox?.nextTurn
    if (Array.isArray(lane) && !lane.some(item => item === parked || (parked.id !== undefined && item?.id === parked.id))) {
      return false
    }
    const msg = createUserMessage({ content: parked.content, source: parked.source })
    const caps = rt.dshCapabilities?.(agent)
    if (caps?.idempotency && typeof agent.send === 'function') {
      agent.send(msg, target, true, { idempotencyKey: key })
    } else {
      if (typeof agent.inbox?.remove !== 'function') return false
      const removed = typeof rt.removeInboxMessageForMove === 'function'
        ? rt.removeInboxMessageForMove(agent, parked)
        : agent.inbox.remove(parked.id)
      if (!removed) return false
      if (target === 'next-step' && typeof agent.steer === 'function') agent.steer(msg)
      else agent.followup(msg)
    }
    if (typeof ctx.sessions?.flush === 'function') {
      const flushSid = agent.id ?? agent.session?.id ?? 'unknown'
      const flushed = await boundedDispatchStage(
        () => ctx.sessions.flush(agent.session),
        'session flush',
        flushSid,
        positiveTimeoutMs(rt.dispatchFlushTimeoutMs, DISPATCH_FLUSH_TIMEOUT_MS),
      )
      if (flushed === false) throw new Error(`session flush returned false for ${flushSid}`)
    }
    return true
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
      asking: typeof handle?.listWaits === 'function'
        && handle.listWaits({ workId, kind: 'ask', status: 'open', limit: 1 }).length > 0,
      answer: typeof handle?.listInbox === 'function'
        ? handle.listInbox(workId, { unreadOnly: true, includeNotes: false, limit: Infinity }).find(message => message.kind === 'answer')
        : undefined,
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
    const liveAgents = ctx.get?.('agents')
    for (const room of Object.values(rt.state?.rooms ?? {})) {
      const roomSid = rt.sessionOfRoom(room)
      const liveRoomAgent = typeof roomSid === 'string' && roomSid !== '' ? liveAgents?.get?.(roomSid) : undefined
      if (liveRoomAgent !== undefined) {
        const events = typeof liveRoomAgent.session?.snapshotEvents === 'function' ? liveRoomAgent.session.snapshotEvents() : undefined
        if (Array.isArray(events)) await reconcileRoomLedgerWithSessionEvents(room, events, { session: liveRoomAgent.session })
        pruneCommittedRoomInbox(room, liveRoomAgent)
      }
      await recoverPendingRoomLedgerDispatches(room, liveRoomAgent)
    }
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
        // #3975-R4: a missing MEMBER means the bot is off the roster — its zombie report rows
        // must never be re-anchored onto a dead entry's foreground. A missing room alone keeps
        // live members receivable, so no deletion marker is passed in that case.
        handle.stopWork(work.workId, { reason: 'Group or member no longer exists', ...(member === undefined && typeof work.botId === 'string' && work.botId !== '' ? { deletingBotId: work.botId } : {}) })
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
    // Guarantee every ledger-dispatched user message this turn is about to seal as
    // `proof: 'native'` is actually present in the member's prompt context, even if a newer
    // message already advanced `room.seen[member.id]` past its ledger seq.
    if (slot.ledgerDispatchSeqs instanceof Set && slot.ledgerDispatchSeqs.size > 0) {
      const book = bookOf(room.id)
      const present = [...earlier, ...current]
      const hasLineFor = (rec) => present.some(line => (
        line.seq === rec.seq
        || (typeof rec.rpcId === 'string' && rec.rpcId !== '' && line.rpcId === rec.rpcId)
        || (typeof rec.messageId === 'string' && rec.messageId !== '' && line.messageId === rec.messageId)
        || (Number.isInteger(rec.eventSeq) && line.eventSeq === rec.eventSeq && line.eventSession === rec.eventSession)
      ))
      const missing = []
      for (const seq of [...slot.ledgerDispatchSeqs].filter(Number.isInteger).sort((a, b) => a - b)) {
        const rec = (room.log ?? []).find(line => line.seq === seq)
          ?? rt.ledger?.record?.(book, seq)
        if (rec === undefined || rec.event !== undefined || hasLineFor(rec)) continue
        const line = cutLine(rec)
        missing.push(line)
        present.push(line)
      }
      if (missing.length > 0) {
        current.push(...missing)
        current.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))
      }
    }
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

    const goalForced = round.goalNudge === true || round.goalResume === true
    const fullGoal = rt.goalBlock?.(room, member, { nudge: round.goalNudge === true, resume: round.goalResume === true }) ?? ''
    const baseGoal = goalForced ? (rt.goalBlock?.(room, member) ?? '') : fullGoal
    const goalHash = baseGoal === '' ? '' : createHash('sha256').update(baseGoal).digest('hex').slice(0, 16)
    let goal = fullGoal
    if (fullGoal !== '' && hasSnapshot && !goalForced && room.goal?.status !== 'drafting' && prevMeta?.goalHash === goalHash) {
      const g = room.goal
      const stageInfo = g?.stages?.length ? `stage ${Math.min((g.current ?? 0) + 1, g.stages.length)}/${g.stages.length}` : ''
      const label = g?.title ? `Goal "${g.title}"` : 'The group goal'
      goal = `<group_goal status="${g?.status ?? 'active'}" unchanged="true">${label}${stageInfo ? ` (${stageInfo})` : ''} is unchanged from earlier in this conversation.</group_goal>`
    }
    if (sessionId !== undefined && goalHash !== (prevMeta?.goalHash ?? '')) {
      nextMeta = { ...(nextMeta ?? prevMeta ?? { hash: metaHash, epoch, full: true, hasCallRules: hasCallRules || overrideInstructions === undefined, ...metaPayload }), goalHash }
    } else if (nextMeta !== undefined) {
      nextMeta = { ...nextMeta, goalHash }
    }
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
        ? `Earlier in the group, before this round (context only):\n${omittedNotice ? `${omittedNotice}\n` : ''}${memberTranscript(room, earlier)}`
        : omittedNotice,
      owed.length ? `Results of the work you asked for that the lines here leave out (oldest first):\n${owed.map(result => (result.line
        ? transcript([result.line], memberText(room), line => projectRoomLine(room, line))
        : `[${result.name}'s result, message #${result.seq}, is not available here; read_group_chat with seq ${result.seq} reads it]`)).join('\n')}` : '',
      quiet.length ? `Finished without a closing message: ${quiet.join(' and ')}. What they said while they worked is their result; read_group_chat reads it.` : '',
      current.length
        ? `This round so far${spokeThisRound ? ', since your last message' : ', starting with the new message'} (oldest first):\n${memberTranscript(room, current)}`
        : 'Nothing new in this round since your last message.',
      round.shown?.includes(member.id) ? '' : referenceNote(round.references),
      working.length > 0 ? `Still at work on what they were asked; each posts here when done: ${working.map(item => `${item.bot.name} (${minutesSince(item.since)} min${item.unread > 0 ? `, with ${item.unread} group message(s) it has not read yet` : ''})`).join(', ')}.` : '',
      ...placeLines(round, slot),
      footer,
    ].filter(Boolean).join('\n\n')
    const shown = [...earlier, ...owed.flatMap(result => result.line ?? []), ...current]
    // If this turn's prompt is already delivering the text of an uncompleted pending ledger
    // dispatch addressed to `member` (e.g. a concurrent message B's turn picked up an earlier
    // recovered message A via `unseenWindow`), bind that seq to `slot.ledgerDispatchSeqs` so
    // THIS delivery seals `proof: 'native'` and any queued recovery slot for A does not re-send it.
    if (slot.workId === undefined && !slot.resultOnly) {
      const roomMembers = room.members.map(rt.botOf).filter(Boolean)
      const book = bookOf(room.id)
      const persisted = persistedCheck(book)
      for (const line of shown) {
        if (line === undefined || line === null || line.botId !== undefined || line.kind !== undefined || line.event !== undefined) continue
        const lineIdentityKeys = roomIdentityKeysOf({ inboxId: line.messageId, rpcId: line.rpcId })
        const matched = line.dispatch === 'pending' && Number.isInteger(line.seq)
          ? (rt.ledger?.record?.(book, line.seq) ?? line)
          : findMatchingRoomLedgerDispatchRecord(room.id, { inboxId: line.messageId, rpcId: line.rpcId }, persisted)
        const requiresReferencePayload = line.hasReferences === true || matched?.hasReferences === true
        const roundCarriesLineRefs = (round.references?.length ?? 0) > 0
          && lineIdentityKeys.some(key => round.userIdentities?.has(key))
        if (requiresReferencePayload && !roundCarriesLineRefs) continue
        if (lineIdentityKeys.length > 0) {
          const lineMentions = mentionsIn(line.text ?? '', roomMembers)
          const lineInvite = resolveUserInvite({ members: roomMembers, adminId: room.admin, mode: room.mode, mentions: lineMentions })
          if (addressedMembers(lineInvite, roomMembers).some(peer => peer.id === member.id)) {
            slot.roomMessageIdentities ??= new Set()
            for (const key of lineIdentityKeys) slot.roomMessageIdentities.add(key)
          }
        }
        if (matched === undefined || matched.dispatch !== 'pending' || !Number.isInteger(matched.seq)) continue
        if (slot.ledgerDispatchSeqs?.has(matched.seq) === true) continue
        if (!persisted(matched)) continue
        if (isRoomLedgerSeqClosed(room, matched.seq, member.id)) continue
        if (isPermanentlyUnverifiablePendingSeq(room.id, matched.seq)) continue
        if (isRoomIdentityCancelled(room, { inboxId: matched.messageId, rpcId: matched.rpcId })) continue
        const mentions = mentionsIn(matched.text ?? '', roomMembers)
        const invite = resolveUserInvite({ members: roomMembers, adminId: room.admin, mode: room.mode, mentions })
        if (!addressedMembers(invite, roomMembers).some(peer => peer.id === member.id)) continue
        slot.ledgerDispatchSeqs ??= new Set()
        slot.ledgerDispatchSeqs.add(matched.seq)
        for (const key of roomIdentityKeysOf({ inboxId: matched.messageId, rpcId: matched.rpcId })) {
          slot.roomMessageIdentities ??= new Set()
          slot.roomMessageIdentities.add(key)
        }
      }
    }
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

  async function roomTurn(room, member, sessionId, { text, images = [], files = [], meta }, note, signal, round, slot, said = [], heard = () => {}, onWork = () => {}, onTurn = () => {}, onDelivered = () => {}, onPrepareDelivery = () => {}) {
    const by = slot.by
    if (signal.aborted) return null
    let ledgerDispatchSeqs = slot.ledgerDispatchSeqs instanceof Set
      ? [...slot.ledgerDispatchSeqs].filter(Number.isInteger).sort((a, b) => a - b)
      : []
    if (ledgerDispatchSeqs.length > 0) {
      const book = bookOf(room.id)
      const records = rt.ledger?.records?.(book)
      const { dispatchedAll, dispatchedBots, cancelledAll, cancelledBots } = dispatchedStateOf(records)
      const cache = new Map()
      const stillPending = []
      let markedAny = false
      let hadCancelled = false
      let hadClaimed = false
      let hadUnknown = false
      for (const seq of ledgerDispatchSeqs) {
        if (
          dispatchedAll?.has(seq) === true
          || dispatchedBots?.get(seq)?.has(member.id) === true
        ) {
          if (cancelledAll?.has(seq) === true || cancelledBots?.get(seq)?.has(member.id) === true) {
            hadCancelled = true
          }
          slot.ledgerDispatchSeqs.delete(seq)
          continue
        }
        const receipt = await checkMemberRoomLedgerReceipt(room, member.id, seq, cache)
        const resolved = receipt.status === 'queued'
          ? await resolveQueuedMemberLedgerReceipt(room, member, seq, receipt, { signal, round, slot })
          : receipt.status
        if (resolved === 'consumed') {
          if (!isRoomLedgerSeqCancelled(room, seq, member.id)) {
            markRoomLedgerDispatched(room, seq, { botId: member.id })
            markedAny = true
          } else {
            hadCancelled = true
          }
          slot.ledgerDispatchSeqs.delete(seq)
          continue
        }
        if (resolved === 'claimed') {
          hadClaimed = true
          slot.ledgerDispatchSeqs.delete(seq)
          continue
        }
        if (resolved === 'cancelled') {
          hadCancelled = true
          slot.ledgerDispatchSeqs.delete(seq)
          continue
        }
        if (resolved === 'unknown') {
          // Fail closed: keep the ledger row `dispatch: 'pending'` (do not mark dispatched,
          // and remove from `slot.ledgerDispatchSeqs` so `onDelivered` cannot accidentally mark
          // it either) and do not re-enqueue until member receipt evidence is readable again.
          hadUnknown = true
          slot.ledgerDispatchSeqs.delete(seq)
          rt.warn?.('ds-bot: deferring roomTurn ledger dispatch %s#%d for %s because member receipt evidence is unreadable: %s', room.id, seq, member.name, receipt.error?.message ?? receipt.error ?? 'unknown')
          continue
        }
        stillPending.push(seq)
      }
      if (markedAny) {
        try { await rt.ledger.written?.(book) } catch {}
      }
      if (hadUnknown || hadClaimed) {
        schedulePendingRoomLedgerRetry(room.id)
      }
      ledgerDispatchSeqs = stillPending
      if (signal.aborted || round.abort?.signal?.aborted || slot.status === 'cancelled' || slot.status === 'left') return null
      if (
        ledgerDispatchSeqs.length === 0
        && slot.workId === undefined
        && slot.resumedUpstream !== true
        && slot.finished === undefined
        && slot.hasNonLedgerDispatch !== true
      ) {
        if (!hadCancelled && !hadUnknown && !hadClaimed) onDelivered()
        return null
      }
    }
    const stableLedgerKey = slot.workId === undefined && ledgerDispatchSeqs.length > 0
      ? roomLedgerBatchDispatchKey(room.id, ledgerDispatchSeqs, member.id)
      : undefined
    const exchangeId = stableLedgerKey ?? randomUUID()
    const explicitCalls = new Set()
    explicitCallsByExchange.set(exchangeId, explicitCalls)
    if (explicitCallsByExchange.size > 200) explicitCallsByExchange.delete(explicitCallsByExchange.keys().next().value)
    slot.exchangeId = exchangeId
    if (slot.externalInvites?.size) externalInviteExchanges.set(exchangeId, { roomId: room.id, slot })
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
    let deliveryKey = stableLedgerKey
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
    let doneSettled = false
    let doneValue
    const done = new Promise((resolve) => {
      let timer
      let grace
      const onAbort = () => finish(null)
      const finish = (value) => {
        if (doneSettled) return
        doneSettled = true
        doneValue = value
        clearTimeout(timer)
        clearTimeout(grace)
        signal.removeEventListener('abort', onAbort)
        rt.roomWaiters.delete(exchangeId)
        if (value?.missed === true) rememberMissedExchange(exchangeId)
        if (value === null || value?.failure !== undefined || value?.missed === true || value?.left === true) {
          dropLateTurnDelivery(exchangeId)
        }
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
    let enqueueSkipped = false
    let skipReason
    let alreadyConsumedSeqs
    let liveAgentAtSkip
    let parkedInLiveAgent
    const roomMessageIdentitySet = new Set(slot.roomMessageIdentities ?? [])
    for (const seq of ledgerDispatchSeqs) {
      for (const key of roomLedgerIdentityKeysForSeq(room.id, seq)) roomMessageIdentitySet.add(key)
    }
    const roomMessageIdentities = [...roomMessageIdentitySet]
    onPrepareDelivery(exchangeId)
    try {
      let flushConfirmed = true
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
          ...(ledgerDispatchSeqs.length > 0 ? { ledgerDispatchSeqs } : {}),
          ...(roomMessageIdentities.length > 0 ? { roomMessageIdentities } : {}),
          onFlushSettled: ({ ok }) => {
            if (!ok) return
            if (disposed || rt.deletingRooms?.has(room.id) || rt.roomOf(room.id) !== room || rt.readOnly?.() !== undefined) return
            if (
              !signal.aborted
              && !round.abort?.signal?.aborted
              && slot.status !== 'cancelled'
              && slot.status !== 'left'
              && slot.status !== 'failed'
              && slot.status !== 'missed'
            ) {
              finalizeLateTurnDelivery(exchangeId)
            }
            if (ledgerDispatchSeqs.length > 0) {
              schedulePendingRoomLedgerRetry(room.id, { resetBackoff: true })
            }
          },
          shouldEnqueue: (agent) => {
          if (
            disposed
            || rt.deletingRooms?.has(room.id)
            || signal.aborted
            || round.abort?.signal?.aborted
            || slot.status === 'cancelled'
            || slot.status === 'left'
          ) {
            enqueueSkipped = true
            skipReason = 'cancelled'
            return false
          }
          if (ledgerDispatchSeqs.length > 0) {
            const book = bookOf(room.id)
            const records = rt.ledger?.records?.(book)
            const { dispatchedAll, dispatchedBots, cancelledAll, cancelledBots } = dispatchedStateOf(records)
            for (const seq of ledgerDispatchSeqs) {
              if (cancelledAll?.has(seq) === true || cancelledBots?.get(seq)?.has(member.id) === true) {
                enqueueSkipped = true
                skipReason = 'cancelled'
                return false
              }
            }
            const remaining = ledgerDispatchSeqs.filter(seq => (
              dispatchedAll?.has(seq) !== true
              && dispatchedBots?.get(seq)?.has(member.id) !== true
            ))
            if (
              remaining.length === 0
              && slot.workId === undefined
              && slot.resumedUpstream !== true
              && slot.finished === undefined
              && slot.hasNonLedgerDispatch !== true
            ) {
              enqueueSkipped = true
              skipReason = 'already-dispatched'
              return false
            }
          }
          // Defense-in-depth at the exact pre-enqueue boundary: `deliver` has just resolved
          // the live target `agent` under its session lease. Inspect `agent`'s live events
          // and inbox synchronously so the same stable ledger key or seq can never be enqueued
          // a second time even if earlier cold checks raced or saw stale state.
          if (agent !== undefined && (ledgerDispatchSeqs.length > 0 || stableLedgerKey !== undefined)) {
            const liveEvents = typeof agent.session?.snapshotEvents === 'function' ? agent.session.snapshotEvents() : []
            if (stableLedgerKey !== undefined) {
              if (liveEvents.some(ev => ev?.type === 'user/message' && matchesKey(ev.data?.source, stableLedgerKey))) {
                alreadyConsumedSeqs = [...ledgerDispatchSeqs]
                liveAgentAtSkip = agent
                enqueueSkipped = true
                skipReason = 'already-consumed'
                return false
              }
              const parkedByKey = findParkedRoomDelivery(agent, stableLedgerKey)
              if (parkedByKey !== undefined) {
                parkedInLiveAgent = {
                  agent,
                  key: stableLedgerKey,
                  parkedId: parkedByKey.parked.id,
                  seqs: [...ledgerDispatchSeqs],
                }
                enqueueSkipped = true
                skipReason = 'already-queued'
                return false
              }
            }
            if (ledgerDispatchSeqs.length > 0) {
              const consumed = []
              let hasExisting = false
              for (const seq of ledgerDispatchSeqs) {
                const state = inspectRoomLedgerReceiptInEvents(liveEvents, room.id, seq, member.id, {
                  liveStatus: agent.status,
                  liveInbox: agent.inbox,
                })
                if (state.status === 'consumed') {
                  consumed.push(seq)
                  hasExisting = true
                } else if (state.status === 'claimed') {
                  hasExisting = true
                } else if (state.status === 'queued') {
                  hasExisting = true
                  const found = findParkedRoomLedgerDelivery(agent, room.id, seq, member.id)
                  if (found !== undefined && parkedInLiveAgent === undefined) {
                    parkedInLiveAgent = {
                      agent,
                      key: found.parked?.source?.idempotencyKey ?? roomLedgerDispatchKey(room.id, seq, member.id),
                      parkedId: found.parked.id,
                      seqs: [seq],
                    }
                  }
                }
              }
              if (hasExisting) {
                if (consumed.length > 0) {
                  alreadyConsumedSeqs = consumed
                  liveAgentAtSkip = agent
                }
                enqueueSkipped = true
                skipReason = parkedInLiveAgent !== undefined ? 'already-queued' : (consumed.length > 0 ? 'already-consumed' : 'already-claimed')
                return false
              }
            }
          }
          return true
        },
      })
      } catch (error) {
        if (error?.delivered === true && error?.code === 'coordination/dispatch-timeout' && !lostSession(error)) {
          // Post-enqueue flush timed out while the write is still in flight: keep the
          // waiter alive so the Bot's live turn finishes cleanly, while deferring ledger
          // `dispatched` marks until persisted-receipt verification succeeds. Genuine
          // flush write failures still throw so the round marks the slot failed (#510).
          flushConfirmed = false
          rt.warn('ds-bot: group delivery to %s enqueued but post-enqueue flush did not complete: %s', member.name, error)
        } else {
          throw error
        }
      }
      if (enqueueSkipped) {
        dropLateTurnDelivery(exchangeId)
        const markBackfilledSeqs = async (seqs) => {
          if (!Array.isArray(seqs) || seqs.length === 0) return
          const book = bookOf(room.id)
          let marked = false
          for (const seq of seqs) {
            if (!isRoomLedgerSeqCancelled(room, seq, member.id)) {
              markRoomLedgerDispatched(room, seq, { botId: member.id })
              slot.ledgerDispatchSeqs?.delete(seq)
              marked = true
            }
          }
          if (marked) {
            try { await rt.ledger.written?.(book) } catch {}
          }
        }
        if (Array.isArray(alreadyConsumedSeqs) && alreadyConsumedSeqs.length > 0) {
          const check = await confirmLiveMemberReceiptsPersisted(
            room,
            member.id,
            alreadyConsumedSeqs,
            sessionId,
            liveAgentAtSkip ?? ctx.get?.('agents')?.get?.(sessionId),
          )
          if (check.persistedSeqs.length > 0) await markBackfilledSeqs(check.persistedSeqs)
          if (check.unpersistedSeqs.length > 0) {
            for (const seq of check.unpersistedSeqs) slot.ledgerDispatchSeqs?.delete(seq)
            schedulePendingRoomLedgerRetry(room.id)
          }
        }
        if (skipReason === 'already-queued' && parkedInLiveAgent !== undefined) {
          const res = await resolveQueuedMemberLedgerDelivery(room, member, parkedInLiveAgent.seqs, {
            agent: parkedInLiveAgent.agent,
            sessionId,
            parkedId: parkedInLiveAgent.parkedId,
            key: parkedInLiveAgent.key,
            signal,
            round,
            slot,
          })
          if (res.consumedSeqs.length > 0) await markBackfilledSeqs(res.consumedSeqs)
          if (res.status === 'unknown' || res.status === 'claimed' || res.status === 'not_found') {
            schedulePendingRoomLedgerRetry(room.id)
          }
        } else if (skipReason === 'already-claimed') {
          schedulePendingRoomLedgerRetry(room.id)
        }
        rt.roomWaiters.get(exchangeId)?.resolve(null)
        const idx = started.indexOf(turn)
        if (idx !== -1) started.splice(idx, 1)
        return null
      }
      // An in-flight delivery can finish flushing after a clean part advances the cursor.
      room.seen[member.id] = Math.max(room.seen[member.id] ?? 0, seenAt)
      if (meta !== undefined) rt.contextRuntime?.setGroupMeta?.(sessionId, meta, { persist: false })
      if (ledgerDispatchSeqs.length > 0 && slot.ledgerDispatchSeqs !== undefined && slot.ledgerDispatchSeqs.size > 0) {
        if (!flushConfirmed) {
          slot.ledgerDispatchSeqs.clear()
          schedulePendingRoomLedgerRetry(room.id)
        } else {
          const liveMember = ctx.get?.('agents')?.get?.(sessionId)
          const check = await confirmLiveMemberReceiptsPersisted(
            room,
            member.id,
            [...slot.ledgerDispatchSeqs],
            sessionId,
            liveMember,
          )
          if (check.unpersistedSeqs.length > 0) {
            for (const seq of check.unpersistedSeqs) slot.ledgerDispatchSeqs.delete(seq)
            schedulePendingRoomLedgerRetry(room.id)
          }
        }
      }
      onDelivered({ persisted: flushConfirmed })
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
      if (error?.delivered !== true || (lost && typeof doneValue !== 'string' && !(doneValue?.answer === true && doneSettled))) {
        dropLateTurnDelivery(exchangeId)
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
    externalInvite = false,
    dedupExcludeExchangeId,
    userOriginated = false,
    ledgerDispatchSeq,
  } = {}) {
    if (Number.isInteger(ledgerDispatchSeq)) {
      const book = bookOf(round.roomId)
      const { dispatchedAll, dispatchedBots } = dispatchedStateOf(rt.ledger?.records?.(book))
      if (dispatchedAll?.has(ledgerDispatchSeq) === true) return { ok: true }
      const doneBots = dispatchedBots?.get(ledgerDispatchSeq)
      if (doneBots !== undefined && doneBots.size > 0) {
        callees = callees.filter(peer => !doneBots.has(peer.id))
      }
    }
    if (callees.length === 0) {
      if (Number.isInteger(ledgerDispatchSeq)) {
        markRoomLedgerDispatched(rt.roomOf(round.roomId), ledgerDispatchSeq, { all: true })
      }
      return { ok: true }
    }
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
      if (externalInvite && room !== undefined && !isPrivateBot(peer) && visibleInvitePost(room, activitySeq, invitePosterId, peer.id)) {
        try {
          writableDb()?.addExternalGroupInvite?.(room.id, activitySeq, invitePosterId, peer.id)
          slot.externalInvites ??= new Set()
          slot.externalInvites.add(activitySeq)
        } catch (error) {
          warnInvite(error)
        }
      }
      slot.batch = round.batches
      if (userOriginated === true) slot.userOriginated = true
      if (Number.isInteger(ledgerDispatchSeq)) {
        slot.ledgerDispatchSeqs ??= new Set()
        slot.ledgerDispatchSeqs.add(ledgerDispatchSeq)
      } else {
        slot.hasNonLedgerDispatch = true
      }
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
        const messageId = typeof message.messageId === 'string' && message.messageId !== ''
          ? message.messageId
          : (typeof message.id === 'string' && message.id !== '' ? message.id : undefined)
        lines.push({
          id: message.id, text, source: message.source,
          ...(messageId !== undefined ? { messageId } : {}),
          ...(Number.isInteger(message.eventSeq) ? { eventSeq: message.eventSeq } : {}),
          ...(typeof message.eventSession === 'string' ? { eventSession: message.eventSession } : {}),
          ...(viaOf(message.source) ? { via: viaOf(message.source) } : {}),
        })
      }
    }
    return lines
  }

  const hasInboxLine = (agent, lineId) => {
    for (const list of ['nextStep', 'nextTurn']) {
      if ((agent?.inbox?.[list] ?? []).some(message => message?.id === lineId)) return true
    }
    return false
  }

  async function withRoomInboxExclusive(agent, fn) {
    if (typeof agent?.runMaintenance !== 'function') return fn()
    let entered = false
    try {
      return await agent.runMaintenance(async () => {
        entered = true
        return await fn()
      })
    } catch (error) {
      if (entered) throw error
      // Agent is already running a turn or inside another maintenance block; fall back to
      // the in-flight handover protocol (`agent/pre-step` + durable ledger supersession).
      return fn()
    }
  }

  const postHasReferences = post => (post?.references?.length ?? 0) > 0
  const postHasImages = post => (post?.images?.length ?? 0) > 0 || (post?.record?.images?.length ?? 0) > 0
  const postRequiresIsolatedRound = post => postHasReferences(post) || postHasImages(post)
  const roundHasReferences = round => (round?.references?.length ?? 0) > 0 || round?.hasReferences === true
  const roundHasImages = round => round?.hasImages === true
  const canRoundAdmitNewUserLine = round => !round?.kickoff && !roundHasReferences(round) && !roundHasImages(round)
  const splitRoundBatch = (queued) => {
    const list = Array.isArray(queued) ? queued : []
    if (list.length <= 1 || !list.some(postRequiresIsolatedRound)) return { batch: list, rest: [] }
    const firstIsolatedAt = list.findIndex(postRequiresIsolatedRound)
    if (firstIsolatedAt === 0) return { batch: [list[0]], rest: list.slice(1) }
    return { batch: list.slice(0, firstIsolatedAt), rest: list.slice(firstIsolatedAt) }
  }

  async function drainRoomInbox(room, round, agent, signal) {
    if (!canRoundAdmitNewUserLine(round) || hasBlockingPendingLedgerHead(room)) return
    pruneCommittedRoomInbox(room, agent)
    const candidates = waitingLines(agent).filter(line => !round.unwritableInboxIds?.has(line.id))
    if (candidates.length === 0) return
    const roomSid = rt.sessionOfRoom(room)
    const members = room.members.map(rt.botOf).filter(Boolean)
    const book = bookOf(room.id)
    let drainedAny = false
    await withRoomInboxExclusive(agent, async () => {
      for (const line of candidates) {
        if (!hasInboxLine(agent, line.id)) continue
        const inboxId = typeof line.messageId === 'string' && line.messageId !== ''
          ? line.messageId
          : (typeof line.id === 'string' && line.id !== '' ? line.id : undefined)
        const rpcId = typeof line.source?.rpcId === 'string' && line.source.rpcId.trim() !== '' ? line.source.rpcId.trim() : undefined
        const identity = { inboxId, rpcId }
        if (sessionHasRoomUserMessage(agent, identity)) {
          if (agent.inbox.remove(line.id) === true && agent.session !== undefined && typeof ctx.sessions?.flush === 'function') {
            void ctx.sessions.flush(agent.session).catch(() => {})
          }
          continue
        }
        // Write-ahead (ledger-before-dequeue): persist the user message to the room ledger
        // and wait until it is durably on disk BEFORE removing it from DSH's inbox. If the
        // ledger write fails or the host restarts before landing, the message remains in the
        // DSH inbox instead of being lost from both stores.
        const existing = findRoomLedgerHandover(room.id, identity)
        if (existing.persisted === true) {
          if (agent.inbox.remove(line.id) === true && agent.session !== undefined && typeof ctx.sessions?.flush === 'function') {
            void ctx.sessions.flush(agent.session).catch(() => {})
          }
          if (existing.record?.dispatch === 'pending') {
            void recoverPendingRoomLedgerDispatches(room, agent)
          }
          continue
        }
        if (findInFlightRoomDrain(room.id, identity) !== undefined) continue
        const drainEntry = {
          inboxId,
          rpcId,
          seq: existing.record?.seq,
          state: 'writing',
          userMessageLanded: false,
          sessionAborted: false,
          claimedTurn: undefined,
          writeFailed: false,
        }
        trackInFlightRoomDrain(room.id, drainEntry)
        let record
        try {
          if (existing.found && existing.record !== undefined) {
            const pendingWrite = Number.isInteger(existing.record.seq)
              ? (lineWrites.get(lineWriteKey(room, existing.record.seq)) ?? rt.ledger.written?.(book))
              : rt.ledger.written?.(book)
            try {
              if (pendingWrite !== undefined) await pendingWrite
            } catch (error) {
              round.unwritableInboxIds ??= new Set()
              round.unwritableInboxIds.add(line.id)
              rt.warn('ds-bot: a line said in %s was not saved: %s', room.name, error?.message ?? error)
              sayUnsaved(room, error)
              continue
            }
            if (findRoomLedgerHandover(room.id, identity).persisted !== true && drainEntry.state === 'writing') {
              round.unwritableInboxIds ??= new Set()
              round.unwritableInboxIds.add(line.id)
              continue
            }
          } else {
            record = appendLine(room, {
              who: 'User',
              text: line.text,
              ...(line.via ? { via: line.via } : {}),
              ...(rpcId === undefined ? {} : { rpcId }),
              ...(line.eventSeq !== undefined ? { eventSeq: line.eventSeq } : {}),
              ...(line.eventSession !== undefined ? { eventSession: line.eventSession } : {}),
              ...(inboxId !== undefined ? { messageId: inboxId } : {}),
              dispatch: 'pending',
            })
            drainEntry.seq = record.seq
            const write = lineWrites.get(lineWriteKey(room, record.seq)) ?? rt.ledger.written?.(book)
            try {
              if (write !== undefined) await write
            } catch (error) {
              round.unwritableInboxIds ??= new Set()
              round.unwritableInboxIds.add(line.id)
              drainEntry.writeFailed = true
              noteFailedRoomLedgerHandover(room.id, identity)
              rt.warn('ds-bot: a line said in %s was not saved: %s', room.name, error?.message ?? error)
              sayUnsaved(room, error)
              continue
            }
            if (!persistedCheck(book)(record)) {
              round.unwritableInboxIds ??= new Set()
              round.unwritableInboxIds.add(line.id)
              drainEntry.writeFailed = true
              noteFailedRoomLedgerHandover(room.id, identity)
              continue
            }
          }

          // Commit Point A: reconcile ownership with DSH's native turn before drawing or
          // scheduling members. Never flip ownership on a fixed timeout: wait until THIS
          // target message lands as native `user/message`, OR the claimed DSH turn ends
          // without emitting it, OR the round is aborted.
          if (drainEntry.state === 'session-won' && !drainEntry.userMessageLanded && !sessionHasRoomUserMessage(agent, identity)) {
            if (agent?.status === 'running' && typeof roomSid === 'string' && roomSid !== '') {
              await waitSessionHandover(roomSid, agent, drainEntry, identity, signal)
            }
          }
          const sessionOwns = drainEntry.userMessageLanded === true || sessionHasRoomUserMessage(agent, identity)
          if (sessionOwns) {
            drainEntry.state = 'session-won'
            if (record !== undefined) await supersedeRoomLedgerLine(room, record, 'session-claimed', { session: agent?.session })
            else if (existing.record !== undefined) await supersedeRoomLedgerLine(room, existing.record, 'session-claimed', { session: agent?.session })
            continue
          }
          if (drainEntry.state === 'session-won' && signal?.aborted === true && drainEntry.sessionAborted !== true && agent?.status === 'running') {
            // Round aborted while DSH is still running its claimed turn: do NOT flip ownership
            // back to ledger-won. Keep provisional suppression active so `session/event` persists
            // `supersede` when DSH's `user/message` lands (or unhides if the turn ends empty).
            if (Number.isInteger(drainEntry.seq)) {
              trackPendingSessionHandover(room.id, {
                seq: drainEntry.seq,
                inboxId,
                rpcId,
                claimedTurn: drainEntry.claimedTurn,
                record: record ?? existing.record,
              })
            }
            break
          }
          if (drainEntry.state === 'session-won' && Number.isInteger(drainEntry.seq)) {
            // DSH definitively ended/rejected its turn without appending `user/message`: unhide our persisted row.
            clearSessionClaimedSeq(room.id, drainEntry.seq)
          }
          drainEntry.state = 'ledger-won'

          // The ledger now durably owns this message AND its `dispatch: 'pending'` responsibility
          // on disk; dequeue from DSH inbox before drawing and dispatching to target members.
          const activeRecord = record ?? existing.record
          const removed = agent.inbox.remove(line.id)
          if (removed && agent.session !== undefined && typeof ctx.sessions?.flush === 'function') {
            void ctx.sessions.flush(agent.session).catch(() => {})
          }
          if (!removed && record === undefined) continue
          if (record !== undefined) drawLine(room, record)
          if (rpcId !== undefined) rt.noteRoomLedgerRpcDurable?.(room.id, roomSid, rpcId)
          if (signal?.aborted) break
          drainedAny = true
          round.userMessage = true
          round.userIdentities ??= new Set()
          for (const key of roomIdentityKeysOf({ inboxId, rpcId })) round.userIdentities.add(key)
          rt.goalUserMessage?.(room.id)
          const classified = rt.classifyRoomUserSource?.(roomSid, line.source)
          if (classified?.ignored !== true) {
            const origin = classified !== undefined ? classified.origin : (viaIsIm(line.via) ? rt.captureImOrigin?.(roomSid) : undefined)
            noteRoomUserOrigin(room, origin)
          }
          const mentions = mentionsIn(line.text, members)
          const invite = resolveUserInvite({ members, adminId: room.admin, mode: room.mode, mentions })
          const speakers = addressedMembers(invite, members)
          const note = mentions.all || mentions.found.length > 0 ? 'the user mentioned you' : 'new message from the user'
          callIn(round, speakers, note, undefined, {
            ordered: invite.ordered === true,
            inviteText: line.text ?? '',
            userOriginated: true,
            ...(Number.isInteger(activeRecord?.seq) ? { ledgerDispatchSeq: activeRecord.seq } : {}),
          })
        } finally {
          untrackInFlightRoomDrain(room.id, drainEntry)
          if (
            !disposed
            && !rt.deletingRooms?.has(room.id)
            && rt.readOnly?.() === undefined
            && agent?.status !== 'running'
          ) {
            if (drainEntry.writeFailed === true) {
              // Back off before reconstructing after a disk write error so we never hammer
              // a failing ledger on the same tick and callers observe the rollback cleanly.
              schedulePendingRoomLedgerRetry(room.id)
            } else {
              handoffOrphanedRoomInboxLedgerPosts(room, { ownerSessionId: agent?.id, agent })
              if (drainEntry.state === 'session-won' && pendingRoomLedgerDispatches(room).length > 0) {
                schedulePendingRoomLedgerRetry(room.id)
              }
            }
          }
        }
      }
    })
    if (!drainedAny) return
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
    const hasDrainableInbox = () => canRoundAdmitNewUserLine(round) && !hasBlockingPendingLedgerHead(room) && waitingLines(agent).some(line => !round.unwritableInboxIds?.has(line.id))
    try {
      while (!signal.aborted) {
        if (!due) await new Promise((resolve) => { wake = resolve })
        due = false
        if (signal.aborted) break
        if (hasDrainableInbox()) {
          await drainRoomInbox(room, round, agent, signal)
          if (signal.aborted) break
        }
        for (const slot of round.slots) {
          if (!startable(round, slot)) continue
          const turn = memberTurn(room, round, slot, signal)
            .catch(error => rt.warn('ds-bot: group turn of %s in %s failed: %s', slot.name, room.name, error))
            .finally(() => { turns.delete(turn); round.nudge() })
          turns.add(turn)
        }
        if (turns.size === 0 && !round.slots.some(slot => slot.status === 'waiting') && !hasDrainableInbox()) break
      }
    } finally {
      // The loop is the only thing that can start a turn: a round that leaves it, by break or
      // by throwing, can never wake anyone again and must read as closed (#3778).
      round.closed = true
      // Turns this round armed may still be running, so every way out waits for them. An error
      // mid-round used to skip this wait and retire the round under turns that were still
      // speaking: their invites, lines and deliveries settled against a round already gone,
      // and a new round could open beside them. `nudge` and the abort listener stay until the
      // turns are done, because a finishing turn still calls `nudge`.
      await Promise.allSettled([...turns])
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
      finishExternalInvites(room.id, slot, 'stopped')
      markSlotLedgerDispatched(room, slot, { skipped: 'left' })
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
        markSlotLedgerDispatched(room, slot, { skipped: 'left' })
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
      let externalResultSeq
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
        const seq = postInRound(room, member, body, Date.now() - startedAt, claims, changes, route, presented, slot.explicitCalls)
        posted.push(seq)
        if (!interim) externalResultSeq = seq
      }
      // Snapshot the invites THIS turn is taking up before it starts: exactly these entries
      // retire when the turn ends. Invites posted during the turn arm the next turn, which
      // has not consumed them yet, so they must keep their visibility until then.
      const turnInvites = inviteSnapshot(room.id, member.id)
      let durableDeliveryFinalized = false
      const finalizeDurableDelivery = () => {
        if (durableDeliveryFinalized) return
        if (disposed || rt.deletingRooms?.has(room.id) || rt.roomOf(room.id) !== room || rt.readOnly?.() !== undefined) return
        durableDeliveryFinalized = true
        pendingLateTurnDeliveries.delete(slot.exchangeId)
        slot.deliveredResultWake = true
        const handle = existingDb()
        const dbOpen = handle && !handle.isClosed?.()
        if (slot.workId === undefined || !dbOpen || !TERMINAL_STATUSES.has(handle.getWork(slot.workId)?.status)) {
          consumeParentResults(slot.workId, consumedResultSeq, consumedFinished)
          if (slot.workId !== undefined && consumedResultSeq > 0) {
            rt.markWorkDeliveredPairs?.(slot.workId, consumedResultSeq, session.id)
          }
        }
        if (slot.resultWorkIds !== undefined) {
          for (const rwId of slot.resultWorkIds) {
            const rwStatus = dbOpen ? handle.getWork(rwId)?.status : undefined
            if (rwStatus === 'stopped' || rwStatus === 'failed') continue
            markResultWakeDelivered(rwId)
            const maxSeq = dbOpen
              ? (handle.listInbox(rwId, { unreadOnly: false, includeNotes: false, limit: 500 }).at(-1)?.seq ?? 0)
              : 0
            if (maxSeq > 0) rt.markWorkDeliveredPairs?.(rwId, maxSeq, session.id)
          }
        }
      }
      const reply = await roomTurn(
        room, member, session.id, { text, images: prompt.images, files: prompt.files, meta: prompt.meta }, slot.note ?? 'your turn', signal, round, slot, said,
        line => publish(line, undefined, undefined, { interim: true }),
        onWork,
        (turnNumber) => { finishedTurn = turnNumber },
        ({ persisted = true } = {}) => {
          slot.deliveredResultWake = true
          const hadLedgerSeqs = slot.ledgerDispatchSeqs !== undefined && slot.ledgerDispatchSeqs.size > 0
          markSlotLedgerDispatched(room, slot)
          if (hadLedgerSeqs) round.nudge?.()
          if (slot.pendingResultPosts !== undefined) slot.pendingResultPosts = []
          if (persisted) finalizeLateTurnDelivery(slot.exchangeId)
        },
        (exchangeId) => {
          deferDeliveryFinalizationForLateTurn(
            exchangeId,
            finalizeDurableDelivery,
            () => {
              const wakeSeq = (Number.isInteger(slot.throughSeq) && slot.throughSeq > 0) ? slot.throughSeq : consumedResultSeq
              if (slot.resumedUpstream === true && slot.workId !== undefined && Number.isInteger(wakeSeq) && wakeSeq > 0) {
                releaseSynthesisWake(slot.workId, wakeSeq)
              }
            },
          )
        },
      )
      if (!durableDeliveryFinalized) {
        if (typeof reply === 'string' || (reply?.answer === true && finishedTurn !== undefined)) {
          finalizeLateTurnDelivery(slot.exchangeId)
        } else if (reply?.working !== true && reply?.answer !== true && reply?.approval !== true) {
          dropLateTurnDelivery(slot.exchangeId)
        }
      }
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
      markSlotLedgerDispatched(room, slot, { skipped: 'left' })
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
      if (slot.externalInvites?.size && slot.workId === undefined) publish('', liveSession, changes)
      else {
        say(room, { who: member.name, botId: member.id, kind: 'done', text: '', changes })
        posted.push(room.seq)
      }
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
    if (slot.externalInvites?.size && slot.status === 'posted') {
      const write = externalResultSeq === undefined ? undefined : lineWrites.get(lineWriteKey(room, externalResultSeq))
      if (write !== undefined) await write.catch(() => { externalResultSeq = undefined })
      finishExternalInvites(room.id, slot, 'done', externalResultSeq)
    }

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
          const failedTurn = slot.status === 'failed'
          const cancelledTurn = slot.status === 'cancelled'
          const answer = (pendingChildren || failedTurn || cancelledTurn) ? undefined : resumeRoomClarificationAnswer(slot.workId)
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
          } else if (unreadResults.length > 0 && !failedTurn && !cancelledTurn) {
            await resumeParentWithUnreadResults(room, member, persisted, { round, signal, unreadResults })
          } else if (!(cancelledTurn && unreadResults.length > 0 && slot.deliveredResultWake !== true)) {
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
      if (!inviteAwaitsTurn(slot)) {
        const status = slot.status === 'failed' ? 'failed' : ['posted', 'passed'].includes(slot.status) ? 'done' : 'stopped'
        finishExternalInvites(room.id, slot, status)
      }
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
  const hasBlockingPendingLedgerHead = (room, incomingPosts = []) => {
    if (room === undefined || disposed || rt.deletingRooms?.has(room.id) || rt.readOnly?.() !== undefined) return false
    const incomingSeqs = new Set()
    const incomingKeys = new Set()
    for (const post of incomingPosts) {
      if (Number.isInteger(post?.ledgerDispatchSeq)) incomingSeqs.add(post.ledgerDispatchSeq)
      if (Number.isInteger(post?.logged)) incomingSeqs.add(post.logged)
      if (post?.botId === undefined && post?.kickoff !== true) {
        for (const k of roomIdentityKeysOf({ inboxId: post?.messageId, rpcId: post?.rpcId })) incomingKeys.add(k)
      }
    }
    const pending = pendingRoomLedgerDispatches(room, { includeInFlight: true, includeActiveSlots: true })
    if (pending.some((item) => {
      const rec = item.record
      if (incomingSeqs.has(rec.seq)) return false
      const recKeys = roomIdentityKeysOf({ inboxId: rec.messageId, rpcId: rec.rpcId })
      if (recKeys.some(k => incomingKeys.has(k))) return false
      return true
    })) return true
    const book = bookOf(room.id)
    const reconstructing = reconstructingRoomLedger.get(room.id)
    if (reconstructing !== undefined && reconstructing.size > 0) {
      for (const key of reconstructing) {
        if (!incomingKeys.has(key)) return true
      }
    }
    const liveSession = liveSessionOf(rt.sessionOfRoom(room))
    const events = typeof liveSession?.snapshotEvents === 'function' ? liveSession.snapshotEvents() : undefined
    if (pendingColdRoomReconstructions.has(room.id) && !Array.isArray(events)) return true
    if (Array.isArray(events) && events.length > 0) {
      const ledgerSig = roomLedgerScanSignature(room.id)
      if (matchesCleanLiveRoomScan(room.id, liveSession, events, ledgerSig)) {
        return false
      }
      const unhandled = collectUnhandledNativeRoomTurns(events, {
        includeOpenTurn: false,
        includeAsyncRelayed: true,
        session: liveSession,
      })
      if (unhandled.length === 0) return false
      const records = ledgerSig.ledgerRef ?? []
      const persisted = records.length > 0 ? persistedCheck(book) : null
      const running = runningRound(room.id)
      const roomSid = rt.sessionOfRoom(room)
      const historySummary = summarizeRoomLedgerHistory(room, records)
      const legacyUserEvents = collectLegacyUserEventSeqs(book, records)
      let ledgerIndex
      const cachedLegacy = legacyLedgerIndexCache.get(records)
      if (
        cachedLegacy !== undefined
        && cachedLegacy.recordsLen === records.length
        && (records.length === 0 || (records[0] === cachedLegacy.first && records[records.length - 1] === cachedLegacy.last))
      ) {
        ledgerIndex = cachedLegacy.index
      } else {
        ledgerIndex = indexRoomLedgerForLegacy(records)
        if (Array.isArray(records) && records.length > 0) {
          legacyLedgerIndexCache.set(records, {
            recordsLen: records.length,
            first: records[0],
            last: records[records.length - 1],
            index: ledgerIndex,
          })
        }
      }
      const cancelledIndex = records.length > 0
        ? getPendingLedgerState(records).cancelledIndex
        : cancelledIdentitiesOf(records, { book })
      const legacyFloor = computeLegacySettledEventFloor(unhandled, room, records, historySummary, roomSid, legacyUserEvents, ledgerIndex)
      let persistedDispatchIndex
      const hasPersistedLedgerDispatch = (rpcId, inboxId) => {
        if (persistedDispatchIndex === undefined) {
          const rpcIds = new Set()
          const inboxIds = new Set()
          for (const rec of records) {
            if (rec === null || typeof rec !== 'object' || rec.event !== undefined || rec.session === true) continue
            const rpc = typeof rec.rpcId === 'string' ? rec.rpcId.trim() : ''
            const inbox = typeof rec.messageId === 'string' ? rec.messageId.trim() : ''
            if (rpc === '' && inbox === '') continue
            if (persisted !== null && !persisted(rec)) continue
            if (rpc !== '') rpcIds.add(rpc)
            if (inbox !== '') inboxIds.add(inbox)
          }
          persistedDispatchIndex = { rpcIds, inboxIds }
        }
        return (rpcId !== '' && persistedDispatchIndex.rpcIds.has(rpcId))
          || (inboxId !== '' && persistedDispatchIndex.inboxIds.has(inboxId))
      }
      for (let idx = 0; idx < unhandled.length; idx += 1) {
        const turn = unhandled[idx]
        const keys = roomIdentityKeysOf({ inboxId: turn.inboxId, rpcId: turn.rpcId })
        if (keys.length === 0) continue
        if (keys.some(k => incomingKeys.has(k))) continue
        if (isRoomIdentityCancelled(room, { inboxId: turn.inboxId, rpcId: turn.rpcId, cancelledIndex })) continue
        if (hasLegacyUserEvent(legacyUserEvents, roomSid, turn.ev?.seq)) continue
        if (isTurnSettledBeforeLegacyFloor(turn, idx, legacyFloor, historySummary)) continue
        if (turn.asyncRelay === true) {
          const query = { rpcId: turn.rpcId, inboxId: turn.inboxId, relayAnchor: turn.relayAnchor, relayFrom: turn.relayFrom, eventSeq: turn.ev?.seq, eventSession: roomSid, ledgerIndex }
          if (isAsyncRelayCoveredByCompletedRound(records, query) || isHistoricalAsyncRelaySettledInTruncatedLedger(room, records, historySummary, query)) continue
          const ownedByRunning = running !== undefined && (
            running.userIdentities instanceof Set
              ? keys.some(key => running.userIdentities.has(key))
              : (typeof turn.relayAnchor === 'string' && turn.relayAnchor !== '' && running.anchor === turn.relayAnchor)
          )
          if (ownedByRunning) continue
        }
        if (hasPersistedLedgerDispatch(turn.rpcId, turn.inboxId)) continue
        return true
      }
    }
    return false
  }

  const holdForNextRound = async (room, posts) => {
    const gen = roomStopGen.get(room.id) ?? 0
    const stamped = posts.map(post => (post && typeof post === 'object' && !Number.isInteger(post.stopGen) ? { ...post, stopGen: gen } : post))
    laterPosts.set(room.id, [...(laterPosts.get(room.id) ?? []), ...stamped])
    // Wait for any round still in `roomProgress` (including a closed/aborted round draining
    // its in-flight turns) or currently finalizing; its `runRoundFrom` finally block will
    // drain `laterPosts` once it fully retires.
    if (runningRound(room.id) !== undefined || finalizing.has(room.id) || typeof rt.resolveAgent !== 'function') return
    // Resolve the agent before taking the queue: a post that lands while the lookup runs
    // would otherwise see an empty queue and open a second round of its own.
    const resolved = await rt.resolveAgent(rt.sessionOfRoom(room)).catch(() => undefined)
    if (resolved === undefined) return
    const later = laterPosts.get(room.id) ?? []
    if (later.length === 0 || finalizing.has(room.id) || runningRound(room.id) !== undefined) return
    if (hasBlockingPendingLedgerHead(room, posts)) {
      schedulePendingRoomLedgerRetry(room.id)
      return
    }
    laterPosts.delete(room.id)
    startRound(room, later, resolved)
  }
  const stoppedFinishing = new Set()
  rt.stopRoomRound = (roomId, targetRound, { hasTargetRound = false, stopFinalizing = true } = {}) => {
    const round = hasTargetRound ? targetRound : runningRound(roomId)
    round?.abort.abort()
    const markFinalizing = stopFinalizing && finalizing.has(roomId)
    if (markFinalizing) stoppedFinishing.add(roomId)
    return round !== undefined || markFinalizing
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
    callIn(round, admittedSpeakers, `${sender.name} invited you to reply`, undefined, { ordered, inviteText: extra.fullText ?? text, invitePosterId: sender.id, activitySeq: extra.logged, externalInvite: namedExternalPost(extra) })
    if (rt.isAdminOf(room, sender.id)) for (const peer of admittedSpeakers) rt.goalTaskWorking?.(room.id, peer.id)
    expandScopedReports(room.id, sender.id, admittedSpeakers)
    if (extra.reportBack) trackScopedReport(room, sender, extra, admittedSpeakers.map(peer => peer.id))
    return deduped.duplicates.length > 0 ? { ok: true, duplicates: deduped.duplicates } : true
  }

  async function joinRound(room, running, posts, agent) {
    const filterJoinPosts = list => list.filter(post => !isPostStoppedByRoomGen(room, post))
    posts = filterJoinPosts(posts)
    if (posts.length === 0) return
    // The posts left every scanned queue the moment `group_relay` dequeued them, but the
    // round that decides them admits nothing durable before this function returns: they are
    // visible to admission dedup under the owner key of the round lane the whole way —
    // noted BEFORE the `await` below, so even the wait for a still-starting round (and the
    // save inside this function) never opens a visibility gap.
    noteDequeuedPosts(running, room.id, posts)
    let round
    try {
      round = running.starting ? await running.ready : running
      posts = filterJoinPosts(posts)
      if (posts.length === 0) {
        sweepDequeuedPosts(running)
        return
      }
      if (round === undefined) {
        const current = runningRound(room.id)
        if (current !== undefined) {
          // Hand the lane to the round the recursion re-notes it under: no leaked entries
          // under the dead starter key, no visibility gap in between.
          rekeyDequeuedPosts(running, current)
          return joinRound(room, current, posts, agent)
        }
        sweepDequeuedPosts(running)
        if (disposed || rt.deletingRooms?.has(room.id) || rt.roomOf(room.id) !== room) return
        if (finalizing.has(room.id)) laterPosts.set(room.id, [...(laterPosts.get(room.id) ?? []), ...posts])
        else {
          const resolvedAgent = agent ?? await rt.resolveAgent(rt.sessionOfRoom(room))
          posts = filterJoinPosts(posts)
          if (posts.length === 0 || disposed || rt.deletingRooms?.has(room.id) || rt.roomOf(room.id) !== room) return
          const live = runningRound(room.id)
          if (live !== undefined) return joinRound(room, live, posts, resolvedAgent)
          if (finalizing.has(room.id)) {
            laterPosts.set(room.id, [...(laterPosts.get(room.id) ?? []), ...posts])
            return
          }
          if (hasBlockingPendingLedgerHead(room, posts)) {
            laterPosts.set(room.id, [...(laterPosts.get(room.id) ?? []), ...posts])
            schedulePendingRoomLedgerRetry(room.id)
            return
          }
          const left = laterPosts.get(room.id) ?? []
          laterPosts.delete(room.id)
          startRound(room, [...left, ...posts], resolvedAgent)
        }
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
      if (post.logged !== undefined || isPostStoppedByRoomGen(room, post)) continue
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
      const own = !canRoundAdmitNewUserLine(round) || post.kickoff || post.goal !== undefined || post.images !== undefined || postHasReferences(post) || hasBlockingPendingLedgerHead(room, [post])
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
        if (namedExternalPost(postWithSeq) && Number.isInteger(loggedSeq)) {
          await lineWrites.get(lineWriteKey(room, loggedSeq))?.catch(() => {})
        }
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
      const rpcId = typeof post.rpcId === 'string' && post.rpcId.trim() !== '' ? post.rpcId.trim() : undefined
      const inboxId = typeof post.messageId === 'string' && post.messageId.trim() !== '' ? post.messageId.trim() : undefined
      if (isRoomIdentityCancelled(room, { inboxId, rpcId })) {
        clearDequeuedPost(round, room.id, post)
        continue
      }
      if (findRoomLedgerHandover(room.id, { inboxId, rpcId }).persisted === true) {
        clearDequeuedPost(round, room.id, post)
        continue
      }
      const pendingNativeLedger = (rpcId !== undefined || inboxId !== undefined)
        ? findMatchingRoomLedgerDispatchRecord(room.id, { inboxId, rpcId })
        : undefined
      noteRoomUserOrigin(room, viaIsIm(post.via) ? rt.captureImOrigin?.(rt.sessionOfRoom(room)) : undefined)
      const text = [post.text, ...(post.files ?? []).map(fileLine)].filter(Boolean).join('\n')
      const record = say(room, { who: 'User', text, ...(post.files === undefined ? {} : { files: post.files }), ...(post.via === undefined ? {} : { via: post.via }), ...(rpcId === undefined ? {} : { rpcId }), session: true, ...(post.eventSeq !== undefined ? { eventSeq: post.eventSeq } : {}), ...(post.eventSession !== undefined ? { eventSession: post.eventSession } : {}), ...(post.messageId !== undefined ? { messageId: post.messageId } : {}) }, post.references)
      round.userMessage = true
      round.userIdentities ??= new Set()
      for (const key of roomIdentityKeysOf({ inboxId, rpcId })) round.userIdentities.add(key)
      rt.goalUserMessage?.(room.id)
      const mentions = mentionsIn(post.text ?? '', members)
      const invite = resolveUserInvite({ members, adminId: room.admin, mode: room.mode, mentions })
      callIn(round, addressedMembers(invite, members), mentions.all || mentions.found.length > 0 ? 'the user mentioned you' : 'new message from the user', undefined, {
        ordered: invite.ordered === true,
        inviteText: post.text ?? '',
        userOriginated: true,
        ...(pendingNativeLedger !== undefined ? { ledgerDispatchSeq: pendingNativeLedger.seq } : {}),
        activitySeq: record?.seq,
      })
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
    creatingGroupSessions.clear()
    presented.clear()
    explicitCallsByExchange.clear()
    pendingLateTurnDeliveries.clear()
    pendingResumedRoomWorks.clear()
    for (const off of adoptedRoomMonitors.values()) {
      try { off() } catch { /* ignore */ }
    }
    adoptedRoomMonitors.clear()
    laterPosts.clear()
    roomStopGen.clear()
    inFlightRoomDrains.clear()
    pendingSessionHandovers.clear()
    sessionClaimedSeqs.clear()
    sessionClaimedGen.clear()
    cleanLiveRoomScans.clear()
    unpersistedRoomSupersedes.clear()
    inFlightRecoveredDispatches.clear()
    failedRoomLedgerHandovers.clear()
    pendingColdRoomReconstructions.clear()
    permanentlyUnverifiablePendingSeqs.clear()
    warnedWedgedRoomWorks.clear()
    reconstructingRoomLedger.clear()
    inFlightPreStepRoomMessages.clear()
    rewakeAfterStrippedPreStep.clear()
    for (const roomId of [...pendingRoomLedgerRetries.keys()]) clearPendingRoomLedgerRetry(roomId)
    activeRoomLedgerRecoveries.clear()
    activeStopGuards.clear()
    stoppingRoomDepth.clear()
    strippedPreStepByTurn.clear()
    roomRoundSeq.clear()
    sessionTurnSeq.clear()
    for (const waiters of sessionTurnWaiters.values()) {
      for (const wake of [...waiters]) wake()
    }
    sessionTurnWaiters.clear()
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
    const { batch, rest } = splitRoundBatch(queued)
    if (rest.length > 0) {
      laterPosts.set(room.id, [...rest, ...(laterPosts.get(room.id) ?? [])])
    }
    const controller = new AbortController()
    const holder = {
      roomId: room.id,
      slots: [],
      starting: true,
      startedAt: Date.now(),
      hasReferences: batch.some(postHasReferences),
      hasImages: batch.some(postHasImages),
      abort: controller,
      userIdentities: new Set(
        batch
          .filter(post => post?.botId === undefined && post?.kickoff !== true)
          .flatMap(post => roomIdentityKeysOf({ inboxId: post?.messageId, rpcId: post?.rpcId })),
      ),
      ...(anchor !== undefined ? { anchor } : {}),
    }
    holder.ready = new Promise((resolve) => { holder.settle = resolve })
    roomRoundSeq.set(room.id, (roomRoundSeq.get(room.id) ?? 0) + 1)
    rt.roomProgress.set(key, holder)
    rt.publishFeed?.('live', {})
    const queuedRecoveredSeqs = batch
      .map(post => post?.ledgerDispatchSeq)
      .filter(Number.isInteger)
    if (queuedRecoveredSeqs.length > 0) trackRecoveredDispatches(room.id, queuedRecoveredSeqs)
    let recoveredFinalized = false
    let openingFailed = false
    const run = runRoundFrom(room, batch, agent, key, controller.signal, holder, () => { recoveredFinalized = true })
      .catch((error) => {
        openingFailed = true
        rt.warn('ds-bot: group round in %s failed: %s', room.name, error)
      })
      .finally(() => {
        // Always release the holder's dequeued-posts lane even if opening steps (e.g.
        // imagesForGroup or the initial `rt.save()`) reject before `runRound`'s try/finally.
        sweepDequeuedPosts(holder)
        holder.settle(undefined)
        // `key` belongs to this run alone: the holder, or the round it settled into. A round
        // whose own retirement threw must not stay discoverable — `runningRound` does not
        // filter closed rounds, so a leftover entry keeps the room parked (#3778).
        const leftover = rt.roomProgress.get(key)
        if (leftover !== undefined && (leftover === holder || leftover === holder.round)) {
          rt.roomProgress.delete(key)
          rt.publishFeed?.('live', {})
        }
        if (!recoveredFinalized) {
          if (queuedRecoveredSeqs.length > 0) untrackRecoveredDispatches(room.id, queuedRecoveredSeqs)
          const roomHealthy = !controller.signal.aborted
            && !stoppedFinishing.has(room.id)
            && !disposed
            && !rt.deletingRooms?.has(room.id)
            && rt.roomOf(room.id) === room
            && rt.readOnly?.() === undefined
          if (roomHealthy) {
            const remainingLater = laterPosts.get(room.id) ?? []
            if (!openingFailed && remainingLater.length > 0 && runningRound(room.id) === undefined && !finalizing.has(room.id)) {
              if (hasBlockingPendingLedgerHead(room, remainingLater)) {
                schedulePendingRoomLedgerRetry(room.id)
                return
              }
              laterPosts.delete(room.id)
              startRound(room, remainingLater, agent)
              return
            }
            if (openingFailed && (holder.userIdentities.size > 0 || remainingLater.some(post => post?.botId === undefined && post?.kickoff !== true))) {
              pendingColdRoomReconstructions.add(room.id)
            }
            if (hasPendingRoomLedgerWork(room)) schedulePendingRoomLedgerRetry(room.id)
            else if (!inFlightRecoveredDispatches.has(room.id)) clearPendingRoomLedgerRetry(room.id)
          } else {
            const roomAlive = !disposed
              && !rt.deletingRooms?.has(room.id)
              && rt.roomOf(room.id) === room
              && rt.readOnly?.() === undefined
            if (runningRound(room.id) === undefined && !finalizing.has(room.id)) {
              const later = laterPosts.get(room.id) ?? []
              if (later.length > 0) {
                const currentStopGen = roomStopGen.get(room.id) ?? 0
                const postStopLater = roomAlive && currentStopGen > 0
                  ? later.filter(post => !isPostStoppedByRoomGen(room, post) && Number.isInteger(post?.stopGen) && post.stopGen >= currentStopGen)
                  : []
                const postStopSet = new Set(postStopLater)
                const droppedLaterSeqs = later
                  .filter(post => !postStopSet.has(post))
                  .map(post => post?.ledgerDispatchSeq)
                  .filter(Number.isInteger)
                if (droppedLaterSeqs.length > 0) untrackRecoveredDispatches(room.id, droppedLaterSeqs)
                const keptLater = later.filter(post => !postStopSet.has(post) && !isPostStoppedByRoomGen(room, post) && !Number.isInteger(post?.ledgerDispatchSeq))
                if (keptLater.length > 0) laterPosts.set(room.id, keptLater)
                else laterPosts.delete(room.id)
                if (postStopLater.length > 0) {
                  startRound(room, postStopLater, agent)
                  return
                }
              }
            }
            clearPendingRoomLedgerRetry(room.id)
          }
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

  async function runRoundFrom(room, queued, agent, key, signal, holder, onRecoveredFinalized) {
    const dispatchedState = queued.some(post => Number.isInteger(post?.ledgerDispatchSeq))
      ? dispatchedStateOf(rt.ledger?.records?.(bookOf(room.id)) ?? [])
      : undefined
    const filtered = queued.filter((post) => {
      if (isPostStoppedByRoomGen(room, post)) return false
      if (post.botId === undefined && post.kickoff !== true) {
        const rpcId = typeof post.rpcId === 'string' && post.rpcId.trim() !== '' ? post.rpcId.trim() : undefined
        const inboxId = typeof post.messageId === 'string' && post.messageId.trim() !== '' ? post.messageId.trim() : undefined
        if (Number.isInteger(post.ledgerDispatchSeq) && dispatchedState?.dispatchedAll?.has(post.ledgerDispatchSeq) === true) return false
        if (post.logged === undefined && findRoomLedgerHandover(room.id, { inboxId, rpcId }).persisted === true) return false
      }
      return true
    })
    if (queued.length > 0 && filtered.length === 0) return
    const posts = filtered.length > 0 ? filtered : [{ text: '' }]
    ensureRoomLog(room)
    for (const post of posts) {
      if (!Number.isInteger(post.logged)) continue
      const loggedRec = rt.ledger?.record?.(bookOf(room.id), post.logged)
      if (loggedRec === undefined) continue
      const alreadyInLog = room.log.some(line => (
        line.seq === loggedRec.seq
        || (typeof loggedRec.rpcId === 'string' && loggedRec.rpcId !== '' && line.rpcId === loggedRec.rpcId)
        || (typeof loggedRec.messageId === 'string' && loggedRec.messageId !== '' && line.messageId === loggedRec.messageId)
        || (Number.isInteger(loggedRec.eventSeq) && line.eventSeq === loggedRec.eventSeq && line.eventSession === loggedRec.eventSession)
      ))
      if (!alreadyInLog) {
        const line = cutLine(loggedRec)
        const at = Number.isInteger(line.seq) ? room.log.findIndex(other => Number.isInteger(other.seq) && other.seq > line.seq) : -1
        room.log = (at === -1 ? [...room.log, line] : [...room.log.slice(0, at), line, ...room.log.slice(at)]).slice(-ROOM_LOG_MAX)
      }
      if (Number.isInteger(loggedRec.seq) && loggedRec.seq > room.seq) room.seq = loggedRec.seq
    }
    // Every post this round took out of the queues is visible to admission dedup from THIS
    // moment — before the first `await` in the opening pipeline — until its child works /
    // invites are durably registered (or the round closes without ever admitting it).
    noteDequeuedPosts(holder, room.id, posts)
    for (const post of [...posts]) {
      if (post.goal === 'nudge' || post.goal === 'resume') {
        if (room.goal?.id !== post.goalId || room.goal.status !== 'active' || room.goal.idle === true) posts.splice(posts.indexOf(post), 1)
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
      if (signal.aborted || disposed || rt.deletingRooms?.has(room.id) || rt.roomOf(room.id) !== room) {
        for (const item of posts) {
          const droppedParent = item?.parentWorkId ?? item?.parentBatchKey
          if (droppedParent !== undefined) clearPendingChildRelay(droppedParent, item.exchangeId)
        }
        return
      }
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
        ...(typeof post.rpcId === 'string' && post.rpcId.trim() !== '' ? { rpcId: post.rpcId.trim() } : {}),
        ...(typeof post.messageId === 'string' && post.messageId !== '' ? { messageId: post.messageId } : {}),
        ...(post.images === undefined ? {} : { images: post.images }),
        ...(post.files === undefined ? {} : { files: post.files }),
        ...(post.references?.length > 0 ? { hasReferences: true } : {}),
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
    const escapeRegExp = str => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const countAttachmentImageReadings = (text, attachment) => {
      if (typeof text !== 'string' || text === '' || !attachment || typeof attachment !== 'object') return 0
      const labels = []
      if (typeof attachment.name === 'string' && attachment.name !== '') {
        labels.push(`"${attachment.name}"`, attachment.name)
      }
      if (typeof attachment.attachmentId === 'string' && attachment.attachmentId !== '') {
        const id = attachment.attachmentId
        labels.push(id.startsWith('sha256:') ? `sha256:${id.slice('sha256:'.length, 'sha256:'.length + 8)}` : id)
      }
      if (labels.length === 0) return 0
      const alt = labels.map(escapeRegExp).join('|')
      const re = new RegExp(`^\\[Image (?:${alt})(?: \\(read-only copy saved at [^\\n]+\\))?(?: attached[^\\n]*\\]|, read by [^\\n]+\\])$`, 'gm')
      return (text.match(re) ?? []).length
    }
    for (const post of posts.filter(item => !item.kickoff && !event(item) && Number.isInteger(item.logged) && (postHasImages(item) || (item.files?.length ?? 0) > 0))) {
      const initialLogLine = room.log.find(line => line.seq === post.logged)
      const fullBaseText = initialLogLine?.length !== undefined
        ? (enrichedLineText.get(initialLogLine) ?? rt.ledger?.record?.(bookOf(room.id), post.logged)?.text)
        : undefined
      const baseText = fullBaseText ?? initialLogLine?.text ?? post.text ?? ''
      const countByKey = new Map()
      const totalByKey = new Map()
      const keyOfAttachment = (att) => (
        typeof att?.name === 'string' && att.name !== ''
          ? `name:${att.name}`
          : (typeof att?.attachmentId === 'string' && att.attachmentId !== '' ? `id:${att.attachmentId}` : '')
      )
      const hasAttachmentIdMatch = (text, att) => {
        if (typeof text !== 'string' || text === '' || typeof att?.attachmentId !== 'string' || att.attachmentId === '') return false
        const id = att.attachmentId
        const idTokens = id.startsWith('sha256:')
          ? [id, id.slice('sha256:'.length, 'sha256:'.length + 8), id.slice('sha256:'.length)]
          : [id]
        return idTokens.some((tok) => {
          const re = new RegExp(`^\\[Image [^\\n]*${escapeRegExp(tok)}[^\\n]*(?: attached[^\\n]*\\]|, read by [^\\n]+\\])$`, 'm')
          return re.test(text)
        })
      }
      if (Array.isArray(post.images)) {
        for (const att of post.images) {
          const key = keyOfAttachment(att)
          if (key !== '') totalByKey.set(key, (totalByKey.get(key) ?? 0) + 1)
        }
      }
      const missingImageAttachments = Array.isArray(post.images) && post.images.length > 0 && typeof rt.imagesForGroup === 'function'
        ? post.images.filter((att) => {
            if (hasAttachmentIdMatch(baseText, att)) return false
            const key = keyOfAttachment(att)
            if (key === '') return true
            if (!countByKey.has(key)) countByKey.set(key, countAttachmentImageReadings(baseText, att))
            // Only skip by filename when every attachment sharing that filename already has a
            // header in `baseText`; when duplicate-named images are partially read without an
            // attachmentId/saved-path match, re-query them all and deduplicate by exact text so
            // reverse-ordered partial readings never leave an earlier image unread.
            return countByKey.get(key) < (totalByKey.get(key) ?? 1)
          })
        : []
      const readings = missingImageAttachments.length > 0 ? await rt.imagesForGroup(missingImageAttachments, rt.sessionOfRoom(room)) : []
      if (signal.aborted || disposed || rt.deletingRooms?.has(room.id) || rt.roomOf(room.id) !== room) {
        for (const item of posts) {
          const droppedParent = item?.parentWorkId ?? item?.parentBatchKey
          if (droppedParent !== undefined) clearPendingChildRelay(droppedParent, item.exchangeId)
        }
        return
      }
      const missingReadings = (Array.isArray(readings) ? readings : []).filter(r => typeof r === 'string' && r !== '' && !baseText.includes(r))
      const missingFiles = (Array.isArray(post.files) ? post.files : []).map(fileLine).filter(summary => !baseText.includes(summary))
      if (missingReadings.length === 0 && missingFiles.length === 0) continue
      const enrichedText = [baseText, ...missingReadings, ...missingFiles].filter(Boolean).join('\n')
      const currentLogIndex = room.log.findIndex(line => line.seq === post.logged)
      if (currentLogIndex !== -1) {
        const updatedLine = { ...room.log[currentLogIndex], text: enrichedText }
        delete updatedLine.length
        const cut = cutLine(updatedLine, enrichedText)
        if (cut.length !== undefined) enrichedLineText.set(cut, enrichedText)
        room.log[currentLogIndex] = cut
      }
    }
    await rt.save()
    if (signal.aborted || disposed || rt.deletingRooms?.has(room.id) || rt.roomOf(room.id) !== room) {
      for (const item of posts) {
        const droppedParent = item?.parentWorkId ?? item?.parentBatchKey
        if (droppedParent !== undefined) clearPendingChildRelay(droppedParent, item.exchangeId)
      }
      return
    }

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
      startedAt: holder.startedAt,
      members: room.members,
      startSeq,
      goalRevision: room.goal?.revision,
      ...(hasUserPost ? { userMessage: true } : {}),
      ...(kickoff ? { kickoff: true } : {}),
      ...(goalNudge ? { goalNudge: true } : {}),
      ...(goalResume ? { goalResume: true } : {}),
      ...(stoppedOnly ? { stoppedOnly: true } : {}),
      ...(references.length > 0 ? { references, shown: [] } : {}),
      ...(posts.some(postHasImages) ? { hasImages: true } : {}),
      slots: [],
      batches: 0,
      from: startSeq,
      ...(holder.anchor !== undefined ? { anchor: holder.anchor } : {}),
      userIdentities: new Set(
        userPosts.flatMap(post => roomIdentityKeysOf({ inboxId: post.messageId, rpcId: post.rpcId })),
      ),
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
      const externalInvite = kind === 'invite' && namedExternalPost(post)
      if (externalInvite) {
        await lineWrites.get(lineWriteKey(room, afterSeq - 1))?.catch(() => {})
        if (signal.aborted || disposed || rt.deletingRooms?.has(room.id) || rt.roomOf(room.id) !== room) {
          for (const slot of round.slots) finishExternalInvites(room.id, slot, 'stopped')
          return
        }
      }
      // A post deduped at admission carries its final speaker outcome: its deduped members
      // are never woken, however long the post queued, and nothing is scanned or merged
      // a second time (the admission-time merge is the single one).
      const admissionDuplicateIds = post.dedupAdmitted === true ? new Set((post.dedupDuplicateIds ?? []).filter(Boolean)) : undefined
      const doneBotsForPost = Number.isInteger(post.ledgerDispatchSeq)
        ? dispatchedState?.dispatchedBots?.get(post.ledgerDispatchSeq)
        : undefined
      const skipSpeakerIds = doneBotsForPost === undefined || doneBotsForPost.size === 0
        ? post.skipSpeakerIds
        : new Set([...(post.skipSpeakerIds ?? []), ...doneBotsForPost])
      const speakers = (admissionDuplicateIds === undefined
        ? opened.speakers
        : opened.speakers.filter(peer => !admissionDuplicateIds.has(peer.id)))
        .filter(peer => !(skipSpeakerIds?.has?.(peer.id)))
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
          callIn(round, deduped.speakers, postNote ?? 'new message in the group', undefined, { ordered, inviteText: post.fullText ?? post.text ?? '', invitePosterId: poster.id, activitySeq: afterSeq - 1, externalInvite })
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
          const userMentions = userPost(post) ? mentionsIn(post.text ?? '', everyone, post.references) : undefined
          const fallbackNote = userMentions !== undefined
            ? (userMentions.all || userMentions.found.length > 0 ? 'the user mentioned you' : 'new message from the user')
            : 'new message in the group'
          const postRpcId = typeof post.rpcId === 'string' && post.rpcId.trim() !== '' ? post.rpcId.trim() : undefined
          const postInboxId = typeof post.messageId === 'string' && post.messageId.trim() !== '' ? post.messageId.trim() : undefined
          const pendingNativeLedger = !Number.isInteger(post.ledgerDispatchSeq) && userPost(post) && (postRpcId !== undefined || postInboxId !== undefined)
            ? findMatchingRoomLedgerDispatchRecord(room.id, { inboxId: postInboxId, rpcId: postRpcId })
            : undefined
          const effectiveLedgerSeq = Number.isInteger(post.ledgerDispatchSeq) ? post.ledgerDispatchSeq : pendingNativeLedger?.seq
          callIn(round, speakers, postNote ?? fallbackNote, undefined, {
            ordered,
            inviteText: post.fullText ?? post.text ?? '',
            activitySeq: afterSeq - 1,
            externalInvite,
            ...(poster !== undefined ? { invitePosterId: poster.id } : {}),
            ...(userPost(post) || post.goal === 'draft' || post.goal === 'resume' ? { userOriginated: true } : {}),
            ...(Number.isInteger(effectiveLedgerSeq) ? { ledgerDispatchSeq: effectiveLedgerSeq } : {}),
          })
          if (poster !== undefined && rt.isAdminOf(room, poster.id)) {
            for (const member of speakers) rt.goalTaskWorking?.(room.id, member.id)
          }
          if (poster !== undefined) expandScopedReports(room.id, poster.id, speakers)
        }
      } else if (Number.isInteger(post.ledgerDispatchSeq) && (skipSpeakerIds === undefined || skipSpeakerIds.size === 0)) {
        markRoomLedgerDispatched(room, post.ledgerDispatchSeq, { all: true })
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
    holder.round = round
    holder.settle(round)
    // The round's retirement and the release of `finalizing` must both happen on every path,
    // so the whole round runs inside this try/finally (#3778).
    try {
      try {
        await runRound(room, round, signal, agent)
      } catch (error) {
        rt.warn('ds-bot: group round in %s stopped: %s', room.name, error)
      } finally {
        try {
          // Invites this round never consumed (a member left, its Session failed, or the round
          // ended before the slot spoke) are no execution at all: their entries retire with the
          // round instead of blocking later admissions forever.
          dropRoundInvites(round)
          for (const slot of round.slots) {
            if (signal.aborted || !inviteAwaitsTurn(slot) || !externalInviteByExchange(slot.exchangeId)) {
              finishExternalInvites(room.id, slot, 'stopped')
            }
          }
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
        } finally {
          // Retire whatever the steps above did: `runningRound` does not filter closed rounds,
          // so an entry left behind keeps the room parked until the host restarts (#3778).
          finalizing.add(room.id)
          rt.roomProgress.delete(key)
        }
        round.to = room.seq
        const roundUserIdentities = round.userIdentities instanceof Set ? [...round.userIdentities] : []
        rt.ledger.append(bookOf(room.id), {
          event: 'round',
          from: round.from,
          to: round.to,
          ...(typeof holder?.anchor === 'string' && holder.anchor !== '' ? { anchor: holder.anchor } : {}),
          userIdentities: roundUserIdentities,
          passed: round.passed,
          failed: round.failed,
          ...(signal.aborted ? { stopped: true } : {}),
          time: Date.now(),
        })
      }
      if (signal.aborted) {
        for (const turn of round.started) {
          dropLateTurnDelivery(turn.exchangeId)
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
      onRecoveredFinalized?.()
      const recoveredSeqs = [...new Set(
        [...(Array.isArray(queued) ? queued : []), ...posts]
          .map(post => post?.ledgerDispatchSeq)
          .filter(Number.isInteger),
      )]
      if (recoveredSeqs.length > 0) untrackRecoveredDispatches(room.id, recoveredSeqs)
      finalizing.delete(room.id)
      const later = laterPosts.get(room.id) ?? []
      const stopped = stoppedFinishing.delete(room.id)
      const roomAlive = !disposed
        && !rt.deletingRooms?.has(room.id)
        && rt.roomOf(room.id) === room
        && rt.readOnly?.() === undefined
      const recoveredSeqSet = recoveredSeqs.length > 0 ? new Set(recoveredSeqs) : undefined
      const hasUnfinishedRecoveredSeq = recoveredSeqSet !== undefined
        && pendingRoomLedgerDispatches(room).some(item => recoveredSeqSet.has(item.record.seq))
      const blockedByPendingHead = hasUnfinishedRecoveredSeq || (!signal.aborted && !stopped && later.length > 0 && hasBlockingPendingLedgerHead(room, later))
      if (!signal.aborted && !stopped && !disposed && !blockedByPendingHead && later.length > 0 && rt.roomOf(room.id) === room) {
        laterPosts.delete(room.id)
        startRound(room, later, agent)
      } else if (!signal.aborted && !stopped && roomAlive && blockedByPendingHead) {
        // Keep `laterPosts` intact in FIFO order behind partially delivered recovered record(s)
        // whose remaining member(s) are still pending/unreadable, and retry them before draining.
        schedulePendingRoomLedgerRetry(room.id, { resetBackoff: true })
        rt.publishFeed?.('live', {})
        void settleRoomReports(room.id).catch(error => rt.warn('ds-bot: settling reports in %s failed: %s', room.name, error))
      } else {
        const currentStopGen = roomStopGen.get(room.id) ?? 0
        const postStopLater = roomAlive && (signal.aborted || stopped) && currentStopGen > 0
          ? later.filter(post => !isPostStoppedByRoomGen(room, post) && Number.isInteger(post?.stopGen) && post.stopGen >= currentStopGen)
          : []
        const postStopSet = new Set(postStopLater)
        const droppedLaterSeqs = later
          .filter(post => !postStopSet.has(post))
          .map(post => post?.ledgerDispatchSeq)
          .filter(Number.isInteger)
        if (droppedLaterSeqs.length > 0) untrackRecoveredDispatches(room.id, droppedLaterSeqs)
        const keptLater = later.filter(post => !postStopSet.has(post) && !isPostStoppedByRoomGen(room, post) && !Number.isInteger(post?.ledgerDispatchSeq))
        if (keptLater.length > 0) laterPosts.set(room.id, keptLater)
        else laterPosts.delete(room.id)
        if (postStopLater.length > 0) {
          startRound(room, postStopLater, agent)
        } else if (!disposed) {
          if (!signal.aborted && !stopped && roomAlive) {
            if (hasPendingRoomLedgerWork(room)) schedulePendingRoomLedgerRetry(room.id, { resetBackoff: true })
            else if (!inFlightRecoveredDispatches.has(room.id)) clearPendingRoomLedgerRetry(room.id)
          } else {
            clearPendingRoomLedgerRetry(room.id)
          }
          rt.publishFeed?.('live', {})
          void settleRoomReports(room.id).catch(error => rt.warn('ds-bot: settling reports in %s failed: %s', room.name, error))
        }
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
      for (const post of queued) {
        if (post?.botId === undefined) {
          clearFailedRoomLedgerHandover(room.id, { inboxId: post?.messageId, rpcId: post?.rpcId })
        }
      }
      rt.ledger.append(bookOf(room.id), { event: 'anchor', id: anchor, from, time: Date.now() })
      const running = runningRound(room.id)
      if (running !== undefined) await joinRound(room, running, queued, exec.agent)
      else if (finalizing.has(room.id)) laterPosts.set(room.id, [...(laterPosts.get(room.id) ?? []), ...queued])
      else if (hasBlockingPendingLedgerHead(room, queued)) {
        laterPosts.set(room.id, [...(laterPosts.get(room.id) ?? []), ...queued])
        schedulePendingRoomLedgerRetry(room.id)
      } else {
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
          const book = bookOf(room.id)
          const all = rt.ledger.records(book)
          const { legacySkippedAll } = dispatchedStateOf(all)
          const legacyUserEvents = collectLegacyUserEventSeqs(book, all)
          const collected = []
          for (let i = all.length - 1; i >= 0; i -= 1) {
            const record = all[i]
            if (!memberLine(record) || !Number.isInteger(record.seq) || record.seq >= before) continue
            if (isLegacyColdDuplicateRecord(record, legacySkippedAll, legacyUserEvents)) continue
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
          const allRecords = rt.ledger.records(book)
          const { legacySkippedAll } = dispatchedStateOf(allRecords)
          const legacyUserEvents = collectLegacyUserEventSeqs(book, allRecords)
          for (let seq = lines[0].seq - 1; seq >= oldestLedgerSeq; seq -= 1) {
            const record = bySeq.get(seq)
            if (record !== undefined && memberLine(record) && !isLegacyColdDuplicateRecord(record, legacySkippedAll, legacyUserEvents)) {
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
    const { imOrigin, callerOrigin, called, externalInviteReply, ...postExtra } = extra
    const stopGen = roomStopGen.get(room.id) ?? 0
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
          const write = lineWrites.get(lineWriteKey(room, record.seq)) ?? rt.ledger.written?.(bookOf(room.id))
          try {
            await write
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
          const deferExternalToNextRound = postExtra.externalPost === true
            && !isVisibleRoute(postExtra.route)
            && live !== undefined
            && (
              !canRoundAdmitNewUserLine(live)
              || (laterPosts.get(room.id)?.length ?? 0) > 0
              || hasBlockingPendingLedgerHead(room)
            )
          if (!noticeOnly && (running.closed || live === undefined || live !== running || live.closed === true || deferExternalToNextRound)) {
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
            return externalInviteReply ? { seq: record.seq } : undefined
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
    const hasAnchor = typeof rt.ledger.hasAnchor === 'function'
      ? rt.ledger.hasAnchor(bookOf(room.id))
      : rt.ledger.records(bookOf(room.id)).some(record => record.event === 'anchor')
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

    const tracksRelay = externalInviteReply === true || postExtra.reportBack === true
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
      if (externalInviteReply) {
        const record = appendLine(room, {
          who: sender.name,
          botId: sender.id,
          exchangeId,
          text: [text, ...files.map(fileLine)].filter(Boolean).join('\n'),
          route: postExtra.route,
          ...(files.length > 0 ? { files } : {}),
          ...(presented.length > 0 ? { presented } : {}),
          ...(postExtra.claims === undefined ? {} : { claims: postExtra.claims }),
          ...(postExtra.changes === undefined ? {} : { changes: postExtra.changes }),
          ...(postExtra.duration === undefined ? {} : { duration: postExtra.duration }),
        }, undefined, { called })
        try {
          await lineWrites.get(lineWriteKey(room, record.seq))
        } catch (error) {
          sayUnsaved(room, error)
          throw error
        }
        drawLine(room, record)
        if ((roomStopGen.get(room.id) ?? 0) !== stopGen || rt.roomOf(room.id) !== room) {
          roomRelayTaken(room.id, exchangeId)
          return undefined
        }
        postExtra.logged = record.seq
      }
      const msg = createUserMessage({
        content: [{ type: 'text', text: `[Group post from ${sender.name}]\n${text}` }, ...files.map(attachment => ({ type: 'file', attachment }))],
        source: { kind: SOURCE_KIND, form: 'relay', role: 'post', exchangeId, stopGen: roomStopGen.get(room.id) ?? 0, senderName: sender.name, senderSessionId: sender.id, roomId: room.id, ...(openingBotPost ? { openingPost: true } : {}), ...postExtra },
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
    return coldDuplicate ? { duplicate: true } : externalInviteReply ? { seq: postExtra.logged } : undefined
  }
  rt.postToRoom = postToRoom

  async function lateRoomReply(sessionId, info, reply, { shown = false, toolCount = 0, turn, duration, steps = '' } = {}) {
    const owner = rt.groupOwners.get(sessionId)
    const room = rt.roomOf(owner?.roomId ?? info.roomId)
    const member = rt.botOf(owner?.botId)
    if (room === undefined || member === undefined || !room.members.includes(member.id)) {
      if (info?.exchangeId !== undefined) finishLateRoomExchange(info.exchangeId)
      return
    }
    finalizeLateTurnDelivery(info?.exchangeId)
    enterLate(room.id)
    let keepExplicit = false
    const externalInviteReply = externalInviteByExchange(info?.exchangeId) !== undefined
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
        finishExternalInviteExchange(info?.exchangeId, outcome, postedSeq)
        if (postedSeq !== undefined) await rt.save()
      } else if (!isPass(text) || hasFiles || (externalInviteReply && changes !== undefined)) {
        const posted = await postToRoom(room, member, isPass(text) ? '' : text, {
          late: true,
          externalInviteReply,
          called: explicitCalls,
          route: askedBy ? roomResult(askedBy) : roomVisible(),
          ...(askedBy ? { askedBy } : {}),
          ...delivered,
          ...(claims === undefined ? {} : { claims }),
          ...(changes === undefined ? {} : { changes }),
          ...(duration === undefined ? {} : { duration }),
        })
        finishExternalInviteExchange(info?.exchangeId, 'done', posted?.seq)
      } else if (changes !== undefined) {
        await postToRoom(room, member, '', {
          late: true,
          done: true,
          quiet: true,
          route: roomVisible(),
          changes,
        })
      } else if (externalInviteReply) {
        finishExternalInviteExchange(info.exchangeId, 'done')
      }
    } catch (error) {
      finishExternalInviteExchange(info?.exchangeId, 'failed')
      throw error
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

  const snapshotMemberStopScope = (room, botId, entryRound) => {
    const sessionId = rt.own(room?.sessions, botId)
    const childIds = sessionId !== undefined ? (rt.descendantSubagentIds?.(sessionId) ?? []) : []
    const liveEntry = sessionId !== undefined ? rt.live.get(sessionId) : undefined
    const turn = liveEntry?.turn
    const since = liveEntry?.since
    const entryRoomRoundSeq = roomRoundSeq.get(room.id) ?? 0
    const entrySessionTurnSeq = sessionId !== undefined ? (sessionTurnSeq.get(sessionId) ?? 0) : 0
    const childIdSet = new Set(childIds.filter(id => typeof id === 'string' && id !== ''))
    const subRunning = sessionId !== undefined && (rt.hasSubagents?.(sessionId) === true || childIdSet.size > 0)
    const taskRunning = rt.hasRoomTasks?.(room.id, botId) === true
    const workIds = new Set(listActiveRoomWorks(room.id, { botId }).map(w => w.workId))
    for (const slot of entryRound?.slots ?? []) {
      if (slot?.id === botId && typeof slot.workId === 'string' && slot.workId !== '') {
        workIds.add(slot.workId)
      }
    }
    const jobIds = new Set(
      sessionId !== undefined
        ? [
          ...(rt.runningJobs?.(sessionId) ?? []),
          ...childIds.flatMap(childId => rt.runningJobs?.(childId) ?? []),
        ]
          .map(job => job?.id)
          .filter(id => typeof id === 'string' && id !== '')
        : [],
    )
    const jobsRunning = jobIds.size > 0
    const approvalIds = new Set(
      sessionId !== undefined
        ? (rt.approvalsView?.() ?? [])
          .filter((item) => {
            const raw = rt.approvalById?.(item.id)
            return raw?.lineageSessionIds?.includes(sessionId) === true
              || item.sessionId === sessionId
              || item.ownerSessionId === sessionId
          })
          .map(item => item.id)
          .filter(id => typeof id === 'string' && id !== '')
        : [],
    )
    const approvalsPending = approvalIds.size > 0 || (sessionId !== undefined && (
      rt.waitsForApproval?.(sessionId) === true
      || childIds.some(childId => rt.waitsForApproval?.(childId) === true)
    ))
    const secretRequestIds = new Set(
      (rt.own(rt.state?.secretRequests, botId) ?? [])
        .filter(r => r?.roomId === room.id && (r.status === 'pending' || r.answerPending === true))
        .map(r => r.id)
        .filter(id => typeof id === 'string' && id !== ''),
    )
    const active = turn !== undefined
      || (sessionId !== undefined && rt.effortReplayTurn?.(sessionId) !== undefined)
      || subRunning
      || taskRunning
      || workIds.size > 0
      || jobsRunning
      || approvalsPending
      || secretRequestIds.size > 0
    return {
      active,
      entryRound,
      entryRoomRoundSeq,
      entrySessionTurnSeq,
      sessionId,
      turn,
      since,
      subRunning,
      childIds: childIdSet,
      taskRunning,
      workIds,
      jobsRunning,
      jobIds,
      approvalsPending,
      approvalIds,
      secretRequestIds,
    }
  }

  async function stopMemberWork(roomId, botId, { wake = true, scope } = {}) {
    await rt.load()
    const room = rt.roomOf(roomId)
    const member = rt.botOf(botId)
    if (room === undefined || member === undefined) return false
    const target = scope ?? snapshotMemberStopScope(room, botId)
    // Direct member stop parks any active goal synchronously at stop entry (matching
    // `stopRoomWork`), so partial failures still park it while post-stop messages wake it.
    const goalParkSave = wake ? rt.goalUserStopped?.(room.id) : undefined
    const sessionId = target.sessionId ?? rt.own(room?.sessions, botId)
    const {
      entryRoomRoundSeq,
      entrySessionTurnSeq,
      turn: targetTurn,
      since: targetSince,
      subRunning,
      childIds: targetChildIds,
      taskRunning,
      workIds: targetWorkIds,
      jobsRunning,
      jobIds: targetJobIds,
      approvalsPending,
      approvalIds: targetApprovalIds,
      secretRequestIds: targetSecretRequestIds,
    } = target
    const turnRunning = targetTurn !== undefined && targetTurn !== rt.effortReplayTurn?.(sessionId)
    const stoppedReplay = sessionId !== undefined && rt.cancelEffortReplay?.(sessionId)
    const hasOpenWork = targetWorkIds.size > 0
    const isSameTargetTurn = () => {
      if (targetTurn === undefined || sessionId === undefined) return false
      const cur = rt.live.get(sessionId)
      if (cur === undefined || cur.turn === undefined) return false
      if (cur.turn !== targetTurn) return false
      if (targetSince !== undefined && cur.since !== undefined && cur.since !== targetSince) return false
      if ((sessionTurnSeq.get(sessionId) ?? 0) > entrySessionTurnSeq) return false
      return true
    }
    const hasNewerTurnOnSession = () => {
      if (sessionId === undefined) return false
      if ((sessionTurnSeq.get(sessionId) ?? 0) > entrySessionTurnSeq) return true
      const cur = rt.live.get(sessionId)
      if (cur === undefined || cur.turn === undefined) return false
      if (targetTurn === undefined) return true
      return cur.turn !== targetTurn || (targetSince !== undefined && cur.since !== undefined && cur.since !== targetSince)
    }
    const isTakenOver = () => (
      hasNewerTurnOnSession()
      || (roomRoundSeq.get(room.id) ?? 0) > entryRoomRoundSeq
      || (scope !== undefined && runningRound(room.id) !== undefined && runningRound(room.id) !== scope.entryRound)
    )
    const closePrivateRequests = () => {
      if (isTakenOver()) {
        if (targetSecretRequestIds.size === 0 && targetWorkIds.size === 0) return false
        return rt.cancelStoppedGroupSecretRequests?.(room.id, botId, {
          includeDirect: targetSecretRequestIds.size > 0,
          requestIds: targetSecretRequestIds,
          workIds: targetWorkIds,
        }) === true
      }
      return rt.cancelStoppedGroupSecretRequests?.(room.id, botId, { includeDirect: true }) === true
    }
    if (!turnRunning && !stoppedReplay && !subRunning && !taskRunning && !hasOpenWork && !jobsRunning && !approvalsPending) {
      const liveMemberSession = sessionId !== undefined ? ctx.get?.('agents')?.get?.(sessionId)?.session : undefined
      if (!closePrivateRequests()) {
        if (sessionId !== undefined) await rt.stopSubagents?.(sessionId, { flushOnly: true })
        if (liveMemberSession !== undefined) {
          await ensureSessionInboxFlushed(ctx, liveMemberSession, {
            markDirty: false,
            label: `cancelled member inbox in ${room.name}`,
          })
        }
        if (goalParkSave !== undefined) await goalParkSave
        return false
      }
      await rt.save()
      if (sessionId !== undefined) await rt.stopSubagents?.(sessionId, { flushOnly: true })
      if (liveMemberSession !== undefined) {
        await ensureSessionInboxFlushed(ctx, liveMemberSession, {
          markDirty: false,
          label: `cancelled member inbox in ${room.name}`,
        })
      }
      if (goalParkSave !== undefined) await goalParkSave
      if (wake) {
        void settleRoomReports(room.id).catch(error => rt.warn('ds-bot: group report settle failed: %s', error))
      }
      return true
    }
    if (!isTakenOver()) clearPresented(room.id, botId)
    let cancelError
    if (sessionId !== undefined) {
      // 1. Stop active parent and subagent turns first so no running turn can spawn
      //    new jobs or approvals mid-cleanup, preserving #2725's ask_back handling.
      //    Re-verify the exact turn identity across `await rt.resolveAgent(sessionId)`
      //    so an older stop never cancels a brand-new post-stop turn reusing `sessionId`.
      if (turnRunning && isSameTargetTurn()) {
        try {
          const agent = await rt.resolveAgent(sessionId)
          if (isSameTargetTurn()) {
            const info = rt.live.get(sessionId)?.info
            if (
              !wake
              && info?.role === 'ask_back'
              && info.coordWorkId !== undefined
              && (scope === undefined || targetWorkIds.has(info.coordWorkId))
            ) {
              writableDb()?.stopWork(info.coordWorkId, { reason: 'Stopped in group' })
            }
            const inboxBefore = (agent.inbox?.nextStep?.length ?? 0) + (agent.inbox?.nextTurn?.length ?? 0)
            agent.cancel({ kind: 'user' })
            const inboxAfter = (agent.inbox?.nextStep?.length ?? 0) + (agent.inbox?.nextTurn?.length ?? 0)
            if (inboxBefore > 0 && inboxAfter < inboxBefore) {
              markSessionInboxDirty(agent.session)
            }
            if (wake && info?.role === 'ask_back') await abortRoomClarification(sessionId, info)
          }
        } catch (error) {
          cancelError = error
        }
      }
      if (!isTakenOver()) {
        await rt.stopSubagents?.(sessionId)
      } else if (targetChildIds.size > 0) {
        await rt.stopSubagents?.(sessionId, { childIds: targetChildIds })
      }
      // 2. Kill running background shell jobs, clean queued `tool-jobs` inbox notices,
      //    and cancel pending approvals for the member's session lineage. Once a newer turn
      //    or round has started (even if it already ended), restrict cleanup strictly to
      //    exact pre-stop IDs so post-stop background jobs/approvals/subagents survive.
      if (!isTakenOver()) {
        await rt.stopSessionJobs?.(sessionId, 'stopped in group')
      } else if (targetJobIds.size > 0) {
        await rt.stopSessionJobs?.(sessionId, 'stopped in group', { jobIds: targetJobIds })
      }
      if (!isTakenOver()) {
        rt.cancelApprovals?.(sessionId)
      } else if (targetApprovalIds.size > 0) {
        rt.cancelApprovals?.(sessionId, { approvalIds: targetApprovalIds })
      }
    }
    if (taskRunning && !isTakenOver()) await rt.stopMemberRoomTasks?.(roomId, botId, 'stopped in group')
    if (sessionId !== undefined) {
      // 3. Final sweep for any job/approval/tool-jobs notice that raced in across awaits.
      if (!isTakenOver()) {
        await rt.stopSessionJobs?.(sessionId, 'stopped in group')
      } else if (targetJobIds.size > 0) {
        await rt.stopSessionJobs?.(sessionId, 'stopped in group', { jobIds: targetJobIds })
      }
      if (!isTakenOver()) {
        rt.cancelApprovals?.(sessionId)
      } else if (targetApprovalIds.size > 0) {
        rt.cancelApprovals?.(sessionId, { approvalIds: targetApprovalIds })
      }
    }
    if (cancelError !== undefined) throw cancelError
    await stoppedReplay
    const takenOverByNewTurn = isTakenOver()
    if (!takenOverByNewTurn) {
      rt.goalTaskReset?.(roomId, botId, 'Stopped by the user', { keepIdle: true })
      rt.blockTasks?.(roomId, botId, { cause: 'stopped' })
    }
    if (wake) {
      const closedPrivate = closePrivateRequests()
      if (!takenOverByNewTurn) {
        const { usedFirstPost } = await exitMemberRoomCalls(room, botId, {
          member,
          outcome: 'stopped',
          firstPost: () => ({ text: '', extra: { late: true, stopped: true } }),
        })
        if (!usedFirstPost) {
          say(room, { who: member.name, botId: member.id, kind: 'stopped', text: '' })
          await rt.save()
        }
      } else if (closedPrivate) {
        await rt.save()
      }
    } else {
      const handle = writableDb()
      if (handle !== null && targetWorkIds.size > 0) {
        for (const work of listActiveRoomWorks(room.id, { botId })) {
          if (!targetWorkIds.has(work.workId)) continue
          handle.stopWork(work.workId, { reason: 'Stopped in group' })
        }
      }
      const closedPrivate = closePrivateRequests()
      if (!takenOverByNewTurn) {
        say(room, { who: member.name, botId: member.id, kind: 'stopped', text: '' })
        await rt.save()
      } else if (closedPrivate) {
        await rt.save()
      }
    }
    const liveMemberSession = sessionId !== undefined ? ctx.get?.('agents')?.get?.(sessionId)?.session : undefined
    if (liveMemberSession !== undefined) {
      await ensureSessionInboxFlushed(ctx, liveMemberSession, {
        markDirty: false,
        label: `cancelled member inbox in ${room.name}`,
      })
    }
    if (goalParkSave !== undefined) await goalParkSave
    if (wake) {
      void settleRoomReports(room.id).catch(error => rt.warn('ds-bot: group report settle failed: %s', error))
    }
    return true
  }
  rt.stopMemberWork = stopMemberWork

  async function cancelRoomQueues(room, { bumpGen = true, stopGenLimit, skipMemberFlushIds } = {}) {
    if (bumpGen) bumpRoomStopGen(room.id)
    const isFreshPostStopBotPost = (post) => (
      Number.isInteger(stopGenLimit)
      && Number.isInteger(post?.stopGen)
      && post.stopGen >= stopGenLimit
    )
    const cancelPending = (list) => {
      const kept = []
      for (const post of list) {
        if (isBotPendingPost(post) && !isFreshPostStopBotPost(post)) {
          rememberStoppedRelay(post.exchangeId)
          rememberStoppedRelay(post.reportId)
          stoppedDequeuedPosts.add(post)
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
    for (const byRoom of inflightDequeuedPosts.values()) {
      const list = byRoom.get(room.id)
      if (!Array.isArray(list) || list.length === 0) continue
      for (const post of list) {
        if (isBotPendingPost(post) && !isFreshPostStopBotPost(post)) {
          rememberStoppedRelay(post.exchangeId)
          rememberStoppedRelay(post.reportId)
          stoppedDequeuedPosts.add(post)
        }
      }
    }
    let roomAgent
    try {
      roomAgent = await rt.resolveAgent(rt.sessionOfRoom(room))
    } catch {}
    if (roomAgent === undefined) {
      roomAgent = ctx.get?.('agents')?.get?.(rt.sessionOfRoom(room))
    }
    let roomInboxChanged = false
    if (typeof roomAgent?.inbox?.remove === 'function') {
      for (const lane of [roomAgent.inbox.nextStep, roomAgent.inbox.nextTurn]) {
        for (const message of Array.from(lane ?? [])) {
          const src = message?.source
          if (isFreshPostStopBotPost(src)) continue
          const cancelable = src?.kind === SOURCE_KIND
            && ((src.role === 'post' && src.stopped !== true) || (src.role === 'goal' && src.goal !== 'draft'))
          if (!cancelable) continue
          rememberStoppedRelay(src.exchangeId)
          rememberStoppedRelay(src.reportId)
          if (roomAgent.inbox.remove(message.id) !== false) roomInboxChanged = true
        }
      }
      if (pruneCommittedRoomInbox(room, roomAgent) > 0) roomInboxChanged = true
    }
    const flushErrors = []
    if (roomAgent?.session !== undefined) {
      try {
        await ensureSessionInboxFlushed(ctx, roomAgent.session, {
          markDirty: roomInboxChanged,
          label: `cancelled room relays in ${room.name}`,
        })
      } catch (error) {
        flushErrors.push(error)
      }
    }
    const liveAgents = ctx.get?.('agents')
    if (typeof liveAgents?.get === 'function') {
      for (const botId of room.members ?? []) {
        for (const sid of memberSessionIdsForRoom(room, botId)) {
          const liveMember = liveAgents.get(sid)
          if (liveMember === undefined) continue
          const prunedMember = pruneCancelledMemberRoomInbox(room.id, botId, liveMember) > 0
          if (!skipMemberFlushIds?.has(botId)) {
            try {
              await rt.stopSubagents?.(sid, { flushOnly: true })
            } catch (error) {
              flushErrors.push(error)
            }
          }
          if (liveMember.session !== undefined && (prunedMember || !skipMemberFlushIds?.has(botId))) {
            try {
              await ensureSessionInboxFlushed(ctx, liveMember.session, {
                markDirty: prunedMember,
                label: `cancelled member inbox in ${room.name}`,
              })
            } catch (error) {
              flushErrors.push(error)
            }
          }
        }
      }
    }
    if (flushErrors.length > 0) throw flushErrors[0]
  }

  async function stopOtherRoomWork(roomId, keepBotId) {
    await rt.load()
    const room = rt.roomOf(roomId)
    if (room === undefined) return false
    const running = runningRound(room.id)
    let cancelledLedger = false
    if (running !== undefined && Array.isArray(running.slots)) {
      for (const slot of running.slots) {
        if (slot.id === keepBotId || slot.status !== 'waiting') continue
        slot.status = 'cancelled'
        if (slot.ledgerDispatchSeqs?.size > 0) cancelledLedger = true
        markSlotLedgerDispatched(room, slot, { cancelled: true })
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
    try {
      await cancelRoomQueues(room)
    } catch (error) {
      rt.warn('ds-bot: flushing cancelled room queues in %s failed: %s', room.name, error)
    }
    if (cancelledLedger) {
      try { await rt.ledger.written?.(bookOf(room.id)) } catch {}
    }
    return stopped
  }
  rt.stopOtherRoomWork = stopOtherRoomWork

  // Independently cancels EVERY uncompleted ledger-owned user dispatch in `room`, including
  // active/waiting slots, in-flight drains, in-flight recovered dispatches, `laterPosts`,
  // and `roomInbox` entries (unlike `pendingRoomLedgerDispatches`, which only lists items
  // currently eligible for recovery).
  const cancelAllPendingRoomLedgerDispatches = (
    room,
    { extraRoomEvents, cancelWrites, scope, excludeKeys, coldOnly = false, targetRound, hasTargetRound = false } = {},
  ) => {
    if (room === undefined) return 0
    pendingColdRoomReconstructions.delete(room.id)
    if (scope === undefined && excludeKeys === undefined && !coldOnly) {
      permanentlyUnverifiablePendingSeqs.delete(room.id)
    }
    const book = bookOf(room.id)
    const hasBook = typeof rt.ledger?.hasBook !== 'function' || rt.ledger.hasBook(book)
    const records = hasBook ? (rt.ledger?.records?.(book) ?? []) : []
    const needsSeqLookup = scope !== undefined || excludeKeys !== undefined
    const recordsBySeq = needsSeqLookup
      ? new Map(records.filter(r => r !== null && typeof r === 'object' && r.event === undefined && Number.isInteger(r.seq)).map(r => [r.seq, r]))
      : undefined
    const isExcludedIdentity = (identity) => (
      excludeKeys !== undefined && roomIdentityKeysOf(identity).some(k => excludeKeys.has(k))
    )
    const inIdentityScope = (identity) => {
      if (isExcludedIdentity(identity)) return false
      if (scope === undefined) return true
      return roomIdentityKeysOf(identity).some(k => scope.keys.has(k))
    }
    const inSeqScope = (seq, meta) => {
      if (meta !== undefined && isExcludedIdentity(meta)) return false
      const rec = recordsBySeq?.get(seq)
      if (rec !== undefined && isExcludedIdentity({ inboxId: rec.messageId, rpcId: rec.rpcId })) return false
      if (scope === undefined) return true
      if (scope.seqs.has(seq)) return true
      if (meta !== undefined && inIdentityScope(meta)) return true
      if (rec !== undefined && inIdentityScope({ inboxId: rec.messageId, rpcId: rec.rpcId })) return true
      return false
    }
    const { dispatchedAll } = dispatchedStateOf(records)
    const toCancel = new Set()
    const seqMeta = new Map()
    const noteSeqMeta = (seq, { inboxId, rpcId } = {}) => {
      if (!Number.isInteger(seq)) return
      const existing = seqMeta.get(seq) ?? {}
      const nextRpc = existing.rpcId ?? (typeof rpcId === 'string' && rpcId.trim() !== '' ? rpcId.trim() : undefined)
      const nextMsg = existing.messageId ?? (typeof inboxId === 'string' && inboxId.trim() !== '' ? inboxId.trim() : undefined)
      if (nextRpc !== undefined || nextMsg !== undefined) seqMeta.set(seq, { rpcId: nextRpc, messageId: nextMsg })
    }
    const collectSeq = (seq, meta) => {
      if (!Number.isInteger(seq)) return
      if (!inSeqScope(seq, meta)) return
      if (meta !== undefined) noteSeqMeta(seq, meta)
      if (dispatchedAll?.has(seq) === true) return
      toCancel.add(seq)
    }
    const postLedgerSeqOf = (post) => {
      if (Number.isInteger(post?.ledgerDispatchSeq)) return post.ledgerDispatchSeq
      if (post?.botId !== undefined) return undefined
      return findMatchingRoomLedgerDispatchRecord(room.id, { inboxId: post?.messageId, rpcId: post?.rpcId })?.seq
    }
    for (const record of records) {
      if (
        record === null
        || typeof record !== 'object'
        || record.kind !== undefined
        || record.botId !== undefined
        || record.session === true
        || record.event !== undefined
        || record.dispatch !== 'pending'
        || !Number.isInteger(record.seq)
      ) continue
      collectSeq(record.seq, { inboxId: record.messageId, rpcId: record.rpcId })
    }
    const activeRound = hasTargetRound ? targetRound : runningRound(room.id)
    if (activeRound !== undefined && Array.isArray(activeRound.slots)) {
      for (const slot of activeRound.slots) {
        if (scope === undefined && slot.status === 'waiting') slot.status = 'cancelled'
        if (slot.ledgerDispatchSeqs instanceof Set) {
          for (const seq of slot.ledgerDispatchSeqs) collectSeq(seq)
        }
      }
    }
    const toCancelIdentities = new Map()
    const collectIdentityCancel = ({ inboxId, rpcId } = {}) => {
      const trimmedRpc = typeof rpcId === 'string' && rpcId.trim() !== '' ? rpcId.trim() : undefined
      const trimmedMsg = typeof inboxId === 'string' && inboxId.trim() !== '' ? inboxId.trim() : undefined
      if (trimmedRpc === undefined && trimmedMsg === undefined) return
      if (!inIdentityScope({ inboxId: trimmedMsg, rpcId: trimmedRpc })) return
      clearFailedRoomLedgerHandover(room.id, { inboxId: trimmedMsg, rpcId: trimmedRpc })
      if (isRoomIdentityCancelled(room, { inboxId: trimmedMsg, rpcId: trimmedRpc })) return
      const key = trimmedRpc !== undefined ? `rpc:${trimmedRpc}` : `msg:${trimmedMsg}`
      if (!toCancelIdentities.has(key)) toCancelIdentities.set(key, { inboxId: trimmedMsg, rpcId: trimmedRpc })
    }
    const drains = inFlightRoomDrains.get(room.id)
    if (drains !== undefined) {
      for (const entry of drains) {
        if (Number.isInteger(entry.seq)) collectSeq(entry.seq, { inboxId: entry.inboxId, rpcId: entry.rpcId })
        else collectIdentityCancel({ inboxId: entry.inboxId, rpcId: entry.rpcId })
      }
    }
    const recovering = inFlightRecoveredDispatches.get(room.id)
    if (recovering !== undefined) {
      for (const seq of recovering) collectSeq(seq)
    }
    const collectUserPostCancel = (post) => {
      if (post === null || typeof post !== 'object') return
      const seq = postLedgerSeqOf(post)
      if (Number.isInteger(seq)) {
        collectSeq(seq, { inboxId: post.messageId, rpcId: post.rpcId })
        return
      }
      if (post.botId !== undefined) return
      collectIdentityCancel({ inboxId: post.messageId, rpcId: post.rpcId })
    }
    for (const list of [laterPosts.get(room.id), rt.roomInbox.get(room.id)]) {
      for (const post of list ?? []) collectUserPostCancel(post)
    }
    for (const byRoom of inflightDequeuedPosts.values()) {
      for (const post of byRoom.get(room.id) ?? []) collectUserPostCancel(post)
    }
    const liveRoomAgent = coldOnly ? undefined : ctx.get?.('agents')?.get?.(rt.sessionOfRoom(room))
    if (liveRoomAgent?.inbox !== undefined) {
      for (const laneName of ['nextStep', 'nextTurn']) {
        for (const message of Array.from(liveRoomAgent.inbox[laneName] ?? [])) {
          if (message?.source?.kind !== 'user') continue
          const inboxId = typeof message.id === 'string' && message.id !== '' ? message.id : undefined
          const rpcId = typeof message.source?.rpcId === 'string' && message.source.rpcId.trim() !== ''
            ? message.source.rpcId.trim()
            : undefined
          if (inboxId === undefined && rpcId === undefined) continue
          const matchedSeq = findMatchingRoomLedgerDispatchRecord(room.id, { inboxId, rpcId })?.seq
          if (Number.isInteger(matchedSeq)) collectSeq(matchedSeq, { inboxId, rpcId })
          else collectIdentityCancel({ inboxId, rpcId })
        }
      }
    }
    const preStepSet = coldOnly ? undefined : inFlightPreStepRoomMessages.get(room.id)
    if (preStepSet !== undefined) {
      for (const { inboxId, rpcId } of preStepSet) {
        const matchedSeq = findMatchingRoomLedgerDispatchRecord(room.id, { inboxId, rpcId })?.seq
        if (Number.isInteger(matchedSeq)) collectSeq(matchedSeq, { inboxId, rpcId })
        else collectIdentityCancel({ inboxId, rpcId })
      }
    }
    // Also cancel any live room-session user turn whose original ledger append rolled back
    // (no ledger row in `records` and no `tool/call` / `assistant/message` yet), as well as
    // any confirmed user message still pending in or already claimed from DSH's native inbox
    // before its `user/message` event lands.
    const liveRoomSession = coldOnly ? undefined : liveSessionOf(rt.sessionOfRoom(room))
    const sessionEvents = typeof liveRoomSession?.snapshotEvents === 'function'
      ? liveRoomSession.snapshotEvents()
      : (Array.isArray(extraRoomEvents) ? extraRoomEvents : undefined)
    if (Array.isArray(sessionEvents) && sessionEvents.length > 0) {
      for (const { inboxId, rpcId } of [
        ...collectUnlandedSessionInboxUserMessages(sessionEvents),
        ...collectAbortedStoppedUnlandedRoomClaims(sessionEvents),
      ]) {
        const matchedSeq = findMatchingRoomLedgerDispatchRecord(room.id, { inboxId, rpcId })?.seq
        if (Number.isInteger(matchedSeq)) collectSeq(matchedSeq, { inboxId, rpcId })
        else if (!isAsyncRelayCoveredByCompletedRound(records, { rpcId, inboxId })) collectIdentityCancel({ inboxId, rpcId })
      }
      const roomSid = rt.sessionOfRoom(room)
      const historySummary = summarizeRoomLedgerHistory(room, records)
      const legacyUserEvents = collectLegacyUserEventSeqs(book, records)
      const ledgerIndex = indexRoomLedgerForLegacy(records)
      const unhandled = collectUnhandledNativeRoomTurns(sessionEvents, { includeOpenTurn: true, includeAsyncRelayed: true })
      const legacyFloor = computeLegacySettledEventFloor(unhandled, room, records, historySummary, roomSid, legacyUserEvents, ledgerIndex)
      for (let idx = 0; idx < unhandled.length; idx += 1) {
        const turn = unhandled[idx]
        const { ev, rpcId, inboxId, asyncRelay, relayAnchor, relayFrom } = turn
        if (hasLegacyUserEvent(legacyUserEvents, roomSid, ev?.seq)) continue
        if (isTurnSettledBeforeLegacyFloor(turn, idx, legacyFloor, historySummary)) continue
        if (asyncRelay === true) {
          const query = { rpcId, inboxId, relayAnchor, relayFrom, eventSeq: ev?.seq, eventSession: roomSid, ledgerIndex }
          if (isAsyncRelayCoveredByCompletedRound(records, query) || isHistoricalAsyncRelaySettledInTruncatedLedger(room, records, historySummary, query)) continue
        }
        const hasRow = records.some(rec => (
          rec !== null
          && typeof rec === 'object'
          && rec.event === undefined
          && rec.session !== true
          && ((rpcId !== '' && typeof rec.rpcId === 'string' && rec.rpcId.trim() === rpcId)
            || (inboxId !== '' && typeof rec.messageId === 'string' && rec.messageId.trim() === inboxId))
        ))
        if (!hasRow) collectIdentityCancel({ inboxId, rpcId })
      }
    }
    let cancelled = 0
    for (const seq of toCancel) {
      const meta = seqMeta.get(seq)
      markRoomLedgerDispatched(room, seq, { all: true, cancelled: true, ...meta })
      const w = rt.ledger.written?.(book)
      if (w !== undefined) {
        w.catch(() => {})
        cancelWrites?.push({ write: w, seq, ...(meta?.inboxId !== undefined ? { inboxId: meta.inboxId } : {}), ...(meta?.rpcId !== undefined ? { rpcId: meta.rpcId } : {}) })
      }
      cancelled += 1
    }
    if (toCancelIdentities.size > 0 && typeof rt.ledger?.append === 'function') {
      for (const { inboxId, rpcId } of toCancelIdentities.values()) {
        rt.ledger.append(book, {
          event: 'dispatched',
          all: true,
          cancelled: true,
          ...(rpcId !== undefined ? { rpcId } : {}),
          ...(inboxId !== undefined ? { messageId: inboxId } : {}),
          time: Date.now(),
        })
        const w = rt.ledger.written?.(book)
        if (w !== undefined) {
          w.catch(() => {})
          cancelWrites?.push({ write: w, inboxId, rpcId })
        }
        cancelled += 1
      }
    }
    if (toCancel.size > 0) {
      untrackRecoveredDispatches(room.id, [...toCancel])
      for (const seq of toCancel) clearPermanentlyUnverifiablePendingSeq(room.id, seq)
    }
    const stripCancelledLedgerPosts = list => list.filter((post) => {
      const seq = postLedgerSeqOf(post)
      if (Number.isInteger(seq) && (toCancel.has(seq) || dispatchedAll?.has(seq) === true)) return false
      if (post?.botId === undefined) {
        const rpcId = typeof post.rpcId === 'string' && post.rpcId.trim() !== '' ? post.rpcId.trim() : undefined
        const inboxId = typeof post.messageId === 'string' && post.messageId.trim() !== '' ? post.messageId.trim() : undefined
        if (isRoomIdentityCancelled(room, { inboxId, rpcId })) return false
      }
      return true
    })
    const currentLater = laterPosts.get(room.id)
    if (currentLater !== undefined) {
      const kept = stripCancelledLedgerPosts(currentLater)
      if (kept.length > 0) laterPosts.set(room.id, kept)
      else laterPosts.delete(room.id)
    }
    const currentInbox = rt.roomInbox.get(room.id)
    if (currentInbox !== undefined) {
      const kept = stripCancelledLedgerPosts(currentInbox)
      if (kept.length > 0) rt.roomInbox.set(room.id, kept)
      else rt.roomInbox.delete(room.id)
    }
    return cancelled
  }

  const stoppingRoomDepth = new Map()
  const activeStopGuards = new Map()
  const strippedPreStepByTurn = new Map()
  const isStoppingRoom = roomId => (stoppingRoomDepth.get(roomId) ?? 0) > 0
  const noteStrippedPreStep = (sid, turn, keys) => {
    if (typeof sid !== 'string' || sid === '' || !Number.isInteger(turn) || keys.length === 0) return
    let entry = strippedPreStepByTurn.get(sid)
    if (entry === undefined || entry.turn !== turn) {
      entry = { turn, keys: new Set() }
      strippedPreStepByTurn.set(sid, entry)
    }
    for (const k of keys) entry.keys.add(k)
  }
  const isStrippedInPreStepTurn = (sid, turn, identity) => {
    if (typeof sid !== 'string' || sid === '') return false
    const entry = strippedPreStepByTurn.get(sid)
    if (entry === undefined) return false
    if (Number.isInteger(turn) && entry.turn !== turn) return false
    return roomIdentityKeysOf(identity).some(k => entry.keys.has(k))
  }

  const prependRoomClaimEntries = (roomAgent, entries) => {
    if (typeof roomAgent?.inbox?.prepend !== 'function' || !Array.isArray(entries) || entries.length === 0) {
      return { restored: false, restoredUsers: 0, expectedUsers: 0 }
    }
    const existingPendingIds = new Set([
      ...(roomAgent.inbox.nextStep ?? []).map(m => m?.id),
      ...(roomAgent.inbox.nextTurn ?? []).map(m => m?.id),
    ].filter(Boolean))
    let restoredUsers = 0
    let expectedUsers = 0
    for (const entry of [...entries].reverse()) {
      if (entry?.message === undefined) continue
      expectedUsers += 1
      const lane = entry.target === 'next-step' ? 'next-step' : 'next-turn'
      const bundle = [entry.message, ...(entry.companionMessages ?? [])]
      let userAvailable = entry.message.id !== undefined && existingPendingIds.has(entry.message.id)
      for (const msg of [...bundle].reverse()) {
        if (msg === undefined) continue
        if (msg.id !== undefined && existingPendingIds.has(msg.id)) continue
        roomAgent.inbox.prepend(lane, msg)
        if (msg.id !== undefined) existingPendingIds.add(msg.id)
        if (msg === entry.message) userAvailable = true
      }
      if (userAvailable) restoredUsers += 1
    }
    return {
      restored: restoredUsers === expectedUsers && expectedUsers === entries.length,
      restoredUsers,
      expectedUsers,
    }
  }

  const unrestoredAbortedStoppedClaimsIn = (room, events) => {
    if (room === undefined || !Array.isArray(events) || events.length === 0) return []
    const aborted = collectAbortedStoppedUnlandedRoomClaims(events)
    if (aborted.length === 0) return []
    return aborted.filter((entry) => {
      if (isRoomIdentityCancelPersisted(room, entry)) return false
      if (findRoomLedgerHandover(room.id, entry).persisted === true) return false
      if (eventsHaveRoomNativeUserMessage(events, entry)) return false
      return true
    })
  }

  const restoreAbortedStoppedRoomClaims = async (roomOrId, roomAgent, { events } = {}) => {
    const room = typeof roomOrId === 'string' ? rt.roomOf(roomOrId) : roomOrId
    if (
      room === undefined
      || roomAgent === undefined
      || disposed
      || rt.deletingRooms?.has(room.id)
      || rt.roomOf(room.id) !== room
      || rt.readOnly?.() !== undefined
      || isStoppingRoom(room.id)
      || (!Array.isArray(events) && typeof roomAgent.session?.snapshotEvents !== 'function')
    ) return 0
    const toRestore = unrestoredAbortedStoppedClaimsIn(room, Array.isArray(events) ? events : roomAgent.session.snapshotEvents())
    if (toRestore.length === 0) return 0
    const { restoredUsers } = prependRoomClaimEntries(roomAgent, toRestore)
    if (restoredUsers === 0) return 0
    if (roomAgent.session !== undefined && typeof ctx.sessions?.flush === 'function') {
      try {
        const flushed = await ctx.sessions.flush(roomAgent.session)
        if (flushed === false) {
          schedulePendingRoomLedgerRetry(room.id)
        }
      } catch (error) {
        rt.warn?.('ds-bot: flushing restored stopped-aborted room claims in %s failed: %s', room.name, error?.message ?? error)
        schedulePendingRoomLedgerRetry(room.id)
      }
    }
    return restoredUsers
  }

  const wakePendingRoomAgentInbox = (roomOrId, roomAgent) => {
    if (roomAgent === undefined || disposed || rt.readOnly?.() !== undefined) return
    if (roomOrId !== undefined) pruneCommittedRoomInbox(roomOrId, roomAgent)
    const nextTurn = roomAgent.inbox?.nextTurn ?? []
    const nextStep = roomAgent.inbox?.nextStep ?? []
    const target = nextTurn.length > 0 ? 'next-turn' : (nextStep.length > 0 ? 'next-step' : undefined)
    const tail = target === 'next-turn' ? nextTurn.at(-1) : (target === 'next-step' ? nextStep.at(-1) : undefined)
    if (tail !== undefined && typeof roomAgent.send === 'function' && roomAgent.inbox?.remove?.(tail.id) === true) {
      roomAgent.send(tail, target, true)
    }
  }

  async function stopRoomWork(roomId) {
    await rt.load()
    const room = rt.roomOf(roomId)
    if (room === undefined) return false
    cleanLiveRoomScans.delete(room.id)
    stoppingRoomDepth.set(room.id, (stoppingRoomDepth.get(room.id) ?? 0) + 1)
    // Capture the exact pre-stop runtime boundary SYNCHRONOUSLY before any `await` (including
    // cold session evidence reads) so any message, agent, round, or member work confirmed after
    // stop entry is strictly outside this stop's cancellation and slot-abort scope.
    const roomSid = rt.sessionOfRoom(room)
    const entryRound = runningRound(room.id)
    const entryFinalizing = finalizing.has(room.id)
    const entryInviteSlots = [...externalInviteExchanges.values()]
      .filter(invite => invite.roomId === room.id)
      .map(invite => invite.slot)
    const round = entryRound !== undefined || entryFinalizing
    const entryHadLiveSession = liveSessionOf(roomSid) !== undefined
    const entryLiveRoomAgent = ctx.get?.('agents')?.get?.(roomSid)
    const entryMemberTargets = room.members
      .map(botId => ({ botId, scope: snapshotMemberStopScope(room, botId, entryRound) }))
      .filter(item => item.scope.active)
    const entryWorkIds = new Set(listActiveRoomWorks(room.id).map(w => w.workId))
    const needsColdBoundary = !entryHadLiveSession
      && typeof rt.readSessionEvidence === 'function'
      && typeof roomSid === 'string'
      && roomSid !== ''
    const coldBoundaryGate = needsColdBoundary ? Promise.withResolvers() : undefined
    const stopGuard = {
      postStopKeys: new Set(),
      restoring: false,
      coldBoundaryReady: coldBoundaryGate?.promise,
      preStepStripDone: new Set(),
    }
    const releaseColdBoundary = () => {
      if (coldBoundaryGate !== undefined) {
        stopGuard.coldBoundaryReady = undefined
        coldBoundaryGate.resolve()
      }
    }
    let guards = activeStopGuards.get(room.id)
    if (guards === undefined) {
      guards = new Set()
      activeStopGuards.set(room.id, guards)
    }
    guards.add(stopGuard)
    try {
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
    const isCancelEntryPersisted = (entry) => (
      Number.isInteger(entry.seq)
        ? isRoomLedgerSeqCancelPersisted(room, entry.seq)
        : isRoomIdentityCancelPersisted(room, { inboxId: entry.inboxId, rpcId: entry.rpcId })
    )
    const settleCancelWrites = async (entries) => {
      if (entries.length === 0) return []
      const settled = await Promise.allSettled(entries.map(entry => entry.write))
      const unresolved = []
      for (let i = 0; i < entries.length; i += 1) {
        if (settled[i].status === 'rejected' && !isCancelEntryPersisted(entries[i])) {
          unresolved.push({ entry: entries[i], reason: settled[i].reason })
        }
      }
      return unresolved
    }
    const settleAndRetryCancelEntries = async (entries) => {
      if (entries.length === 0) return []
      const unresolved = await settleCancelWrites(entries)
      if (unresolved.length === 0) return []
      const retryWrites = []
      const book = bookOf(room.id)
      for (const { entry } of unresolved) {
        if (isCancelEntryPersisted(entry)) continue
        if (Number.isInteger(entry.seq)) {
          markRoomLedgerDispatched(room, entry.seq, {
            all: true,
            cancelled: true,
            ...(entry.inboxId !== undefined ? { messageId: entry.inboxId } : {}),
            ...(entry.rpcId !== undefined ? { rpcId: entry.rpcId } : {}),
          })
          const w = rt.ledger.written?.(book)
          if (w !== undefined) {
            w.catch(() => {})
            retryWrites.push({ write: w, seq: entry.seq, inboxId: entry.inboxId, rpcId: entry.rpcId })
          }
          cancelledDispatches += 1
        } else if ((entry.inboxId !== undefined || entry.rpcId !== undefined) && typeof rt.ledger?.append === 'function') {
          rt.ledger.append(book, {
            event: 'dispatched',
            all: true,
            cancelled: true,
            ...(entry.rpcId !== undefined ? { rpcId: entry.rpcId } : {}),
            ...(entry.inboxId !== undefined ? { messageId: entry.inboxId } : {}),
            time: Date.now(),
          })
          const w = rt.ledger.written?.(book)
          if (w !== undefined) {
            w.catch(() => {})
            retryWrites.push({ write: w, inboxId: entry.inboxId, rpcId: entry.rpcId })
          }
          cancelledDispatches += 1
        }
      }
      const retryUnresolved = await settleCancelWrites(retryWrites)
      const stillUnresolved = unresolved.filter(({ entry }) => !isCancelEntryPersisted(entry))
      return retryUnresolved.length > 0 ? retryUnresolved : stillUnresolved
    }
    clearPendingRoomLedgerRetry(room.id)
    bumpRoomStopGen(room.id)
    const stopEntryGen = roomStopGen.get(room.id) ?? 0
    for (const byRoom of inflightDequeuedPosts.values()) {
      const list = byRoom.get(room.id)
      if (!Array.isArray(list) || list.length === 0) continue
      for (const post of list) {
        if (isBotPendingPost(post)) {
          rememberStoppedRelay(post.exchangeId)
          rememberStoppedRelay(post.reportId)
          stoppedDequeuedPosts.add(post)
        }
      }
    }
    const hadPendingColdReconstruction = pendingColdRoomReconstructions.has(room.id)
    const cancelWrites = []
    let cancelledDispatches = cancelAllPendingRoomLedgerDispatches(room, {
      cancelWrites,
      excludeKeys: stopGuard.postStopKeys,
      coldOnly: !entryHadLiveSession,
      hasTargetRound: true,
      targetRound: entryRound,
    })
    if (round) {
      try {
        rt.stopRoomRound(room.id, entryRound, { hasTargetRound: true, stopFinalizing: entryFinalizing })
      } catch (error) {
        rt.warn('ds-bot: stopping work in %s failed: %s', room.name, error)
        failures.push(error)
      }
    }
    stopRoomReports(room.id)
    for (const slot of entryInviteSlots) finishExternalInvites(room.id, slot, 'stopped')
    try {
      existingWritableDb()?.stopRunningExternalGroupInvites?.(room.id)
    } catch (error) {
      warnInvite(error)
      failures.push(error)
    }
    const goalParkSave = rt.goalUserStopped?.(room.id)
    // Establish the old-turn admission barrier BEFORE entering any async cleanup/retry stage
    // using the agent snapshot from stop entry (never a brand-new post-stop agent created while
    // cold session evidence was being read).
    const claimedBeforeStop = []
    const preStopRoomAgent = entryLiveRoomAgent
    let abortedPreStopAgent = false
    let preStopTurnEndCount = 0
    if (
      preStopRoomAgent?.status === 'running'
      && typeof preStopRoomAgent.session?.snapshotEvents === 'function'
    ) {
      const preStopEvents = preStopRoomAgent.session.snapshotEvents()
      preStopTurnEndCount = preStopEvents.filter(ev => ev?.type === 'turn/end').length
      const initialClaimed = collectActiveTurnUnlandedClaimedUserMessages(preStopEvents)
      if (initialClaimed.length > 0) {
        claimedBeforeStop.push(...initialClaimed)
        preStopRoomAgent.cancel?.({ kind: 'hook', reason: 'ds-bot/stopped' }, { keepInbox: true })
        abortedPreStopAgent = true
      }
    }
    let coldRoomEvents
    const settledColdCancelEntries = []
    const failedColdCancelKeys = new Set()
    const failedColdCancelSeqs = new Set()
    if (needsColdBoundary) {
      try {
        const evidence = await rt.readSessionEvidence(roomSid, AbortSignal.timeout(2_000), { preferPersisted: true })
        if (evidence?.status === 'ok' && Array.isArray(evidence.events)) {
          coldRoomEvents = evidence.events
        } else if (hadPendingColdReconstruction && evidence?.status === 'error') {
          failures.push(evidence.error instanceof Error ? evidence.error : new Error(String(evidence.error ?? 'room session evidence unreadable')))
        }
      } catch (error) {
        if (hadPendingColdReconstruction) failures.push(error)
      }
      if (Array.isArray(coldRoomEvents) && coldRoomEvents.length > 0) {
        const coldCancelWrites = []
        cancelledDispatches += cancelAllPendingRoomLedgerDispatches(room, {
          extraRoomEvents: coldRoomEvents,
          cancelWrites: coldCancelWrites,
          excludeKeys: stopGuard.postStopKeys,
          coldOnly: true,
          hasTargetRound: true,
          targetRound: entryRound,
        })
        if (coldCancelWrites.length > 0) {
          // Converge cold cancel writes ONCE before releasing `coldBoundaryReady`: every cold
          // pre-stop identity either durably persists its cancel record (so `agent/pre-step`
          // strips it cleanly) or fails explicitly and is excluded from later passes so an
          // already-admitted input can never receive a contradictory late tombstone.
          const failedCold = await settleAndRetryCancelEntries(coldCancelWrites)
          for (const { entry, reason } of failedCold) {
            rt.warn('ds-bot: persisting room cancel record in %s failed: %s', room.name, reason)
            failures.push(reason)
            if (Number.isInteger(entry.seq)) failedColdCancelSeqs.add(entry.seq)
            for (const k of roomIdentityKeysOf(entry)) failedColdCancelKeys.add(k)
          }
          for (const entry of coldCancelWrites) {
            if (isCancelEntryPersisted(entry)) settledColdCancelEntries.push(entry)
          }
        }
      }
      releaseColdBoundary()
      if (stopGuard.preStepStripDone.size > 0) {
        await Promise.allSettled(stopGuard.preStepStripDone)
      }
    }
    const stopExcludeKeys = failedColdCancelKeys.size > 0
      ? new Set([...stopGuard.postStopKeys, ...failedColdCancelKeys])
      : stopGuard.postStopKeys
    const stopScopeSeqs = new Set()
    const stopScopeKeys = new Set()
    const noteStopScopeIdentity = ({ inboxId, rpcId } = {}) => {
      const keys = roomIdentityKeysOf({ inboxId, rpcId })
      if (keys.some(k => stopExcludeKeys.has(k))) return
      for (const k of keys) stopScopeKeys.add(k)
    }
    for (const entry of [...cancelWrites, ...settledColdCancelEntries]) {
      if (Number.isInteger(entry.seq) && !failedColdCancelSeqs.has(entry.seq)) stopScopeSeqs.add(entry.seq)
      noteStopScopeIdentity(entry)
    }
    for (const entry of claimedBeforeStop) noteStopScopeIdentity(entry)
    for (const item of pendingRoomLedgerDispatches(room, { includeInFlight: true })) {
      const recKeys = roomIdentityKeysOf({ inboxId: item.record?.messageId, rpcId: item.record?.rpcId })
      if (recKeys.some(k => stopExcludeKeys.has(k))) continue
      if (Number.isInteger(item.record?.seq) && !failedColdCancelSeqs.has(item.record.seq)) stopScopeSeqs.add(item.record.seq)
      noteStopScopeIdentity({ inboxId: item.record?.messageId, rpcId: item.record?.rpcId })
    }
    for (const drain of inFlightRoomDrains.get(room.id) ?? []) {
      const drainKeys = roomIdentityKeysOf(drain)
      if (drainKeys.some(k => stopExcludeKeys.has(k))) continue
      if (Number.isInteger(drain?.seq) && !failedColdCancelSeqs.has(drain.seq)) stopScopeSeqs.add(drain.seq)
      noteStopScopeIdentity(drain)
    }
    if (entryHadLiveSession) {
      for (const entry of inFlightPreStepRoomMessages.get(room.id) ?? []) {
        noteStopScopeIdentity(entry)
      }
    }
    for (const list of [laterPosts.get(room.id), rt.roomInbox.get(room.id)]) {
      for (const post of list ?? []) {
        const postKeys = post?.botId === undefined ? roomIdentityKeysOf({ inboxId: post?.messageId, rpcId: post?.rpcId }) : []
        if (postKeys.some(k => stopExcludeKeys.has(k))) continue
        if (Number.isInteger(post?.ledgerDispatchSeq) && !failedColdCancelSeqs.has(post.ledgerDispatchSeq)) stopScopeSeqs.add(post.ledgerDispatchSeq)
        if (post?.botId === undefined) noteStopScopeIdentity({ inboxId: post?.messageId, rpcId: post?.rpcId })
      }
    }
    for (const byRoom of inflightDequeuedPosts.values()) {
      for (const post of byRoom.get(room.id) ?? []) {
        const postKeys = post?.botId === undefined ? roomIdentityKeysOf({ inboxId: post?.messageId, rpcId: post?.rpcId }) : []
        if (postKeys.some(k => stopExcludeKeys.has(k))) continue
        if (Number.isInteger(post?.ledgerDispatchSeq) && !failedColdCancelSeqs.has(post.ledgerDispatchSeq)) stopScopeSeqs.add(post.ledgerDispatchSeq)
        if (post?.botId === undefined) noteStopScopeIdentity({ inboxId: post?.messageId, rpcId: post?.rpcId })
      }
    }
    const memberResults = await Promise.allSettled(
      entryMemberTargets.map(({ botId, scope }) => stopMemberWork(room.id, botId, { wake: false, scope })),
    )
    let stopped = false
    const failedMemberIds = new Set()
    for (let i = 0; i < memberResults.length; i += 1) {
      const result = memberResults[i]
      if (result.status === 'fulfilled') {
        if (result.value === true) stopped = true
      } else {
        failedMemberIds.add(entryMemberTargets[i].botId)
        rt.warn('ds-bot: stopping work in %s failed: %s', room.name, result.reason)
        failures.push(result.reason)
      }
    }
    const handle = writableDb()
    if (handle !== null && (round || entryWorkIds.size > 0)) {
      const entryRoundSlotWorks = new Set((entryRound?.slots ?? []).map(slot => slot?.workId).filter(Boolean))
      for (const work of listActiveRoomWorks(room.id)) {
        if (!entryWorkIds.has(work.workId) && !entryRoundSlotWorks.has(work.workId)) continue
        handle.stopWork(work.workId, { reason: 'Stopped by the user' })
        rt.cancelStoppedGroupSecretRequests?.(room.id, work.botId, { workIds: new Set([work.workId]) })
      }
      const currentRound = runningRound(room.id)
      if (currentRound === undefined || currentRound === entryRound) resetRoomChainProgress(room)
    }
    await attempt(() => cancelRoomQueues(room, {
      bumpGen: false,
      stopGenLimit: stopEntryGen,
      ...(failedMemberIds.size > 0 ? { skipMemberFlushIds: failedMemberIds } : {}),
    }))
    clearPendingRoomLedgerRetry(room.id)
    const pass2ExcludeKeys = failedColdCancelKeys.size > 0
      ? new Set([...stopGuard.postStopKeys, ...failedColdCancelKeys])
      : stopGuard.postStopKeys
    cancelledDispatches += cancelAllPendingRoomLedgerDispatches(room, {
      extraRoomEvents: coldRoomEvents,
      cancelWrites,
      scope: { seqs: stopScopeSeqs, keys: stopScopeKeys },
      excludeKeys: pass2ExcludeKeys,
      coldOnly: !entryHadLiveSession,
      hasTargetRound: true,
      targetRound: entryRound,
    })
    const attemptedCancelKeys = new Set(stopScopeKeys)
    const noteAttemptedCancel = ({ inboxId, rpcId } = {}) => {
      for (const k of roomIdentityKeysOf({ inboxId, rpcId })) attemptedCancelKeys.add(k)
    }
    for (const entry of [...cancelWrites, ...settledColdCancelEntries]) noteAttemptedCancel(entry)
    if (cancelWrites.length > 0) {
      const reported = await settleAndRetryCancelEntries(cancelWrites)
      for (const { reason } of reported) {
        rt.warn('ds-bot: persisting room cancel record in %s failed: %s', room.name, reason)
        failures.push(reason)
      }
    } else if (cancelledDispatches > 0) {
      await attempt(async () => rt.ledger.written?.(bookOf(room.id)))
    }
    const postStopRoomAgent = ctx.get?.('agents')?.get?.(rt.sessionOfRoom(room))
    if (postStopRoomAgent !== undefined) {
      const pruned = pruneCommittedRoomInbox(room, postStopRoomAgent)
      if (pruned > 0 && postStopRoomAgent.session !== undefined) {
        await attempt(() => ensureSessionInboxFlushed(ctx, postStopRoomAgent.session, {
          markDirty: true,
          label: `pruned room inbox in ${room.name}`,
        }))
      }
      // Reconcile ONLY the active-turn unlanded claims belonging to this stop's frozen scope:
      // durably cancelled messages stay excluded, uncancelled siblings are restored once in
      // original order/lane, and any fresh post-stop turn started during cancel retry is left intact.
      const snapshotEvents = typeof postStopRoomAgent.session?.snapshotEvents === 'function'
        ? postStopRoomAgent.session.snapshotEvents()
        : []
      const currentTurnEndCount = snapshotEvents.filter(ev => ev?.type === 'turn/end').length
      const oldTurnAlreadyExited = abortedPreStopAgent && currentTurnEndCount > preStopTurnEndCount
      const claimedByKey = new Map()
      const claimKeyOf = (entry) => (
        entry.rpcId !== undefined ? `rpc:${entry.rpcId}` : (entry.inboxId !== undefined ? `msg:${entry.inboxId}` : undefined)
      )
      for (const entry of claimedBeforeStop) {
        const k = claimKeyOf(entry)
        if (k !== undefined && !claimedByKey.has(k)) claimedByKey.set(k, entry)
      }
      const lastTurnStart = snapshotEvents.findLast(ev => ev?.type === 'turn/start')
      const currentActiveTurn = Number.isInteger(lastTurnStart?.data?.turn) ? lastTurnStart.data.turn : undefined
      const liveClaimed = postStopRoomAgent.status === 'running' && !oldTurnAlreadyExited
        ? collectActiveTurnUnlandedClaimedUserMessages(snapshotEvents)
          .filter(entry => !isStrippedInPreStepTurn(postStopRoomAgent.id, currentActiveTurn, entry))
        : []
      for (const entry of liveClaimed) {
        const entryKeys = roomIdentityKeysOf(entry)
        if (entryKeys.length === 0 || !entryKeys.some(k => attemptedCancelKeys.has(k))) continue
        const k = claimKeyOf(entry)
        if (k !== undefined && !claimedByKey.has(k)) claimedByKey.set(k, entry)
      }
      let activeClaimed = [...claimedByKey.values()].filter(entry => !eventsHaveRoomNativeUserMessage(snapshotEvents, entry))
      const persistedCancelled = activeClaimed.filter(entry => isRoomIdentityCancelPersisted(room, entry))
      if (persistedCancelled.length > 0 && liveClaimed.length > 0) {
        // If this still-running turn must be aborted to exclude a durably cancelled entry,
        // preserve any co-claimed uncancelled sibling from that exact same turn as well.
        for (const entry of liveClaimed) {
          const k = claimKeyOf(entry)
          if (k !== undefined && !claimedByKey.has(k)) claimedByKey.set(k, entry)
        }
        activeClaimed = [...claimedByKey.values()].filter(entry => !eventsHaveRoomNativeUserMessage(snapshotEvents, entry))
      }
      const uncancelled = activeClaimed.filter(entry => !isRoomIdentityCancelPersisted(room, entry))
      const needsReconcile = persistedCancelled.length > 0 || (abortedPreStopAgent && uncancelled.length > 0)
      if (needsReconcile) {
        if (uncancelled.length === 0) {
          if (postStopRoomAgent.status === 'running' && !oldTurnAlreadyExited) {
            if (typeof postStopRoomAgent.id === 'string' && postStopRoomAgent.id !== '') {
              rewakeAfterStrippedPreStep.set(postStopRoomAgent.id, true)
            }
            postStopRoomAgent.cancel?.({ kind: 'hook', reason: 'ds-bot/stopped' }, { keepInbox: true })
          } else if (postStopRoomAgent.status === 'idle') {
            wakePendingRoomAgentInbox(room, postStopRoomAgent)
          }
        } else if (typeof postStopRoomAgent.inbox?.prepend === 'function') {
          let restored = false
          stopGuard.restoring = true
          try {
            restored = prependRoomClaimEntries(postStopRoomAgent, uncancelled).restored
          } catch (error) {
            rt.warn?.('ds-bot: restoring uncancelled room input before stop abort failed: %s', error?.message ?? error)
            failures.push(error)
          } finally {
            stopGuard.restoring = false
          }
          if (restored) {
            // Only abort a running turn if it is STILL the stopped turn (never a fresh post-stop
            // turn that started after the old turn already exited).
            if (postStopRoomAgent.status === 'running' && !oldTurnAlreadyExited) {
              postStopRoomAgent.cancel?.({ kind: 'hook', reason: 'ds-bot/stopped' }, { keepInbox: true })
            }
            if (postStopRoomAgent.session !== undefined) {
              try {
                await ensureSessionInboxFlushed(ctx, postStopRoomAgent.session, {
                  markDirty: true,
                  label: `restored uncancelled room input in ${room.name}`,
                })
              } catch (error) {
                rt.warn?.('ds-bot: flushing restored room input after stop abort failed: %s', error?.message ?? error)
                failures.push(error)
              }
            }
            // Wake automatically on mixed cancel (a sibling was durably cancelled) OR when a
            // fresh post-stop user message is waiting idle in inbox; when only all-failed stopped
            // messages sit in inbox, keep them durably parked without an unsolicited run.
            const uncancelledKeys = new Set(uncancelled.flatMap(entry => roomIdentityKeysOf(entry)))
            const hasFreshInboxUserMessage = [
              ...(postStopRoomAgent.inbox.nextStep ?? []),
              ...(postStopRoomAgent.inbox.nextTurn ?? []),
            ].some((msg) => {
              if (msg?.source?.kind !== 'user') return false
              const keys = roomIdentityKeysOf({ inboxId: msg?.id, rpcId: msg?.source?.rpcId })
              return keys.length > 0 && !keys.some(k => uncancelledKeys.has(k))
            })
            if (persistedCancelled.length > 0 || (postStopRoomAgent.status === 'idle' && hasFreshInboxUserMessage)) {
              if (postStopRoomAgent.status === 'idle') {
                wakePendingRoomAgentInbox(room, postStopRoomAgent)
              } else if (typeof postStopRoomAgent.id === 'string' && postStopRoomAgent.id !== '') {
                rewakeAfterStrippedPreStep.set(postStopRoomAgent.id, true)
              }
            }
          }
        }
      }
    }
    if (goalParkSave !== undefined) await attempt(() => goalParkSave)
    void settleRoomReports(room.id).catch(error => rt.warn('ds-bot: settling reports in %s failed: %s', room.name, error))
    if (failures.length > 0) throw failures[0]
    return round || stopped || cancelledDispatches > 0
    } finally {
      releaseColdBoundary()
      const currentGuards = activeStopGuards.get(room.id)
      if (currentGuards !== undefined) {
        currentGuards.delete(stopGuard)
        if (currentGuards.size === 0) activeStopGuards.delete(room.id)
      }
      const next = (stoppingRoomDepth.get(room.id) ?? 1) - 1
      if (next <= 0) stoppingRoomDepth.delete(room.id)
      else stoppingRoomDepth.set(room.id, next)
    }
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
    dropLateTurnDelivery(info?.exchangeId)
    const owner = rt.groupOwners.get(sessionId)
    const room = rt.roomOf(owner?.roomId ?? info.roomId)
    const member = rt.botOf(owner?.botId)
    if (room === undefined || member === undefined || !room.members.includes(member.id)) {
      if (info?.exchangeId !== undefined) finishLateRoomExchange(info.exchangeId)
      return
    }
    clearPresented(room.id, member.id)
    enterLate(room.id)
    try {
      finishExternalInviteExchange(info?.exchangeId, 'failed')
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

  const createPendingLedgerState = () => ({
    recordsLen: 0,
    first: undefined,
    last: undefined,
    dispatchedAll: undefined,
    dispatchedBots: undefined,
    cancelledIndex: { rpcIds: undefined, messageIds: undefined },
    bySeq: new Map(),
    pendingRecords: [],
  })
  const advancePendingLedgerState = (state, records, fromIndex) => {
    const addCancelledId = (rpc, msg) => {
      if (typeof rpc === 'string' && rpc.trim() !== '') {
        state.cancelledIndex.rpcIds ??= new Set()
        state.cancelledIndex.rpcIds.add(rpc.trim())
      }
      if (typeof msg === 'string' && msg.trim() !== '') {
        state.cancelledIndex.messageIds ??= new Set()
        state.cancelledIndex.messageIds.add(msg.trim())
      }
    }
    for (let i = fromIndex; i < records.length; i += 1) {
      const record = records[i]
      if (record === null || typeof record !== 'object') continue
      if (record.event === undefined && Number.isInteger(record.seq)) state.bySeq.set(record.seq, record)
      if (record.event === 'dispatched' && Number.isInteger(record.targetSeq)) {
        if (record.all === true) {
          state.dispatchedAll ??= new Set()
          state.dispatchedAll.add(record.targetSeq)
        }
        if (typeof record.botId === 'string' && record.botId !== '') {
          const terminalProof = record.cancelled === true
            || (typeof record.skipped === 'string' && record.skipped !== '')
            || record.proof === 'native'
          if (terminalProof) {
            let set = state.dispatchedBots?.get(record.targetSeq)
            if (set === undefined) {
              state.dispatchedBots ??= new Map()
              set = new Set()
              state.dispatchedBots.set(record.targetSeq, set)
            }
            set.add(record.botId)
          }
        }
      }
      if (record.event === 'dispatched' && record.all === true && record.cancelled === true) {
        addCancelledId(record.rpcId, record.messageId)
        if (Number.isInteger(record.targetSeq)) {
          const target = state.bySeq.get(record.targetSeq)
          if (target !== undefined) addCancelledId(target.rpcId, target.messageId)
        }
      }
      if (
        record.event === undefined
        && record.kind === undefined
        && record.botId === undefined
        && record.session !== true
        && record.dispatch === 'pending'
        && Number.isInteger(record.seq)
      ) state.pendingRecords.push(record)
    }
    state.recordsLen = records.length
    state.first = records[0]
    state.last = records[records.length - 1]
    return state
  }
  const getPendingLedgerState = (records) => {
    const cached = pendingLedgerStateCache.get(records)
    const canResume = cached !== undefined
      && records.length >= cached.recordsLen
      && (cached.recordsLen === 0 || (records[0] === cached.first && records[cached.recordsLen - 1] === cached.last))
    if (canResume) {
      if (records.length > cached.recordsLen) advancePendingLedgerState(cached, records, cached.recordsLen)
      return cached
    }
    const fresh = advancePendingLedgerState(createPendingLedgerState(), records, 0)
    pendingLedgerStateCache.set(records, fresh)
    return fresh
  }

  const pendingRoomLedgerDispatches = (room, { resolveReferences, includeInFlight = false, includeActiveSlots = false, includeUnverifiable = false } = {}) => {
    if (room === undefined) return []
    const book = bookOf(room.id)
    if (typeof rt.ledger?.hasBook === 'function' && !rt.ledger.hasBook(book)) return []
    const records = rt.ledger?.records?.(book) ?? []
    if (records.length === 0) return []
    const derivedState = getPendingLedgerState(records)
    const { dispatchedAll, dispatchedBots, cancelledIndex, pendingRecords } = derivedState
    const persisted = persistedCheck(book)
    const recovering = inFlightRecoveredDispatches.get(room.id)
    const activeRound = runningRound(room.id)
    const queuedSeqs = new Set()
    const collectQueuedPostSeq = (post) => {
      if (Number.isInteger(post?.ledgerDispatchSeq)) {
        queuedSeqs.add(post.ledgerDispatchSeq)
      } else if (post?.botId === undefined) {
        const matched = findMatchingRoomLedgerDispatchRecord(room.id, { inboxId: post?.messageId, rpcId: post?.rpcId }, persisted)
        if (Number.isInteger(matched?.seq)) queuedSeqs.add(matched.seq)
      }
    }
    if (activeRound !== undefined || finalizing.has(room.id)) {
      for (const post of laterPosts.get(room.id) ?? []) collectQueuedPostSeq(post)
    }
    const roomAgentRunning = ctx.get?.('agents')?.get?.(rt.sessionOfRoom(room))?.status === 'running'
    if (roomAgentRunning) {
      for (const post of rt.roomInbox.get(room.id) ?? []) collectQueuedPostSeq(post)
    }
    for (const byRoom of inflightDequeuedPosts.values()) {
      for (const post of byRoom.get(room.id) ?? []) collectQueuedPostSeq(post)
    }
    const members = room.members.map(rt.botOf).filter(Boolean)
    const pending = []
    let legacyUserEvents
    let ledgerIndex
    let knownDispatchedAll
    let prunedLegacyInScan = false
    for (const record of pendingRecords) {
      if (dispatchedAll?.has(record.seq) === true) continue
      if (!includeUnverifiable && isPermanentlyUnverifiablePendingSeq(room.id, record.seq)) continue
      if (isRoomIdentityCancelled(room, { inboxId: record.messageId, rpcId: record.rpcId, cancelledIndex })) continue
      if (!persisted(record)) continue
      if (hasInFlightRoomDrainSeq(room.id, record.seq)) continue
      const isColdReconstructedHead = Number.isFinite(record.originTime)
      if (isColdReconstructedHead) {
        legacyUserEvents ??= collectLegacyUserEventSeqs(book, records)
        let settledByLegacy = hasLegacyUserEvent(legacyUserEvents, record.eventSession, record.eventSeq)
        if (!settledByLegacy) {
          ledgerIndex ??= indexRoomLedgerForLegacy(records)
          settledByLegacy = isAsyncRelayCoveredByCompletedRound(records, {
            rpcId: record.rpcId,
            inboxId: record.messageId,
            eventSeq: record.eventSeq,
            eventSession: record.eventSession,
            legacyOnly: true,
            ledgerIndex,
          })
        }
        if (settledByLegacy) {
          if (!includeActiveSlots && rt.readOnly?.() === undefined && !disposed && !rt.deletingRooms?.has(room.id)) {
            knownDispatchedAll ??= new Set(dispatchedAll ?? [])
            markRoomLedgerDispatched(room, record.seq, {
              all: true,
              skipped: 'legacy-round-completed',
              deferRoomLogPrune: true,
              knownDispatchedAll,
            })
            prunedLegacyInScan = true
          }
          continue
        }
      }
      if (!includeInFlight && recovering?.has(record.seq) === true) continue
      if (!(includeActiveSlots && isColdReconstructedHead) && queuedSeqs.has(record.seq)) continue
      const references = typeof resolveReferences === 'function' ? resolveReferences(record) : undefined
      const unresolvedReferences = record.hasReferences === true && references === undefined
      const mentions = mentionsIn(record.text ?? '', members, references ?? [])
      const invite = resolveUserInvite({ members, adminId: room.admin, mode: room.mode, mentions })
      const allSpeakers = addressedMembers(invite, members)
      const doneBots = dispatchedBots?.get(record.seq)
      const uncompletedSpeakers = doneBots === undefined
        ? allSpeakers
        : allSpeakers.filter(peer => !doneBots.has(peer.id))
      if (uncompletedSpeakers.length === 0 && !unresolvedReferences) {
        if (!includeActiveSlots) markRoomLedgerDispatched(room, record.seq, { all: true })
        continue
      }
      const activeSlots = activeRound?.slots ?? []
      const remainingSpeakers = (includeActiveSlots && isColdReconstructedHead) || activeSlots.length === 0
        ? uncompletedSpeakers
        : uncompletedSpeakers.filter(peer => !activeSlots.some(slot => (
            slot.id === peer.id
            && (slot.status === 'waiting' || slot.status === 'speaking')
            && slot.ledgerDispatchSeqs?.has(record.seq)
          )))
      if (remainingSpeakers.length === 0 && !unresolvedReferences) continue
      const skipIds = new Set(doneBots ?? [])
      for (const peer of uncompletedSpeakers) {
        if (!remainingSpeakers.includes(peer)) skipIds.add(peer.id)
      }
      const note = mentions.all || mentions.found.length > 0 ? 'the user mentioned you' : 'new message from the user'
      pending.push({
        record,
        invite,
        speakers: remainingSpeakers,
        skipSpeakerIds: skipIds.size > 0 ? skipIds : undefined,
        ...(references !== undefined ? { references } : {}),
        note,
      })
    }
    if (prunedLegacyInScan) {
      const updatedRecords = rt.ledger?.records?.(book) ?? []
      const { legacySkippedAll } = dispatchedStateOf(updatedRecords)
      if (pruneLegacyDuplicatesFromRoomLog(room, legacySkippedAll, legacyUserEvents)) {
        saveSoon()
      }
    }
    if (pending.length > 1 && pending.some(item => Number.isFinite(item.record?.originTime))) {
      const orderTimeOf = (rec) => (
        Number.isFinite(rec?.originTime)
          ? rec.originTime
          : (Number.isFinite(rec?.time) ? rec.time : Infinity)
      )
      pending.sort((a, b) => {
        const ta = orderTimeOf(a.record)
        const tb = orderTimeOf(b.record)
        if (ta !== tb) return ta - tb
        return (a.record?.seq ?? 0) - (b.record?.seq ?? 0)
      })
    }
    return pending
  }

  async function recoverPendingRoomLedgerDispatchesInner(roomId, agent, { uncheckedReentry = false } = {}) {
    const room = rt.roomOf(roomId)
    if (room === undefined || disposed || rt.deletingRooms?.has(room.id) || rt.readOnly?.() !== undefined) {
      pendingColdRoomReconstructions.delete(roomId)
      clearPendingRoomLedgerRetry(roomId)
      return 0
    }
    const idleAgent = agent ?? ctx.get?.('agents')?.get?.(rt.sessionOfRoom(room))
    const hasDurableSessionReader = typeof ctx.get?.('sessionPersistence')?.open === 'function'
      || typeof ctx.get?.('sessionQuery')?.observeSession === 'function'
    const ledgerSignature = () => roomLedgerScanSignature(room.id)
    let cachedColdRoomEvidence
    let scannedNativeEvents = false
    let minBlockedNativeOriginTime
    const noteBlockedNativeOrigin = (t) => {
      if (minBlockedNativeOriginTime === undefined || t < minBlockedNativeOriginTime) {
        minBlockedNativeOriginTime = t
      }
    }
    if (idleAgent?.status !== 'running') {
      if (failedRoomLedgerHandovers.has(room.id)) {
        const handoff = handoffOrphanedRoomInboxLedgerPosts(room, { ownerSessionId: idleAgent?.id, agent: idleAgent, returnPromises: true })
        if (Array.isArray(handoff?.promises) && handoff.promises.length > 0) {
          await Promise.allSettled(handoff.promises)
        }
        if (failedRoomLedgerHandovers.has(room.id)) schedulePendingRoomLedgerRetry(room.id)
      }
      const idleRoomSession = idleAgent?.session ?? liveSessionOf(rt.sessionOfRoom(room))
      if (typeof idleRoomSession?.snapshotEvents === 'function') {
        scannedNativeEvents = true
        const liveEvents = idleRoomSession.snapshotEvents()
        const eventsLenBefore = liveEvents.length
        const lastEventBefore = liveEvents.at(-1)
        const roomSidBefore = rt.sessionOfRoom(room)
        const ledgerBefore = ledgerSignature()
        const cachedCleanScan = cleanLiveRoomScans.get(room.id)
        const cleanEligible = !rt.roomActive(room.id)
          && !isStoppingRoom(room.id)
          && !failedRoomLedgerHandovers.has(room.id)
          && !pendingColdRoomReconstructions.has(room.id)
        if (idleAgent === undefined) cleanLiveRoomScans.delete(room.id)
        const cleanCacheHit = idleAgent !== undefined
          && cleanEligible
          && cachedCleanScan !== undefined
          && derefWeakRef(cachedCleanScan.session) === idleRoomSession
          && cachedCleanScan.eventsLen === eventsLenBefore
          && derefWeakRef(cachedCleanScan.lastEvent) === lastEventBefore
          && derefWeakRef(cachedCleanScan.ledgerRef) === ledgerBefore.ledgerRef
          && cachedCleanScan.ledgerLen === ledgerBefore.ledgerLen
          && cachedCleanScan.persistedGen === ledgerBefore.persistedGen
          && cachedCleanScan.claimedGen === ledgerBefore.claimedGen
        if (!cleanCacheHit) {
          if (cachedCleanScan !== undefined && derefWeakRef(cachedCleanScan.session) !== idleRoomSession) cleanLiveRoomScans.delete(room.id)
          const wasStopping = isStoppingRoom(room.id)
          const pendingStoppedClaims = unrestoredAbortedStoppedClaimsIn(room, liveEvents)
          let restoredCount = 0
          if (!wasStopping && !isStoppingRoom(room.id) && idleAgent !== undefined && pendingStoppedClaims.length > 0) {
            restoredCount = await restoreAbortedStoppedRoomClaims(room, idleAgent)
            if (restoredCount > 0 && idleAgent.status === 'idle' && !isStoppingRoom(room.id)) {
              wakePendingRoomAgentInbox(room, idleAgent)
            }
          }
          const scanEvents = restoredCount > 0 ? idleRoomSession.snapshotEvents() : liveEvents
          const pendingAfterRestore = idleAgent === undefined
            ? pendingStoppedClaims
            : (wasStopping || isStoppingRoom(room.id)
              ? pendingStoppedClaims
              : (pendingStoppedClaims.length === 0 && restoredCount === 0
                ? []
                : unrestoredAbortedStoppedClaimsIn(room, scanEvents)))
          const reconstructedCount = await reconstructOrphanedNativeRoomTurnsFromEvents(room, scanEvents, {
            session: idleRoomSession,
            onBlockedOriginTime: noteBlockedNativeOrigin,
          })
          const cleanVerified = idleAgent !== undefined
            && !wasStopping
            && pendingAfterRestore.length === 0
            && restoredCount === 0
            && reconstructedCount === 0
            && minBlockedNativeOriginTime === undefined
            && !rt.roomActive(room.id)
            && !isStoppingRoom(room.id)
            && !failedRoomLedgerHandovers.has(room.id)
            && !pendingColdRoomReconstructions.has(room.id)
            && rt.roomOf(room.id) === room
            && rt.sessionOfRoom(room) === roomSidBefore
            && liveEvents.length === eventsLenBefore
            && liveEvents.at(-1) === lastEventBefore
          if (cleanVerified) {
            const ledgerAfter = ledgerSignature()
            if (
              ledgerAfter.ledgerRef === ledgerBefore.ledgerRef
              && ledgerAfter.ledgerLen === ledgerBefore.ledgerLen
              && ledgerAfter.persistedGen === ledgerBefore.persistedGen
              && ledgerAfter.claimedGen === ledgerBefore.claimedGen
            ) {
              cleanLiveRoomScans.set(room.id, {
                session: asWeakRef(idleRoomSession),
                eventsLen: eventsLenBefore,
                lastEvent: asWeakRef(lastEventBefore),
                ledgerRef: asWeakRef(ledgerBefore.ledgerRef),
                ledgerLen: ledgerBefore.ledgerLen,
                persistedGen: ledgerBefore.persistedGen,
                claimedGen: ledgerBefore.claimedGen,
              })
            } else {
              cleanLiveRoomScans.delete(room.id)
            }
          } else {
            cleanLiveRoomScans.delete(room.id)
          }
        }
      } else if (typeof rt.readSessionEvidence === 'function') {
        const roomSid = rt.sessionOfRoom(room)
        if (typeof roomSid === 'string' && roomSid !== '') {
          try {
            const evidence = await rt.readSessionEvidence(roomSid, AbortSignal.timeout(2_000), { preferPersisted: true })
            if (disposed || rt.deletingRooms?.has(room.id) || rt.roomOf(room.id) !== room || rt.readOnly?.() !== undefined) {
              pendingColdRoomReconstructions.delete(room.id)
              clearPendingRoomLedgerRetry(room.id)
              return 0
            }
            if (evidence?.status === 'ok' && Array.isArray(evidence.events) && evidence.persisted === true) {
              cachedColdRoomEvidence = evidence
              scannedNativeEvents = true
              if (
                !isStoppingRoom(room.id)
                && typeof rt.resolveAgent === 'function'
                && unrestoredAbortedStoppedClaimsIn(room, evidence.events).length > 0
              ) {
                try {
                  const resolvedAgent = await rt.resolveAgent(roomSid)
                  if (resolvedAgent !== undefined && !isStoppingRoom(room.id)) {
                    const restoredCount = await restoreAbortedStoppedRoomClaims(room, resolvedAgent)
                    if (restoredCount > 0 && resolvedAgent.status === 'idle' && !isStoppingRoom(room.id)) {
                      wakePendingRoomAgentInbox(room, resolvedAgent)
                    }
                  }
                } catch (error) {
                  rt.warn?.('ds-bot: restoring cold stopped-aborted room claims for %s failed: %s', room.id, error?.message ?? error)
                  schedulePendingRoomLedgerRetry(room.id)
                }
              }
              await reconstructOrphanedNativeRoomTurnsFromEvents(room, evidence.events, {
                persistedEvents: evidence.events,
                onBlockedOriginTime: noteBlockedNativeOrigin,
              })
            } else if (evidence?.status === 'ok' && Array.isArray(evidence.events) && !hasDurableSessionReader) {
              scannedNativeEvents = true
              if (evidence.events.length > 0) {
                await reconstructOrphanedNativeRoomTurnsFromEvents(room, evidence.events, {
                  onBlockedOriginTime: noteBlockedNativeOrigin,
                })
              } else {
                pendingColdRoomReconstructions.delete(room.id)
              }
            } else if (
              evidence?.status === 'error'
              || (evidence?.status === 'ok' && evidence.persisted !== true)
              || (evidence?.status === 'not_found' && hasDurableSessionReader && evidence.persisted !== true)
            ) {
              pendingColdRoomReconstructions.add(room.id)
              schedulePendingRoomLedgerRetry(room.id)
              rt.warn?.('ds-bot: deferring cold room turn reconstruction for %s because room session evidence is not durably readable: %s', room.id, evidence?.error?.message ?? evidence?.status ?? 'unpersisted')
            } else if (evidence?.status === 'not_found') {
              scannedNativeEvents = true
              pendingColdRoomReconstructions.delete(room.id)
            }
          } catch (error) {
            if (disposed || rt.deletingRooms?.has(room.id) || rt.roomOf(room.id) !== room || rt.readOnly?.() !== undefined) {
              pendingColdRoomReconstructions.delete(room.id)
              clearPendingRoomLedgerRetry(room.id)
              return 0
            }
            pendingColdRoomReconstructions.add(room.id)
            schedulePendingRoomLedgerRetry(room.id)
            rt.warn?.('ds-bot: deferring cold room turn reconstruction for %s because reading room session evidence failed: %s', room.id, error?.message ?? error)
          }
        }
      }
    }
    if (disposed || rt.deletingRooms?.has(room.id) || rt.roomOf(room.id) !== room || rt.readOnly?.() !== undefined) {
      pendingColdRoomReconstructions.delete(room.id)
      clearPendingRoomLedgerRetry(room.id)
      return 0
    }
    const drainIdleLaterPostsIfUnblocked = () => {
      if (
        runningRound(room.id) !== undefined
        || finalizing.has(room.id)
        || inFlightRecoveredDispatches.has(room.id)
        || hasPendingRoomLedgerWork(room)
      ) return 0
      const idleLater = laterPosts.get(room.id)
      if (!Array.isArray(idleLater) || idleLater.length === 0) return 0
      const liveLater = idleLater.filter(post => !isPostStoppedByRoomGen(room, post))
      laterPosts.delete(room.id)
      if (liveLater.length === 0) return 0
      const currentGen = roomStopGen.get(room.id) ?? 0
      const runnable = currentGen > 0
        ? liveLater.filter(post => !Number.isInteger(post?.stopGen) || post.stopGen >= currentGen)
        : liveLater
      if (runnable.length === 0) {
        laterPosts.set(room.id, liveLater)
        return 0
      }
      if (runnable.length < liveLater.length) {
        const runnableSet = new Set(runnable)
        laterPosts.set(room.id, liveLater.filter(post => !runnableSet.has(post)))
      }
      clearPendingRoomLedgerRetry(room.id)
      startRound(room, runnable, agent ?? ctx.get?.('agents')?.get?.(rt.sessionOfRoom(room)))
      return runnable.length
    }
    const bookForInitial = bookOf(room.id)
    const recordsLenBeforeInitial = typeof rt.ledger?.hasBook === 'function' && !rt.ledger.hasBook(bookForInitial)
      ? 0
      : (rt.ledger?.records?.(bookForInitial)?.length ?? 0)
    const initial = pendingRoomLedgerDispatches(room, { includeUnverifiable: true })
    const recordsLenAfterInitial = typeof rt.ledger?.hasBook === 'function' && !rt.ledger.hasBook(bookForInitial)
      ? 0
      : (rt.ledger?.records?.(bookForInitial)?.length ?? 0)
    if (recordsLenAfterInitial > recordsLenBeforeInitial) {
      try { await rt.ledger.written?.(bookForInitial) } catch {}
      if (disposed || rt.deletingRooms?.has(room.id) || rt.roomOf(room.id) === undefined || rt.readOnly?.() !== undefined) {
        clearPendingRoomLedgerRetry(room.id)
        return 0
      }
    }
    const hadUnpersistedSupersedes = hasUnpersistedRoomSupersedes(room.id)
    if (initial.length === 0 && !hadUnpersistedSupersedes) {
      if (hasPendingRoomLedgerWork(room)) {
        schedulePendingRoomLedgerRetry(room.id)
      } else if (!inFlightRecoveredDispatches.has(room.id)) {
        clearPendingRoomLedgerRetry(room.id)
        return drainIdleLaterPostsIfUnblocked()
      }
      return 0
    }
    // Reconcile against native session events before re-dispatching so a crash between
    // native `user/message` flush and ledger `supersede` flush never double-dispatches.
    const currentRoomSid = rt.sessionOfRoom(room)
    const liveRoomSession = agent?.session ?? liveSessionOf(currentRoomSid)
    const refsBySession = new Map()
    const eventsBySession = new Map()
    const checkedSessions = new Set()
    const unreadableSessions = new Set()
    const permanentlyMissingSessions = new Set()
    const recordSessionRefs = (sid, events, readable) => {
      if (typeof sid !== 'string' || sid === '') return
      if (readable) checkedSessions.add(sid)
      if (Array.isArray(events) && readable) {
        refsBySession.set(sid, collectRoomSessionReferences(events))
        eventsBySession.set(sid, events)
      }
    }
    if (typeof liveRoomSession?.snapshotEvents === 'function') {
      const roomSessionEvents = liveRoomSession.snapshotEvents()
      recordSessionRefs(currentRoomSid, roomSessionEvents, true)
      await reconcileRoomLedgerWithSessionEvents(room, roomSessionEvents, { session: liveRoomSession })
    } else if (cachedColdRoomEvidence !== undefined) {
      recordSessionRefs(currentRoomSid, cachedColdRoomEvidence.events, true)
      await reconcileRoomLedgerWithSessionEvents(
        room,
        cachedColdRoomEvidence.events,
        { persistedEvents: cachedColdRoomEvidence.events },
      )
    } else if (typeof rt.readSessionEvidence === 'function') {
      if (typeof currentRoomSid === 'string' && currentRoomSid !== '') {
        try {
          const evidence = await rt.readSessionEvidence(currentRoomSid, AbortSignal.timeout(2_000), { preferPersisted: true })
          if (evidence?.status === 'ok' && Array.isArray(evidence.events)) {
            if (hasDurableSessionReader && evidence.persisted !== true) {
              rt.warn?.('ds-bot: deferring room ledger recovery for %s because room session evidence is not persisted', room.id)
              pendingColdRoomReconstructions.add(room.id)
              schedulePendingRoomLedgerRetry(room.id)
              return 0
            }
            if (
              evidence.persisted === true
              && pendingColdRoomReconstructions.has(room.id)
              && (agent ?? ctx.get?.('agents')?.get?.(currentRoomSid))?.status !== 'running'
            ) {
              scannedNativeEvents = true
              await reconstructOrphanedNativeRoomTurnsFromEvents(room, evidence.events, {
                persistedEvents: evidence.events,
                onBlockedOriginTime: noteBlockedNativeOrigin,
              })
            }
            recordSessionRefs(currentRoomSid, evidence.events, evidence.persisted === true || !hasDurableSessionReader)
            await reconcileRoomLedgerWithSessionEvents(
              room,
              evidence.events,
              evidence.persisted === true ? { persistedEvents: evidence.events } : {},
            )
          } else if (evidence?.status === 'not_found') {
            if (hasDurableSessionReader && evidence.persisted !== true) {
              rt.warn?.('ds-bot: deferring room ledger recovery for %s because room session absence is not persisted', room.id)
              pendingColdRoomReconstructions.add(room.id)
              schedulePendingRoomLedgerRetry(room.id)
              return 0
            }
            permanentlyMissingSessions.add(currentRoomSid)
            recordSessionRefs(currentRoomSid, undefined, true)
          } else {
            rt.warn?.('ds-bot: deferring room ledger recovery for %s because room session evidence is unreadable: %s', room.id, evidence?.error?.message ?? evidence?.error ?? evidence?.status ?? 'error')
            schedulePendingRoomLedgerRetry(room.id)
            return 0
          }
        } catch (error) {
          rt.warn?.('ds-bot: deferring room ledger recovery for %s because room session evidence failed: %s', room.id, error?.message ?? error)
          schedulePendingRoomLedgerRetry(room.id)
          return 0
        }
      }
    }
    if (disposed || rt.deletingRooms?.has(room.id) || rt.roomOf(room.id) === undefined || rt.readOnly?.() !== undefined) {
      clearPendingRoomLedgerRetry(room.id)
      return 0
    }
    // Load persisted reference snapshots from any older room segment recorded on pending
    // records (e.g. after changing the group folder rotated the room to a new Session).
    // Include in-flight/active-slot pending rows so a row transitioning back into the runnable
    // queue mid-pass never lacks its source session check.
    const extraRefSessions = new Set()
    let needsPartFallback = false
    const refScanItems = pendingRoomLedgerDispatches(room, { includeInFlight: true, includeActiveSlots: true, includeUnverifiable: true })
    for (const item of refScanItems) {
      const srcSid = item.record?.eventSession
      if (typeof srcSid === 'string' && srcSid !== '' && srcSid !== currentRoomSid) {
        extraRefSessions.add(srcSid)
      } else if ((item.record?.hasReferences === true || Number.isFinite(item.record?.originTime)) && !(typeof srcSid === 'string' && srcSid !== '')) {
        needsPartFallback = true
      }
    }
    if (needsPartFallback) {
      for (const segment of room.parts ?? []) {
        if (typeof segment?.sessionId === 'string' && segment.sessionId !== '' && segment.sessionId !== currentRoomSid) {
          extraRefSessions.add(segment.sessionId)
        }
      }
    }
    for (const srcSid of extraRefSessions) {
      const liveSrc = liveSessionOf(srcSid)
      if (typeof liveSrc?.snapshotEvents === 'function') {
        recordSessionRefs(srcSid, liveSrc.snapshotEvents(), true)
        continue
      }
      if (typeof rt.readSessionEvidence !== 'function') {
        recordSessionRefs(srcSid, undefined, false)
        continue
      }
      try {
        const evidence = await rt.readSessionEvidence(srcSid, AbortSignal.timeout(2_000), { preferPersisted: true })
        if (disposed || rt.deletingRooms?.has(room.id) || rt.roomOf(room.id) === undefined || rt.readOnly?.() !== undefined) {
          clearPendingRoomLedgerRetry(room.id)
          return 0
        }
        if (evidence?.status === 'ok' && Array.isArray(evidence.events) && (evidence.persisted === true || !hasDurableSessionReader)) {
          recordSessionRefs(srcSid, evidence.events, true)
        } else if (evidence?.status === 'not_found' && (evidence.persisted === true || !hasDurableSessionReader)) {
          permanentlyMissingSessions.add(srcSid)
          recordSessionRefs(srcSid, undefined, true)
        } else {
          unreadableSessions.add(srcSid)
          recordSessionRefs(srcSid, undefined, false)
        }
      } catch {
        unreadableSessions.add(srcSid)
        recordSessionRefs(srcSid, undefined, false)
      }
    }
    if (disposed || rt.deletingRooms?.has(room.id) || rt.roomOf(room.id) === undefined || rt.readOnly?.() !== undefined) {
      clearPendingRoomLedgerRetry(room.id)
      return 0
    }
    const { pruned: prunedLegacy, verifiedModernSeqs } = pruneSettledLegacyColdPendingDispatches(room, eventsBySession)
    if (prunedLegacy > 0) {
      try { await rt.ledger.written?.(bookOf(room.id)) } catch {}
      if (disposed || rt.deletingRooms?.has(room.id) || rt.roomOf(room.id) === undefined || rt.readOnly?.() !== undefined) {
        clearPendingRoomLedgerRetry(room.id)
        return 0
      }
    }
    const bookRecordsAfterPrune = typeof rt.ledger?.hasBook === 'function' && !rt.ledger.hasBook(bookForInitial)
      ? []
      : (rt.ledger?.records?.(bookForInitial) ?? [])
    const postPruneHistory = summarizeRoomLedgerHistory(room, bookRecordsAfterPrune)
    const hasLegacyOrTruncatedHistory = postPruneHistory.hasLegacyRound
      || postPruneHistory.hasLegacyUserRow
    const hasSessionEvidenceReader = typeof rt.readSessionEvidence === 'function'
    const isSessionUnverified = sid => (
      typeof sid === 'string'
      && sid !== ''
      && (unreadableSessions.has(sid) || (hasSessionEvidenceReader && !checkedSessions.has(sid)))
    )
    const isColdRowBlockedByUnreadableSession = (record) => {
      if (
        !hasLegacyOrTruncatedHistory
        || (!hasSessionEvidenceReader && unreadableSessions.size === 0)
        || !Number.isFinite(record?.originTime)
        || (Number.isInteger(record?.seq) && verifiedModernSeqs.has(record.seq))
      ) return false
      const srcSid = typeof record.eventSession === 'string' && record.eventSession !== ''
        ? record.eventSession
        : undefined
      if (srcSid !== undefined) return isSessionUnverified(srcSid)
      if (isSessionUnverified(currentRoomSid)) return true
      return (room.parts ?? []).some(segment => isSessionUnverified(segment?.sessionId))
    }
    const isSourceSessionPermanentlyMissing = (record) => {
      if (permanentlyMissingSessions.size === 0) return false
      const srcSid = typeof record?.eventSession === 'string' && record.eventSession !== ''
        ? record.eventSession
        : undefined
      if (srcSid !== undefined) return permanentlyMissingSessions.has(srcSid)
      const candidates = []
      if (typeof currentRoomSid === 'string' && currentRoomSid !== '') candidates.push(currentRoomSid)
      for (const segment of room.parts ?? []) {
        if (typeof segment?.sessionId === 'string' && segment.sessionId !== '') candidates.push(segment.sessionId)
      }
      if (candidates.some(sid => isSessionUnverified(sid))) return false
      return candidates.some(sid => permanentlyMissingSessions.has(sid))
    }
    const currentRoomAgentRunning = (agent ?? ctx.get?.('agents')?.get?.(currentRoomSid))?.status === 'running'
    const isSourceSessionCheckedWithoutReferences = (record) => {
      if (record?.hasReferences !== true) return false
      const srcSid = typeof record.eventSession === 'string' && record.eventSession !== ''
        ? record.eventSession
        : undefined
      if (srcSid !== undefined) {
        if (srcSid === currentRoomSid && currentRoomAgentRunning) return false
        if (ctx.get?.('agents')?.get?.(srcSid)?.status === 'running') return false
        return checkedSessions.has(srcSid) && !unreadableSessions.has(srcSid)
      }
      if (currentRoomAgentRunning) return false
      const candidates = []
      if (typeof currentRoomSid === 'string' && currentRoomSid !== '') candidates.push(currentRoomSid)
      for (const segment of room.parts ?? []) {
        if (typeof segment?.sessionId === 'string' && segment.sessionId !== '') candidates.push(segment.sessionId)
      }
      if (candidates.some(sid => ctx.get?.('agents')?.get?.(sid)?.status === 'running')) return false
      return candidates.length > 0 && candidates.every(sid => checkedSessions.has(sid) && !unreadableSessions.has(sid))
    }
    const isPermanentlyUnverifiablePendingItem = (item) => {
      const record = item?.record
      if (record === undefined) return false
      const sourceMissing = isSourceSessionPermanentlyMissing(record)
      const isAmbiguousLegacyCold = (
        sourceMissing
        && hasLegacyOrTruncatedHistory
        && Number.isFinite(record.originTime)
        && !(Number.isInteger(record.seq) && verifiedModernSeqs.has(record.seq))
      )
      const isLostReferences = record.hasReferences === true
        && item.references === undefined
        && (sourceMissing || isSourceSessionCheckedWithoutReferences(record))
      return isAmbiguousLegacyCold || isLostReferences
    }
    const resolveReferences = (record) => {
      const identity = { inboxId: record?.messageId, rpcId: record?.rpcId }
      const srcSid = typeof record?.eventSession === 'string' && record.eventSession !== ''
        ? record.eventSession
        : currentRoomSid
      const direct = refsOfIdentity(refsBySession.get(srcSid), identity)
      if (direct !== undefined) return direct
      if (record?.hasReferences === true && !(typeof record?.eventSession === 'string' && record.eventSession !== '')) {
        const parts = room.parts ?? []
        for (let i = parts.length - 1; i >= 0; i -= 1) {
          const partSid = parts[i]?.sessionId
          if (typeof partSid !== 'string' || partSid === '') continue
          const found = refsOfIdentity(refsBySession.get(partSid), identity)
          if (found !== undefined) return found
        }
      }
      return undefined
    }
    const rawBeforeMemberCheck = pendingRoomLedgerDispatches(room, { resolveReferences, includeUnverifiable: true })
    const beforeMemberCheck = []
    for (const item of rawBeforeMemberCheck) {
      if (isPermanentlyUnverifiablePendingItem(item)) {
        const reason = item.record.hasReferences === true && item.references === undefined
          ? (isSourceSessionPermanentlyMissing(item.record)
              ? `source session ${item.record.eventSession ?? 'segment'} is permanently missing and its reference snapshot cannot be recovered`
              : `source session ${item.record.eventSession ?? 'segment'} was read durably without a matching reference snapshot`)
          : `source session ${item.record.eventSession ?? 'segment'} is permanently missing so legacy vs modern origin cannot be verified`
        markPermanentlyUnverifiablePendingSeq(room, item.record.seq, reason)
        continue
      }
      clearPermanentlyUnverifiablePendingSeq(room.id, item.record.seq)
      beforeMemberCheck.push(item)
    }
    if (beforeMemberCheck.length === 0) {
      if (hasPendingRoomLedgerWork(room)) {
        schedulePendingRoomLedgerRetry(room.id)
      } else if (!inFlightRecoveredDispatches.has(room.id)) {
        clearPendingRoomLedgerRetry(room.id)
        return drainIdleLaterPostsIfUnblocked()
      }
      return 0
    }
    // Fail closed when a legacy/truncated room has a persisted cold-reconstructed `originTime`
    // row whose source session was transiently unreadable (or a row whose references could not
    // yet be resolved): skip member receipt checks from that point onward until resolved.
    const firstBlockedAt = beforeMemberCheck.findIndex(item => (
      isColdRowBlockedByUnreadableSession(item.record)
      || (item.record.hasReferences === true && item.references === undefined)
    ))
    const memberCheckItems = firstBlockedAt === -1
      ? beforeMemberCheck
      : beforeMemberCheck.slice(0, firstBlockedAt)
    const checkedMemberPairs = new Map()
    for (const item of memberCheckItems) {
      checkedMemberPairs.set(item.record.seq, new Set((item.speakers ?? []).map(peer => peer.id)))
    }
    // Reconcile against target members' group sessions so a crash after member admission
    // was flushed (but before `onDelivered` persisted `dispatched`) never re-executes the invite.
    const { marked, claimedBySeq, unknownBySeq, cancelledBySeq } = memberCheckItems.length > 0
      ? await reconcileRoomLedgerWithMemberSessions(room, memberCheckItems)
      : { marked: 0, claimedBySeq: new Map(), unknownBySeq: new Map(), cancelledBySeq: new Map() }
    if (marked > 0) {
      try { await rt.ledger.written?.(bookOf(room.id)) } catch {}
    }
    if (disposed || rt.deletingRooms?.has(room.id) || rt.roomOf(room.id) === undefined || rt.readOnly?.() !== undefined) {
      clearPendingRoomLedgerRetry(room.id)
      return 0
    }
    // Re-read pending dispatches synchronously right before `trackRecoveredDispatches` (zero awaits
    // between snapshot and claim) so concurrent callers can never double-dispatch the same seq.
    // Include currently in-flight recovered items so a partial head that still has unassigned
    // speakers keeps its FIFO barrier against any later suffix during concurrent/retry recoveries.
    const recoveringSeqs = inFlightRecoveredDispatches.get(room.id)
    let pending = pendingRoomLedgerDispatches(room, { resolveReferences, includeInFlight: true })
    const activeBlockingHeads = pending.length > 0
      ? pendingRoomLedgerDispatches(room, { includeInFlight: true, includeActiveSlots: true }).filter(
          item => Number.isFinite(item.record?.originTime),
        )
      : []
    let hasMissingReferences = false
    let hasUnverifiedLegacyColdRow = false
    let hasUncheckedMemberReceipt = false
    let hasDeferredInFlightHead = false
    let hasDeferredNativeHead = false
    const liveRoomAgent = agent ?? ctx.get?.('agents')?.get?.(rt.sessionOfRoom(room))
    if (liveRoomAgent?.status === 'running' && pending.length > 0) {
      const claimedRoomSeqs = sessionClaimedSeqs.get(room.id)
      const pendingHandoverSeqs = pendingSessionHandovers.get(room.id)
      for (const item of pending) {
        const seq = item.record.seq
        const nativeInFlight = claimedRoomSeqs?.has(seq) === true
          || (pendingHandoverSeqs !== undefined && [...pendingHandoverSeqs].some(entry => entry.seq === seq))
        if (!nativeInFlight) continue
        let set = claimedBySeq.get(seq)
        if (set === undefined) { set = new Set(); claimedBySeq.set(seq, set) }
        for (const peer of item.speakers) set.add(peer.id)
      }
    }
    if (!scannedNativeEvents && minBlockedNativeOriginTime === undefined && pendingColdRoomReconstructions.has(room.id)) {
      minBlockedNativeOriginTime = -Infinity
    }
    if (pending.length > 0) {
      const orderTimeOfRecord = (rec) => (
        Number.isFinite(rec?.originTime)
          ? rec.originTime
          : (Number.isFinite(rec?.time) ? rec.time : Infinity)
      )
      const runnable = []
      for (const item of pending) {
        const seq = item.record.seq
        if (minBlockedNativeOriginTime !== undefined && orderTimeOfRecord(item.record) >= minBlockedNativeOriginTime) {
          // An earlier persisted native turn could not yet be reconstructed into the ledger
          // (e.g. cold append EIO or concurrent handover): keep its FIFO slot and block later items.
          hasDeferredNativeHead = true
          break
        }
        if (activeBlockingHeads.some((head) => {
          if (head.record.seq === seq) return false
          const th = orderTimeOfRecord(head.record)
          const ti = orderTimeOfRecord(item.record)
          return th < ti || (th === ti && head.record.seq < seq)
        })) {
          // An earlier cold-reconstructed or recovered head is still in an active round slot
          // without durable target delivery proof yet: block strictly later items while still
          // allowing remaining targets of that same head (`head.record.seq === seq`) to proceed.
          hasDeferredInFlightHead = true
          break
        }
        if (recoveringSeqs?.has(seq) === true) {
          // Earlier item is already in-flight with remaining unassigned speaker(s): never
          // double-dispatch it here, and block every later item from overtaking it in FIFO order.
          hasDeferredInFlightHead = true
          break
        }
        if (isPermanentlyUnverifiablePendingItem(item)) {
          const reason = item.record.hasReferences === true && item.references === undefined
            ? (isSourceSessionPermanentlyMissing(item.record)
                ? `source session ${item.record.eventSession ?? 'segment'} is permanently missing and its reference snapshot cannot be recovered`
                : `source session ${item.record.eventSession ?? 'segment'} was read durably without a matching reference snapshot`)
            : `source session ${item.record.eventSession ?? 'segment'} is permanently missing so legacy vs modern origin cannot be verified`
          markPermanentlyUnverifiablePendingSeq(room, seq, reason)
          continue
        }
        if (isColdRowBlockedByUnreadableSession(item.record)) {
          hasUnverifiedLegacyColdRow = true
          break
        }
        if (item.record.hasReferences === true && item.references === undefined) {
          hasMissingReferences = true
          break
        }
        const checkedBotsForSeq = checkedMemberPairs.get(seq)
        if (checkedBotsForSeq === undefined || item.speakers.some(peer => !checkedBotsForSeq.has(peer.id))) {
          // Never dispatch an item (or a newly computed speaker after mid-await mode/admin/member
          // changes) whose member receipts were not checked in this pass.
          hasUncheckedMemberReceipt = true
          break
        }
        const held = new Set([
          ...(claimedBySeq.get(seq) ?? []),
          ...(unknownBySeq.get(seq) ?? []),
          ...(cancelledBySeq.get(seq) ?? []),
        ])
        if (held.size === 0) {
          runnable.push(item)
          continue
        }
        const hasTransientHold = item.speakers.some(peer => claimedBySeq.get(seq)?.has(peer.id) || unknownBySeq.get(seq)?.has(peer.id))
        const speakers = item.speakers.filter(peer => !held.has(peer.id))
        if (speakers.length === 0) {
          // Non-terminal holds (in-flight claim or unreadable member receipt proof) block later
          // items from jumping ahead; fully cancelled items are terminal and do not block FIFO.
          if (hasTransientHold) break
          continue
        }
        const skipSpeakerIds = new Set(item.skipSpeakerIds ?? [])
        for (const id of held) skipSpeakerIds.add(id)
        runnable.push({ ...item, speakers, skipSpeakerIds })
        // Partially deliverable item whose remaining target(s) are transiently held may still
        // dispatch its ready speakers now, while strictly later items wait behind it in FIFO order.
        if (hasTransientHold) break
      }
      pending = runnable
    }
    if (
      pending.length === 0
      && hasUncheckedMemberReceipt
      && !uncheckedReentry
      && !hasMissingReferences
      && !hasUnverifiedLegacyColdRow
      && !hasDeferredInFlightHead
      && !hasDeferredNativeHead
      && unknownBySeq.size === 0
      && claimedBySeq.size === 0
      && !hasUnpersistedRoomSupersedes(room.id)
      && !failedRoomLedgerHandovers.has(room.id)
      && !pendingColdRoomReconstructions.has(room.id)
    ) {
      return await recoverPendingRoomLedgerDispatchesInner(roomId, agent, { uncheckedReentry: true })
    }
    const hasDeferred = hasMissingReferences || hasUnverifiedLegacyColdRow || hasUncheckedMemberReceipt || hasDeferredInFlightHead || hasDeferredNativeHead || unknownBySeq.size > 0 || claimedBySeq.size > 0 || hasUnpersistedRoomSupersedes(room.id) || failedRoomLedgerHandovers.has(room.id) || pendingColdRoomReconstructions.has(room.id)
    if (hasDeferred) {
      schedulePendingRoomLedgerRetry(room.id)
    } else if (pending.length === 0 && !inFlightRecoveredDispatches.has(room.id)) {
      clearPendingRoomLedgerRetry(room.id)
      return drainIdleLaterPostsIfUnblocked()
    }
    if (pending.length === 0) return 0
    if (!hasDeferred) {
      const retryEntry = pendingRoomLedgerRetries.get(room.id)
      if (retryEntry?.timer !== undefined) {
        clearTimeout(retryEntry.timer)
        retryEntry.timer = undefined
      }
    }
    ensureRoomLog(room)
    const running = runningRound(room.id)
    const runningHasIsolated = roundHasReferences(running) || roundHasImages(running)
    const canJoinRunning = running !== undefined && !running.starting && !running.closed && !running.abort?.signal.aborted
    let batch
    if (canJoinRunning) {
      // Messages carrying session references or images require their own isolated round — and a
      // running round that already carries them must never admit unrelated messages, or their
      // speakers would receive the first message's exclusive reference snapshot or images.
      // Preserve FIFO order by truncating before the first isolated item instead of filtering past it.
      const firstIsolatedAt = pending.findIndex(postRequiresIsolatedRound)
      batch = canRoundAdmitNewUserLine(running)
        ? (firstIsolatedAt === -1 ? pending : pending.slice(0, firstIsolatedAt))
        : []
      if (batch.length > 1 && Number.isFinite(batch[0]?.record?.originTime)) {
        batch = [batch[0]]
      }
    } else {
      batch = splitRoundBatch(pending).batch
      if (batch.length > 1 && Number.isFinite(batch[0]?.record?.originTime)) {
        // Isolate a cold-reconstructed native opener in its own earlier round so a warmer
        // target member on a later message can never deliver ahead of the reconstructed opener.
        batch = [batch[0]]
      } else {
        const firstSeqDrop = batch.findIndex((item, idx) => idx > 0
          && Number.isInteger(batch[idx - 1]?.record?.seq)
          && Number.isInteger(item?.record?.seq)
          && batch[idx - 1].record.seq > item.record.seq)
        if (firstSeqDrop > 0) batch = batch.slice(0, firstSeqDrop)
      }
    }
    if (batch.length < pending.length) schedulePendingRoomLedgerRetry(room.id)
    if (batch.length === 0) return 0
    if (running === undefined && !finalizing.has(room.id)) {
      const currentLater = laterPosts.get(room.id)
      if (Array.isArray(currentLater) && currentLater.length > 0) {
        const pendingBySeq = new Map(pending.map(item => [item.record.seq, item]))
        const bookRecords = rt.ledger?.records?.(bookOf(room.id)) ?? []
        const { dispatchedAll } = dispatchedStateOf(bookRecords)
        const boundEntries = []
        let laterChanged = false
        for (const post of currentLater) {
          if (post?.botId !== undefined || post?.kickoff === true) {
            boundEntries.push({ post, seq: undefined })
            continue
          }
          const rpcId = typeof post?.rpcId === 'string' && post.rpcId.trim() !== '' ? post.rpcId.trim() : undefined
          const inboxId = typeof post?.messageId === 'string' && post.messageId.trim() !== '' ? post.messageId.trim() : undefined
          if (isRoomIdentityCancelled(room, { inboxId, rpcId })) {
            laterChanged = true
            continue
          }
          const matchedSeq = Number.isInteger(post?.ledgerDispatchSeq)
            ? post.ledgerDispatchSeq
            : findMatchingRoomLedgerDispatchRecord(room.id, { inboxId, rpcId })?.seq
          if (Number.isInteger(matchedSeq) && dispatchedAll?.has(matchedSeq) === true) {
            laterChanged = true
            continue
          }
          if (!Number.isInteger(matchedSeq) && isAsyncRelayCoveredByCompletedRound(bookRecords, { inboxId, rpcId })) {
            laterChanged = true
            continue
          }
          const pendingItem = Number.isInteger(matchedSeq) ? pendingBySeq.get(matchedSeq) : undefined
          if (pendingItem !== undefined) {
            const prevSkip = post.skipSpeakerIds
            const nextSkip = pendingItem.skipSpeakerIds
            const skipChanged = (prevSkip?.size ?? 0) !== (nextSkip?.size ?? 0)
              || (prevSkip !== undefined && [...prevSkip].some(id => !nextSkip?.has(id)))
            if (post.logged !== matchedSeq || post.ledgerDispatchSeq !== matchedSeq || (pendingItem.references !== undefined && post.references === undefined) || skipChanged) {
              laterChanged = true
              const boundPost = {
                ...post,
                logged: matchedSeq,
                ledgerDispatchSeq: matchedSeq,
                ...(pendingItem.references !== undefined && post.references === undefined ? { references: pendingItem.references } : {}),
                ...(nextSkip !== undefined ? { skipSpeakerIds: nextSkip } : {}),
              }
              if (nextSkip === undefined && 'skipSpeakerIds' in boundPost) delete boundPost.skipSpeakerIds
              boundEntries.push({ post: boundPost, seq: matchedSeq })
              continue
            }
          }
          boundEntries.push({ post, seq: matchedSeq })
        }
        const laterSeqToIndex = new Map()
        for (let i = 0; i < boundEntries.length; i += 1) {
          const seq = boundEntries[i].seq
          if (Number.isInteger(seq) && !laterSeqToIndex.has(seq)) laterSeqToIndex.set(seq, i)
        }
        const firstIdx = laterSeqToIndex.get(batch[0].record.seq)
        if (firstIdx !== undefined && firstIdx > 0) {
          const prefix = boundEntries.slice(0, firstIdx)
          if (prefix.every(entry => entry.post?.botId !== undefined || entry.post?.kickoff === true)) {
            const leadingBotPosts = prefix.map(entry => entry.post)
            const remainingLater = boundEntries.slice(firstIdx).map(entry => entry.post)
            if (remainingLater.length > 0) laterPosts.set(room.id, remainingLater)
            else laterPosts.delete(room.id)
            startRound(room, leadingBotPosts, agent)
            return leadingBotPosts.length
          }
          // An earlier non-terminal user post in `laterPosts` is temporarily unready
          // (e.g. awaiting ledger reconstruction or readable member receipt proof): keep its
          // FIFO slot and defer `batch` until it becomes ready or terminates.
          if (laterChanged) laterPosts.set(room.id, boundEntries.map(entry => entry.post))
          if (prefix.some(entry => entry.post?.botId === undefined && entry.post?.kickoff !== true && !Number.isInteger(entry.seq))) {
            pendingColdRoomReconstructions.add(room.id)
          }
          schedulePendingRoomLedgerRetry(room.id)
          return 0
        }
        if (batch.length > 1) {
          const keptBatch = []
          let laterCursor = firstIdx === undefined ? 0 : firstIdx
          for (let i = 0; i < batch.length; i += 1) {
            const item = batch[i]
            const idx = laterSeqToIndex.get(item.record.seq)
            if (idx === undefined) {
              if (i === 0 || laterCursor === 0) keptBatch.push(item)
              else break
            } else if (i === 0) {
              keptBatch.push(item)
              laterCursor = idx + 1
            } else if (idx === laterCursor) {
              keptBatch.push(item)
              laterCursor = idx + 1
            } else {
              break
            }
          }
          if (keptBatch.length < batch.length) {
            batch = keptBatch
            schedulePendingRoomLedgerRetry(room.id)
          }
        }
        const selectedSeqSet = new Set(batch.map(item => item.record.seq))
        const nextLater = []
        for (const entry of boundEntries) {
          if (Number.isInteger(entry.seq) && selectedSeqSet.has(entry.seq)) {
            laterChanged = true
            continue
          }
          nextLater.push(entry.post)
        }
        if (laterChanged) {
          if (nextLater.length > 0) laterPosts.set(room.id, nextLater)
          else laterPosts.delete(room.id)
        }
      }
    }
    const batchSeqSet = new Set(batch.map(item => item.record.seq))
    const currentRoomInbox = rt.roomInbox.get(room.id)
    if (Array.isArray(currentRoomInbox) && currentRoomInbox.length > 0 && liveRoomAgent?.status !== 'running') {
      const keptInbox = currentRoomInbox.filter((post) => {
        if (post?.botId !== undefined) return true
        const matched = findMatchingRoomLedgerDispatchRecord(room.id, { inboxId: post?.messageId, rpcId: post?.rpcId })
        return !(matched !== undefined && batchSeqSet.has(matched.seq))
      })
      if (keptInbox.length !== currentRoomInbox.length) {
        if (keptInbox.length > 0) rt.roomInbox.set(room.id, keptInbox)
        else rt.roomInbox.delete(room.id)
      }
    }
    for (const { record } of batch) {
      const alreadyInLog = room.log.some(line => (
        line.seq === record.seq
        || (typeof record.rpcId === 'string' && record.rpcId !== '' && line.rpcId === record.rpcId)
        || (typeof record.messageId === 'string' && record.messageId !== '' && line.messageId === record.messageId)
        || (Number.isInteger(record.eventSeq) && line.eventSeq === record.eventSeq && line.eventSession === record.eventSession)
      ))
      if (!alreadyInLog) {
        const line = cutLine(record)
        const at = Number.isInteger(line.seq) ? room.log.findIndex(other => Number.isInteger(other.seq) && other.seq > line.seq) : -1
        room.log = (at === -1 ? [...room.log, line] : [...room.log.slice(0, at), line, ...room.log.slice(at)]).slice(-ROOM_LOG_MAX)
      }
      if (Number.isInteger(record.seq) && record.seq > room.seq) room.seq = record.seq
    }
    const seqs = batch.map(item => item.record.seq)
    trackRecoveredDispatches(room.id, seqs)
    let handedOff = false
    try {
      const recoveredPosts = batch.map(({ record, skipSpeakerIds, references }) => ({
        logged: record.seq,
        text: record.text ?? '',
        ...(record.via ? { via: record.via } : {}),
        ...(record.images !== undefined ? { images: record.images } : {}),
        ...(record.files !== undefined ? { files: record.files } : {}),
        ...(references !== undefined ? { references } : {}),
        ...(typeof record.rpcId === 'string' && record.rpcId !== '' ? { rpcId: record.rpcId } : {}),
        ...(typeof record.messageId === 'string' && record.messageId !== '' ? { messageId: record.messageId } : {}),
        ledgerDispatchSeq: record.seq,
        ...(skipSpeakerIds !== undefined ? { skipSpeakerIds } : {}),
      }))
      if (canJoinRunning) {
        for (const item of batch) {
          running.userIdentities ??= new Set()
          for (const key of roomIdentityKeysOf({ inboxId: item.record.messageId, rpcId: item.record.rpcId })) running.userIdentities.add(key)
          callIn(running, item.speakers, item.note, undefined, {
            ordered: item.invite.ordered === true,
            inviteText: item.record.text ?? '',
            userOriginated: true,
            ledgerDispatchSeq: item.record.seq,
          })
        }
        const activeRuns = [...(roundRuns.get(room.id) ?? [])]
        if (activeRuns.length > 0) {
          handedOff = true
          void Promise.allSettled(activeRuns).finally(() => {
            untrackRecoveredDispatches(room.id, seqs)
            if (!disposed && !rt.deletingRooms?.has(room.id) && rt.roomOf(room.id) === room && rt.readOnly?.() === undefined) {
              if (hasPendingRoomLedgerWork(room)) schedulePendingRoomLedgerRetry(room.id)
              else if (!inFlightRecoveredDispatches.has(room.id)) clearPendingRoomLedgerRetry(room.id)
            } else {
              clearPendingRoomLedgerRetry(room.id)
            }
          })
        } else {
          untrackRecoveredDispatches(room.id, seqs)
          handedOff = true
          if (!disposed && !rt.deletingRooms?.has(room.id) && rt.roomOf(room.id) === room && rt.readOnly?.() === undefined) {
            if (hasPendingRoomLedgerWork(room)) schedulePendingRoomLedgerRetry(room.id)
            else if (!inFlightRecoveredDispatches.has(room.id)) clearPendingRoomLedgerRetry(room.id)
          } else {
            clearPendingRoomLedgerRetry(room.id)
          }
        }
        return batch.length
      }
      if (finalizing.has(room.id) || running !== undefined) {
        const existingLater = laterPosts.get(room.id) ?? []
        const hasAnyIsolated = runningHasIsolated || recoveredPosts.some(postRequiresIsolatedRound) || existingLater.some(postRequiresIsolatedRound)
        if (hasAnyIsolated && (runningHasIsolated || existingLater.length > 0 || recoveredPosts.length > 1)) {
          schedulePendingRoomLedgerRetry(room.id)
          return 0
        }
        laterPosts.set(room.id, [...existingLater, ...recoveredPosts])
        handedOff = true
        return batch.length
      }
      startRound(room, recoveredPosts, agent)
      handedOff = true
      return batch.length
    } finally {
      if (!handedOff) {
        untrackRecoveredDispatches(room.id, seqs)
        if (!disposed && !rt.deletingRooms?.has(room.id) && rt.roomOf(room.id) === room && rt.readOnly?.() === undefined && pendingRoomLedgerDispatches(room).length > 0) {
          schedulePendingRoomLedgerRetry(room.id)
        }
      }
    }
  }
  async function recoverPendingRoomLedgerDispatches(roomOrId, agent) {
    const room = typeof roomOrId === 'string' ? rt.roomOf(roomOrId) : roomOrId
    if (room === undefined || disposed || rt.deletingRooms?.has(room.id) || rt.readOnly?.() !== undefined) {
      if (typeof roomOrId === 'string') clearPendingRoomLedgerRetry(roomOrId)
      else if (room !== undefined) clearPendingRoomLedgerRetry(room.id)
      return 0
    }
    const roomId = room.id
    activeRoomLedgerRecoveries.set(roomId, (activeRoomLedgerRecoveries.get(roomId) ?? 0) + 1)
    try {
      return await recoverPendingRoomLedgerDispatchesInner(roomId, agent)
    } finally {
      const next = (activeRoomLedgerRecoveries.get(roomId) ?? 1) - 1
      if (next <= 0) activeRoomLedgerRecoveries.delete(roomId)
      else activeRoomLedgerRecoveries.set(roomId, next)
    }
  }
  rt.recoverPendingRoomLedgerDispatches = recoverPendingRoomLedgerDispatches

  const roomIdForAgent = (agent) => {
    const id = agent?.id ?? agent?.session?.id
    if (typeof id !== 'string' || id === '') return undefined
    const direct = rt.roomOf(id)
    if (direct !== undefined) return direct.id
    const past = rt.pastOwners?.get?.(id)
    if (past !== undefined && past.botId === undefined && typeof past.roomId === 'string') return past.roomId
    return undefined
  }
  ctx.effect(() => {
    const off = ctx.on('agent/disposed', ({ agent } = {}) => {
      const roomId = roomIdForAgent(agent)
      if (roomId !== undefined) cleanLiveRoomScans.delete(roomId)
      if (agent?.session !== null && typeof agent?.session === 'object') {
        unhandledTurnScanCache.delete(agent.session)
      }
    })
    return () => {
      try { off?.() } catch { /* already disposed */ }
    }
  }, 'ds-bot: clean room scan cache on agent dispose')

  const reconstructOrphanedLedgerDispatch = (room, post, agent) => {
    if (room === undefined || post === undefined || disposed || rt.deletingRooms?.has(room.id) || rt.readOnly?.() !== undefined) return undefined
    const rpcId = typeof post.rpcId === 'string' && post.rpcId.trim() !== '' ? post.rpcId.trim() : undefined
    const inboxId = typeof post.messageId === 'string' && post.messageId.trim() !== '' ? post.messageId.trim() : undefined
    const identity = { inboxId, rpcId }
    const keys = roomIdentityKeysOf(identity)
    if (keys.length === 0) return undefined
    if (isRoomIdentityCancelled(room, identity)) {
      clearFailedRoomLedgerHandover(room.id, identity)
      return undefined
    }
    if (findMatchingRoomLedgerDispatchRecord(room.id, identity) !== undefined) return undefined
    let inFlight = reconstructingRoomLedger.get(room.id)
    if (inFlight !== undefined && keys.some(key => inFlight.has(key))) return undefined
    if (inFlight === undefined) {
      inFlight = new Set()
      reconstructingRoomLedger.set(room.id, inFlight)
    }
    for (const key of keys) inFlight.add(key)
    const book = bookOf(room.id)
    const rec = appendLine(room, {
      who: 'User',
      text: post.text ?? '',
      ...(Array.isArray(post.images) && post.images.length > 0 ? { images: post.images } : {}),
      ...(Array.isArray(post.files) && post.files.length > 0 ? { files: post.files } : {}),
      ...(post.via ? { via: post.via } : {}),
      ...(rpcId !== undefined ? { rpcId } : {}),
      ...(post.eventSeq !== undefined ? { eventSeq: post.eventSeq } : {}),
      ...(post.eventSession !== undefined ? { eventSession: post.eventSession } : {}),
      ...(inboxId !== undefined ? { messageId: inboxId } : {}),
      dispatch: 'pending',
    })
    noteSessionClaimedSeq(room.id, rec.seq)
    const write = lineWrites.get(lineWriteKey(room, rec.seq)) ?? rt.ledger.written?.(book)
    const task = (async () => {
      try {
        if (write !== undefined) await write
        if (!persistedCheck(book)(rec)) {
          clearSessionClaimedSeq(room.id, rec.seq)
          schedulePendingRoomLedgerRetry(room.id)
          return
        }
        const currentInbox = rt.roomInbox.get(room.id)
        if (Array.isArray(currentInbox) && currentInbox.length > 0) {
          const kept = currentInbox.filter(item => item !== post)
          if (kept.length !== currentInbox.length) {
            if (kept.length > 0) rt.roomInbox.set(room.id, kept)
            else rt.roomInbox.delete(room.id)
          }
        }
        clearFailedRoomLedgerHandover(room.id, identity)
        if (isRoomIdentityCancelled(room, identity)) {
          markRoomLedgerDispatched(room, rec.seq, { all: true, cancelled: true })
          try { await rt.ledger.written?.(book) } catch {}
          return
        }
        const liveSession = agent?.session ?? liveSessionOf(post.eventSession ?? rt.sessionOfRoom(room))
        await supersedeRoomLedgerLine(room, rec, 'session-claimed', liveSession !== undefined ? { session: liveSession } : {})
        if (!disposed && !rt.deletingRooms?.has(room.id) && rt.roomOf(room.id) === room && rt.readOnly?.() === undefined) {
          await recoverPendingRoomLedgerDispatches(room, agent)
        }
      } catch (error) {
        clearSessionClaimedSeq(room.id, rec.seq)
        rt.warn?.('ds-bot: reconstructing durable ledger dispatch for %s failed: %s', room.id, error?.message ?? error)
        if (!disposed && !rt.deletingRooms?.has(room.id) && rt.roomOf(room.id) === room && rt.readOnly?.() === undefined) {
          schedulePendingRoomLedgerRetry(room.id)
        }
      } finally {
        const set = reconstructingRoomLedger.get(room.id)
        if (set !== undefined) {
          for (const key of keys) set.delete(key)
          if (set.size === 0) reconstructingRoomLedger.delete(room.id)
        }
      }
    })()
    return task
  }

  const handoffOrphanedRoomInboxLedgerPosts = (roomOrId, { ownerSessionId, agent, returnPromises = false } = {}) => {
    const room = typeof roomOrId === 'string' ? rt.roomOf(roomOrId) : roomOrId
    if (room === undefined || disposed || rt.deletingRooms?.has(room.id) || rt.readOnly?.() !== undefined) {
      return returnPromises ? { count: 0, promises: [] } : 0
    }
    const inbox = rt.roomInbox.get(room.id)
    if (!Array.isArray(inbox) || inbox.length === 0) {
      return returnPromises ? { count: 0, promises: [] } : 0
    }
    const book = bookOf(room.id)
    const persisted = persistedCheck(book)
    let released = 0
    const promises = []
    const kept = []
    for (const post of inbox) {
      if (post?.botId !== undefined) {
        kept.push(post)
        continue
      }
      if (
        typeof ownerSessionId === 'string'
        && ownerSessionId !== ''
        && typeof post.eventSession === 'string'
        && post.eventSession !== ''
        && post.eventSession !== ownerSessionId
      ) {
        kept.push(post)
        continue
      }
      const identity = {
        inboxId: typeof post?.messageId === 'string' && post.messageId !== '' ? post.messageId : undefined,
        rpcId: typeof post?.rpcId === 'string' && post.rpcId.trim() !== '' ? post.rpcId.trim() : undefined,
      }
      if (isRoomIdentityCancelled(room, identity)) {
        clearFailedRoomLedgerHandover(room.id, identity)
        released += 1
        continue
      }
      const matched = findMatchingRoomLedgerDispatchRecord(room.id, identity, persisted)
      // Only release the native queue copy once the ledger dispatch record is durably persisted
      // on disk; if an uncommitted ledger append fails with EIO and rolls back, reconstruct a
      // durable `dispatch: 'pending'` ledger record so both live and cold recovery share one identity.
      if (matched !== undefined && persisted(matched)) {
        clearFailedRoomLedgerHandover(room.id, identity)
        released += 1
        continue
      }
      if (
        matched === undefined
        && hasFailedRoomLedgerHandover(room.id, identity)
        && findInFlightRoomDrain(room.id, identity) === undefined
      ) {
        const task = reconstructOrphanedLedgerDispatch(room, post, agent)
        if (task !== undefined) promises.push(task)
      }
      kept.push(post)
    }
    if (released > 0) {
      if (kept.length > 0) rt.roomInbox.set(room.id, kept)
      else rt.roomInbox.delete(room.id)
      schedulePendingRoomLedgerRetry(room.id)
    }
    const count = released + promises.length
    return returnPromises ? { count, promises } : count
  }

  // Reconcile any missing ledger `supersede`, prune crash-surviving inbox entries whose
  // room ledger handover already landed on disk, and resume any persisted `dispatch: 'pending'`
  // user invites before DSH releases queued input (`agent/created` listeners are awaited serially).
  ctx.on('agent/created', async ({ agent } = {}) => {
    if (agent === undefined) return
    await rt.load()
    const roomId = roomIdForAgent(agent)
    if (roomId === undefined) {
      const sid = agent.id ?? agent.session?.id
      const owner = typeof sid === 'string' && sid !== ''
        ? (rt.groupOwners.get(sid) ?? rt.pastOwners?.get?.(sid))
        : undefined
      if (owner?.roomId !== undefined && owner?.botId !== undefined) {
        if (pruneCancelledMemberRoomInbox(owner.roomId, owner.botId, agent) > 0) {
          try { await ctx.sessions?.flush?.(agent.session) } catch {}
        }
      }
      return
    }
    cleanLiveRoomScans.delete(roomId)
    const wasStopping = isStoppingRoom(roomId)
    const initialRoom = rt.roomOf(roomId)
    const initialEvents = typeof agent.session?.snapshotEvents === 'function' ? agent.session.snapshotEvents() : undefined
    const pendingStoppedClaims = initialRoom !== undefined && Array.isArray(initialEvents)
      ? unrestoredAbortedStoppedClaimsIn(initialRoom, initialEvents)
      : []
    const restoredAborted = pendingStoppedClaims.length > 0
      ? await restoreAbortedStoppedRoomClaims(roomId, agent, { events: initialEvents })
      : 0
    const events = restoredAborted > 0 && typeof agent.session?.snapshotEvents === 'function'
      ? agent.session.snapshotEvents()
      : initialEvents
    if (Array.isArray(events)) {
      await reconcileRoomLedgerWithSessionEvents(roomId, events, { session: agent.session })
      const room = rt.roomOf(roomId)
      const roomSidBefore = room !== undefined ? rt.sessionOfRoom(room) : undefined
      const ledgerBefore = room !== undefined ? roomLedgerScanSignature(room.id) : undefined
      let blockedOnCreated = false
      const reconstructedCount = await reconstructOrphanedNativeRoomTurnsFromEvents(roomId, events, {
        session: agent.session,
        onBlockedOriginTime: () => { blockedOnCreated = true },
      })
      if (
        room !== undefined
        && agent.status !== 'running'
        && !wasStopping
        && pendingStoppedClaims.length === 0
        && restoredAborted === 0
        && reconstructedCount === 0
        && !blockedOnCreated
        && !disposed
        && !rt.deletingRooms?.has(room.id)
        && rt.readOnly?.() === undefined
        && !rt.roomActive(room.id)
        && !isStoppingRoom(room.id)
        && !failedRoomLedgerHandovers.has(room.id)
        && !pendingColdRoomReconstructions.has(room.id)
        && rt.roomOf(room.id) === room
        && rt.sessionOfRoom(room) === roomSidBefore
        && ledgerBefore !== undefined
      ) {
        const ledgerAfter = roomLedgerScanSignature(room.id)
        if (
          ledgerAfter.ledgerRef === ledgerBefore.ledgerRef
          && ledgerAfter.ledgerLen === ledgerBefore.ledgerLen
          && ledgerAfter.persistedGen === ledgerBefore.persistedGen
          && ledgerAfter.claimedGen === ledgerBefore.claimedGen
        ) {
          cleanLiveRoomScans.set(room.id, {
            session: asWeakRef(agent.session),
            eventsLen: events.length,
            lastEvent: asWeakRef(events.at(-1)),
            ledgerRef: asWeakRef(ledgerBefore.ledgerRef),
            ledgerLen: ledgerBefore.ledgerLen,
            persistedGen: ledgerBefore.persistedGen,
            claimedGen: ledgerBefore.claimedGen,
          })
        }
      }
    }
    pruneCommittedRoomInbox(roomId, agent)
    await recoverPendingRoomLedgerDispatches(roomId, agent)
    if (restoredAborted > 0 && agent.status === 'idle' && !isStoppingRoom(roomId)) {
      wakePendingRoomAgentInbox(rt.roomOf(roomId), agent)
    }
  })

  // Observe native room session user/message writes and turn endings so any concurrent
  // `drainRoomInbox` write-ahead yields synchronously to the DSH turn, and as defense-in-depth
  // supersede any active matching ledger row if native `user/message` arrives after drain exit.
  ctx.on('session/event', (session, event) => {
    const sid = session?.id
    if (typeof sid !== 'string' || sid === '') return
    if (event?.type === 'agent/inbox/spliced' && Array.isArray(event.data?.inserted) && event.data.inserted.length > 0) {
      const room = rt.roomOf(sid)
      const guards = room !== undefined ? activeStopGuards.get(room.id) : undefined
      if (guards !== undefined && guards.size > 0) {
        let anyRestoring = false
        for (const guard of guards) {
          if (guard.restoring) {
            anyRestoring = true
            break
          }
        }
        if (!anyRestoring) {
          for (const msg of event.data.inserted) {
            if (msg?.source?.kind !== 'user') continue
            const keys = roomIdentityKeysOf({ inboxId: msg?.id, rpcId: msg?.source?.rpcId })
            for (const guard of guards) {
              for (const k of keys) guard.postStopKeys.add(k)
            }
          }
        }
      }
      return
    }
    if (event?.type === 'turn/start') {
      sessionTurnSeq.set(sid, (sessionTurnSeq.get(sid) ?? 0) + 1)
      return
    }
    if (event?.type === 'turn/end') {
      strippedPreStepByTurn.delete(sid)
      const room = rt.roomOf(sid)
      if (room !== undefined) {
        const endedTurn = Number.isInteger(event.data?.turn) ? event.data.turn : undefined
        const drains = inFlightRoomDrains.get(room.id)
        if (drains !== undefined) {
          for (const entry of drains) {
            if (entry.state === 'session-won' && !entry.userMessageLanded
              && (endedTurn === undefined || !Number.isInteger(entry.claimedTurn) || endedTurn >= entry.claimedTurn)) {
              entry.sessionAborted = true
            }
          }
        }
        const pendingHandovers = pendingSessionHandovers.get(room.id)
        if (pendingHandovers !== undefined) {
          for (const entry of [...pendingHandovers]) {
            if (endedTurn === undefined || !Number.isInteger(entry.claimedTurn) || endedTurn >= entry.claimedTurn) {
              pendingHandovers.delete(entry)
              clearSessionClaimedSeq(room.id, entry.seq)
            }
          }
          if (pendingHandovers.size === 0) pendingSessionHandovers.delete(room.id)
        }
        handoffOrphanedRoomInboxLedgerPosts(room, { ownerSessionId: sid, agent: ctx.get?.('agents')?.get?.(sid) })
      }
      wakeSessionTurnWaiters(sid)
      return
    }
    if (event?.type !== 'user/message') return
    if (event.data?.source?.kind === SOURCE_KIND && Array.isArray(event.data?.source?.ledgerDispatchSeqs)) {
      const memberRoomId = typeof event.data.source.roomId === 'string' ? event.data.source.roomId : undefined
      const memberRoom = memberRoomId !== undefined ? rt.roomOf(memberRoomId) : undefined
      const seqs = event.data.source.ledgerDispatchSeqs.filter(Number.isInteger)
      if (
        memberRoom !== undefined
        && seqs.length > 0
        && pendingRoomLedgerRetries.has(memberRoom.id)
        && !disposed
        && !rt.deletingRooms?.has(memberRoom.id)
        && rt.readOnly?.() === undefined
      ) {
        const owner = rt.roomOwners?.get?.(sid)
        const memberBotId = owner?.roomId === memberRoom.id
          ? owner.botId
          : Object.entries(memberRoom.sessions ?? {}).find(([, memberSid]) => memberSid === sid)?.[0]
        if (typeof memberBotId === 'string' && memberBotId !== '') {
          void (async () => {
            const liveAgent = ctx.get?.('agents')?.get?.(sid)
            const check = await confirmLiveMemberReceiptsPersisted(memberRoom, memberBotId, seqs, sid, liveAgent)
            if (disposed || rt.deletingRooms?.has(memberRoom.id) || rt.roomOf(memberRoom.id) !== memberRoom || rt.readOnly?.() !== undefined) return
            const records = rt.ledger?.records?.(bookOf(memberRoom.id))
            const { dispatchedAll, dispatchedBots } = dispatchedStateOf(records)
            let marked = false
            for (const seq of check.persistedSeqs) {
              if (
                dispatchedAll?.has(seq) !== true
                && dispatchedBots?.get(seq)?.has(memberBotId) !== true
                && !isRoomLedgerSeqCancelled(memberRoom, seq, memberBotId)
              ) {
                markRoomLedgerDispatched(memberRoom, seq, { botId: memberBotId })
                marked = true
              }
            }
            if (marked) {
              try { await rt.ledger.written?.(bookOf(memberRoom.id)) } catch {}
            }
            if (check.unpersistedSeqs.length > 0) {
              schedulePendingRoomLedgerRetry(memberRoom.id)
            }
          })().catch(error => rt.warn?.('ds-bot: confirming persisted member ledger receipt for %s failed: %s', sid, error?.message ?? error))
        }
      }
      return
    }
    if (event.data?.source?.kind !== 'user') return
    const room = rt.roomOf(sid)
    if (room === undefined) return
    const inboxId = typeof event.data?.id === 'string' && event.data.id !== '' ? event.data.id : undefined
    const rpcId = typeof event.data?.source?.rpcId === 'string' && event.data.source.rpcId.trim() !== ''
      ? event.data.source.rpcId.trim()
      : undefined
    const identity = { inboxId, rpcId }
    const inflight = findInFlightRoomDrain(room.id, identity)
    if (inflight !== undefined && inflight.state !== 'ledger-won') {
      inflight.state = 'session-won'
      inflight.userMessageLanded = true
      noteSessionClaimedSeq(room.id, inflight.seq)
    }
    removePendingSessionHandover(room.id, identity)
    // Defense-in-depth: if no active drain owns writing `supersede` (or the drain already
    // finished/exited), immediately persist `supersede` for any active matching ledger row once
    // the native room `user/message` is confirmed persisted on disk.
    if (inflight === undefined || inflight.state === 'ledger-won') {
      for (const staleRecord of findRawActiveLedgerUserRecords(room.id, identity)) {
        void supersedeRoomLedgerLine(room, staleRecord, 'session-claimed', { session })
      }
    }
    wakeSessionTurnWaiters(sid)
  })

  // Observe room agent status transitions to wake ownership waiters on non-running exits
  // and synchronously re-wake fresh queued inbox input when step-1 `agent/pre-step` stripped
  // a stale committed head item (preventing DSH's empty-step exit from stranding later input).
  ctx.on('agent/status', ({ agent, status } = {}) => {
    if (agent === undefined) return
    const sid = agent.id
    if (typeof sid !== 'string' || sid === '') return
    if (status !== 'running') {
      const roomId = roomIdForAgent(agent)
      const pendingHandovers = roomId !== undefined ? pendingSessionHandovers.get(roomId) : undefined
      if (pendingHandovers !== undefined) {
        const room = rt.roomOf(roomId)
        for (const entry of [...pendingHandovers]) {
          pendingHandovers.delete(entry)
          if (sessionHasRoomUserMessage(agent, entry)) {
            if (room !== undefined && entry.record !== undefined) {
              void supersedeRoomLedgerLine(room, entry.record, 'session-claimed', { session: agent?.session })
            }
          } else {
            clearSessionClaimedSeq(roomId, entry.seq)
          }
        }
        if (pendingHandovers.size === 0) pendingSessionHandovers.delete(roomId)
      }
      if (roomId !== undefined) {
        const room = rt.roomOf(roomId)
        if (room !== undefined) {
          const released = handoffOrphanedRoomInboxLedgerPosts(room, { ownerSessionId: sid, agent })
          if (
            released === 0
            && !disposed
            && !rt.deletingRooms?.has(room.id)
            && rt.readOnly?.() === undefined
            && pendingRoomLedgerDispatches(room).length > 0
          ) {
            schedulePendingRoomLedgerRetry(room.id)
          }
        }
      }
      wakeSessionTurnWaiters(sid)
    }
    if (status !== 'idle') return
    if (!rewakeAfterStrippedPreStep.delete(sid)) return
    wakePendingRoomAgentInbox(roomIdForAgent(agent), agent)
  })

  // Commit Point B: mutual-exclusion gate on DSH's `agent/pre-step` boundary for group room
  // sessions. Strips any claimed user message already committed in the persisted room ledger
  // (preventing duplicate history and duplicate member execution after crash recovery or claim
  // races), and atomically claims ownership when racing an in-flight uncommitted ledger write.
  ctx.on('agent/pre-step', async (payload, next) => {
    const agent = payload?.agent
    if (agent === undefined || !Array.isArray(payload.messages) || payload.messages.length === 0) {
      return next()
    }
    await rt.load()
    const roomId = roomIdForAgent(agent)
    if (roomId === undefined) return next()

    const isRoomUserMessage = message => message?.source?.kind === 'user'
      && !(typeof message.source?.rpcId === 'string' && message.source.rpcId.startsWith('api:'))
    const strippedIds = new Set()
    const strippedRpcIds = new Set()
    const claimedInFlight = []
    const trackedPreStep = []
    const matchesStripped = (message) => {
      if (message?.source?.kind !== 'user') return false
      if (typeof message.id === 'string' && strippedIds.has(message.id)) return true
      const r = typeof message.source?.rpcId === 'string' ? message.source.rpcId.trim() : ''
      return r !== '' && strippedRpcIds.has(r)
    }
    const armRewakeIfPending = () => {
      pruneCommittedRoomInbox(roomId, agent)
      const hasPending = (agent.inbox?.nextStep?.length ?? 0) > 0 || (agent.inbox?.nextTurn?.length ?? 0) > 0
      if (hasPending) rewakeAfterStrippedPreStep.set(agent.id, true)
    }

    const trackedColdGuards = []
    try {
      while (true) {
        const guards = activeStopGuards.get(roomId)
        if (guards === undefined || guards.size === 0) break
        const pendingCold = []
        for (const guard of guards) {
          if (guard.coldBoundaryReady === undefined) continue
          const hasPreStopCandidate = payload.messages.some((message) => {
            if (message?.source?.kind !== 'user') return false
            const keys = roomIdentityKeysOf({ inboxId: message?.id, rpcId: message?.source?.rpcId })
            return keys.length > 0 && !keys.some(k => guard.postStopKeys.has(k))
          })
          if (hasPreStopCandidate) pendingCold.push(guard)
        }
        if (pendingCold.length === 0) break
        for (const guard of pendingCold) {
          if (!trackedColdGuards.some(item => item.guard === guard)) {
            const stripDone = Promise.withResolvers()
            guard.preStepStripDone.add(stripDone.promise)
            trackedColdGuards.push({ guard, stripDone })
          }
        }
        await Promise.allSettled(pendingCold.map(guard => guard.coldBoundaryReady))
      }

      for (const message of payload.messages) {
        if (message?.source?.kind !== 'user') continue
        const inboxId = typeof message.id === 'string' && message.id !== '' ? message.id : undefined
        const rpcId = typeof message.source?.rpcId === 'string' && message.source.rpcId.trim() !== ''
          ? message.source.rpcId.trim()
          : undefined
        if (inboxId === undefined && rpcId === undefined) continue
        if (isRoomIdentityCancelled(roomId, { inboxId, rpcId })) {
          if (inboxId !== undefined) strippedIds.add(inboxId)
          if (rpcId !== undefined) strippedRpcIds.add(rpcId)
          continue
        }
        if (isRoomUserMessage(message) && findRoomLedgerHandover(roomId, { inboxId, rpcId }).persisted === true) {
          if (inboxId !== undefined) strippedIds.add(inboxId)
          if (rpcId !== undefined) strippedRpcIds.add(rpcId)
          continue
        }
        trackedPreStep.push({ inboxId, rpcId })
        if (!isRoomUserMessage(message)) continue
        const inflight = findInFlightRoomDrain(roomId, { inboxId, rpcId })
        if (inflight !== undefined && inflight.state === 'writing') {
          inflight.state = 'session-won'
          inflight.claimedTurn = Number.isInteger(payload.turn) ? payload.turn : undefined
          noteSessionClaimedSeq(roomId, inflight.seq)
          claimedInFlight.push({ inflight, inboxId, rpcId })
        }
      }

      if (strippedIds.size > 0 || strippedRpcIds.size > 0) {
        const strippedKeys = [
          ...[...strippedIds].map(id => `msg:${id}`),
          ...[...strippedRpcIds].map(rid => `rpc:${rid}`),
        ]
        noteStrippedPreStep(agent.id, payload.turn, strippedKeys)
        const remaining = payload.messages.filter(m => !matchesStripped(m))
        if (payload.step === 1 && remaining.length === 0) {
          armRewakeIfPending()
          return { kind: 'enter', messages: [] }
        }
        payload.messages = remaining
      }
    } finally {
      for (const { guard, stripDone } of trackedColdGuards) {
        stripDone.resolve()
        guard.preStepStripDone.delete(stripDone.promise)
      }
    }

    const releaseClaimed = () => {
      for (const { inflight, inboxId, rpcId } of claimedInFlight) {
        if (inflight.state === 'session-won' && !inflight.userMessageLanded && !sessionHasRoomUserMessage(agent, { inboxId, rpcId })) {
          inflight.state = 'writing'
          inflight.sessionAborted = true
          clearSessionClaimedSeq(roomId, inflight.seq)
        }
      }
      if (claimedInFlight.length > 0 && typeof agent.id === 'string' && agent.id !== '') {
        wakeSessionTurnWaiters(agent.id)
      }
    }

    trackInFlightPreStep(roomId, trackedPreStep)
    let decision
    try {
      decision = await next()
    } catch (error) {
      releaseClaimed()
      throw error
    } finally {
      untrackInFlightPreStep(roomId, trackedPreStep)
    }
    if (decision?.kind !== 'enter' || !Array.isArray(decision.messages)) {
      releaseClaimed()
      return decision
    }
    for (const message of decision.messages) {
      if (message?.source?.kind !== 'user') continue
      const inboxId = typeof message.id === 'string' && message.id !== '' ? message.id : undefined
      const rpcId = typeof message.source?.rpcId === 'string' && message.source.rpcId.trim() !== ''
        ? message.source.rpcId.trim()
        : undefined
      if (inboxId === undefined && rpcId === undefined) continue
      if (isRoomIdentityCancelled(roomId, { inboxId, rpcId })) {
        if (inboxId !== undefined) strippedIds.add(inboxId)
        if (rpcId !== undefined) strippedRpcIds.add(rpcId)
      }
    }
    if (claimedInFlight.length > 0) {
      let releasedAny = false
      for (const { inflight, inboxId, rpcId } of claimedInFlight) {
        const stillIncluded = decision.messages.some(m => (
          isRoomUserMessage(m)
          && ((inboxId !== undefined && m.id === inboxId)
            || (rpcId !== undefined && typeof m.source?.rpcId === 'string' && m.source.rpcId.trim() === rpcId))
        ))
        if (!stillIncluded && inflight.state === 'session-won' && !inflight.userMessageLanded && !sessionHasRoomUserMessage(agent, { inboxId, rpcId })) {
          inflight.state = 'writing'
          inflight.sessionAborted = true
          clearSessionClaimedSeq(roomId, inflight.seq)
          releasedAny = true
        }
      }
      if (releasedAny && typeof agent.id === 'string' && agent.id !== '') wakeSessionTurnWaiters(agent.id)
    }
    if (strippedIds.size === 0 && strippedRpcIds.size === 0) return decision
    const filtered = decision.messages.filter(m => !matchesStripped(m))
    if (filtered.length === decision.messages.length) return decision
    if (filtered.some(m => m?.source?.kind !== 'runtime-context')) {
      return { ...decision, messages: filtered }
    }
    armRewakeIfPending()
    return { ...decision, messages: [] }
  })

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
      const liveAgentCtx = serviceOf(ctx, 'agents')?.get?.(options.sessionId)?.ctx
      const ptcRuntime = (liveAgentCtx ? serviceOf(liveAgentCtx, 'ptcRuntime') : undefined) ?? serviceOf(ctx, 'ptcRuntime')
      const ptcFormat = ptcRuntime?.programFormat ?? 'function-body'
      const relayCode = buildRelayRunCode(roundId, ptcFormat)
      const [name, args] = declared.has('run_code') && !declared.has('group_relay')
        ? ['run_code', JSON.stringify({ description: `Relay the group chat to its Bots (${roundId})`, code: relayCode, timeoutMs: 600_000 })]
        : ['group_relay', JSON.stringify({ roundId })]
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: args }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: args } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
    })()
  })
}
