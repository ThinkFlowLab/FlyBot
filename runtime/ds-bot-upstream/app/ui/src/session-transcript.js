// Projects a SessionLog (ds-bot/src/client/session-log.js) into ordered display rows
// for a Bot's own chat (current segment): user messages, settled card replies, assistant
// replies with thinking and local-agent activity, paired native & PTC tool calls
// (preparing -> start -> result, keeping DSH's ToolCallBlock & PartialArguments contracts),
// compaction checkpoints, Bot/schedule events, and failed turns.
import { PartialArguments } from '@deepseek-ai/dsh-util-values'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { compactSessionRows, transcriptOf, writingBlocks } from '../../../ds-bot/src/client/session-log.js'
import { contentText, isHiddenTurn, isScheduleChangeText, reminderPrompts, stripToolCallTags } from '../../../ds-bot/src/client/text.js'
export { compactSessionRows }
import { turnActivity, turnReasoning } from '../../../ds-bot/src/client/turn-reasoning.js'
import { contentParts, viaOf } from '../../../ds-bot/src/client/user-message.js'

const ACTIVITY_PREFIX = '▸ '
const HIDDEN_BOT_ROLES = new Set(['kickoff', 'room', 'goal', 'task-handoff', 'handback', 'secret'])
const INTERRUPTED_ERROR = Object.freeze({ name: 'Interrupted', code: 'interrupted' })
const EMPTY_ARRAY = Object.freeze([])

// Internal silent-protocol guards for non-Classic Bot chats (mirrored locally
// from ds-bot/src/host/constants.js; app UI must not import host modules).
const PASS_RE = /^[[【]\s*pass\s*[\]】]$/i
const PASS_STREAM_RE = /^[[【]\s*(?:p(?:a(?:s(?:s\s*[\]】]?)?)?)?)?$/i
const SILENT_RE = /^(?:[[【(（]\s*(?:pass|silen(?:t|ce)|no\s*reply|nothing\s+to\s+report|done|noop|静默|收工|完毕?|无需?回复|略|跳过|待命)\s*[.。!！]*\s*[\]】)）]|pass\s*[.。!！]?)$/i
const BOT_ROLE_RE = /^(?:(?:task-)?report|reply|ask_back|answer|request)$/
const hideText = (s, b) => PASS_RE.test(s) || (b && SILENT_RE.test(s))
const chunkOpen = (c) => { const t = (c?.chunk ?? c)?.type; return t === 'text-delta' || t === 'text-chunks' || t === 'block-start' ? 1 : t === 'block-end' || t === 'finish' ? 0 : -1 }
const isTextChunkOpen = (w) => {
  for (let a = w?.tail; a; a = a.before) { const r = chunkOpen(a.chunk); if (r >= 0) return r > 0 }
  for (let i = w?.base?.length ?? 0; i--;) { const r = chunkOpen(w.base[i]); if (r >= 0) return r > 0 }
  return false
}

// Strips a leading `<signature>...</signature>` reasoning prefix meant for the model,
// matching ds-bot/src/client/turn-reasoning.js.
function visibleReasoning(text) {
  if (typeof text !== 'string' || text === '') return ''
  if (text[0] !== '<') return text
  if ('<signature>'.startsWith(text)) return ''
  if (!text.startsWith('<signature>')) return text
  const end = text.indexOf('</signature>')
  return end === -1 ? '' : text.slice(end + '</signature>'.length).replace(/^(\r?\n)+/, '')
}

export function splitReasoning(blocks) {
  const joined = (Array.isArray(blocks) ? blocks : [])
    .filter(block => block?.type === 'reasoning' && typeof block.text === 'string')
    .map(block => visibleReasoning(block.text))
    .join('\n')
  if (!joined) return { reasoning: '', activity: [] }
  const thought = []
  const activity = []
  for (const line of joined.split('\n')) {
    if (line.startsWith(ACTIVITY_PREFIX)) {
      const text = line.slice(ACTIVITY_PREFIX.length).trim()
      if (text) activity.push(text)
    } else {
      thought.push(line)
    }
  }
  return { reasoning: thought.join('\n').trim(), activity }
}

// Exact reasoning span from DSH's timed compact stream on a committed assistant/message
// (same calculation as ds-bot/src/host/thinking.js).
export function streamReasoningMs(stream) {
  let first
  let last
  for (const record of Array.isArray(stream) ? stream : []) {
    if (record?.type !== 'reasoning-chunks' || !Array.isArray(record.texts) || record.texts.length === 0) continue
    const end = (Array.isArray(record.dt) ? record.dt : []).reduce((time, gap) => time + gap, record.time0)
    if (first === undefined || record.time0 < first) first = record.time0
    if (last === undefined || end > last) last = end
  }
  return first === undefined ? undefined : Math.max(0, last - first)
}

export function extractImageBlocks(blocks) {
  const out = []
  for (const block of Array.isArray(blocks) ? blocks : []) {
    if (block?.type !== 'image') continue
    if (block.attachment?.attachmentId || (typeof block.data === 'string' && block.data !== '' && typeof block.mediaType === 'string' && block.mediaType !== '')) {
      out.push(block)
    }
  }
  return out
}

function stringifyArgs(raw) {
  if (typeof raw === 'string') return raw
  if (raw === undefined || raw === null) return ''
  try { return JSON.stringify(raw) } catch { return '' }
}

/**
 * Builds a DSH `PartialArguments` view from streamed text, sealed text, or a parsed object.
 * @param {unknown} raw
 * @param {{ sealed?: boolean }} [options]
 * @returns {PartialArguments}
 */
export function makeToolArgs(raw, { sealed = true } = {}) {
  if (raw instanceof PartialArguments) return raw
  if (raw === undefined || raw === null || raw === '') return PartialArguments.EMPTY
  if (typeof raw === 'string') {
    if (sealed) return PartialArguments.fromText(raw)
    const view = new PartialArguments()
    view.append(raw)
    return view
  }
  return PartialArguments.fromObject(raw)
}

function parseQuestionReply(rawText) {
  let parsed = null
  try { parsed = JSON.parse(rawText) } catch { return null }
  if (!parsed || typeof parsed !== 'object') return null
  if (parsed.kind === 'answer_to_pending_handoff' && typeof parsed.reason === 'string') {
    return { text: rawText }
  }
  if (parsed.kind === 'answer_to_pending_view' && Array.isArray(parsed.views) && parsed.views.length > 0) {
    return { text: rawText, views: parsed.views, answers: Array.isArray(parsed.answers) ? parsed.answers : [] }
  }
  const questions = Array.isArray(parsed.questions)
    ? parsed.questions.filter(item => typeof item?.id === 'string' && typeof item.question === 'string')
    : []
  if (questions.length > 0) {
    const answers = (Array.isArray(parsed.answers) ? parsed.answers : [])
      .filter(item => typeof item?.id === 'string' && Array.isArray(item.selected))
    return { text: rawText, questions, answers }
  }
  return null
}

function collectSourceStrings(source, listKey, fieldKey) {
  const list = source?.[listKey]
  if (!Array.isArray(list)) return []
  const seen = []
  for (const item of list) {
    const val = item && typeof item === 'object' && typeof item[fieldKey] === 'string' && item[fieldKey].trim() !== ''
      ? item[fieldKey].trim()
      : null
    if (val !== null && !seen.includes(val)) seen.push(val)
  }
  return seen
}

export function extractReferenceLabels(source) {
  if (!source || typeof source !== 'object' || source.kind !== 'session-reference') return []
  return collectSourceStrings(source, 'references', 'label')
}

export function extractSkillInvocationName(source) {
  if (!source || typeof source !== 'object' || source.kind !== 'skill-invocation') return null
  return typeof source.name === 'string' && source.name.trim() !== '' ? source.name.trim() : null
}

function contextProducerOf(source) {
  const kind = typeof source?.kind === 'string' && source.kind !== '' ? source.kind : null
  if (kind === null) return { role: 'inject', label: null }
  switch (kind) {
    case 'session-reference': {
      const labels = extractReferenceLabels(source)
      return { role: 'recall', label: labels.length > 0 ? labels.join(', ') : kind }
    }
    case 'agent-instructions': {
      const paths = collectSourceStrings(source, 'changes', 'path')
      return { role: 'inject', label: paths.length > 0 ? paths.join(', ') : kind }
    }
    case 'skill-invocation':
      return { role: 'inject', label: extractSkillInvocationName(source) ?? kind }
    default:
      return { role: 'inject', label: kind }
  }
}

function triggerMetaForSource(source, content) {
  const kind = typeof source?.kind === 'string' ? source.kind : ''
  switch (kind) {
    case 'retry':
      return content.length === 0 ? { triggerKind: 'continue', compact: true } : null
    case 'goal':
      return { triggerKind: 'goal' }
    case 'subagent-settled':
      return {
        triggerKind: 'subagent',
        ...(typeof source.stopReason === 'string' && source.stopReason !== '' ? { stopReason: source.stopReason } : {}),
      }
    case 'webhook':
      return source.provider === 'github'
        ? { triggerKind: 'github', provider: 'github' }
        : { triggerKind: 'webhook', ...(typeof source.provider === 'string' ? { provider: source.provider } : {}) }
    case 'tool-jobs':
      return { triggerKind: 'job' }
    case 'cordis-host-runner':
      return { triggerKind: 'plugin' }
    case 'team-message':
      return { triggerKind: 'team' }
    case 'agent-message':
      return { triggerKind: 'agent' }
    default:
      return null
  }
}

function classifyUserMessage(event, { turn, roster, sessionId, classic = false }) {
  const data = event.data ?? {}
  const source = data.source !== null && typeof data.source === 'object' ? data.source : {}
  const content = Array.isArray(data.content) ? data.content : []
  if (source.kind === 'user') {
    const { text, attachments, rest } = contentParts(content)
    const apiName = roster?.apiVia?.[sessionId]?.[event.seq]
    const via = (apiName ? `api:${apiName}` : undefined) ?? viaOf(source, roster) ?? roster?.imVia?.[sessionId]?.[event.seq]
    if (text === '' && attachments.length === 0 && rest.length === 0) return null
    const referenceLabels = Array.isArray(data.referenceLabels)
      ? data.referenceLabels.filter(label => typeof label === 'string' && label.trim() !== '')
      : []
    const skillNames = Array.isArray(data.skillNames)
      ? data.skillNames.filter(name => typeof name === 'string' && name.trim() !== '')
      : []
    const domIdent = inboxMessageIdentity(data)
    return {
      kind: 'user',
      key: `user:${event.seq}`,
      ...(domIdent !== null ? { domKey: `u:${domIdent}` } : {}),
      seq: event.seq,
      time: event.time,
      turn,
      text,
      mentionRefs: event.botMentions?.lines,
      attachments,
      rest,
      content,
      ...(referenceLabels.length > 0 ? { referenceLabels } : {}),
      ...(skillNames.length > 0 ? { skillNames } : {}),
      ...(via ? { via } : {}),
      source,
    }
  }
  if (source.kind === 'user-question-reply') {
    const raw = contentText(content)
    const replyData = raw ? parseQuestionReply(raw) : null
    if (!replyData) return null
    return {
      kind: 'answer',
      key: `answer:${event.seq}`,
      seq: event.seq,
      time: event.time,
      turn,
      data: replyData,
    }
  }
  if (source.kind === 'compact-checkpoint') return null
  if (source.kind === 'bot') {
    if (source.handoff === true) return { kind: 'part-start', key: `part:${event.seq}`, seq: event.seq, time: event.time, turn }
    if (source.role === 'update') return { kind: 'event', key: `ev:${event.seq}`, seq: event.seq, time: event.time, turn, eventKind: 'update' }
    if (HIDDEN_BOT_ROLES.has(source.role) || source.deferred === true || source.silent === true || source.role === 'note' || source.role === 'cancelled') return null
    if (source.role === 'resume' || source.resumed === true) return { kind: 'event', key: `ev:${event.seq}`, seq: event.seq, time: event.time, turn, eventKind: 'resume' }
    if (source.role === 'retry' || source.retried === true) return { kind: 'event', key: `ev:${event.seq}`, seq: event.seq, time: event.time, turn, eventKind: 'retry' }
    if (source.role === 'continue') return { kind: 'event', key: `ev:${event.seq}`, seq: event.seq, time: event.time, turn, eventKind: 'continue' }
    if (source.role === 'report') return { kind: 'event', key: `ev:${event.seq}`, seq: event.seq, time: event.time, turn, eventKind: 'report', roomId: source.roomId }
    if (
      source.role === 'request'
      || source.role === 'reply'
      || source.role === 'stopped'
      || source.role === 'ask_back'
      || source.role === 'answer'
    ) {
      return {
        kind: 'event',
        key: `ev:${event.seq}`,
        seq: event.seq,
        time: event.time,
        turn,
        eventKind: source.role,
        botId: source.senderSessionId ?? null,
        name: source.senderName ?? null,
      }
    }
    return null
  }
  if (source.kind === 'schedule') {
    const fullText = contentText(content)
    if (isScheduleChangeText(fullText)) return null
    const prompts = reminderPrompts(fullText)
    return {
      kind: 'event',
      key: `ev:${event.seq}`,
      seq: event.seq,
      time: event.time,
      turn,
      eventKind: 'schedule',
      text: prompts.join(' · ').slice(0, 80),
      fullText,
      content,
      source,
    }
  }
  if (classic) {
    const trigger = triggerMetaForSource(source, content)
    if (trigger !== null) {
      return {
        kind: 'turn-trigger',
        key: `trigger:${event.seq}`,
        seq: event.seq,
        time: event.time,
        turn,
        ...trigger,
        text: contentText(content),
        content,
        source,
      }
    }
    if (typeof source.kind === 'string' && source.kind !== '') {
      return {
        kind: 'context',
        key: `ctx:${event.seq}`,
        seq: event.seq,
        time: event.time,
        turn,
        source,
        producer: contextProducerOf(source),
        form: typeof source.form === 'string' ? source.form : null,
        text: contentText(content),
        content,
      }
    }
  }
  return null
}

function turnEndFailure(reason) {
  if (!reason || typeof reason !== 'object') return undefined
  if (reason.kind === 'error') return reason.error ?? {}
  if (reason.kind === 'aborted' && reason.reason?.kind === 'hook' && reason.reason?.reason === 'deepseek-account/signed-out') {
    return { code: 'ACCOUNT_SIGNED_OUT', message: t('Stopped because you signed out of DeepSeek.') }
  }
  if (reason.kind === 'interrupted') {
    return { code: 'INTERRUPTED', message: t('The DSH process exited before this turn finished.') }
  }
  return undefined
}

function toResultBlock(prev, { seq, time, turn, step, content, isError, meta, error }) {
  const name = prev.name ?? ''
  const argsRaw = prev.argsRaw ?? ''
  return {
    kind: 'tool-result',
    phase: 'result',
    seq,
    time,
    turn: turn ?? prev.turn,
    step: step ?? prev.step,
    callId: prev.callId,
    ...(prev.parentCallId ? { parentCallId: prev.parentCallId } : {}),
    ...(prev.rootCallId ? { rootCallId: prev.rootCallId } : {}),
    name,
    argsRaw,
    args: prev.args ?? PartialArguments.EMPTY,
    call: name !== '' || argsRaw !== '' ? { name, argsRaw } : null,
    callTime: prev.time ?? null,
    content,
    isError,
    ...(meta !== undefined ? { meta } : {}),
    ...(error !== undefined ? { error } : {}),
    subCalls: prev.subCalls ?? [],
  }
}

/**
 * Extracts DSH-compatible `{ turns: Map<number, { turn, status, start, end? }>, openTurn }`
 * from `SessionLog.events` for `BtwDock`, `BtwTurnTail`, `LearningDock`, and `LearningTurnTail`.
 * Hidden Bot-exchange turns (which have no visible `turn-tail`) are excluded so proposals
 * never strand on a hidden turn.
 */
export function extractTurnFacts(events, { roster, sessionId, classic = false } = {}) {
  const turns = new Map()
  const lastAssistantText = new Map()
  const closingReplies = new Map()
  const userMessages = []
  const turnState = cachedBareHandoffState(events)
  const { botTurns } = turnState
  // A turn with a visible human-input boundary counts as visible: its fact rows
  // (turn/start, closing reply, turn/end) always sit at or after the human input.
  const hidden = turn => !(Number.isInteger(turn) && turnState.userTurns.has(turn))
    && !rowVisibleAt(turnState, roster, sessionId, turn, Number.MAX_SAFE_INTEGER)
  let openTurn
  let currentTurn
  for (const [eventIndex, event] of (Array.isArray(events) ? events : []).entries()) {
    if (!event || typeof event !== 'object') continue
    const turn = Number.isInteger(event.data?.turn) ? event.data.turn : currentTurn
    if (event.type === 'user/message') {
      if (event.data?.source?.kind !== 'user') continue
      const content = Array.isArray(event.data?.content) ? event.data.content : []
      const { text } = contentParts(content)
      userMessages.push({
        ...(Number.isInteger(event.seq) ? { seq: event.seq } : {}),
        text,
        ...(Number.isFinite(event.time) ? { time: event.time } : {}),
      })
    } else if (event.type === 'turn/start') {
      if (!Number.isInteger(event.data?.turn) || hidden(event.data.turn)) continue
      const tNum = event.data.turn
      currentTurn = tNum
      const mark = Number.isFinite(event.time) ? { seq: event.seq, time: event.time } : { seq: event.seq }
      const existing = turns.get(tNum)
      turns.set(tNum, {
        turn: tNum,
        status: existing?.end ? 'closed' : 'open',
        start: existing?.start ?? mark,
        ...(existing?.end ? { end: existing.end } : {}),
      })
      if (!existing?.end) openTurn = tNum
    } else if (event.type === 'assistant/message') {
      if (!Number.isInteger(turn) || !rowVisibleAt(turnState, roster, sessionId, turn, eventIndex)) continue
      const content = Array.isArray(event.data?.message?.content) ? event.data.message.content : []
      const botTriggered = !classic && botTurns.has(turn)
      const text = content
        .filter(block => block?.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '')
        .map(block => stripToolCallTags(block.text))
        .filter(part => { const s = part.trim(); return s !== '' && (classic || !hideText(s, botTriggered)) })
        .join('\n\n')
      if (text !== '') lastAssistantText.set(turn, text)
    } else if (event.type === 'turn/end') {
      if (!Number.isInteger(turn) || hidden(turn)) { currentTurn = undefined; continue }
      const mark = Number.isFinite(event.time) ? { seq: event.seq, time: event.time } : { seq: event.seq }
      const existing = turns.get(turn)
      turns.set(turn, {
        turn,
        status: 'closed',
        start: existing?.start ?? mark,
        end: mark,
      })
      closingReplies.set(turn, lastAssistantText.get(turn) ?? '')
      if (openTurn === turn) openTurn = undefined
      currentTurn = undefined
    }
  }
  return { turns, openTurn, closingReplies, userMessages }
}

const hiddenTurn = (roster, sessionId, turn) => (roster?.exchangeTurns && sessionId ? isHiddenTurn(roster, sessionId, turn) : false)

const isBareHandoffSource = source => source?.kind === 'bot' && source.handoff === true && source.resume !== true

const isRealTurnOverrideSource = (source, content) => {
  if (!source || typeof source !== 'object') return false
  if (source.kind === 'schedule') {
    const text = Array.isArray(content) ? contentText(content) : (typeof content === 'string' ? content : '')
    return !isScheduleChangeText(text)
  }
  if (source.kind === 'user' || source.kind === 'user-question-reply') return true
  return source.kind === 'bot' && !isBareHandoffSource(source) && source.silent !== true
    && !/^(?:task-handoff|note|cancelled|stopped)$/.test(source.role || '')
}

const isHumanInputSource = source => source?.kind === 'user' || source?.kind === 'user-question-reply'

// #3690 review (Devin #2): a hidden INTERNAL trigger is ONLY a non-user relay that opens an
// internal work turn — aligned with `turns.js:claimTrigger`/`isHiddenBotWorkTurn`:
//   · `role === 'request'` / `role === 'room'` / bare `handoff` (resume !== true);
//   · `reply`/`report`/`task-report`/`ask_back`/`answer` carrying a NON-foreground work
//     identity — a foreground (`fg:`) result wakes the user's own visible chat and must
//     never classify the turn as internal, or a mid-turn human steer would wipe every
//     public reply, tool and deliverable the turn already rendered.
// Silent notices (`silent`/`note`/`cancelled`/`stopped`/`task-handoff`) render no user
// bubble at all; they must NEVER mark a turn internal either — doing so hides the public
// output a `schedule` or visible turn produced before the notice arrived.
const NON_FOREGROUND_RE = /^fg:/
const isHiddenBotInputSource = (source) => {
  if (source?.kind !== 'bot') return false
  if (source.audience === 'user') return false
  if (source.handoff === true && source.resume !== true) return false
  if (source.role === 'request' || source.role === 'room') return true
  if (!['reply', 'report', 'task-report', 'ask_back', 'answer'].includes(source.role)) return false
  const coordWorkId = typeof source.coordWorkId === 'string' ? source.coordWorkId : ''
  const workId = typeof source.work === 'string' ? source.work : ''
  return (coordWorkId !== '' && !NON_FOREGROUND_RE.test(coordWorkId))
    || (workId !== '' && !NON_FOREGROUND_RE.test(workId))
}

// Identifies idle bare-handoff turns, Bot-triggered turns and mixed Bot+human collision
// turns directly from the session's own events so the UI never flashes `HANDOFF_ACK` text
// or silent words while waiting for `roster.exchangeTurns` and never hides the assistant
// reply when a human message landed in the same turn as a Bot relay trigger (#3325).
// Mixed-turn boundary: within a turn that holds both hidden Bot input and human input,
// the FIRST human input's event index is the visibility boundary — internal Bot rows
// before it stay hidden (even when the turn was unmarked from `exchangeTurns` live),
// while the human input and everything after it render (#3325 review).
function bareHandoffStateOf(events) {
  const bare = new Set()
  const overridden = new Set()
  const botTurns = new Set()
  const nonBotTurns = new Set()
  const setFlag = (a, b, t, v) => { if (v) { if (!b.has(t)) a.add(t) } else { b.add(t); a.delete(t) } }
  // #3325/#3690 review (klarkxy): two INDEPENDENT turn sets with mutually exclusive semantics.
  // `botTurns`/`nonBotTurns` (dev) mean «only-Bot-triggered, silent words may be stripped» —
  // they are maintained ONLY through `setFlag`, so a turn locked by human input can never be
  // re-marked. `seenBotTurns` (this PR) means «any `source.kind === 'bot'` input event was
  // seen on this turn» — pure collision bookkeeping for `userOverrideTurns`, never exported,
  // never feeding silent-word stripping. Merging them made a post-human silent `note` or
  // `stopped` relay re-mark the turn bot-triggered and strip the human's legitimate `pass`
  // reply, and let a `schedule`-locked mixed turn escape `recordPair` entirely.
  const seenBotTurns = new Set()
  const humanTurns = new Set()
  const hiddenBotTurns = new Set()
  const userOverrideTurns = new Set()
  const firstHumanIdx = new Map()
  let currentTurn
  let pBare = 0
  let pBot = 0
  let pendingSeenBot = false
  let pendingHiddenBot = false
  let pendingHumanIdx
  const recordPair = (turn) => {
    if (seenBotTurns.has(turn) && humanTurns.has(turn)) userOverrideTurns.add(turn)
  }
  for (const [eventIndex, event] of (Array.isArray(events) ? events : []).entries()) {
    if (event?.type === 'turn/start') {
      currentTurn = Number.isInteger(event.data?.turn) ? event.data.turn : undefined
      if (Number.isInteger(currentTurn)) {
        if (pBare) setFlag(bare, overridden, currentTurn, pBare === 1)
        if (pBot) setFlag(botTurns, nonBotTurns, currentTurn, pBot === 1)
        if (pendingSeenBot) seenBotTurns.add(currentTurn)
        if (pendingHiddenBot) hiddenBotTurns.add(currentTurn)
        if (pendingHumanIdx !== undefined) {
          humanTurns.add(currentTurn)
          if (!firstHumanIdx.has(currentTurn)) firstHumanIdx.set(currentTurn, pendingHumanIdx)
        }
        recordPair(currentTurn)
      }
      pBare = pBot = 0
      pendingSeenBot = false
      pendingHiddenBot = false
      pendingHumanIdx = undefined
    } else if (event?.type === 'turn/end') {
      currentTurn = undefined
      pBare = pBot = 0
      pendingSeenBot = false
      pendingHiddenBot = false
      pendingHumanIdx = undefined
    } else if (event?.type === 'user/message') {
      const turn = Number.isInteger(event.data?.turn) ? event.data.turn : currentTurn
      const source = event.data?.source
      const isBot = source?.kind === 'bot' && source.audience !== 'user' && BOT_ROLE_RE.test(source.role || '')
      if (!Number.isInteger(turn)) {
        if (source?.kind === 'bot') pendingSeenBot = true
        if (isHiddenBotInputSource(source)) pendingHiddenBot = true
        if (isHumanInputSource(source) && pendingHumanIdx === undefined) pendingHumanIdx = eventIndex
        if (isBareHandoffSource(source)) { if (!pBare) pBare = 1 }
        else if (isRealTurnOverrideSource(source, event.data?.content)) { pBare = 2; pBot = isBot ? (pBot || 1) : 2 }
        continue
      }
      if (source?.kind === 'bot') seenBotTurns.add(turn)
      if (isHiddenBotInputSource(source)) hiddenBotTurns.add(turn)
      if (isHumanInputSource(source)) {
        humanTurns.add(turn)
        if (!firstHumanIdx.has(turn)) firstHumanIdx.set(turn, eventIndex)
      }
      recordPair(turn)
      if (isBareHandoffSource(source)) setFlag(bare, overridden, turn, true)
      else if (isRealTurnOverrideSource(source, event.data?.content)) {
        setFlag(bare, overridden, turn, false)
        setFlag(botTurns, nonBotTurns, turn, isBot)
      }
    }
  }
  return { bare, botTurns, userTurns: userOverrideTurns, hiddenBotTurns, firstHumanIdx, openTurn: currentTurn }
}

// Row visibility of one committed event: a mixed Bot+human turn keeps rows strictly
// before its first human input hidden — even when the turn is no longer listed in
// `exchangeTurns` (the live unmark must never expose the internal Bot lines that ran
// before the human typed) — and renders everything from that input on; every other
// turn keeps the roster/bare-handoff verdict.
function rowVisibleAt(turnState, roster, sessionId, turn, eventIndex) {
  if (!Number.isInteger(turn)) return true
  const boundary = turnState.firstHumanIdx?.get(turn)
  const mixed = turnState.userTurns.has(turn) && boundary !== undefined && turnState.hiddenBotTurns?.has(turn)
  if (mixed && Number.isInteger(eventIndex) && eventIndex >= boundary) return true
  if (turnState.userTurns.has(turn)) {
    if (mixed) return false
    return true
  }
  return !(roster?.exchangeTurns && sessionId ? isHiddenTurn(roster, sessionId, turn) : false)
    && !(Number.isInteger(turn) && turnState.bare.has(turn))
}

const bareHandoffCache = new WeakMap()
const EMPTY_BARE_STATE = { bare: new Set(), botTurns: new Set(), userTurns: new Set(), hiddenBotTurns: new Set(), firstHumanIdx: new Map(), openTurn: undefined }

function cachedBareHandoffState(events) {
  if (!Array.isArray(events) || events.length === 0) return EMPTY_BARE_STATE
  let state = bareHandoffCache.get(events)
  if (state === undefined) {
    state = bareHandoffStateOf(events)
    bareHandoffCache.set(events, state)
  }
  return state
}

export function isBareHandoffTurn(log, turn) {
  const state = cachedBareHandoffState(log?.events)
  const target = Number.isInteger(turn) ? turn : state.openTurn
  return Number.isInteger(target) && state.bare.has(target)
}

export function hasUserInputTurn(log, turn) {
  const state = cachedBareHandoffState(log?.events)
  const target = Number.isInteger(turn) ? turn : state.openTurn
  return Number.isInteger(target) && state.userTurns.has(target)
}

// Committed rows of one events array never change afterwards: a stream chunk only grows
// the reply being written, it never touches the events the window already holds. They
// are cached on the events array alone (`WeakMap<events, Map<rosterVersion, entry>>`),
// while the narrow roster fields that actually shape committed rows for `sessionId`
// (`exchangeTurns`, `closedCards`, `apiVia`, `imVia`, `api.tokens`) are versioned
// independently. Stream chunks and unrelated roster updates (other Bots, prefs,
// revision, plugins, etc.) both hit in O(1) and return the exact same row objects.
const committedRowsCache = new WeakMap()
const valueKeyCache = new WeakMap()
const apiTokensKeyCache = new WeakMap()

function stableValueKey(value) {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'object') return String(value)
  let key = valueKeyCache.get(value)
  if (key === undefined) {
    if (Array.isArray(value)) {
      key = value.length === 0 ? '[]' : JSON.stringify(value)
    } else {
      const keys = Object.keys(value)
      if (keys.length === 0) {
        key = '{}'
      } else {
        keys.sort()
        key = JSON.stringify(keys.map(k => [k, value[k]]))
      }
    }
    valueKeyCache.set(value, key)
  }
  return key
}

function apiTokensKey(tokens) {
  if (!Array.isArray(tokens) || tokens.length === 0) return ''
  let key = apiTokensKeyCache.get(tokens)
  if (key === undefined) {
    key = tokens.map(item => `${item?.keyId ?? ''}:${item?.name ?? ''}`).join('\0')
    apiTokensKeyCache.set(tokens, key)
  }
  return key
}

function committedRosterVersion(roster, sessionId, classic = false) {
  const sid = sessionId ?? ''
  return `${sid}\u0001${classic ? '1' : '0'}\u0001${stableValueKey(sid ? roster?.exchangeTurns?.[sid] : undefined)}\u0001${stableValueKey(sid ? roster?.closedCards?.[sid] : undefined)}\u0001${stableValueKey(sid ? roster?.apiVia?.[sid] : undefined)}\u0001${stableValueKey(sid ? roster?.imVia?.[sid] : undefined)}\u0001${apiTokensKey(roster?.api?.tokens)}`
}

function committedRowsOf(events, roster, sessionId, classic = false) {
  let byVersion = committedRowsCache.get(events)
  if (byVersion === undefined) {
    byVersion = new Map()
    committedRowsCache.set(events, byVersion)
  }
  const version = committedRosterVersion(roster, sessionId, classic)
  const cached = byVersion.get(version)
  if (cached !== undefined) return cached
  const entry = buildCommittedRows(events, roster, sessionId, classic)
  byVersion.set(version, entry)
  if (byVersion.size > 6) {
    const oldest = byVersion.keys().next().value
    if (oldest !== undefined) byVersion.delete(oldest)
  }
  return entry
}

function reasoningStepBlocks(content) {
  return (Array.isArray(content) ? content : [])
    .filter(block => block?.type === 'reasoning' && typeof block.text === 'string')
    .map(block => ({ kind: 'reasoning', text: block.text }))
}

function buildCommittedRows(events, roster, sessionId, classic = false) {
  // transcriptOf reads the events alone; the rest of the log plays no part here.
  const items = transcriptOf({ events })
  const rows = []
  // Maps every callId / subCallId to its handle so upgrades (preparing -> start -> result)
  // and PTC nested dispatches update the exact ToolCallBlock in place without wrapper drift.
  const callsById = new Map()
  const retriesById = new Map()
  const turnStarts = new Map()
  const turnReasoningTotals = new Map()
  const turnAssistantSteps = new Map()
  const userRowsBySeq = new Map()
  const seenUserDomKeys = new Set()
  let lastUserRow = null
  const startsAtZero = events[0]?.seq === 0
  let minSeenTurn
  let currentTurn
  let currentStep
  let bareHandoffState = bareHandoffCache.get(events)
  if (bareHandoffState === undefined) {
    bareHandoffState = bareHandoffStateOf(events)
    bareHandoffCache.set(events, bareHandoffState)
  }
  const bareHandoffTurns = bareHandoffState.bare
  const botTurns = bareHandoffState.botTurns
  // Event objects in `items` are the same references as in `events`; index lookup
  // positions each row against the mixed-turn human-input boundary (#3325 review).
  const eventIndexOf = new WeakMap()
  for (const [index, event] of events.entries()) {
    if (event !== null && typeof event === 'object' && !eventIndexOf.has(event)) eventIndexOf.set(event, index)
  }
  const indexOfItem = item => (item?.kind === 'compaction' ? undefined : eventIndexOf.get(item))
  const hidden = (turn, item) => !rowVisibleAt(bareHandoffState, roster, sessionId, turn, indexOfItem(item))

  const settleOpenRetries = ({ turn, step, nextState }) => {
    for (const row of retriesById.values()) {
      if (turn !== undefined && row.turn !== turn) continue
      if (step !== undefined && row.step !== step) continue
      const last = row.attempts[row.attempts.length - 1]
      if (last && last.retryState === 'scheduled') {
        last.retryState = nextState
        row.current = last
      }
    }
  }

  const addTopTool = (block, { seq, time, turn, step }) => {
    const row = {
      kind: 'tool',
      key: `call:${block.callId}`,
      seq,
      time,
      turn,
      step,
      callId: block.callId,
      toolName: block.name,
      phase: block.phase,
      block,
    }
    rows.push(row)
    const handle = {
      row,
      block,
      phase: block.phase,
      turn,
      step,
      update(nextBlock) {
        this.block = nextBlock
        this.phase = nextBlock.phase
        row.block = nextBlock
        row.phase = nextBlock.phase
        row.toolName = nextBlock.name
        if (nextBlock.seq !== undefined && row.seq === null) row.seq = nextBlock.seq
        if (Number.isFinite(nextBlock.time) && !Number.isFinite(row.time)) row.time = nextBlock.time
      },
    }
    callsById.set(block.callId, handle)
    return handle
  }

  const addChildTool = (parentHandle, block, { turn, step }) => {
    const list = parentHandle.block.subCalls
    const index = list.length
    list.push(block)
    const handle = {
      row: null,
      parent: parentHandle,
      block,
      phase: block.phase,
      turn,
      step,
      update(nextBlock) {
        this.block = nextBlock
        this.phase = nextBlock.phase
        parentHandle.block.subCalls[index] = nextBlock
      },
    }
    callsById.set(block.callId, handle)
    return handle
  }

  const settleOpenCalls = ({ turn, step, time, dropPreparing }) => {
    const droppedRows = new Set()
    for (const [callId, handle] of callsById) {
      if (turn !== undefined && handle.turn !== turn) continue
      if (step !== undefined && handle.step !== step) continue
      if (handle.phase === 'start') {
        handle.update(toResultBlock(handle.block, {
          seq: handle.block.seq,
          time: time ?? handle.block.time ?? null,
          turn: handle.turn,
          step: handle.step,
          content: [],
          isError: true,
          error: INTERRUPTED_ERROR,
        }))
      } else if (dropPreparing && handle.phase === 'preparing') {
        if (handle.row !== null) droppedRows.add(handle.row)
        callsById.delete(callId)
      }
    }
    if (droppedRows.size > 0) {
      for (let i = rows.length - 1; i >= 0; i -= 1) {
        if (droppedRows.has(rows[i])) rows.splice(i, 1)
      }
    }
  }

  const closedCards = sessionId ? roster?.closedCards?.[sessionId] : undefined
  // Hidden Bot-to-Bot turns keep their own calls out of the chat, except a question or
  // view card closed into `closedCards` (dismissed, answered by message, or superseded),
  // matching plugin-mode `ToolCell` and earlier-part pagination (#2242).
  const isClosedCard = (name, callId) => (name === 'ask_user' || name === 'show_view')
    && typeof callId === 'string' && callId !== '' && closedCards?.[callId] !== undefined

  for (const item of items) {
    if (item.kind === 'compaction') {
      rows.push({
        kind: 'compaction',
        key: `compaction:${item.seq}`,
        seq: item.seq,
        time: item.time,
        compactionId: item.compactionId,
        summary: item.summary,
        shadowedItemCount: item.shadowedItemCount,
        shadowedTokenCount: item.shadowedTokenCount,
      })
      continue
    }

    if (item.type === 'turn/start') {
      if (Number.isInteger(item.data?.turn)) {
        currentTurn = item.data.turn
        if (minSeenTurn === undefined || currentTurn < minSeenTurn) minSeenTurn = currentTurn
        if (!turnStarts.has(currentTurn)) {
          turnStarts.set(currentTurn, Number.isFinite(item.time) ? { seq: item.seq, time: item.time } : { seq: item.seq })
        }
      }
      currentStep = undefined
      continue
    }

    if (item.type === 'step/start') {
      if (Number.isInteger(item.data?.turn)) currentTurn = item.data.turn
      if (Number.isInteger(item.data?.step)) currentStep = item.data.step
      continue
    }

    if (item.type === 'step/end') {
      const turn = item.data?.turn ?? currentTurn
      const step = item.data?.step ?? currentStep
      settleOpenCalls({ turn, step, time: item.time, dropPreparing: true })
      settleOpenRetries({ turn, step, nextState: 'cancelled' })
      continue
    }

    if (item.type === 'turn/end') {
      const turn = item.data?.turn ?? currentTurn
      settleOpenCalls({ turn, step: undefined, time: item.time, dropPreparing: true })
      settleOpenRetries({ turn, step: undefined, nextState: 'cancelled' })
      const reason = item.data?.reason
      const failure = turnEndFailure(reason)
      if (!hidden(turn, item) && failure !== undefined) {
        rows.push({
          kind: 'turn-error',
          key: `turn-error:${item.seq}`,
          seq: item.seq,
          time: item.time,
          turn,
          error: failure,
        })
      } else if (!hidden(turn, item) && reason?.kind === 'max-tokens') {
        rows.push({
          kind: 'turn-status',
          statusKind: 'max-tokens',
          key: `turn-status:${item.seq}`,
          seq: item.seq,
          time: item.time,
          turn,
        })
      } else if (!hidden(turn, item) && reason?.kind === 'aborted') {
        rows.push({
          kind: 'turn-status',
          statusKind: 'aborted',
          key: `turn-status:${item.seq}`,
          seq: item.seq,
          time: item.time,
          turn,
          reason: reason.reason,
        })
      }
      if (!hidden(turn, item) && Number.isInteger(turn)) {
        const endMark = Number.isFinite(item.time) ? { seq: item.seq, time: item.time } : { seq: item.seq }
        const reasonKind = item.data?.reason?.kind
        const aborted = reasonKind === 'aborted' || reasonKind === 'interrupted'
        rows.push({
          kind: 'turn-tail',
          key: `turn-tail:${turn}`,
          seq: item.seq,
          time: null,
          turn,
          turnInfo: {
            turn,
            status: 'closed',
            start: turnStarts.get(turn) ?? endMark,
            end: endMark,
            ...(failure !== undefined ? { failed: true } : {}),
            ...(aborted ? { aborted: true } : {}),
          },
        })
      }
      currentTurn = undefined
      currentStep = undefined
      continue
    }

    if (item.type === 'llm/retry') {
      const data = item.data ?? {}
      const turn = data.turn ?? currentTurn
      const step = data.step ?? currentStep
      if (hidden(turn, item)) continue
      const retryId = typeof data.retryId === 'string' && data.retryId !== '' ? data.retryId : `retry-${item.seq}`
      const delayMs = Number.isFinite(data.delayMs) ? Math.max(0, data.delayMs) : 0
      const attempt = {
        seq: item.seq,
        time: item.time,
        retryId,
        turn,
        step,
        provider: typeof data.provider === 'string' ? data.provider : undefined,
        mode: data.mode ?? (Number.isFinite(data.maxRetries) ? 'normal' : 'always'),
        retry: Number.isInteger(data.retry) ? data.retry : (Number.isInteger(data.attempt) ? data.attempt : 1),
        ...(Number.isInteger(data.maxRetries) ? { maxRetries: data.maxRetries }
          : Number.isInteger(data.maxAttempts) ? { maxRetries: data.maxAttempts } : {}),
        delayMs,
        ...(Number.isFinite(data.nextAt) ? { nextAt: data.nextAt }
          : Number.isFinite(item.time) ? { nextAt: item.time + delayMs } : {}),
        failure: data.failure ?? data.error ?? {},
        retryState: 'scheduled',
      }
      const existing = retriesById.get(retryId)
      if (existing) {
        existing.attempts.push(attempt)
        existing.current = attempt
        existing.time = item.time
      } else {
        const row = {
          kind: 'model-retry',
          key: `retry:${retryId}`,
          seq: item.seq,
          time: item.time,
          turn,
          step,
          retryId,
          attempts: [attempt],
          current: attempt,
        }
        retriesById.set(retryId, row)
        rows.push(row)
      }
      continue
    }

    if (item.type === 'llm/retry-started') {
      const data = item.data ?? {}
      const retryId = typeof data.retryId === 'string' && data.retryId !== '' ? data.retryId : ''
      const existing = retryId ? retriesById.get(retryId) : undefined
      if (existing) {
        const targetRetry = data.retry ?? data.attempt
        for (const attempt of existing.attempts) {
          if (targetRetry === undefined || attempt.retry === targetRetry) {
            attempt.retryState = 'started'
          }
        }
        existing.current = existing.attempts[existing.attempts.length - 1]
      }
      continue
    }

    if (item.type === 'developer/message') {
      const turn = item.data?.turn ?? currentTurn
      if (hidden(turn, item)) continue
      const msg = item.data?.message ?? item.data ?? {}
      const source = msg.source !== null && typeof msg.source === 'object' ? msg.source : { kind: 'developer' }
      const content = Array.isArray(msg.content) ? msg.content : []
      rows.push({
        kind: 'context',
        key: `ctx:${item.seq}`,
        seq: item.seq,
        time: item.time,
        turn,
        source,
        producer: contextProducerOf(source),
        form: typeof source.form === 'string' ? source.form : null,
        text: contentText(content),
        content,
      })
      continue
    }

    if (item.type === 'workspace/changes') {
      const turn = item.data?.turn ?? currentTurn
      if (!hidden(turn, item) && Number.isInteger(item.seq)) {
        rows.push({
          kind: 'changes',
          key: `changes:${item.seq}`,
          seq: item.seq,
          time: item.time,
          turn,
        })
      }
      continue
    }

    if (item.type === 'deliverables/presented') {
      const turn = item.data?.turn ?? currentTurn
      const files = Array.isArray(item.data?.files)
        ? item.data.files
          .map((file, index) => (file && typeof file.path === 'string' && file.path.trim() !== '' ? { ...file, index } : null))
          .filter(Boolean)
        : []
      if (!hidden(turn, item) && files.length > 0) {
        rows.push({
          kind: 'deliverables',
          key: `deliverables:${item.seq}`,
          seq: item.seq,
          time: item.time,
          turn,
          files,
        })
      }
      continue
    }

    if (item.type === 'user/message') {
      const turn = item.data?.turn ?? currentTurn
      const source = item.data?.source
      // Attach session-reference labels and skill-invocation names to the immediately preceding
      // human user message (matching DSH's `ReferenceLabelProjector` and `SkillNameProjector`).
      const recallLabels = extractReferenceLabels(source)
      if (recallLabels.length > 0) {
        const target = userRowsBySeq.get(item.seq - 1)
          ?? (lastUserRow && (lastUserRow.turn === turn || turn === undefined) ? lastUserRow : null)
        if (target) {
          const merged = [...(target.referenceLabels ?? [])]
          for (const label of recallLabels) {
            if (!merged.includes(label)) merged.push(label)
          }
          target.referenceLabels = merged
        }
      }
      const invokedSkill = extractSkillInvocationName(source)
      if (invokedSkill !== null) {
        const target = userRowsBySeq.get(item.seq - 1)
          ?? (lastUserRow && (lastUserRow.turn === turn || turn === undefined) ? lastUserRow : null)
        if (target) {
          const merged = [...(target.skillNames ?? [])]
          if (!merged.includes(invokedSkill)) merged.push(invokedSkill)
          target.skillNames = merged
        }
      }
      const row = classifyUserMessage(item, { turn, roster, sessionId, classic })
      if (row !== null) {
        if (row.kind === 'user') {
          if (row.domKey !== undefined) {
            if (seenUserDomKeys.has(row.domKey)) delete row.domKey
            else seenUserDomKeys.add(row.domKey)
          }
          userRowsBySeq.set(item.seq, row)
          lastUserRow = row
        }
        rows.push(row)
      }
      continue
    }

    if (item.type === 'assistant/message') {
      const turn = item.data?.turn ?? currentTurn
      const step = item.data?.step ?? currentStep
      if (Number.isInteger(turn) && (minSeenTurn === undefined || turn < minSeenTurn)) minSeenTurn = turn
      if (hidden(turn, item)) continue
      settleOpenRetries({ turn, step, nextState: 'started' })
      const content = Array.isArray(item.data?.message?.content) ? item.data.message.content : []
      const { reasoning, activity } = splitReasoning(content)
      const stepReasoningMs = streamReasoningMs(item.data?.stream)
      const images = extractImageBlocks(content)
      if (Number.isInteger(turn) && stepReasoningMs !== undefined) {
        let bucket = turnReasoningTotals.get(turn)
        if (!bucket) { bucket = { ms: 0, timed: false, rows: [] }; turnReasoningTotals.set(turn, bucket) }
        bucket.ms += stepReasoningMs
        bucket.timed = true
      }
      const rawTexts = content
        .filter(block => block?.type === 'text' && typeof block.text === 'string')
        .map(block => stripToolCallTags(block.text))
        .filter(text => text.trim() !== '')
      const rawMentions = item.botMentions?.assistant
      let texts = rawTexts
      let mentionRefsByText = rawMentions
      if (!classic && rawTexts.length > 0) {
        const botTrig = botTurns.has(turn)
        texts = []
        mentionRefsByText = Array.isArray(rawMentions) ? [] : rawMentions
        for (let i = 0; i < rawTexts.length; i += 1) {
          if (hideText(rawTexts[i].trim(), botTrig)) continue
          texts.push(rawTexts[i])
          if (Array.isArray(rawMentions)) mentionRefsByText.push(rawMentions[i])
        }
      }
      if (reasoning !== '' || activity.length > 0 || texts.length > 0 || images.length > 0) {
        const stepId = step ?? item.seq
        const row = {
          kind: 'assistant',
          key: `assistant:${item.seq}`,
          seq: item.seq,
          messageId: typeof item.data?.message?.id === 'string' && item.data.message.id !== '' ? item.data.message.id : undefined,
          time: item.time,
          turn,
          step,
          reasoning,
          stepReasoning: reasoning,
          reasoningMs: stepReasoningMs,
          turnReasoningMs: undefined,
          turnHasStart: !Number.isInteger(turn) || startsAtZero || turnStarts.has(turn) || (minSeenTurn !== undefined && minSeenTurn < turn),
          activity,
          stepActivity: activity,
          texts,
          mentionRefsByText,
          images,
          streaming: false,
          thinkingLive: false,
        }
        if (Number.isInteger(turn) && reasoning !== '') {
          let bucket = turnReasoningTotals.get(turn)
          if (!bucket) { bucket = { ms: 0, timed: false, rows: [] }; turnReasoningTotals.set(turn, bucket) }
          bucket.rows.push(row)
        }
        if (Number.isInteger(turn)) {
          let stepsList = turnAssistantSteps.get(turn)
          if (!stepsList) { stepsList = []; turnAssistantSteps.set(turn, stepsList) }
          stepsList.push({
            row,
            stepObj: { step: stepId, blocks: reasoningStepBlocks(content) },
          })
        }
        rows.push(row)
      }
      // Keep tool-call blocks committed on assistant/message in `preparing` until `tool/call`
      // arrives so cards never unmount and flicker between assistant/message and tool/call.
      let callIdx = 0
      for (const block of content) {
        if (block?.type !== 'tool-call') continue
        const callId = block.id || `msg-${item.seq}-${callIdx}`
        callIdx += 1
        if (callsById.has(callId)) continue
        const name = typeof block.name === 'string' ? block.name : ''
        const argsRaw = stringifyArgs(block.arguments)
        addTopTool({
          phase: 'preparing',
          seq: item.seq,
          time: item.time,
          turn,
          step,
          callId,
          name,
          argsRaw,
          args: makeToolArgs(block.arguments, { sealed: true }),
          subCalls: [],
        }, { seq: item.seq, time: item.time, turn, step })
      }
      continue
    }

    if (item.type === 'tool/call') {
      const turn = item.data?.turn ?? currentTurn
      const step = item.data?.step ?? currentStep
      const callId = item.data?.callId ?? `call-${item.seq}`
      const name = typeof item.data?.name === 'string' ? item.data.name : ''
      if (hidden(turn, item) && !isClosedCard(name, callId)) continue
      const argsRaw = stringifyArgs(item.data?.arguments)
      const existing = callsById.get(callId)
      const block = {
        phase: 'start',
        seq: item.seq,
        time: item.time,
        turn,
        step,
        callId,
        name,
        argsRaw,
        args: makeToolArgs(item.data?.arguments, { sealed: true }),
        subCalls: existing?.block?.subCalls ?? [],
      }
      if (existing !== undefined) {
        existing.turn = turn
        existing.step = step
        existing.update(block)
      } else {
        addTopTool(block, { seq: item.seq, time: item.time, turn, step })
      }
      continue
    }

    if (item.type === 'tool/result') {
      const turn = item.data?.turn ?? currentTurn
      const step = item.data?.step ?? currentStep
      const message = item.data?.message ?? item.data ?? {}
      const callId = message.source?.callId ?? message.toolCallId ?? item.data?.callId ?? `result-${item.seq}`
      const existing = callsById.get(callId)
      if (hidden(turn, item) && existing === undefined) continue
      const content = Array.isArray(message.content) ? message.content : []
      const isError = message.isError === true
      const meta = item.data?.meta
      const error = message.error ?? item.data?.error
      if (existing !== undefined) {
        existing.update(toResultBlock(existing.block, { seq: item.seq, time: item.time, turn, step, content, isError, meta, error }))
      } else {
        // The paired tool/call fell before the loaded window: show the settled result under its
        // callId with call: null (matching DSH's ToolResultNode contract).
        addTopTool({
          kind: 'tool-result',
          phase: 'result',
          seq: item.seq,
          time: item.time,
          turn,
          step,
          callId,
          name: '',
          argsRaw: '',
          args: PartialArguments.EMPTY,
          call: null,
          callTime: null,
          content,
          isError,
          ...(meta !== undefined ? { meta } : {}),
          ...(error !== undefined ? { error } : {}),
          subCalls: [],
        }, { seq: item.seq, time: item.time, turn, step })
      }
      continue
    }

    if (item.type === 'tool/ptc-dispatch-start') {
      const turn = currentTurn
      const step = currentStep
      const data = item.data ?? {}
      const subCallId = data.subCallId ?? `ptc-${item.seq}`
      const parentCallId = data.parentCallId ?? data.rootCallId
      const rootCallId = data.rootCallId
      const name = typeof data.name === 'string' ? data.name : ''
      const argsRaw = stringifyArgs(data.arguments)
      const parentHandle = parentCallId ? callsById.get(parentCallId) : undefined
      const effectiveTurn = parentHandle?.turn ?? turn
      const effectiveStep = parentHandle?.step ?? step
      if (hidden(effectiveTurn, item) && !isClosedCard(name, subCallId)) continue
      const block = {
        phase: 'start',
        seq: item.seq,
        time: item.time,
        turn: effectiveTurn,
        step: effectiveStep,
        callId: subCallId,
        ...(parentCallId ? { parentCallId } : {}),
        ...(rootCallId ? { rootCallId } : {}),
        name,
        argsRaw,
        args: makeToolArgs(data.arguments, { sealed: true }),
        subCalls: [],
      }
      const existing = callsById.get(subCallId)
      if (existing !== undefined) existing.update(block)
      else if (parentHandle !== undefined) addChildTool(parentHandle, block, { turn: effectiveTurn, step: effectiveStep })
      else addTopTool(block, { seq: item.seq, time: item.time, turn: effectiveTurn, step: effectiveStep })
      continue
    }

    if (item.type === 'tool/ptc-dispatch') {
      const data = item.data ?? {}
      const subCallId = data.subCallId ?? `ptc-result-${item.seq}`
      const parentCallId = data.parentCallId ?? data.rootCallId
      const rootCallId = data.rootCallId
      const parentHandle = parentCallId ? callsById.get(parentCallId) : undefined
      const existing = callsById.get(subCallId)
      const effectiveTurn = existing?.turn ?? parentHandle?.turn ?? currentTurn
      const effectiveStep = existing?.step ?? parentHandle?.step ?? currentStep
      const name = typeof data.name === 'string' ? data.name : (existing?.block?.name ?? '')
      if (hidden(effectiveTurn, item) && existing === undefined && !isClosedCard(name, subCallId)) continue
      const argsRaw = data.arguments !== undefined ? stringifyArgs(data.arguments) : (existing?.block?.argsRaw ?? '')
      const content = Array.isArray(data.content) ? data.content : []
      const isError = data.isError === true
      const meta = data.meta
      const error = data.error
      if (existing !== undefined) {
        existing.update(toResultBlock(existing.block, {
          seq: item.seq,
          time: item.time,
          turn: effectiveTurn,
          step: effectiveStep,
          content,
          isError,
          meta,
          error,
        }))
      } else {
        // The matching `tool/ptc-dispatch-start` fell before the loaded window: `tool/ptc-dispatch`
        // still carries parentCallId, name, and arguments, so attach cleanly to the parent call.
        const block = {
          kind: 'tool-result',
          phase: 'result',
          seq: item.seq,
          time: item.time,
          turn: effectiveTurn,
          step: effectiveStep,
          callId: subCallId,
          ...(parentCallId ? { parentCallId } : {}),
          ...(rootCallId ? { rootCallId } : {}),
          name,
          argsRaw,
          args: makeToolArgs(data.arguments, { sealed: true }),
          call: name !== '' || argsRaw !== '' ? { name, argsRaw } : null,
          callTime: null,
          content,
          isError,
          ...(meta !== undefined ? { meta } : {}),
          ...(error !== undefined ? { error } : {}),
          subCalls: [],
        }
        if (parentHandle !== undefined) addChildTool(parentHandle, block, { turn: effectiveTurn, step: effectiveStep })
        else addTopTool(block, { seq: item.seq, time: item.time, turn: effectiveTurn, step: effectiveStep })
      }
    }
  }

  for (const [turn, bucket] of turnReasoningTotals) {
    if (!bucket.timed) continue
    const hasStart = startsAtZero || turnStarts.has(turn) || (minSeenTurn !== undefined && minSeenTurn < turn)
    let primaryIdx = -1
    for (let idx = bucket.rows.length - 1; idx >= 0; idx -= 1) {
      if (bucket.rows[idx].stepReasoning !== '') {
        primaryIdx = idx
        break
      }
    }
    for (let idx = 0; idx < bucket.rows.length; idx += 1) {
      const row = bucket.rows[idx]
      row.turnReasoningMs = bucket.ms
      row.turnHasStart = hasStart
      row.isPrimaryTurnThinking = idx === primaryIdx
    }
  }

  // Bot DM mode aggregates multi-step reasoning and local-CLI activity across one turn
  // onto the turn's final reasoning / activity step using `turnReasoning` & `turnActivity`,
  // matching `ds-bot/src/client/cells.js` instead of emitting fragmented accordions per step.
  if (!classic) {
    for (const entries of turnAssistantSteps.values()) {
      if (entries.length <= 1) continue
      const steps = entries.map(entry => entry.stepObj)
      for (const entry of entries) {
        entry.row.reasoning = turnReasoning(steps, entry.stepObj)
        entry.row.activity = turnActivity(steps, entry.stepObj)
      }
    }
  }

  return { rows, callsById, turnReasoningTotals, turnAssistantSteps, bareHandoffTurns, userInputTurns: bareHandoffState.userTurns, botTurns, openTurn: bareHandoffState.openTurn, seenUserDomKeys }
}

// Live in-progress reply rows from DSH's BlockAssembler, rebuilt per stream chunk. They
// are the only rows a stream-only frame can change; everything before them comes from
// the memoized committed build. `writingBlocks` returns [] once the committed
// assistant/message for that (turn, step) has landed, so nothing duplicates.
function writingRows(log, committed, roster, sessionId, classic = false) {
  const rows = []
  const writing = writingBlocks(log)
  const writingTurn = log.writing?.turn
  const writingStep = log.writing?.step
  const effectiveWritingTurn = Number.isInteger(writingTurn) ? writingTurn : committed.openTurn
  const userVisibleWritingTurn = Number.isInteger(effectiveWritingTurn) && committed.userInputTurns?.has(effectiveWritingTurn)
  if (
    writing.length === 0
    || (!userVisibleWritingTurn && (
      hiddenTurn(roster, sessionId, writingTurn)
      || (Number.isInteger(effectiveWritingTurn) && committed.bareHandoffTurns?.has(effectiveWritingTurn))
    ))
  ) return { rows, suppressedCommittedKeys: null }
  const taken = new Set()
  const attemptId = log.writing?.attemptId ?? 'live'
  const { reasoning: liveReasoning, activity: liveActivity } = splitReasoning(writing)
  const images = extractImageBlocks(writing)
  const priorBucket = Number.isInteger(writingTurn) ? committed.turnReasoningTotals?.get(writingTurn) : undefined
  const priorReasoningMs = priorBucket?.timed ? priorBucket.ms : 0
  const rawTexts = writing
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => stripToolCallTags(block.text))
    .filter(text => text.trim() !== '')
  const lastBlock = writing.at(-1)
  const tailTextOpen = lastBlock?.type === 'text' && stripToolCallTags(lastBlock.text || '').trim() !== '' && isTextChunkOpen(log.writing)
  const texts = classic ? rawTexts : rawTexts.filter((text, i) => {
    const s = text.trim()
    return !hideText(s, committed.botTurns?.has(effectiveWritingTurn)) && !(tailTextOpen && i === rawTexts.length - 1 && PASS_STREAM_RE.test(s))
  })
  let reasoning = liveReasoning
  let activity = liveActivity
  let suppressedCommittedKeys = null
  if (!classic && Number.isInteger(writingTurn) && (liveReasoning !== '' || liveActivity.length > 0)) {
    const priorEntries = committed.turnAssistantSteps?.get(writingTurn)
    if (Array.isArray(priorEntries) && priorEntries.length > 0) {
      const liveStepObj = { step: writingStep ?? `live:${attemptId}`, blocks: reasoningStepBlocks(writing) }
      const combinedSteps = [...priorEntries.map(entry => entry.stepObj), liveStepObj]
      if (liveReasoning !== '') {
        reasoning = turnReasoning(combinedSteps, liveStepObj)
        suppressedCommittedKeys = suppressedCommittedKeys ?? { reasoning: new Set(), activity: new Set() }
        for (const entry of priorEntries) {
          if (entry.row.reasoning !== '') suppressedCommittedKeys.reasoning.add(entry.row.key)
        }
      }
      if (liveActivity.length > 0) {
        activity = turnActivity(combinedSteps, liveStepObj)
        suppressedCommittedKeys = suppressedCommittedKeys ?? { reasoning: new Set(), activity: new Set() }
        for (const entry of priorEntries) {
          if (entry.row.activity.length > 0) suppressedCommittedKeys.activity.add(entry.row.key)
        }
      }
    }
  }
  if (reasoning !== '' || activity.length > 0 || texts.length > 0 || images.length > 0) {
    rows.push({
      kind: 'assistant',
      key: `writing:${attemptId}`,
      seq: null,
      time: null,
      turn: writingTurn,
      step: writingStep,
      attemptId,
      reasoning,
      stepReasoning: liveReasoning,
      reasoningMs: undefined,
      turnReasoningMs: undefined,
      priorReasoningMs,
      turnHasStart: true,
      activity,
      stepActivity: liveActivity,
      texts,
      images,
      streaming: true,
      thinkingLive: reasoning !== '' && texts.length === 0 && images.length === 0,
    })
  }
  let toolIdx = 0
  for (const block of writing) {
    if (block?.type !== 'tool-call') continue
    const callId = block.id || `writing-${attemptId}-${toolIdx}`
    toolIdx += 1
    if (taken.has(callId) || committed.callsById.has(callId)) continue
    taken.add(callId)
    const name = typeof block.name === 'string' ? block.name : ''
    const argsRaw = stringifyArgs(block.arguments)
    rows.push({
      kind: 'tool',
      key: `call:${callId}`,
      seq: null,
      time: null,
      turn: writingTurn,
      step: writingStep,
      callId,
      toolName: name,
      phase: 'preparing',
      block: {
        phase: 'preparing',
        turn: writingTurn,
        step: writingStep,
        callId,
        name,
        argsRaw,
        args: makeToolArgs(block.arguments, { sealed: false }),
        subCalls: [],
      },
    })
  }
  return { rows, suppressedCommittedKeys }
}

const strOf = value => (typeof value === 'string' && value !== '' ? value : null)

function inboxMessageIdentity(message) {
  if (!message || typeof message !== 'object') return null
  const id = strOf(message.id)
  if (id !== null) return `id:${id}`
  const rpc = strOf(message.source?.rpcId)
  return rpc !== null ? `rpc:${rpc}` : null
}

const attKey = blk => strOf(blk?.attachment?.attachmentId) ?? `${blk?.type ?? ''}:${blk?.attachment?.name ?? ''}`

function matchesPendingMessage(entryMessage, target) {
  if (!entryMessage || !target) return false
  const aId = strOf(entryMessage.id)
  const bId = strOf(target.id)
  if (aId !== null && bId !== null) return aId === bId
  const aRpc = strOf(entryMessage.source?.rpcId)
  const bRpc = strOf(target.source?.rpcId)
  if (aRpc !== null && bRpc !== null) return aRpc === bRpc
  if (entryMessage.source?.kind !== target.source?.kind) return false
  const a = contentParts(entryMessage.content)
  const b = contentParts(target.content)
  if (a.text !== b.text || a.attachments.length !== b.attachments.length) return false
  return a.text !== '' || (a.attachments.length > 0 && a.attachments.every((blk, i) => attKey(blk) === attKey(b.attachments[i])))
}

function inboxBaselineSeq(log, events) {
  if (Number.isSafeInteger(log?.projections?.asOfSeq)) return log.projections.asOfSeq
  if (Number.isSafeInteger(log?.projectionsCursor)) return log.projectionsCursor
  if (Number.isSafeInteger(log?.cursor) && log.cursor >= 0) return log.cursor
  const last = events[events.length - 1]
  return Number.isSafeInteger(last?.seq) ? last.seq : -1
}

/**
 * Reconstructs human user messages currently waiting in `inbox['next-step']`
 * (steered mid-turn, unread by the Bot) or claimed by the active step before their
 * durable `user/message` lands, while keeping `inbox['next-turn']` in `DesktopQueueDock`.
 */
export function resolvePendingInboxUsers(log) {
  const events = Array.isArray(log?.events) ? log.events : EMPTY_ARRAY
  const proj = log?.projections?.values?.inbox
  const hasProj = proj !== null && typeof proj === 'object'
  if (!hasProj && events.length === 0) return EMPTY_ARRAY

  const baselineSeq = inboxBaselineSeq(log, events)
  const queues = { 'next-turn': [], 'next-step': [] }
  const timeById = new Map()
  const claimed = []
  const committedIds = new Set()
  const steerCut = new Map()
  let justCanceledStep = null
  let foldingCutAnchor = false
  let synced = !hasProj

  const dropClaimed = (msg) => {
    const idx = claimed.findIndex(item => matchesPendingMessage(item.message, msg))
    if (idx >= 0) claimed.splice(idx, 1)
  }

  const syncBaseline = () => {
    if (synced) return
    synced = true
    queues['next-turn'] = Array.isArray(proj['next-turn']) ? proj['next-turn'].slice() : []
    queues['next-step'] = Array.isArray(proj['next-step']) ? proj['next-step'].slice() : []
    if (claimed.length > 0) {
      for (const msg of queues['next-turn']) dropClaimed(msg)
      for (const msg of queues['next-step']) dropClaimed(msg)
    }
  }

  const reset = () => {
    queues['next-turn'].length = 0
    queues['next-step'].length = 0
    claimed.length = 0
    steerCut.clear()
    justCanceledStep = null
    foldingCutAnchor = false
  }
  const timeOf = (key, evTime) => (key !== null ? timeById.get(key) : undefined) ?? (Number.isFinite(evTime) ? evTime : null)

  let prevSeq = null
  for (const event of events) {
    if (!event || typeof event !== 'object') continue
    if (Number.isSafeInteger(event.seq)) {
      // A non-contiguous forward seq gap (e.g. during bot/stale resync before fillGap lands)
      // invalidates prior replay state; clear pre-gap queues/claims so stale items never leak.
      if (prevSeq !== null && event.seq > prevSeq + 1) reset()
      prevSeq = event.seq
      if (!synced && event.seq > baselineSeq) syncBaseline()
    }
    const { type, data } = event
    if (type === 'agent/inbox/spliced' && data && (data.target === 'next-turn' || data.target === 'next-step')) {
      const target = data.target
      const queue = queues[target]
      const inserted = Array.isArray(data.inserted) ? data.inserted : EMPTY_ARRAY
      const rawStart = Number.isInteger(data.start) && data.start >= 0 ? Math.min(data.start, 1024) : 0
      while (queue.length < rawStart) queue.push(null)
      const start = Math.min(rawStart, queue.length)
      const del = Math.min(Number.isInteger(data.removedCount) && data.removedCount > 0 ? data.removedCount : 0, queue.length - start)
      const removed = queue.splice(start, del, ...inserted)
      const isCanceled = data.outcome === 'canceled' || data.outcome === 'cancelled'
      const nextCanceled = isCanceled && removed.length > 0 && inserted.length === 0 ? new Map() : null
      for (const msg of removed) {
        const key = inboxMessageIdentity(msg)
        if (key === null) continue
        if (target === 'next-turn' && steerCut.has(key)) {
          if (nextCanceled) nextCanceled.set(key, steerCut.get(key))
          steerCut.delete(key)
        } else if (target === 'next-step' && nextCanceled) {
          nextCanceled.set(key, { time: timeOf(key, event.time), phase: 0 })
        }
      }
      let foldedAnchor = false
      for (const msg of inserted) {
        const key = inboxMessageIdentity(msg)
        if (key !== null) {
          if (Number.isFinite(event.time) && !timeById.has(key)) timeById.set(key, event.time)
          if (target === 'next-step' && justCanceledStep?.has(key)) {
            // `foldIntoCutBatch` / `steerQueued` demoted the prior STEER_CUT anchor to `next-step`
            // right before prepending the newest steered message at `next-turn[0]`.
            foldedAnchor = true
            justCanceledStep.delete(key)
          } else if (target === 'next-turn' && justCanceledStep?.has(key)) {
            steerCut.set(key, justCanceledStep.get(key))
            justCanceledStep.delete(key)
          } else if (target === 'next-turn' && foldingCutAnchor && start === 0) {
            steerCut.set(key, { time: timeOf(key, event.time), phase: 0 })
          }
        }
        if (claimed.length > 0) dropClaimed(msg)
      }
      justCanceledStep = nextCanceled?.size > 0 ? nextCanceled : null
      foldingCutAnchor = foldedAnchor
      if (removed.length > 0 && inserted.length === 0 && !isCanceled) {
        for (const msg of removed) {
          if (!msg || typeof msg !== 'object' || claimed.some(item => matchesPendingMessage(item.message, msg))) continue
          claimed.push({ message: msg, origin: target, time: timeOf(inboxMessageIdentity(msg), event.time) })
        }
      }
      continue
    }
    justCanceledStep = null
    foldingCutAnchor = false
    if (type === 'user/message') {
      if ((event.surfaceOp === undefined || event.surfaceOp === 'append') && data && typeof data === 'object') {
        const key = inboxMessageIdentity(data)
        if (key !== null) {
          committedIds.add(key)
          steerCut.delete(key)
          for (let i = queues['next-step'].length - 1; i >= 0; i -= 1) {
            if (inboxMessageIdentity(queues['next-step'][i]) === key) queues['next-step'].splice(i, 1)
          }
        }
        if (claimed.length > 0) dropClaimed(data)
      }
    } else if (type === 'turn/end') {
      claimed.length = 0
      const aborted = data?.reason?.kind === 'aborted' || data?.reason?.kind === 'interrupted'
      for (const [k, info] of steerCut) {
        if (aborted && info.phase === 0) info.phase = 1
        else steerCut.delete(k)
      }
    } else if (type === 'turn/start') {
      claimed.length = 0
      for (const [k, info] of steerCut) {
        if (info.phase <= 1) info.phase = 2
        else steerCut.delete(k)
      }
    } else if (type === 'step/end' || type === 'assistant/message' || type === 'assistant/attempt') {
      claimed.length = 0
      for (const [k, info] of steerCut) {
        if (info.phase >= 2) steerCut.delete(k)
      }
    }
  }
  syncBaseline()

  const skip = new Set(committedIds)
  const cutPending = []
  for (const msg of queues['next-turn']) {
    const key = inboxMessageIdentity(msg)
    if (key !== null && steerCut.has(key)) cutPending.push({ message: msg, time: steerCut.get(key).time })
    else if (key !== null) skip.add(key)
  }
  if (claimed.length === 0 && cutPending.length === 0 && queues['next-step'].length === 0) return EMPTY_ARRAY
  const out = []
  const push = (message, status, origin, time) => {
    if (message?.source?.kind !== 'user') return
    const key = inboxMessageIdentity(message)
    if (key !== null) {
      if (skip.has(key)) return
      skip.add(key)
    }
    const ts = Number.isFinite(time) ? time : (key !== null ? timeById.get(key) : null)
    out.push({ message, status, origin, time: Number.isFinite(ts) ? ts : null })
  }
  for (const entry of claimed) push(entry.message, 'claimed', entry.origin, entry.time)
  // Drain `next-step` before `cutPending` (`next-turn[0]`) to match DSH's `inbox.claim()` FIFO order.
  for (const msg of queues['next-step']) push(msg, 'steering', 'next-step', null)
  for (const entry of cutPending) push(entry.message, 'claimed', 'next-step', entry.time)
  return out.length === 0 ? EMPTY_ARRAY : out
}

const pendingInboxRowsCache = new WeakMap()

function pendingInboxRowsOf(log, roster) {
  const events = Array.isArray(log?.events) ? log.events : EMPTY_ARRAY
  const proj = log?.projections?.values?.inbox ?? null
  const baselineSeq = inboxBaselineSeq(log, events)
  const tokenKey = apiTokensKey(roster?.api?.tokens)
  let bucket = pendingInboxRowsCache.get(events)
  if (bucket !== undefined) {
    for (const hit of bucket) {
      if (hit.proj === proj && hit.baselineSeq === baselineSeq && hit.tokenKey === tokenKey) return hit.rows
    }
  } else {
    bucket = []
    pendingInboxRowsCache.set(events, bucket)
  }
  const entries = resolvePendingInboxUsers(log)
  const built = []
  for (let i = 0; i < entries.length; i += 1) {
    const { message, status, origin, time } = entries[i]
    const source = message.source && typeof message.source === 'object' ? message.source : {}
    const content = Array.isArray(message.content) ? message.content : EMPTY_ARRAY
    const { text, attachments, rest } = contentParts(content)
    if (text === '' && attachments.length === 0 && rest.length === 0) continue
    const via = viaOf(source, roster)
    const inboxId = strOf(message.id)
    const requestId = strOf(source.rpcId)
    const domIdent = inboxMessageIdentity(message)
    const pendingSteering = status === 'steering'
    const pendingClaimed = status === 'claimed'
    const row = {
      kind: 'user',
      key: `inbox-user:${inboxId ?? requestId ?? `${origin}:${i}`}`,
      ...(domIdent !== null ? { domKey: `u:${domIdent}` } : {}),
      seq: null,
      time: pendingSteering ? null : (Number.isFinite(time) ? time : null),
      turn: undefined,
      text,
      attachments,
      rest,
      content,
      source,
      pendingSteering,
      pendingClaimed,
      ...(Number.isFinite(time) ? { queuedAt: time } : {}),
      ...(via ? { via } : {}),
      ...(pendingClaimed ? { claimedFrom: origin } : {}),
      ...(inboxId !== null ? { inboxId } : {}),
      ...(requestId !== null ? { requestId } : {}),
    }
    built.push(row)
  }
  const rows = built.length > 0 ? built : EMPTY_ARRAY
  bucket.push({ proj, baselineSeq, tokenKey, rows })
  if (bucket.length > 4) bucket.shift()
  return rows
}

/**
 * Converts a SessionLog into ordered display rows for a DM chat.
 * @param {import('../../../ds-bot/src/client/session-log.js').SessionLog} log
 * @param {{ roster?: object, sessionId?: string, classic?: boolean }} [options]
 * @returns {{ committed: object[], live: object[], pendingInbox: object[] }}
 */
export function buildSessionRowParts(log, { roster, sessionId, classic = false } = {}) {
  const events = Array.isArray(log?.events) ? log.events : []
  const committed = committedRowsOf(events, roster, sessionId, classic)
  const { rows: live, suppressedCommittedKeys } = writingRows(log, committed, roster, sessionId, classic)
  const rawPending = pendingInboxRowsOf(log, roster)
  const pendingInbox = rawPending.length > 0 && committed.seenUserDomKeys?.size > 0
    && rawPending.some(row => row.domKey !== undefined && committed.seenUserDomKeys.has(row.domKey))
    ? rawPending.map(row => (row.domKey !== undefined && committed.seenUserDomKeys.has(row.domKey)
      ? { ...row, domKey: undefined }
      : row))
    : rawPending
  if (suppressedCommittedKeys === null) {
    return { committed: committed.rows, live, pendingInbox }
  }
  let sig = 'R:'
  for (const k of suppressedCommittedKeys.reasoning) sig += `${k}\0`
  sig += '|A:'
  for (const k of suppressedCommittedKeys.activity) sig += `${k}\0`
  if (committed._suppressedSig === sig && committed._suppressedRows !== undefined) {
    return { committed: committed._suppressedRows, live, pendingInbox }
  }
  const adjusted = committed.rows.map((row) => {
    const clearReasoning = suppressedCommittedKeys.reasoning.has(row.key)
    const clearActivity = suppressedCommittedKeys.activity.has(row.key)
    if (!clearReasoning && !clearActivity) return row
    return {
      ...row,
      ...(clearReasoning ? { reasoning: '' } : {}),
      ...(clearActivity ? { activity: [] } : {}),
    }
  })
  committed._suppressedSig = sig
  committed._suppressedRows = adjusted
  return { committed: adjusted, live, pendingInbox }
}

export function buildSessionRows(log, { roster, sessionId, classic = false } = {}) {
  const { committed, live, pendingInbox } = buildSessionRowParts(log, { roster, sessionId, classic })
  if (live.length === 0 && pendingInbox.length === 0) return committed
  if (pendingInbox.length === 0) return [...committed, ...live]
  if (live.length === 0) return [...committed, ...pendingInbox]
  return [...committed, ...live, ...pendingInbox]
}

const PROCESS_STEP_KINDS = new Set(['tool', 'assistant', 'context'])

function isClosingAnswerRow(row) {
  return row?.kind === 'assistant' && ((row.texts?.length ?? 0) > 0 || (row.images?.length ?? 0) > 0)
}

/**
 * Groups settled/live Classic-mode rows per turn so intermediate steps (tool calls,
 * pre-answer assistant/reasoning rows, and turn-scoped context injections) fold behind
 * a collapsible `TurnProcessBar` while keeping user messages, the closing final answer,
 * deliverables, changes, and errors outside — matching official DSH's Turn folding.
 */
export function groupClassicTurnRows(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return []

  // Collect per-turn metadata (closed tail, errors, input boundaries, last tool / closing answer positions).
  const turnMeta = new Map()
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]
    if (!Number.isInteger(row?.turn)) continue
    let info = turnMeta.get(row.turn)
    if (!info) {
      info = {
        turn: row.turn,
        tail: null,
        hasError: false,
        failed: false,
        stopped: false,
        firstProcessEvidenceIdx: -1,
        openingInputIdx: -1,
        hasInterleavedInput: false,
        lastToolIdx: -1,
        closingAnswerIdx: -1,
        minTime: Infinity,
        maxTime: -Infinity,
      }
      turnMeta.set(row.turn, info)
    }
    const startTs = Number.isFinite(row.block?.callTime) ? row.block.callTime : row.time
    if (Number.isFinite(startTs) && startTs < info.minTime) info.minTime = startTs
    if (Number.isFinite(row.time) && row.time > info.maxTime) info.maxTime = row.time
    if (row.kind === 'turn-tail') {
      info.tail = row
      if (row.turnInfo?.failed === true) { info.hasError = true; info.failed = true }
      if (row.turnInfo?.aborted === true) { info.hasError = true; info.stopped = true }
      if (Number.isFinite(row.turnInfo?.start?.time) && row.turnInfo.start.time < info.minTime) {
        info.minTime = row.turnInfo.start.time
      }
      if (Number.isFinite(row.turnInfo?.end?.time) && row.turnInfo.end.time > info.maxTime) {
        info.maxTime = row.turnInfo.end.time
      }
    } else if (row.kind === 'turn-error') {
      info.hasError = true
      info.failed = true
    } else if (row.kind === 'user' || row.kind === 'turn-trigger') {
      if (info.firstProcessEvidenceIdx === -1) info.openingInputIdx = i
      else info.hasInterleavedInput = true
    } else if (row.kind === 'tool') {
      if (info.firstProcessEvidenceIdx === -1) info.firstProcessEvidenceIdx = i
      info.lastToolIdx = i
      if (row.block?.error?.code === 'interrupted') { info.hasError = true; info.stopped = true }
    } else if (row.kind === 'assistant') {
      if (info.firstProcessEvidenceIdx === -1) info.firstProcessEvidenceIdx = i
      if (isClosingAnswerRow(row)) info.closingAnswerIdx = i
    }
  }

  // Decide which rows belong to each turn's collapsible process group.
  const processIndicesByTurn = new Map()
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]
    if (!Number.isInteger(row?.turn) || !PROCESS_STEP_KINDS.has(row.kind)) continue
    const info = turnMeta.get(row.turn)
    if (!info || info.hasInterleavedInput) continue
    // Keep the closing final answer outside the process bar when it follows all tool calls.
    const hasClosingAnswer = info.closingAnswerIdx > info.lastToolIdx
    if (hasClosingAnswer && i === info.closingAnswerIdx) continue
    // Context injections arriving after the closing answer stay outside the folded process.
    if (row.kind === 'context' && hasClosingAnswer && i > info.closingAnswerIdx) continue
    let list = processIndicesByTurn.get(row.turn)
    if (!list) {
      list = []
      processIndicesByTurn.set(row.turn, list)
    }
    list.push(i)
  }

  const emittedTurnGroups = new Set()
  const groupedIndices = new Set()
  const groupAtFirstIndex = new Map()
  const groupAfterIndex = new Map()
  for (const [turn, indices] of processIndicesByTurn) {
    if (indices.length === 0) continue
    const info = turnMeta.get(turn)
    const groupRows = indices.map(idx => rows[idx])
    const toolCount = groupRows.filter(r => r.kind === 'tool').length
    const nonContextCount = groupRows.filter(r => r.kind !== 'context').length
    const contextCount = groupRows.length - nonContextCount
    const hasClosingAnswer = info.closingAnswerIdx > info.lastToolIdx
    // Skip wrapping a turn with zero tool calls and no closing answer (e.g. a lone streaming/thinking reply or standalone context).
    if (toolCount === 0 && !hasClosingAnswer) continue
    const running = info.tail === null
    const errored = info.hasError
    const tailStart = info.tail?.turnInfo?.start?.time
    const tailEnd = info.tail?.turnInfo?.end?.time
    const durationMs = Number.isFinite(tailStart) && Number.isFinite(tailEnd)
      ? Math.max(0, tailEnd - tailStart)
      : (Number.isFinite(info.minTime) && Number.isFinite(info.maxTime) && info.maxTime >= info.minTime
        ? info.maxTime - info.minTime
        : undefined)
    for (const idx of indices) groupedIndices.add(idx)
    const group = {
      kind: 'turn-process',
      key: `turn-process:${turn}`,
      turn,
      rows: groupRows,
      running,
      errored,
      failed: info.failed,
      stopped: info.stopped,
      toolCount,
      stepCount: nonContextCount,
      contextCount,
      durationMs,
    }
    // Always keep opening user/trigger inputs above the Turn process control (official DSH order).
    if (info.openingInputIdx !== -1 && indices[0] < info.openingInputIdx) {
      groupAfterIndex.set(info.openingInputIdx, group)
    } else {
      groupAtFirstIndex.set(indices[0], group)
    }
  }

  const out = []
  for (let i = 0; i < rows.length; i += 1) {
    const group = groupAtFirstIndex.get(i)
    if (group && !emittedTurnGroups.has(group.turn)) {
      emittedTurnGroups.add(group.turn)
      out.push(group)
      continue
    }
    if (groupedIndices.has(i)) continue
    out.push({ kind: 'row', row: rows[i] })
    const trailingGroup = groupAfterIndex.get(i)
    if (trailingGroup && !emittedTurnGroups.has(trailingGroup.turn)) {
      emittedTurnGroups.add(trailingGroup.turn)
      out.push(trailingGroup)
    }
  }
  return out
}
