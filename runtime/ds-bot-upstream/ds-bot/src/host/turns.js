// Turns: live Session activity & mascot views, group round waiters/inboxes, failure
// diagnostics, and normalized turn lifecycle forwarding to `dsh-adapter.js` (`coordDb`).
import { createHash, randomUUID } from 'node:crypto'
import { symbols as cordisSymbols } from '@deepseek-ai/cordis'
import { createUserMessage, LlmError } from '@deepseek-ai/dsh-llm'
import { carrierKeyOf } from '@deepseek-ai/dsh-scope'
import { CONSECUTIVE_TOOL_ERROR_PAUSE, HANDOFF_ACK, isSilentTurnText, isWorkTool, LATE_ANSWER, MESSAGE_INLINE_MAX, REFERENCE_KIND, REPEAT_TOOL_CALL_PAUSE, REPEAT_TOOL_CYCLE_PAUSE, REPLY_KIND, SOURCE_KIND, STEER_CUT, USER_UI_TOOLS, VAULT_SHELL_TOOL } from './constants.js'
import { cleanText } from './diagnostics.js'
import { absoluteLinks } from './links.js'
import { splitRef, stripReasoning, textOf } from './text.js'
import { threadCurrentOfPart } from './threads.js'
import { viaOf } from '../shared/im-platforms.js'
import { presentedFiles } from '../shared/group-replies.js'
import { localTeamCall } from './local-agents/engines.js'
import { reminderText } from './schedules.js'
import { usageChunk } from './usage.js'
import { httpStatusOfError, INPUT_CONTENT_BLOCKED, isOverloadFailure, normalizeFailureCode, providerRetryAfterMsOf, REQUEST_TOO_LARGE, TOOL_HISTORY_INVALID } from './overload.js'
import { ensureSessionInboxFlushed, markSessionInboxDirty, serviceOf } from './services.js'

// Failures only the user can fix: a key, a sign-in, a balance. They block the Bot
// until it is fixed (`bot.blocked`, for the repair card). Temporary overload codes
// (`LOCAL_AGENT_BUSY`, `SERVER`, `RATE_LIMIT`) stay out of this set (#2555).
export const BLOCKING_CODES = new Set(['MISSING_CREDENTIAL', 'INVALID_CREDENTIAL', 'AUTH', 'QUOTA', 'ACCOUNT_QUOTA', 'ACCOUNT_SIGN_IN_REQUIRED', 'ACCOUNT_SIGNED_OUT', 'ACCOUNT_TOKEN_INVALID', 'LOCAL_AGENT_MISSING', 'LOCAL_AGENT_SIGNIN', 'LOCAL_AGENT_QUOTA', 'LOCAL_AGENT_EXIT', 'LOCAL_AGENT_ERROR'])
// Automatic loop/runaway pauses: stop visibly so the user can steer or click Continue,
// without auto-waking queued inbox messages behind them.
export const PAUSED_CODES = new Set(['TURN_PAUSED_LOOP', 'TURN_PAUSED_SWITCH_LIMIT'])
// Host-originated structural recovery failures that require user intervention or retry
// once bounded automatic retries are exhausted (e.g. a stalled part rollover).
export const HOST_BLOCKING_CODES = new Set(['PART_SWITCH_FAILED'])
// Failures where the session itself cannot safely run a deferred coordination handback
// without user repair/unpause or fresh part recovery (which already ran via `switched`).
const UNRECOVERABLE_SESSION_FAILURE_CODES = new Set([
  ...BLOCKING_CODES,
  ...PAUSED_CODES,
  ...HOST_BLOCKING_CODES,
  'CONTEXT_WINDOW_EXCEEDED',
  'IMAGE_REQUEST_TOO_LARGE',
  REQUEST_TOO_LARGE,
  TOOL_HISTORY_INVALID,
  INPUT_CONTENT_BLOCKED,
  'LOCAL_AGENT_SESSION_LOST',
])
// The ones a key set outside a turn can fix, and the ones a sign-in can (unblockBots).
// A balance only a turn that completes shows fixed, as Retry runs one.
const KEY_CODES = new Set(['MISSING_CREDENTIAL', 'INVALID_CREDENTIAL', 'AUTH'])
const SIGN_IN_CODES = new Set(['ACCOUNT_SIGN_IN_REQUIRED', 'ACCOUNT_SIGNED_OUT', 'ACCOUNT_TOKEN_INVALID'])

// A failed turn's `LlmFailure`, kept to what can be shown and logged. Like DSH's own
// error row, an AUTH failure loses its message: providers may echo part of the key.
const REQUEST_ID = /(?:request[-_ ]?id|x-request-id)["'\s:=]+([A-Za-z0-9._:-]{6,})/i

const requestIdOf = (message) => {
  const found = REQUEST_ID.exec(message)
  return found === null ? undefined : found[1].replace(/[.,;:)+]+$/, '')
}

// Re-exported for the turn pipeline's existing importers (models.js, tests); the
// implementations live in `overload.js`, which the local-agent adapter uses too.
export { isOverloadFailure, normalizeFailureCode }

export function turnFailure(error) {
  const raw = typeof error?.message === 'string' ? error.message.trim() : ''
  const code = normalizeFailureCode(error)
  const status = httpStatusOfError(error, raw)
  const authLike = code === 'AUTH' || (code !== 'CONTENT_POLICY' && code !== 'CONTENT_REFUSED' && (status === 401 || status === 403))
  const message = authLike || raw === '' ? '' : cleanText(raw).slice(0, 500)
  const requestId = typeof error?.requestId === 'string' && error.requestId !== '' ? error.requestId : requestIdOf(raw)
  const providerRetryAfterMs = providerRetryAfterMsOf(error)
  return {
    code,
    message,
    ...(status === undefined ? {} : { status }),
    ...(requestId === undefined ? {} : { requestId }),
    ...(providerRetryAfterMs === undefined ? {} : { providerRetryAfterMs }),
  }
}

export const failureLine = failure => `${failure.code}${failure.status ? ` ${failure.status}` : ''}${failure.message ? `: ${failure.message.slice(0, 200)}` : ''}`

// Compatibility helper for direct/legacy non-coordDb request replies. Coordination-managed
// works settle atomically through `rt.coordDb.settleWork()` + `rt.kickScheduler()`.
export function answerSender(rt, id, source, text, long, options = {}) {
  const back = rt.roomOf(source.senderRoomId)?.sessions?.[source.senderSessionId]
  const asker = source.senderPart === undefined ? undefined : rt.botOf(source.senderSessionId)
  const part = back === undefined && asker !== undefined ? threadCurrentOfPart(asker, source.senderPart) : undefined
  const target = back ?? part
  const fromId = rt.selfOf(id)
  const toId = source.senderSessionId
  const name = rt.botOf(fromId)?.name ?? 'The other Bot'
  const deliveredReply = rt.deliveredReplyOf?.(fromId, toId, source.exchangeId)
  const alreadySent = deliveredReply !== undefined
    || (rt.deliveredReplyOf === undefined && rt.wasReplyDelivered?.(fromId, toId, source.exchangeId) === true)
  if (alreadySent) {
    if (typeof source.exchangeId === 'string' && source.exchangeId !== '') {
      rt.closeWork?.(source.exchangeId, name, deliveredReply?.text || text)
    }
    return false
  }
  if (typeof source.exchangeId === 'string' && source.exchangeId !== '' && rt.closedWorkOf?.(source.exchangeId)?.status === 'cancelled') {
    return false
  }
  const workBeforeClose = typeof source.exchangeId === 'string' && Object.hasOwn(rt.state?.works ?? {}, source.exchangeId) ? rt.state.works[source.exchangeId] : undefined
  const workRef = source.workRef ?? workBeforeClose?.ref ?? rt.workRefOf?.(source.exchangeId)
  const workWorked = workBeforeClose?.worked === true || options.worked === true
  const replyImOrigin = rt.workImOrigin?.(source.exchangeId)
  if (replyImOrigin !== undefined) rt.rememberImReplyOrigin?.(source.exchangeId, replyImOrigin)
  const work = rt.closeWork?.(source.exchangeId, name, text, {
    ...(workWorked ? { worked: true } : {}),
    ...(options.aborted === true ? { abandoned: true } : {}),
    ...(options.failure !== undefined ? { failed: true, error: options.failure } : {}),
    deliverDirect: true,
  })
  if (workBeforeClose !== undefined && options.failure === undefined && options.aborted !== true) {
    rt.noteWorkCompleted?.(workBeforeClose.from, workBeforeClose.to, { worked: workWorked, id: source.exchangeId, text })
  }
  const late = work === undefined ? rt.abandonedWork?.(source.exchangeId) : undefined
  const marker = late === undefined ? '' : LATE_ANSWER
  const body = marker === '' ? (long?.text ?? text) : `${marker}${long?.text ?? text}`
  const length = long === undefined ? undefined : late === undefined ? long.length : (long.length ?? text.length) + marker.length
  const displayLength = long === undefined || !Number.isFinite(long.displayLength)
    ? undefined
    : late === undefined
      ? long.displayLength
      : long.displayLength + marker.length
  const failureRequestId = typeof options?.failure?.requestId === 'string' && options.failure.requestId !== ''
    ? options.failure.requestId
    : undefined
  const exchangeId = randomUUID()
  void rt.deliver({
    fromId,
    toId,
    ...(target ? { sessionId: target } : {}),
    text: body,
    ...(length === undefined ? {} : { files: long.files, length, ...(displayLength !== undefined ? { displayLength } : {}) }),
    role: 'reply',
    replyTo: source.exchangeId,
    exchangeId,
    ...(work ? { work } : {}),
    ...(workRef ? { workRef } : {}),
    ...(failureRequestId === undefined ? {} : { failureRequestId }),
  }).catch((error) => {
    rt.warn('ds-bot: reply delivery failed: %s', error)
    if (error?.delivered === true) return
    rt.forgetDelivery?.(exchangeId)
    rt.answerMissed?.(source.exchangeId)
    const said = `${name} could not send its reply to you (${failureLine(turnFailure(error))}); what it had answered:\n`
    void rt.deliver({
      fromId,
      toId,
      ...(target ? { sessionId: target } : {}),
      text: `${said}${long?.text ?? text}`,
      ...(long?.length === undefined ? {} : { files: long.files, length: said.length + long.length, ...(Number.isFinite(long.displayLength) ? { displayLength: said.length + long.displayLength } : {}) }),
      role: 'reply',
      replyTo: source.exchangeId,
      ...(work ? { work } : {}),
      ...(failureRequestId === undefined ? {} : { failureRequestId }),
    }).catch((again) => {
      rt.warn('ds-bot: reply failure notice not delivered: %s', again)
    })
  })
  return true
}

// A group's own Session never reaches a model, so the snapshot DSH prepared there
// rides with the user's queued message to the members who answer it.
export function attachReference(queued, source, text) {
  const post = queued?.findLast(item => item.botId === undefined && item.kickoff !== true)
  if (post === undefined || text === '') return
  const labels = (Array.isArray(source?.references) ? source.references : [])
    .map(reference => reference?.label).filter(label => typeof label === 'string' && label !== '')
  post.references = [...(post.references ?? []), { labels, text }]
}

// A tool call some models write into their text instead of making it (the XML-like
// form of their own chat template). A reply cut off in the middle of such a call can
// keep only its closing tags, so those count as one too, or only the first tags of a
// parameter. Some models write the CJK brackets, so both forms match.
const TAG_OPEN = '[<＜]'
const TAG_CLOSE = '[>＞]'
const TOOL_CALL_TAG = `${TAG_OPEN}tool_call${TAG_CLOSE}`
const FUNCTION_TAG = `${TAG_OPEN}function=[\\w.-]+${TAG_CLOSE}`
const PARAMETER_TAG = `${TAG_OPEN}parameter=[\\w.-]+${TAG_CLOSE}`
const CLOSING_TAG = `${TAG_OPEN}/(?:parameter|function|tool_call)${TAG_CLOSE}`
const WRITTEN_CALL = new RegExp(`${TOOL_CALL_TAG}\\s*${TAG_OPEN}function=|${FUNCTION_TAG}\\s*${TAG_OPEN}parameter=|${CLOSING_TAG}`)
export const writesToolCall = text => typeof text === 'string' && WRITTEN_CALL.test(text)
export const stripWrittenCalls = text => text
  .replace(new RegExp(`${TOOL_CALL_TAG}[\\s\\S]*?(?:${TAG_OPEN}/tool_call${TAG_CLOSE}|$)`, 'g'), '')
  .replace(new RegExp(`${FUNCTION_TAG}[\\s\\S]*?(?:${TAG_OPEN}/function${TAG_CLOSE}|$)`, 'g'), '')
  .replace(new RegExp(`(?:${CLOSING_TAG}|${PARAMETER_TAG})\\s*`, 'g'), '')
  .trim()

// Under DSH's PTC presentation the model calls only this tool; the program's sub-calls
// are the tools it really runs.
const PROGRAM_TOOLS = new Set(['run_code', 'cua_run_code'])
// DSH's delegation tools, named by the tool instance: a spawn child and a fork.
const SUBAGENT_TOOLS = new Set(['subagent', 'subagent_fork'])
// A settled child's closing text, or why it ended without one. A child that did
// not finish says so: output it left behind can be partial, so the reason it
// ended is part of its result.
const subEndText = (data) => {
  const text = textOf(data?.lastAssistantMessage)
  const reason = typeof data?.stopReason === 'string' ? data.stopReason : ''
  if (text === '') return `subagent ended${reason === '' ? '' : ` (${reason})`} without a closing message.`
  return reason === '' || reason === 'completed' ? text : `subagent ended (${reason}) before it finished. What it had written:\n${text}`
}

// A settlement notice is all a plugin loaded again has of an ending (#973): its
// runtime-owned summary names how the child stopped without carrying raw output into
// the group ledger.
const noticeStopReason = (source, content) => {
  const said = typeof source?.summary === 'string' && source.summary !== ''
    ? source.summary
    : (textOf(content).split('\n')[0] ?? '')
  const rest = said.replace(/^Background subagent \S+\s+/, '')
  if (rest === '' || rest.startsWith('finished')) return undefined
  if (rest.startsWith('was stopped')) return 'aborted'
  if (rest.startsWith('ran out of room')) return 'max-tokens'
  if (rest.startsWith('declined')) return 'refusal'
  if (rest.startsWith('failed')) return 'error'
  return /^ended abnormally \(([^)]*)\)/.exec(rest)?.[1] ?? 'error'
}

const RETRY_TEXT = 'Your last reply wrote a tool call as plain text (<tool_call>…), so it did not run and nothing happened. Call the tool through the tool interface now, then reply as you meant to.'
const RETRY_PROMISE_TEXT = 'Your last reply said you would start working, but you ended the turn without calling any tool, so nothing ran. Call the tools you need and do the work now. If your last reply already was your whole answer, reply [PASS]; it stays posted.'
// The turn number a running turn gets when it started before this plugin was loaded and
// dsh does not say which number it has. dsh numbers turns from 1, so this one is unused.
const RECOVERED_TURN = -1
// A turn cut off at the model's output limit is not a finish. Whoever reads its answer
// is told, so half an answer is not taken as the whole one and silence is not taken as
// a deliberate one.
const CUT_OFF_NOTE = '[cut off at the model\'s output limit; the answer is not complete]'
const CUT_OFF_EMPTY_NOTE = '[cut off at the model\'s output limit before it wrote anything]'
// The answer a cut-off turn leaves: what it said, marked as unfinished, or the line
// that stands in for a turn that wrote nothing at all.
export const cutOffText = said => (said === '' ? CUT_OFF_EMPTY_NOTE : `${said}\n\n${CUT_OFF_NOTE}`)
// A finish far below the prepared request's own output budget can be a route's
// smaller context window. Unknown budgets provide no evidence for that inference.
export function prematureCutOff(usage, route) {
  const limit = Number(route?.maxTokens)
  const output = Number(usage?.outputTokens)
  const input = Number(usage?.inputTokens ?? 0) + Number(usage?.cacheReadTokens ?? 0) + Number(usage?.cacheWriteTokens ?? 0)
  return Number.isFinite(limit) && limit > 0 && Number.isFinite(output) && output >= 0
    && output < limit / 8 && input >= limit
}

// A reply that only promises to start investigating/checking/running tools now without
// actually calling a tool or handing off with @Name (#469).
const PROMISED_WORK = /(?:^(?:收到|好的|明白|好|行|没问题|了解)[，,、。.!！：\s]*(?:我(?:现在|这就|先|马上|立刻|去|来)?(?:开始|着手|去|来|准备)?(?:排查|检查|调查|查看|看看|搜索|搜一下|分析|处理|执行|运行|跑一下|修改|修复|实现|编写|整理|验证|测试|读一下|翻一下)(?!过了|过(?:[，,。.!！、；;\s]|$)|完了|完毕|好了)|(?:现在|马上|立刻)?(?:开始|着手)(?:执行|处理|排查|检查|调查|干活|开工)(?!过了|过(?:[，,。.!！、；;\s]|$)|完了|完毕|好了)|开工(?:[。！!，,\s]|$))|^(?:开工(?:[。！!，,\s]|$)|我(?:现在|这就|先|马上|立刻)(?:开始|着手|去)(?:排查|检查|调查|查看|搜索|分析|处理|执行|运行|修改|修复|实现|编写|整理|验证|测试)(?!过了|过(?:[，,。.!！、；;\s]|$)|完了|完毕|好了))|\b(?:(?:i\s+will|i'll|let\s+me|going\s+to)\s+(?:start|begin|check|look\s+into|investigate|search|run|inspect|read|fix|implement|work\s+on)\b|(?:starting|beginning)\s+(?:the\s+)?(?:investigation|check|search|work|execution|analysis)\b|^on\s+it[,.\s!]+(?:i'll|i\s+will|let\s+me|starting|checking)\b))/i
export const promisesWork = text => typeof text === 'string' && text.trim().length <= 240 && PROMISED_WORK.test(text.trim())

export function install(rt) {
  const { ctx, state } = rt

  const hasCoordClaimOnInfo = (info) => (
    typeof info?.coordWorkId === 'string' && info.coordWorkId !== ''
    && typeof info?.coordClaimToken === 'string' && info.coordClaimToken !== ''
    && typeof info?.coordDeliveryKey === 'string' && info.coordDeliveryKey !== ''
  )

  const coordDeliveryFields = (source) => {
    if (typeof source?.coordWorkId !== 'string' || source.coordWorkId === '') return {}
    const coordClaimToken = typeof source?.coordClaimToken === 'string' && source.coordClaimToken !== ''
      ? source.coordClaimToken
      : undefined
    const coordDeliveryKey = typeof source?.coordDeliveryKey === 'string' && source.coordDeliveryKey !== ''
      ? source.coordDeliveryKey
      : undefined
    const idempotencyKey = coordDeliveryKey
      ?? (typeof source?.idempotencyKey === 'string' && source.idempotencyKey !== '' ? source.idempotencyKey : undefined)
    return {
      coordWorkId: source.coordWorkId,
      ...(Number.isInteger(source?.coordThroughSeq) ? { coordThroughSeq: source.coordThroughSeq } : {}),
      ...(Number.isInteger(source?.coordExactSeq) ? { coordExactSeq: source.coordExactSeq } : {}),
      ...(coordClaimToken !== undefined ? { coordClaimToken } : {}),
      ...(coordDeliveryKey !== undefined ? { coordDeliveryKey } : {}),
      ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
    }
  }

  // The retry goes where the turn's trigger came from: a group round's waiter or a
  // Bot's request keeps its exchange; anything else is a nudge in the Bot's own chat.
  const retryTurn = (id, info, note, text, { retryDeliveryKey } = {}) => {
    const keeps = info !== undefined && (info.role === 'room' || info.role === 'reply' || info.role === 'ask_back' || expectsReply(info))
    const hasCoordWork = typeof info?.coordWorkId === 'string' && info.coordWorkId !== ''
    const hasCoordClaim = hasCoordClaimOnInfo(info)
    const nextCoordKey = hasCoordClaim && typeof retryDeliveryKey === 'string' && retryDeliveryKey !== ''
      ? retryDeliveryKey
      : undefined
    return rt.deliver({
      ...(keeps && info.senderSessionId ? { fromId: info.senderSessionId } : {}),
      toId: rt.selfOf(id),
      sessionId: id,
      role: keeps ? info.role : 'retry',
      ...(keeps && info.roomId ? { roomId: info.roomId } : {}),
      ...(keeps && info.exchangeId ? { exchangeId: info.exchangeId } : {}),
      ...(nextCoordKey !== undefined ? { idempotencyKey: nextCoordKey } : (info?.role === 'ask_back' ? { idempotencyKey: randomUUID() } : {})),
      ...(info?.work ? { work: info.work } : {}),
      ...(info?.askWork ? { askWork: info.askWork } : {}),
      ...(keeps && info.audience ? { audience: info.audience } : {}),
      ...(keeps && info.askedBy ? { askedBy: info.askedBy } : {}),
      ...(keeps && info.batchKey ? { batchKey: info.batchKey } : {}),
      ...(keeps && info.resumedUpstream ? { resumedUpstream: true } : {}),
      ...(info?.resultRef ? { resultRef: info.resultRef } : {}),
      ...(info?.replyTo ? { replyTo: info.replyTo } : {}),
      ...(info?.workRef ? { workRef: info.workRef } : {}),
      ...(hasCoordWork ? { coordWorkId: info.coordWorkId } : {}),
      ...(Number.isInteger(info?.coordThroughSeq) ? { coordThroughSeq: info.coordThroughSeq } : {}),
      ...(Number.isInteger(info?.coordExactSeq) ? { coordExactSeq: info.coordExactSeq } : {}),
      ...(typeof info?.coordClaimToken === 'string' && info.coordClaimToken !== '' ? { coordClaimToken: info.coordClaimToken } : {}),
      ...(nextCoordKey !== undefined
        ? { coordDeliveryKey: nextCoordKey }
        : (typeof info?.coordDeliveryKey === 'string' && info.coordDeliveryKey !== '' ? { coordDeliveryKey: info.coordDeliveryKey } : {})),
      ...(nextCoordKey !== undefined
        ? {
            shouldEnqueue: () => {
              if (typeof rt.rotateCoordRetryDelivery !== 'function') return true
              return rt.rotateCoordRetryDelivery({
                sessionId: id,
                workId: info.coordWorkId,
                claimToken: info.coordClaimToken,
                expectedDeliveryKey: info.coordDeliveryKey,
                nextDeliveryKey: nextCoordKey,
              }) === true
            },
          }
        : {}),
      ...(keeps && info.senderRoomId ? { fromRoomId: info.senderRoomId } : {}),
      ...(keeps && info.senderPart ? { fromPart: info.senderPart } : {}),
      note,
      retried: true,
      text,
    })
  }
  const retryWrittenCall = (id, info, opts) => retryTurn(id, info, 'your tool call did not run', RETRY_TEXT, opts)
  const retryPromisedWork = (id, info, opts) => retryTurn(id, info, 'you stopped before calling any tool', RETRY_PROMISE_TEXT, opts)

  /** @type {Map<string, {turn?:number, pending?:any, pendingText?:string, info?:any, texts:string[], opened?:boolean}>} */
  const live = new Map()
  // Highest numbered turn/start seen per Session in this process, so mobile clients
  // can tell a stopped retry superseded an earlier turn failure just like desktop's outline.
  /** @type {Map<string, number>} */
  const latestTurns = new Map()
  /** @type {Map<string, number>} */
  const sessionTurnGen = new Map()
  const bumpTurnGen = (id) => {
    if (typeof id !== 'string' || id === '') return 0
    const next = (sessionTurnGen.get(id) ?? 0) + 1
    sessionTurnGen.set(id, next)
    return next
  }
  const captureTurnIdentity = (id) => {
    const entry = live.get(id)
    if (entry?.turn === undefined) return undefined
    return { turn: entry.turn, since: entry.since, turnGen: sessionTurnGen.get(id) ?? 0 }
  }
  const isSameCapturedTurn = (id, captured) => {
    if (captured === undefined) return false
    const cur = live.get(id)
    if (cur?.turn === undefined) return false
    if (cur.turn !== captured.turn) return false
    if (captured.since !== undefined && cur.since !== undefined && cur.since !== captured.since) return false
    if ((sessionTurnGen.get(id) ?? 0) > captured.turnGen) return false
    return true
  }
  const recordTurn = (id, turn) => {
    if (typeof turn === 'number' && Number.isInteger(turn) && turn >= 1) {
      latestTurns.set(id, Math.max(latestTurns.get(id) ?? 0, turn))
    }
  }
  /** @type {Map<string, {sessionId:string, resolve:(text:string|null)=>void, fail:(failure:any)=>void, touch:()=>void, approval:()=>void}>} member turn waiters keyed by exchange id */
  const roomWaiters = new Map()
  /** @type {Map<string, {roomId:string, replies:any[], members:string[], speaking:string|null}>} */
  const roomProgress = new Map()
  /** @type {Map<string, {text:string, botId?:string, name?:string, reportBack?:boolean, kickoff?:boolean, references?:{labels:string[], text:string}[]}[]>} messages a room's next relay posts */
  const roomInbox = new Map()
  const queueRoomMessage = (roomId, item) => {
    const stamped = item && typeof item === 'object' && !Number.isInteger(item.stopGen)
      ? { ...item, stopGen: rt.roomStopGenOf?.(roomId) ?? 0 }
      : item
    roomInbox.set(roomId, [...(roomInbox.get(roomId) ?? []), stamped])
  }
  // Member turns of a group round the user stopped: what they end with stays out of the group.
  const stoppedRoomTurns = new Set()
  // Running DSH subagents spawned by each Bot Session: parentSessionId -> Map<childId, info>.
  /** @type {Map<string, Map<string, {childId:string, label?:string, since:number, parentTurn?:number, workId?:string}>>} */
  const subagentsByParent = new Map()
  const stoppedRoomBackgroundTurns = new Map()
  const roomJobTurns = new Map()
  /** @type {Map<string, string>} childId -> parentSessionId */
  const subagentParent = new Map()
  // Subagent child IDs and parent Sessions whose subagents were stopped by the user;
  // late settlement notices from these stopped children must not wake the parent (#701).
  const stoppedSubagents = new Set()
  const stoppedSubagentParents = new Set()
  // Sessions whose background tool jobs were stopped by the user; late `tool-jobs`
  // settlement notices for stopped job IDs are suppressed without affecting new work.
  const stoppedToolJobSessions = new Set()
  /** @type {Map<string, Set<string>>} sessionId -> Set of stopped job IDs */
  const stoppedJobIdsBySession = new Map()
  /** @type {Map<string, string>} ended subagent childId -> parentSessionId while child still owns running jobs */
  const subagentJobParents = new Map()
  // Exchanges whose promise-only opening the group already got before the retry: the
  // retried turn counts it as shown, so a [PASS] there still hands the result back.
  const promisedOpenings = new Set()

  const STOPPED_KEPT = 200
  const rememberStopped = (set, value) => {
    set.add(value)
    if (set.size > STOPPED_KEPT) set.delete(set.values().next().value)
  }

  const subagentLabelFromCall = (entry, redact) => {
    const call = [...(entry?.calls?.values() ?? [])].findLast(item => item.name === 'subagent')
    if (call === undefined) return undefined
    try {
      const args = JSON.parse(call.args || '{}')
      const raw = [args.description, args.label, args.prompt, args.task].find(value => typeof value === 'string' && value.trim() !== '')
      return redact(raw)?.replace(/\s+/g, ' ').trim().slice(0, 120)
    } catch {
      return undefined
    }
  }

  const noteSubagentStart = (parentId, childId, label, since = Date.now(), explicitWorkId) => {
    if (typeof parentId !== 'string' || parentId === '' || typeof childId !== 'string' || childId === '') return
    if (stoppedSubagents.has(childId) || (!rt.isBotSession(parentId) && !rt.roomOf(parentId))) return
    subagentParent.set(childId, parentId)
    let map = subagentsByParent.get(parentId)
    if (map === undefined) subagentsByParent.set(parentId, map = new Map())
    const existing = map.get(childId)
    const parentEntry = live.get(parentId)
    const redact = rt.groupVaultMask?.(parentId) ?? (value => value)
    const entryWorkId = parentEntry?.info !== undefined
      ? (parentEntry.info.coordWorkId ?? rt.workOf?.(parentEntry.info))
      : undefined
    const taskRecord = rt.taskBySession?.(parentId)?.task
    const taskWorkId = taskRecord?.workId ?? (taskRecord?.origin === 'bot-handoff' ? taskRecord.exchangeId : undefined)
    const workId = explicitWorkId
      ?? existing?.workId
      ?? entryWorkId
      ?? taskWorkId
      ?? rt.subWorkRun?.(childId, new Set())?.parent
    map.set(childId, {
      childId,
      label: redact(label) || existing?.label || subagentLabelFromCall(parentEntry, redact),
      since: existing?.since ?? since,
      parentTurn: existing?.parentTurn ?? parentEntry?.turn,
      ...(typeof workId === 'string' && workId !== '' ? { workId } : {}),
    })
    if (rt.groupOwners.has(parentId)) {
      rt.workRoomTurn?.(parentId, 'subagent')
      rt.markRoomReportsWorked?.(rt.groupOwners.get(parentId).roomId, rt.selfOf(parentId))
    }
    const taskOwner = rt.taskOwners?.get(parentId)
    if (taskOwner?.roomId !== undefined) rt.markRoomReportsWorked?.(taskOwner.roomId, taskOwner.botId)
    const taskWork = taskRecord?.workId
    if (taskWork !== undefined) rt.markWorkWorked?.(taskWork)
  }

  // The settlement notice can arrive before subagent/end, so the label must outlive the
  // active entry; it is spent when the ending is read (#973).
  const endedSubagentLabels = new Map()
  const noteSubagentEnd = (childId) => {
    if (typeof childId !== 'string' || childId === '') return
    const parentId = subagentParent.get(childId)
    subagentParent.delete(childId)
    if (parentId === undefined) return
    if ((rt.runningJobs?.(childId)?.length ?? 0) > 0) {
      subagentJobParents.set(childId, parentId)
    } else {
      subagentJobParents.delete(childId)
    }
    const map = subagentsByParent.get(parentId)
    const label = map?.get(childId)?.label
    if (typeof label === 'string' && label !== '') {
      endedSubagentLabels.set(childId, label)
      while (endedSubagentLabels.size > 100) endedSubagentLabels.delete(endedSubagentLabels.keys().next().value)
    }
    map?.delete(childId)
    if (map !== undefined && map.size === 0) subagentsByParent.delete(parentId)
  }

  // The group sees one row for a failed helper: whichever ending names it first posts
  // it, and the other one adds nothing (#973).
  const notedSubagentFailures = new Set()
  const noteSubagentFailure = (parentId, childId, { stopReason, helper, closing }) => {
    if (typeof childId !== 'string' || childId === '' || notedSubagentFailures.has(childId)) return
    rememberStopped(notedSubagentFailures, childId)
    const redact = rt.groupVaultMask?.(parentId) ?? (value => value)
    void rt.subagentFailureNotice(parentId, { stopReason, helper: redact(helper), closing: redact(closing) })
      .catch(error => rt.warn('ds-bot: background helper failure not posted: %s', error))
  }

  const hasSubagents = id => (subagentsByParent.get(id)?.size ?? 0) > 0
  rt.activeRoomSubagentTurn = (id, { since, turn, afterSince } = {}) => {
    for (const sub of subagentsByParent.get(id)?.values() ?? []) {
      if (sub.parentTurn === undefined) continue
      if (turn !== undefined) {
        if (sub.parentTurn === turn) return sub.parentTurn
        continue
      }
      if (sub.since === since) return sub.parentTurn
      if (afterSince === true && Number.isFinite(since) && sub.since >= since) return sub.parentTurn
    }
    return undefined
  }
  rt.liveRoomActivityJobTurn = (id, { except } = {}) => {
    const jobTurns = roomJobTurns.get(id)
    if (jobTurns === undefined) return undefined
    const running = new Set((rt.runningJobs?.(id) ?? []).map(job => job.id))
    let found
    for (const [jobId, jobTurn] of jobTurns) {
      if (!running.has(jobId) || jobTurn === except) continue
      found = jobTurn
    }
    return found
  }
  const noteStoppedRoomBackground = (id, turn) => {
    const key = `${id}:${turn}`
    stoppedRoomBackgroundTurns.delete(key)
    stoppedRoomBackgroundTurns.set(key, Date.now())
    if (stoppedRoomBackgroundTurns.size > STOPPED_KEPT) {
      stoppedRoomBackgroundTurns.delete(stoppedRoomBackgroundTurns.keys().next().value)
    }
  }
  rt.stoppedRoomBackgroundAt = (id, turn) => stoppedRoomBackgroundTurns.get(`${id}:${turn}`)
  const roomActivityJobIds = (id, turn) => {
    const jobTurns = roomJobTurns.get(id)
    return jobTurns === undefined ? [] : (rt.runningJobs?.(id) ?? [])
      .filter(job => jobTurns.get(job.id) === turn).map(job => job.id)
  }
  const pendingRoomActivityFlushes = new Map()
  const notePendingRoomActivityFlush = (key, patch) => {
    const prev = pendingRoomActivityFlushes.get(key) ?? {}
    const next = { ...prev, ...patch }
    if (patch.jobSession !== undefined || prev.jobSessions !== undefined) {
      const sessions = new Set(prev.jobSessions ?? [])
      if (patch.jobSession !== undefined) sessions.add(patch.jobSession)
      next.jobSessions = sessions
      delete next.jobSession
    }
    if (patch.jobIds !== undefined || prev.jobIds !== undefined) {
      const ids = new Set(prev.jobIds ?? [])
      for (const id of patch.jobIds ?? []) ids.add(id)
      next.jobIds = ids
    }
    pendingRoomActivityFlushes.delete(key)
    pendingRoomActivityFlushes.set(key, next)
    if (pendingRoomActivityFlushes.size > STOPPED_KEPT) {
      pendingRoomActivityFlushes.delete(pendingRoomActivityFlushes.keys().next().value)
    }
  }
  const clearPendingRoomActivityFlush = (key, field) => {
    const cur = pendingRoomActivityFlushes.get(key)
    if (!cur) return
    delete cur[field]
    if (!(cur.jobSessions?.size > 0) && !(cur.jobIds?.size > 0) && !cur.subagents && !cur.stateSave) {
      pendingRoomActivityFlushes.delete(key)
    }
  }
  rt.hasRoomActivityJobs = (id, turn) => roomActivityJobIds(id, turn).length > 0
  rt.canStopRoomActivity = (id, turn) => {
    const liveTurn = live.get(id)?.turn
    return liveTurn === turn
      || rt.canStopEffortReplay?.(id, turn) === true
      || pendingRoomActivityFlushes.has(`${id}:${turn}`)
      || (liveTurn === undefined && (rt.activeRoomSubagentTurn(id, { turn }) === turn || rt.hasRoomActivityJobs(id, turn)))
  }

  const subagentsForWork = (sessionId, workId) => {
    if (typeof sessionId !== 'string' || sessionId === '' || typeof workId !== 'string' || workId === '') return []
    const map = subagentsByParent.get(sessionId)
    if (map === undefined) return []
    const owned = []
    for (const [childId, info] of map) {
      if (info?.workId === workId) owned.push(childId)
    }
    return owned
  }

  const subagentDoingOf = (id) => {
    const active = [...(subagentsByParent.get(id)?.values() ?? [])].at(-1)
    if (active === undefined) return undefined
    return { since: active.since, tool: 'subagent', ...(active.label ? { note: active.label.slice(0, 120) } : {}) }
  }

  const isExpectedJobEndError = (error) => {
    const code = typeof error?.code === 'string' ? error.code : ''
    const msg = typeof error?.message === 'string' ? error.message : String(error ?? '')
    return code === 'ENOENT' || /unknown job|not found|already[- ]?(?:finished|ended|exited|stopped)|not running/i.test(msg)
  }

  const isWakingWorkSource = (source) => {
    if (!source || typeof source !== 'object') return false
    if (source.kind === 'user' || source.kind === REPLY_KIND || source.kind === 'schedule') return true
    if (source.kind === SOURCE_KIND) {
      return source.silent !== true
        && source.role !== 'task-handoff'
        && source.role !== 'note'
        && source.role !== 'cancelled'
        && source.role !== 'stopped'
    }
    return false
  }

  const extractToolJobId = (source, content) => {
    if (typeof source?.jobId === 'string' && source.jobId !== '') return source.jobId
    const raw = typeof content === 'string' ? content : textOf(content)
    if (typeof raw !== 'string' || raw === '') return undefined
    const match = /^(?:background\s+job|\[job)\s+([A-Za-z0-9._:-]+)/i.exec(raw.trimStart())
    return match?.[1]
  }

  const rememberStoppedJobId = (sessionId, jobId) => {
    if (typeof sessionId !== 'string' || sessionId === '' || typeof jobId !== 'string' || jobId === '') return
    let set = stoppedJobIdsBySession.get(sessionId)
    if (set === undefined) {
      stoppedJobIdsBySession.set(sessionId, set = new Set())
      while (stoppedJobIdsBySession.size > STOPPED_KEPT) {
        stoppedJobIdsBySession.delete(stoppedJobIdsBySession.keys().next().value)
      }
    }
    rememberStopped(set, jobId)
  }

  const clearToolJobSuppression = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return
    stoppedToolJobSessions.delete(sessionId)
  }

  const MAX_LOST_USER_PROMPTS = 64
  const lostUserPrompts = new Map()
  // Serializes a burned-prompt reissue in sendUser with resumeBot's replay of the
  // same session, so the two entries cannot each mint a delivery.
  const lostPromptRecovery = new Map()
  // Bumped whenever a lost prompt is cleared, dismissed, or persisted by another
  // entry while a recovery is active. resumeBot captures the number before it waits,
  // and will not send if it moved.
  const lostPromptEpoch = new Map()
  const bumpLostPromptEpoch = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return
    if (lostPromptRecovery.has(sessionId)) {
      lostPromptEpoch.set(sessionId, (lostPromptEpoch.get(sessionId) ?? 0) + 1)
    } else {
      lostPromptEpoch.delete(sessionId)
    }
  }
  // rpcIds minted by the in-flight lost-prompt replay (rpcId -> sessionId). Their
  // user/message must not bump lostPromptEpoch or clear a partial-replay tail saved
  // back to lostUserPrompts when a later item in the same batch throws.
  const replayingLostRpcIds = new Map()
  const clearReplayingLostRpcIds = (sessionId) => {
    for (const [rpcId, sid] of replayingLostRpcIds) {
      if (sid === sessionId) replayingLostRpcIds.delete(rpcId)
    }
  }
  const dropLostUserPrompt = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return
    lostUserPrompts.delete(sessionId)
    clearReplayingLostRpcIds(sessionId)
    bumpLostPromptEpoch(sessionId)
  }
  const withLostPromptRecovery = async (sessionId, fn) => {
    const key = typeof sessionId === 'string' && sessionId !== '' ? sessionId : ''
    const previous = lostPromptRecovery.get(key) ?? Promise.resolve()
    const run = previous.catch(() => {}).then(() => fn())
    lostPromptRecovery.set(key, run)
    try {
      return await run
    } finally {
      if (lostPromptRecovery.get(key) === run) {
        lostPromptRecovery.delete(key)
        lostPromptEpoch.delete(key)
      }
    }
  }
  const rememberLostUserPrompt = (sessionId, items) => {
    if (typeof sessionId !== 'string' || sessionId === '' || !Array.isArray(items) || items.length === 0) return
    lostUserPrompts.delete(sessionId)
    lostUserPrompts.set(sessionId, items)
    while (lostUserPrompts.size > MAX_LOST_USER_PROMPTS) {
      lostUserPrompts.delete(lostUserPrompts.keys().next().value)
    }
  }
  const clearLostUserPrompt = (sessionId, { unlessRpcId } = {}) => {
    if (typeof sessionId !== 'string' || sessionId === '') return
    if (unlessRpcId !== undefined) {
      const existing = lostUserPrompts.get(sessionId)
      if (existing?.some(item => item.rpcId === unlessRpcId)) return
    }
    dropLostUserPrompt(sessionId)
  }

  const isToolJobSuppressed = (sessionId, source, content, { consume = false } = {}) => {
    const jobId = extractToolJobId(source, content)
    const ids = stoppedJobIdsBySession.get(sessionId)
    if (jobId !== undefined) {
      if (ids?.has(jobId)) {
        if (consume) {
          ids.delete(jobId)
          if (ids.size === 0) stoppedJobIdsBySession.delete(sessionId)
        }
        return true
      }
      if (ids !== undefined && ids.size > 0) return false
      return stoppedToolJobSessions.has(sessionId)
    }
    return stoppedToolJobSessions.has(sessionId)
  }

  const suppressToolJobs = (sessionId) => {
    if (typeof sessionId === 'string' && sessionId !== '') stoppedToolJobSessions.add(sessionId)
  }

  const liveAgentInMemory = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return undefined
    return rt.liveAgent?.(sessionId) ?? serviceOf(ctx, 'agents')?.get?.(sessionId)
  }

  const cancelAgentKeepingInbox = (sessionId, reason) => {
    const liveAgent = liveAgentInMemory(sessionId)
    if (liveAgent !== undefined) {
      try { liveAgent.cancel?.(reason, { keepInbox: true }) } catch {}
      return
    }
    void (rt.resolveLiveAgent ?? rt.resolveAgent)(sessionId).then(agent => agent?.cancel?.(reason, { keepInbox: true })).catch(() => {})
  }

  function clearQueuedToolJobNotices(sessionId, jobIds, agent = liveAgentInMemory(sessionId)) {
    if (typeof sessionId !== 'string' || sessionId === '') return 0
    if (agent === undefined) return 0
    let removed = 0
    for (const message of [...(agent.inbox?.nextStep ?? []), ...(agent.inbox?.nextTurn ?? [])]) {
      if (message?.source?.kind !== 'tool-jobs') continue
      if (jobIds !== undefined) {
        const msgJobId = extractToolJobId(message.source, message.content)
        if (msgJobId === undefined || !jobIds.has(msgJobId)) continue
      }
      if (agent.inbox.remove(message.id)) removed += 1
    }
    return removed
  }

  async function stopSessionJobs(sessionId, reason = 'stopped', options = {}) {
    if (typeof sessionId !== 'string' || sessionId === '') return false
    const scopedJobIds = options?.jobIds instanceof Set ? options.jobIds : undefined
    const agent = options?.agent
    if (scopedJobIds !== undefined && scopedJobIds.size === 0) return false
    if (scopedJobIds !== undefined) {
      for (const id of scopedJobIds) rememberStoppedJobId(sessionId, id)
    }
    const jobs = serviceOf(ctx, 'jobs')
    const active = (rt.runningJobs?.(sessionId) ?? [])
      .filter(job => scopedJobIds === undefined || scopedJobIds.has(job.id))
    let killedAny = false
    for (const job of active) {
      if (scopedJobIds === undefined) rememberStoppedJobId(sessionId, job.id)
      try {
        const res = await jobs?.kill?.(job.id, sessionId, reason)
        if (res !== 'already-finished') killedAny = true
      } catch (error) {
        if (!isExpectedJobEndError(error)) {
          rt.warn('ds-bot: stopping background job %s for %s failed: %s', job.id, sessionId, error)
        }
      }
    }
    const targetAgent = agent ?? liveAgentInMemory(sessionId)
    const cleared = clearQueuedToolJobNotices(sessionId, scopedJobIds, targetAgent)
    if (targetAgent?.session !== undefined) {
      options?.onTargetSession?.(targetAgent.session)
      await ensureSessionInboxFlushed(ctx, targetAgent.session, {
        markDirty: cleared > 0,
        label: `cleared tool-jobs notices for ${sessionId}`,
      })
      const sessionsSvc = serviceOf(ctx, 'sessions')
      if (typeof sessionsSvc?.get === 'function') {
        const storeAfter = sessionsSvc.get(sessionId)
        const agentAfter = liveAgentInMemory(sessionId)
        if (storeAfter !== targetAgent.session || (agentAfter !== undefined && agentAfter.session !== targetAgent.session)) {
          throw new Error(`flushing cleared tool-jobs notices for ${sessionId} superseded by session replacement`)
        }
      }
    }
    if (scopedJobIds === undefined && (active.length > 0 || cleared > 0)) suppressToolJobs(sessionId)
    return killedAny || active.length > 0 || cleared > 0
  }

  const descendantSubagentIds = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return []
    const found = []
    const seen = new Set([sessionId])
    const queue = [sessionId]
    const listedAgents = serviceOf(ctx, 'agents')?.list?.() ?? []
    while (queue.length > 0) {
      const parentId = queue.shift()
      for (const childId of subagentsByParent.get(parentId)?.keys() ?? []) {
        if (typeof childId === 'string' && childId !== '' && !seen.has(childId)) {
          seen.add(childId)
          found.push(childId)
          queue.push(childId)
        }
      }
      for (const [childId, recordedParent] of [...subagentJobParents.entries()]) {
        if ((rt.runningJobs?.(childId)?.length ?? 0) === 0) {
          subagentJobParents.delete(childId)
          continue
        }
        if (recordedParent === parentId && !seen.has(childId)) {
          seen.add(childId)
          found.push(childId)
          queue.push(childId)
        }
      }
      for (const agent of listedAgents) {
        const header = agent?.session?.header
        // A fork names its parent too, but it is the user's own Session, not work to stop.
        if (header?.parentSession === parentId && header.origin === 'subagent' && typeof agent.id === 'string' && !seen.has(agent.id)) {
          seen.add(agent.id)
          found.push(agent.id)
          queue.push(agent.id)
        }
      }
    }
    return found
  }

  /** @type {Map<string, Set<object>>} */
  const pendingSubagentFlushSessions = new Map()
  /** @type {Map<string, Set<Promise<void>>>} */
  const inFlightSubagentStops = new Map()

  const notePendingSubagentFlush = (parentSessionId, childSession) => {
    if (typeof parentSessionId !== 'string' || parentSessionId === '' || childSession === null || typeof childSession !== 'object') return
    let set = pendingSubagentFlushSessions.get(parentSessionId)
    if (set === undefined) {
      set = new Set()
      pendingSubagentFlushSessions.set(parentSessionId, set)
    }
    set.add(childSession)
  }

  const clearPendingSubagentFlush = (parentSessionId, childSession) => {
    const set = pendingSubagentFlushSessions.get(parentSessionId)
    if (set === undefined) return
    set.delete(childSession)
    if (set.size === 0) pendingSubagentFlushSessions.delete(parentSessionId)
  }

  async function flushPendingSubagentInboxes(parentSessionId) {
    if (typeof parentSessionId !== 'string' || parentSessionId === '') return false
    const inFlight = inFlightSubagentStops.get(parentSessionId)
    if (inFlight !== undefined && inFlight.size > 0) {
      const settled = await Promise.allSettled(inFlight)
      const firstInFlightError = settled.find(r => r.status === 'rejected')?.reason
      if (firstInFlightError !== undefined) throw firstInFlightError
    }
    const pending = pendingSubagentFlushSessions.get(parentSessionId)
    if (pending === undefined || pending.size === 0) return false
    const sessionsToFlush = [...pending]
    const results = await Promise.allSettled(sessionsToFlush.map(async (childSession) => {
      await ensureSessionInboxFlushed(ctx, childSession, {
        markDirty: false,
        label: `cancelled subagent inbox for ${childSession?.id ?? parentSessionId}`,
      })
      clearPendingSubagentFlush(parentSessionId, childSession)
    }))
    const firstError = results.find(r => r.status === 'rejected')?.reason
    if (firstError !== undefined) throw firstError
    return true
  }

  async function stopSubagents(sessionId, options = {}) {
    if (options?.flushOnly === true) {
      await flushPendingSubagentInboxes(sessionId)
      const parent = liveAgentInMemory(sessionId)
      if (parent?.session !== undefined) {
        await ensureSessionInboxFlushed(ctx, parent.session, {
          markDirty: false,
          label: `cleared subagent notices for ${sessionId}`,
        })
      }
      return false
    }
    const scoped = options?.workId !== undefined || options?.childIds !== undefined
    const map = subagentsByParent.get(sessionId)
    let childIds
    if (scoped) {
      const found = []
      const seen = new Set()
      const addWithDescendants = (childId) => {
        if (typeof childId === 'string' && childId !== '' && !seen.has(childId)) {
          seen.add(childId)
          found.push(childId)
          for (const desc of descendantSubagentIds(childId)) {
            if (!seen.has(desc)) {
              seen.add(desc)
              found.push(desc)
            }
          }
        }
      }
      if (typeof options.workId === 'string' && options.workId !== '' && map !== undefined) {
        for (const [childId, info] of map) {
          if (info?.workId === options.workId) addWithDescendants(childId)
        }
      }
      if (options.childIds !== undefined) {
        for (const childId of options.childIds) addWithDescendants(childId)
      }
      childIds = found
    } else {
      childIds = descendantSubagentIds(sessionId)
    }
    if (childIds.length === 0) {
      const errors = []
      if (!scoped) {
        try { await flushPendingSubagentInboxes(sessionId) } catch (error) { errors.push(error) }
        const parent = liveAgentInMemory(sessionId)
        if (parent?.session !== undefined) {
          try {
            await ensureSessionInboxFlushed(ctx, parent.session, {
              markDirty: false,
              label: `cleared subagent notices for ${sessionId}`,
            })
          } catch (error) {
            errors.push(error)
          }
        }
      }
      if (errors.length > 0) throw errors[0]
      return false
    }
    if (rt.groupOwners.has(sessionId) && map !== undefined) {
      for (const childId of childIds) {
        const turn = map.get(childId)?.parentTurn
        if (turn !== undefined) noteStoppedRoomBackground(sessionId, turn)
      }
    }
    if (scoped) {
      if (map !== undefined) {
        for (const childId of childIds) map.delete(childId)
        if (map.size === 0) subagentsByParent.delete(sessionId)
      }
    } else {
      subagentsByParent.delete(sessionId)
      stoppedSubagentParents.add(sessionId)
    }
    const stoppedSet = new Set(childIds)
    // Remove and freeze parent's already-queued pre-stop `subagent-settled` / stopped-child
    // notices synchronously BEFORE any await so:
    // 1. A post-stop DM turn started while child I/O is blocked can never claim pre-stop
    //    notices out of `parent.inbox` into the new parent turn.
    // 2. Step 3 never deletes a brand-new post-stop subagent's settlement notice that lands
    //    in `parent.inbox` afterwards.
    const preStopParentNoticeIds = new Set()
    const parentBefore = liveAgentInMemory(sessionId)
    let parentRemovedBefore = 0
    if (parentBefore !== undefined) {
      for (const message of [...(parentBefore.inbox?.nextStep ?? []), ...(parentBefore.inbox?.nextTurn ?? [])]) {
        const senderId = message?.source?.senderSessionId
        const shouldRemove = scoped
          ? (typeof senderId === 'string' && stoppedSet.has(senderId))
          : (
              message?.source?.kind === 'subagent-settled'
              || (typeof senderId === 'string' && (stoppedSet.has(senderId) || stoppedSubagents.has(senderId)))
            )
        if (shouldRemove && typeof message?.id === 'string') {
          preStopParentNoticeIds.add(message.id)
          if (parentBefore.inbox.remove(message.id) !== false) parentRemovedBefore += 1
        }
      }
      if (parentRemovedBefore > 0) markSessionInboxDirty(parentBefore.session)
    }
    const childTargets = childIds.map((childId) => {
      const parentId = subagentParent.get(childId) ?? subagentJobParents.get(childId) ?? sessionId
      subagentsByParent.delete(childId)
      subagentParent.delete(childId)
      subagentJobParents.delete(childId)
      rememberStopped(stoppedSubagents, childId)
      const childAgentBefore = liveAgentInMemory(childId)
      const childInboxBefore = (childAgentBefore?.inbox?.nextStep?.length ?? 0) + (childAgentBefore?.inbox?.nextTurn?.length ?? 0)
      if (childAgentBefore?.session !== undefined) {
        notePendingSubagentFlush(sessionId, childAgentBefore.session)
      }
      return { childId, parentId, childAgentBefore, childInboxBefore }
    })
    let set = inFlightSubagentStops.get(sessionId)
    if (set === undefined) {
      set = new Set()
      inFlightSubagentStops.set(sessionId, set)
    }
    let settled = false
    let run
    run = (async () => {
      try {
        const errors = []
        // 1. Cancel every targeted child subagent first so a flush hang or EIO on one
        //    child never delays cancelling sibling children.
        const childSessions = []
        for (const target of childTargets) {
          const { childId, parentId, childAgentBefore, childInboxBefore } = target
          try { await serviceOf(ctx, 'subagents')?.interrupt?.(childId, { kind: 'user', parentSessionId: parentId }) } catch {}
          const childAgent = liveAgentInMemory(childId) ?? childAgentBefore
          if (childAgent !== undefined) {
            try { childAgent.cancel?.({ kind: 'user' }) } catch {}
            const childInboxAfter = (childAgent.inbox?.nextStep?.length ?? 0) + (childAgent.inbox?.nextTurn?.length ?? 0)
            if (childInboxBefore > 0 && childInboxAfter < childInboxBefore) {
              markSessionInboxDirty(childAgent.session)
            }
            if (childAgent.session !== undefined) {
              notePendingSubagentFlush(sessionId, childAgent.session)
              childSessions.push({ childId, session: childAgent.session })
            }
          }
          rt.cancelApprovals?.(childId)
        }
        // 2. Kill child jobs and flush every child session independently (including any
        //    older unconfirmed child session still pending for this parent when unscoped),
        //    keeping any unconfirmed child session registered for retry.
        const flushedChildSessions = new Set()
        const childJobResults = await Promise.allSettled(childTargets.map(async ({ childId, childAgentBefore }) => {
          const sessionBefore = (liveAgentInMemory(childId) ?? childAgentBefore)?.session
          await stopSessionJobs(childId, 'stopped in group')
          const sessionAfter = (liveAgentInMemory(childId) ?? childAgentBefore)?.session ?? sessionBefore
          if (sessionAfter !== undefined) {
            await ensureSessionInboxFlushed(ctx, sessionAfter, {
              markDirty: false,
              label: `cancelled subagent inbox for ${childId}`,
            })
            clearPendingSubagentFlush(sessionId, sessionAfter)
            flushedChildSessions.add(sessionAfter)
          }
          if (sessionBefore !== undefined && sessionBefore !== sessionAfter) {
            clearPendingSubagentFlush(sessionId, sessionBefore)
            flushedChildSessions.add(sessionBefore)
          }
        }))
        for (const res of childJobResults) {
          if (res.status === 'rejected') errors.push(res.reason)
        }
        if (!scoped) {
          const remainingPending = [...(pendingSubagentFlushSessions.get(sessionId) ?? [])]
            .filter(s => !flushedChildSessions.has(s) && !childSessions.some(c => c.session === s))
          if (remainingPending.length > 0) {
            const extraResults = await Promise.allSettled(remainingPending.map(async (childSession) => {
              await ensureSessionInboxFlushed(ctx, childSession, {
                markDirty: false,
                label: `cancelled subagent inbox for ${childSession?.id ?? sessionId}`,
              })
              clearPendingSubagentFlush(sessionId, childSession)
            }))
            for (const res of extraResults) {
              if (res.status === 'rejected') errors.push(res.reason)
            }
          }
        }
        // 3. Clean ONLY pre-stop / captured-subagent settled notices from parent's inbox
        //    (never deleting a post-stop new subagent's notice) and flush parent's inbox barrier
        //    even when `parentRemoved === 0` so an earlier failed parent flush still retries.
        const parent = liveAgentInMemory(sessionId)
          ?? (serviceOf(ctx, 'agents') === undefined ? await (rt.resolveLiveAgent ?? rt.resolveAgent)(sessionId).catch(() => undefined) : undefined)
        let parentRemoved = 0
        for (const message of [...(parent?.inbox?.nextStep ?? []), ...(parent?.inbox?.nextTurn ?? [])]) {
          const senderId = message?.source?.senderSessionId
          const shouldRemove = scoped
            ? (typeof senderId === 'string' && stoppedSet.has(senderId))
            : (
                (typeof message?.id === 'string' && preStopParentNoticeIds.has(message.id))
                || (typeof senderId === 'string' && (stoppedSet.has(senderId) || stoppedSubagents.has(senderId)))
              )
          if (shouldRemove && parent.inbox.remove(message.id) !== false) parentRemoved += 1
        }
        if (parent?.session !== undefined) {
          try {
            await ensureSessionInboxFlushed(ctx, parent.session, {
              markDirty: parentRemoved > 0,
              label: `cleared subagent notices for ${sessionId}`,
            })
            clearPendingSubagentFlush(sessionId, parent.session)
          } catch (error) {
            notePendingSubagentFlush(sessionId, parent.session)
            errors.push(error)
          }
        }
        if (parentRemovedBefore > 0 && parentBefore?.session !== undefined && parentBefore.session !== parent?.session) {
          try {
            await ensureSessionInboxFlushed(ctx, parentBefore.session, {
              markDirty: false,
              label: `cleared subagent notices for ${sessionId}`,
            })
            clearPendingSubagentFlush(sessionId, parentBefore.session)
          } catch (error) {
            notePendingSubagentFlush(sessionId, parentBefore.session)
            errors.push(error)
          }
        }
        if (errors.length > 0) throw errors[0]
      } finally {
        settled = true
        if (run !== undefined) {
          set.delete(run)
          if (set.size === 0 && inFlightSubagentStops.get(sessionId) === set) {
            inFlightSubagentStops.delete(sessionId)
          }
        }
      }
    })()
    if (!settled) set.add(run)
    await run
    return true
  }

  rt.stopRoomActivity = async ({ sessionId, turn, roomId, botId }, verify) => {
    const flushKey = `${sessionId}:${turn}`
    const agent = live.get(sessionId)?.turn === turn
      ? await (rt.resolveLiveAgent ?? rt.resolveAgent)(sessionId) : undefined
    verify()
    const parentRunning = live.get(sessionId)?.turn === turn
    const stoppedReplay = rt.cancelEffortReplay?.(sessionId, { turn })
    if (parentRunning && !stoppedReplay && !agent?.cancel) return false
    const pendingFlush = pendingRoomActivityFlushes.get(flushKey)
    const children = [...(subagentsByParent.get(sessionId)?.values() ?? [])]
      .filter(child => child.parentTurn === turn)
      .map(child => child.childId)
    const jobIds = new Set(roomActivityJobIds(sessionId, turn))
    if (jobIds.size > 0 || children.length > 0) noteStoppedRoomBackground(sessionId, turn)
    const cancelledApprovals = rt.cancelApprovals?.(sessionId, turn) === true
    const closedSecrets = roomId && botId
      ? rt.cancelStoppedGroupSecretRequests?.(roomId, botId, { includeDirect: true, sessionId, turn }) === true
      : false
    if (parentRunning && !stoppedReplay) agent.cancel({ kind: 'user' }, { keepInbox: true })
    const flushPendingRoomJobs = async () => {
      const saved = pendingRoomActivityFlushes.get(flushKey)
      if (!saved || (!(saved.jobSessions?.size > 0) && !(saved.jobIds?.size > 0))) return false
      const sessionsSvc = serviceOf(ctx, 'sessions')
      const hasStoreLookup = typeof sessionsSvc?.get === 'function'
      const liveStoreSession = hasStoreLookup ? sessionsSvc.get(sessionId) : undefined
      const currentAgent = liveAgentInMemory(sessionId)
      const replacementLive = hasStoreLookup
        && liveStoreSession !== undefined
        && currentAgent !== undefined
        && currentAgent.session === liveStoreSession
      const sessionsToFlush = [...(saved.jobSessions ?? [])]
      let clearedCurrent = 0
      if (currentAgent !== undefined && saved.jobIds?.size > 0) {
        clearedCurrent = clearQueuedToolJobNotices(sessionId, saved.jobIds, currentAgent)
        if (clearedCurrent > 0 && currentAgent.session !== undefined) {
          markSessionInboxDirty(currentAgent.session)
          if (!sessionsToFlush.includes(currentAgent.session)) {
            sessionsToFlush.push(currentAgent.session)
            saved.jobSessions ??= new Set()
            saved.jobSessions.add(currentAgent.session)
          }
        }
      }
      let firstErr
      let replacementVerified = false
      const verifyStillLiveAfterFlush = (flushedSession) => {
        if (!hasStoreLookup) return
        const storeAfter = sessionsSvc.get(sessionId)
        const agentAfter = liveAgentInMemory(sessionId)
        if (storeAfter !== flushedSession || agentAfter?.session !== flushedSession) {
          throw new Error(`flushing cleared tool-jobs notices for ${sessionId} superseded by session replacement`)
        }
      }
      for (const targetSession of sessionsToFlush) {
        const isDetachedFromStore = hasStoreLookup && liveStoreSession !== targetSession
        if (isDetachedFromStore) {
          // Real DSH SessionStore rejects `flush()` on detached/unloaded Session objects.
          // Only retire a detached session after proving the live replacement Agent+Session
          // has had the stopped job notices removed, durably flushed, AND still remains the
          // live Store+Agent instance after the flush completes (no S2->S3 swap mid-flush).
          if (!replacementLive) {
            firstErr ??= new Error(`flushing cleared tool-jobs notices for ${sessionId} failed: session detached`)
            continue
          }
          try {
            if (!replacementVerified) {
              await ensureSessionInboxFlushed(ctx, liveStoreSession, {
                markDirty: true,
                label: `cleared tool-jobs notices for ${sessionId}`,
              })
              verifyStillLiveAfterFlush(liveStoreSession)
              replacementVerified = true
            }
            saved.jobSessions?.delete(targetSession)
            saved.jobSessions?.delete(liveStoreSession)
          } catch (err) {
            firstErr ??= err
          }
          continue
        }
        try {
          await ensureSessionInboxFlushed(ctx, targetSession, {
            markDirty: false,
            label: `cleared tool-jobs notices for ${sessionId}`,
          })
          verifyStillLiveAfterFlush(targetSession)
          saved.jobSessions?.delete(targetSession)
          if (targetSession === liveStoreSession) replacementVerified = true
        } catch (err) {
          firstErr ??= err
        }
      }
      if (firstErr !== undefined) throw firstErr
      clearPendingRoomActivityFlush(flushKey, 'jobSessions')
      clearPendingRoomActivityFlush(flushKey, 'jobIds')
      return true
    }
    let flushedJobSession
    const jobTask = jobIds.size > 0
      ? stopSessionJobs(sessionId, 'stopped in group', {
          jobIds,
          agent,
          onTargetSession: (session) => { flushedJobSession = session },
        }).then(
          async (res) => {
            if (pendingRoomActivityFlushes.get(flushKey)?.jobSessions?.size > 0) {
              await flushPendingRoomJobs()
            } else {
              clearPendingRoomActivityFlush(flushKey, 'jobSessions')
              clearPendingRoomActivityFlush(flushKey, 'jobIds')
            }
            return res
          },
          (err) => {
            const targetSession = flushedJobSession ?? (agent ?? liveAgentInMemory(sessionId))?.session
            notePendingRoomActivityFlush(flushKey, {
              ...(targetSession !== undefined ? { jobSession: targetSession } : {}),
              jobIds,
            })
            throw err
          },
        )
      : ((pendingFlush?.jobSessions?.size > 0 || pendingFlush?.jobIds?.size > 0)
          ? flushPendingRoomJobs()
          : Promise.resolve(false))
    const childTask = children.length > 0
      ? stopSubagents(sessionId, { childIds: children }).then(
          (res) => { clearPendingRoomActivityFlush(flushKey, 'subagents'); return res },
          (err) => {
            notePendingRoomActivityFlush(flushKey, { subagents: true })
            throw err
          },
        )
      : (pendingFlush?.subagents === true
          ? stopSubagents(sessionId, { flushOnly: true }).then(() => { clearPendingRoomActivityFlush(flushKey, 'subagents'); return true })
          : Promise.resolve(false))
    const [jobRes, childRes, replayRes] = await Promise.allSettled([jobTask, childTask, Promise.resolve(stoppedReplay)])
    let firstError = jobRes.status === 'rejected'
      ? jobRes.reason
      : (childRes.status === 'rejected'
          ? childRes.reason
          : (replayRes.status === 'rejected' ? replayRes.reason : undefined))
    let savedSecrets = false
    if (closedSecrets || pendingFlush?.stateSave === true) {
      try {
        await rt.save?.()
        clearPendingRoomActivityFlush(flushKey, 'stateSave')
        savedSecrets = true
      } catch (err) {
        notePendingRoomActivityFlush(flushKey, { stateSave: true })
        firstError ??= err
      }
    }
    if (firstError !== undefined) throw firstError
    const stoppedJobs = jobRes.status === 'fulfilled' && Boolean(jobRes.value)
    const stoppedChildren = childRes.status === 'fulfilled' && Boolean(childRes.value)
    const stopped = Boolean(parentRunning || stoppedReplay || stoppedJobs || stoppedChildren || cancelledApprovals || closedSecrets || savedSecrets)
    if (!stopped) throw Object.assign(new Error('This group activity is no longer active'), { code: 'bot/stale' })
    return true
  }

  // Rebuilds process-local live turn and subagent maps from currently running DSH Agents
  // after an in-place plugin reload. SQLite coordination adoption runs in `resume.js`
  // (`rt.adoptLiveWork()`), which invokes this helper first.
  async function adoptLiveTurnMaps() {
    const agents = ctx.get?.('agents')
    if (agents?.list === undefined) return
    await rt.load()
    const known = id => rt.isBotSession(id) || rt.roomOf(id) !== undefined
    const runningSubagents = []
    for (const agent of agents.list()) {
      if (agent?.status !== 'running') continue
      const sessionId = agent?.session?.id ?? agent?.id
      const header = agent?.session?.header
      const parentId = header?.parentSession
      if (typeof parentId === 'string' && header?.origin === 'subagent' && known(parentId)) {
        runningSubagents.push({ parentId, childId: sessionId })
        continue
      }
      if (typeof sessionId !== 'string' || !known(sessionId)) continue
      const entry = liveOf(sessionId)
      if (entry.turn !== undefined) continue

      const events = typeof agent.session?.snapshotEvents === 'function' ? agent.session.snapshotEvents() : undefined
      const startAt = Array.isArray(events) ? events.findLastIndex(ev => ev?.type === 'turn/start') : -1
      const activeEvents = startAt >= 0 && !events.slice(startAt + 1).some(ev => ev?.type === 'turn/end')
        ? events.slice(startAt)
        : undefined
      if (activeEvents !== undefined) {
        const startEvent = activeEvents[0]
        const realTurn = Number.isInteger(startEvent?.data?.turn) ? startEvent.data.turn : undefined
        entry.turn = realTurn ?? RECOVERED_TURN
        bumpTurnGen(sessionId)
        if (realTurn !== undefined) recordTurn(sessionId, realTurn)
        entry.since ??= startEvent?.time ?? Date.now()
        const collectTexts = entry.texts.length === 0
        const folder = rt.sessionFolder?.(agent.session)
        let opened = false
        let bareHandoffSource
        for (const ev of activeEvents.slice(1)) {
          if (ev?.type === 'user/message') {
            const source = ev.data?.source
            if (source?.kind === SOURCE_KIND && (source.role === 'task-handoff' || source.silent === true || source.role === 'note' || source.role === 'cancelled' || source.role === 'stopped')) continue
            entry.hadUserMessage = true
            const bare = info => info?.handoff === true && info.resume !== true
            if (bare(source)) {
              if (!opened) bareHandoffSource = source
            } else if (source?.kind === 'user' || source?.kind === REPLY_KIND || source?.kind === 'schedule' || source?.kind === SOURCE_KIND) {
              entry.opened = true
              entry.answers = true
              bareHandoffSource = undefined
              if (!opened) {
                opened = true
                if (source?.kind === SOURCE_KIND) {
                  entry.info = source
                } else if ((source?.kind === 'user' || source?.kind === REPLY_KIND) && rt.chatOwners.has(sessionId) && !rt.taskOwners?.has(sessionId)) {
                  entry.userInput = true
                }
              } else if (source?.kind === 'user' || source?.kind === REPLY_KIND) {
                if (source.kind === 'user') entry.steeredAt = ev.time ?? Date.now()
                if (rt.chatOwners.has(sessionId) && !rt.taskOwners?.has(sessionId)) {
                  entry.userInput = true
                  if (Number.isInteger(entry.turn)) unmarkExchangeTurn(sessionId, entry.turn)
                }
              } else if (source?.kind === SOURCE_KIND && (expectsReply(source) || source.role === 'room') && !answersUser(source)
                && source.exchangeId !== entry.info?.exchangeId
                && !(entry.joined ?? []).some(joined => joined.info.exchangeId === source.exchangeId)) {
                const blocks = Array.isArray(ev.data?.content) ? ev.data.content : []
                const text = textOf(blocks).replace(/^\[(?:[^\r\n]*\]\r?\n|[^\]\r\n]*\])/, '')
                const images = blocks.filter(block => block?.type === 'image' && block.attachment !== undefined && !block.offloaded).map(block => block.attachment)
                const files = blocks.filter(block => block?.type === 'file' && block.attachment !== undefined).map(block => block.attachment)
                entry.joined = [...(entry.joined ?? []), {
                  info: source,
                  text,
                  ...(images.length > 0 ? { images } : {}),
                  ...(files.length > 0 ? { files } : {}),
                }]
              }
            }
          } else if (ev?.type === 'tool/call') {
            const name = String(ev.data?.name ?? '')
            if (!PROGRAM_TOOLS.has(name)) {
              entry.toolCount = (entry.toolCount ?? 0) + 1
              if (name !== '') (entry.toolNames ??= []).push(name)
              if (USER_UI_TOOLS.has(name)) entry.uiToolCount = (entry.uiToolCount ?? 0) + 1
            }
          } else if (ev?.type === 'tool/ptc-dispatch-start') {
            const name = String(ev.data?.name ?? '')
            entry.toolCount = (entry.toolCount ?? 0) + 1
            if (name !== '') (entry.toolNames ??= []).push(name)
            if (USER_UI_TOOLS.has(name)) entry.uiToolCount = (entry.uiToolCount ?? 0) + 1
          } else if (ev?.type === 'tool/result' || ev?.type === 'tool/ptc-dispatch') {
            const isError = ev.data?.isError === true || ev.data?.ok === false || ev.data?.error !== undefined
            const name = String(ev.data?.message?.source?.toolName ?? ev.data?.name ?? '')
            if (!isError && isWorkTool(name)) entry.workToolCount = (entry.workToolCount ?? 0) + 1
          } else if (collectTexts && ev?.type === 'assistant/message') {
            const said = textOf(ev.data?.message?.content).trim()
            if (said !== '' && said !== HANDOFF_ACK) entry.texts.push(absoluteLinks(said, folder))
          }
        }
        if (!opened && bareHandoffSource !== undefined && entry.info === undefined) {
          entry.info = bareHandoffSource
        }
      } else {
        entry.turn = RECOVERED_TURN
      bumpTurnGen(sessionId)
        entry.opened = true
        entry.since ??= Date.now()
      }

      const adoptedTask = rt.taskBySession?.(sessionId)?.task
      if (entry.info === undefined && adoptedTask?.origin === 'bot-handoff' && adoptedTask.exchangeId !== undefined && rt.ownsWork?.(rt.selfOf(sessionId), adoptedTask.exchangeId)) {
        const asker = rt.workAsker?.(adoptedTask.exchangeId)
        if (asker !== undefined) {
          entry.info = asker
          if (entry.texts.length === 0 && Array.isArray(events) && startAt >= 0) {
            for (const ev of events.slice(startAt + 1)) {
              if (ev?.type !== 'assistant/message') continue
              const said = textOf(ev.data?.message?.content).trim()
              if (said !== '' && said !== HANDOFF_ACK) entry.texts.push(absoluteLinks(said, rt.sessionFolder?.(agent.session)))
            }
          }
        }
      }
      if (!isQuietHandoff(entry)) setActivity(sessionId, 'thinking')
    }
    // Adopt subagents after their parent turns are hydrated so workId ownership links accurately.
    for (const { parentId, childId } of runningSubagents) {
      noteSubagentStart(parentId, childId, undefined, Date.now())
    }
  }

  // A stopped round stops the member work it started: the turn that answers it, or the
  // delivery still waiting for the member's Session. An earlier turn there keeps going.
  async function stopRoomTurn(sessionId, exchangeId) {
    rememberStopped(stoppedRoomTurns, exchangeId)
    const stoppedReplay = exchangeId !== undefined && rt.cancelEffortReplay?.(sessionId, { exchangeId })
    if (stoppedReplay) {
      await stoppedReplay
      return
    }
    await stopSubagents(sessionId)
    const groupOwner = rt.groupOwners.get(sessionId)
    if (groupOwner !== undefined) {
      await rt.stopMemberRoomTasks?.(groupOwner.roomId, groupOwner.botId, 'group round stopped')
    }
    const agent = await (rt.resolveLiveAgent ?? rt.resolveAgent)(sessionId).catch(() => undefined)
    if (agent === undefined) return
    const entry = live.get(sessionId)
    if (entry?.turn !== undefined && entry.info?.exchangeId === exchangeId) {
      const inboxBefore = (agent.inbox?.nextStep?.length ?? 0) + (agent.inbox?.nextTurn?.length ?? 0)
      agent.cancel({ kind: 'hook', reason: 'ds-bot/stopped' })
      const inboxAfter = (agent.inbox?.nextStep?.length ?? 0) + (agent.inbox?.nextTurn?.length ?? 0)
      if (inboxBefore > 0 && inboxAfter < inboxBefore) {
        markSessionInboxDirty(agent.session)
      }
      return
    }
    let removedAny = false
    for (const message of [...(agent.inbox?.nextStep ?? []), ...(agent.inbox?.nextTurn ?? [])]) {
      if (message.source?.exchangeId === exchangeId && agent.inbox.remove(message.id)) {
        stoppedRoomTurns.delete(exchangeId)
        removedAny = true
      }
    }
    if (removedAny) {
      markSessionInboxDirty(agent.session)
      rt.finishLateRoomExchange?.(exchangeId)
    }
  }

  // Per DSH Agent, the turn one of its Sessions is running, for the phone.
  const agentWorkView = () => {
    const agents = {}
    for (const [id, entry] of live) {
      const agent = entry.turn === undefined ? undefined : rt.agentOf?.(id)
      if (agent !== undefined) agents[agent.id] = { since: entry.since, ...doingOf(entry) }
    }
    return agents
  }

  // Stop a single subagent session (used when viewing a continuable subagent and clicking Stop).
  async function stopSubagent(childSessionId, parentSessionId) {
    await rt.load()
    if (typeof childSessionId !== 'string' || childSessionId === '') return false
    const liveAgent = serviceOf(ctx, 'agents')?.get?.(childSessionId)
    // Derive parentage strictly from trusted host state; never trust caller-supplied parentSessionId alone.
    const parentOf = (id) => {
      const fromMap = subagentParent.get(id) ?? subagentJobParents.get(id)
      if (typeof fromMap === 'string' && fromMap !== '') return fromMap
      const ag = id === childSessionId ? liveAgent : serviceOf(ctx, 'agents')?.get?.(id)
      const hdr = ag?.session?.header
      if (hdr?.origin === 'subagent' && typeof hdr.parentSession === 'string' && hdr.parentSession !== '') {
        return hdr.parentSession
      }
      return undefined
    }
    const knownParent = parentOf(childSessionId)
    if (!knownParent) return false
    const isDirectOwned = (id) => typeof id === 'string' && id !== '' && (
      rt.agentOf?.(id) !== undefined
      || rt.botOf?.(id) !== undefined
      || rt.roomOf?.(id) !== undefined
      || rt.chatOwners?.has?.(id) === true
    )
    // Walk the trusted ancestor chain to verify both root ownership and optional caller-claimed parentSessionId.
    const seen = new Set([childSessionId])
    let cursor = knownParent
    let ownedRoot = false
    let matchedClaim = typeof parentSessionId !== 'string' || parentSessionId === ''
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor)
      if (cursor === parentSessionId) matchedClaim = true
      if (isDirectOwned(cursor)) ownedRoot = true
      cursor = parentOf(cursor)
    }
    if (!ownedRoot || !matchedClaim) return false
    let stopped = false
    const inboxBefore = (liveAgent?.inbox?.nextStep?.length ?? 0) + (liveAgent?.inbox?.nextTurn?.length ?? 0)
    try {
      const interrupted = await serviceOf(ctx, 'subagents')?.interrupt?.(childSessionId, { kind: 'user', parentSessionId: knownParent })
      if (interrupted) stopped = true
    } catch { /* ignore */ }
    if (liveAgent && typeof liveAgent.cancel === 'function') {
      try {
        liveAgent.cancel({ kind: 'user' })
        stopped = true
      } catch { /* ignore */ }
    }
    const inboxAfter = (liveAgent?.inbox?.nextStep?.length ?? 0) + (liveAgent?.inbox?.nextTurn?.length ?? 0)
    if (liveAgent?.session !== undefined) {
      await ensureSessionInboxFlushed(ctx, liveAgent.session, {
        markDirty: inboxBefore > 0 && inboxAfter < inboxBefore,
        label: `cancelled subagent inbox for ${childSessionId}`,
      })
    }
    return stopped
  }

  // Stop for a DSH Agent: cancels only `sessionId` when specified (and owned by this Agent),
  // or ends every running Session of the Agent when omitted (e.g. phone-wide Stop).
  async function stopAgent(agentId, sessionId) {
    await rt.load()
    const owned = rt.agentById?.(agentId)?.sessions ?? []
    const scope = typeof sessionId === 'string' && sessionId !== ''
      ? (owned.includes(sessionId) ? [sessionId] : [])
      : owned
    // 1. Freeze every running Session's exact turn identity BEFORE any await so a slow
    //    flush or agent resolution on one Session can never cancel a newer post-stop turn
    //    or clear newly confirmed queued input on another Session.
    const targets = scope
      .map(sid => ({ sid, captured: captureTurnIdentity(sid) }))
      .filter(item => item.captured !== undefined && item.captured.turn !== rt.effortReplayTurn?.(item.sid))
    const stoppedReplays = scope.map(id => rt.cancelEffortReplay?.(id)).filter(Boolean)
    const cancelledSessions = new Set()
    const cancelIfSameTurn = (sid, captured, agent) => {
      if (agent === undefined || !isSameCapturedTurn(sid, captured)) return
      const inboxBefore = (agent.inbox?.nextStep?.length ?? 0) + (agent.inbox?.nextTurn?.length ?? 0)
      agent.cancel?.({ kind: 'user' })
      const inboxAfter = (agent.inbox?.nextStep?.length ?? 0) + (agent.inbox?.nextTurn?.length ?? 0)
      if (inboxBefore > 0 && inboxAfter < inboxBefore) {
        markSessionInboxDirty(agent.session)
      }
      if (agent.session !== undefined) cancelledSessions.add(agent.session)
    }
    // 2. Cancel all live in-memory targets synchronously first, then resolve any cold
    //    targets in parallel and re-check turn identity across `await` before cancelling.
    const needsResolve = []
    for (const target of targets) {
      const liveAgent = liveAgentInMemory(target.sid)
      if (liveAgent !== undefined) cancelIfSameTurn(target.sid, target.captured, liveAgent)
      else needsResolve.push(target)
    }
    if (needsResolve.length > 0) {
      await Promise.allSettled(needsResolve.map(async ({ sid, captured }) => {
        const agent = await (rt.resolveLiveAgent ?? rt.resolveAgent)(sid).catch(() => undefined)
        cancelIfSameTurn(sid, captured, agent)
      }))
    }
    const replayResults = stoppedReplays.length > 0 ? await Promise.allSettled(stoppedReplays) : []
    // 3. Wait for every targeted Session's inbox flush independently and aggregate errors
    //    so a flush failure on one Session never skips flushing sibling Sessions.
    const flushSessions = new Set(cancelledSessions)
    for (const sid of scope) {
      const liveAgent = liveAgentInMemory(sid)
      if (liveAgent?.session !== undefined) flushSessions.add(liveAgent.session)
    }
    const flushResults = await Promise.allSettled(
      [...flushSessions].map(session => ensureSessionInboxFlushed(ctx, session, {
        markDirty: false,
        label: `cancelled agent inbox for ${session?.id ?? agentId}`,
      })),
    )
    const firstError = flushResults.find(r => r.status === 'rejected')?.reason
      ?? replayResults.find(r => r.status === 'rejected')?.reason
    if (firstError !== undefined) throw firstError
    return targets.length > 0 || stoppedReplays.length > 0
  }

  // The phone's Stop for a Bot's own-chat turn: end the running turn and any subagents.
  async function stopChat(botId) {
    await rt.load()
    const sessionId = rt.chatOf(botId)
    if (sessionId === undefined) return false
    const rawParent = captureTurnIdentity(sessionId)
    const parentTarget = rawParent !== undefined && rawParent.turn !== rt.effortReplayTurn?.(sessionId)
      ? rawParent
      : undefined
    const stoppedReplay = rt.cancelEffortReplay?.(sessionId)
    const subRunning = hasSubagents?.(sessionId) === true
    if (parentTarget === undefined && !subRunning) {
      const errors = []
      let replayStopped = false
      try {
        replayStopped = (await stoppedReplay) === true
      } catch (error) {
        errors.push(error)
      }
      try {
        await flushPendingSubagentInboxes(sessionId)
      } catch (error) {
        errors.push(error)
      }
      const liveAgent = liveAgentInMemory(sessionId)
      if (liveAgent?.session !== undefined) {
        try {
          await ensureSessionInboxFlushed(ctx, liveAgent.session, {
            markDirty: false,
            label: `cancelled chat inbox for ${sessionId}`,
          })
        } catch (error) {
          errors.push(error)
        }
      }
      if (errors.length > 0) throw errors[0]
      return replayStopped
    }
    const errors = []
    let parentSession = liveAgentInMemory(sessionId)?.session
    if (parentTarget !== undefined) {
      let agent = liveAgentInMemory(sessionId)
      if (agent === undefined) {
        agent = await (rt.resolveLiveAgent ?? rt.resolveAgent)(sessionId).catch(() => undefined)
      }
      if (agent !== undefined && isSameCapturedTurn(sessionId, parentTarget)) {
        const inboxBefore = (agent.inbox?.nextStep?.length ?? 0) + (agent.inbox?.nextTurn?.length ?? 0)
        agent.cancel?.({ kind: 'user' })
        const inboxAfter = (agent.inbox?.nextStep?.length ?? 0) + (agent.inbox?.nextTurn?.length ?? 0)
        if (inboxBefore > 0 && inboxAfter < inboxBefore) {
          markSessionInboxDirty(agent.session)
        }
        parentSession = agent.session ?? parentSession
      }
    }
    try {
      await stopSubagents(sessionId)
    } catch (error) {
      errors.push(error)
    }
    try {
      await stoppedReplay
    } catch (error) {
      errors.push(error)
    }
    const flushSession = liveAgentInMemory(sessionId)?.session ?? parentSession
    if (flushSession !== undefined) {
      try {
        await ensureSessionInboxFlushed(ctx, flushSession, {
          markDirty: false,
          label: `cancelled chat inbox for ${sessionId}`,
        })
      } catch (error) {
        errors.push(error)
      }
    }
    if (errors.length > 0) throw errors[0]
    return true
  }

  const handingBack = new Map()
  const hasPendingHandback = sessionId => (handingBack.get(sessionId) ?? 0) > 0
  const trackHandback = (sessionId, promise) => {
    handingBack.set(sessionId, (handingBack.get(sessionId) ?? 0) + 1)
    return promise.finally(() => {
      const next = (handingBack.get(sessionId) ?? 1) - 1
      if (next <= 0) handingBack.delete(sessionId)
      else handingBack.set(sessionId, next)
    })
  }

  const liveOf = id => {
    let entry = live.get(id)
    if (entry === undefined) live.set(id, entry = { texts: [], shown: 0 })
    return entry
  }

  // What each running Bot is doing right now, for its mascot. Process-local: it is
  // rebuilt from live events and never saved.
  /** @type {Record<string, string>} */
  let activity = {}
  const activityOf = (tool) => {
    if (/^(message_bot|delegate_work|ask_back|answer_work|cancel_work|note_bot|stop_bot|create_bot|update_bot|create_group|update_group|delete_group|post_to_group)$/.test(tool)) return 'sending'
    if (tool === 'group_relay') return 'orbit'
    if (/search|fetch|browse|browser|read|grep|glob|list/i.test(tool)) return 'searching'
    return 'working'
  }
  const setActivity = (id, value) => {
    if (activity[id] === value) return
    const next = { ...activity }
    if (value === undefined) delete next[id]
    else next[id] = value
    activity = next
  }
  // Active pre-turn preparation per session (e.g. cold MCP tool startup before
  // message injection). Reference-counted so concurrent waiters keep status visible
  // in existing work/activity views until the last one settles, pushing a live feed
  // update on state transitions because desktop clients do not poll live views.
  /** @type {Map<string, {count:number, since:number}>} */
  const preparing = new Map()
  const beginPreparing = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return () => {}
    let entry = preparing.get(sessionId)
    let changed = false
    if (entry === undefined) {
      entry = { count: 0, since: Date.now() }
      preparing.set(sessionId, entry)
      changed = true
    }
    entry.count += 1
    if (changed) rt.notifyLive?.()
    let done = false
    return () => {
      if (done) return
      done = true
      entry.count -= 1
      if (entry.count <= 0 && preparing.get(sessionId) === entry) {
        preparing.delete(sessionId)
        rt.notifyLive?.()
      }
    }
  }
  // A line naming one of DS Bot's own team tools counts nothing here: its real
  // tool call is what DSH already tracks (shared with the adapter's own skip).
  const LOCAL_READ_TOOL = /^(?:read|view|cat|search|grep|glob|ls|find|list|fetch|browse|web_?search|web_?fetch|notebookread)\b/i
  const localActivityOf = (raw) => {
    const line = String(raw ?? '').replace(/^\s*▸\s*/, '').replaceAll('`', '').replace(/\s+/g, ' ').trim()
    if (line === '') return undefined
    return { tool: LOCAL_READ_TOOL.test(line) ? 'read' : 'cli', note: line.slice(0, 120) }
  }

  const showCall = (id, entry) => {
    const name = [...(entry.calls?.values() ?? [])].at(-1)?.name ?? entry.localDoing?.tool
    entry.tool = name
    if (name !== undefined) setActivity(id, name === 'ask_user' || name === 'show_view' ? undefined : activityOf(name))
    else if (entry.turn !== undefined) setActivity(id, 'thinking')
  }
  const startCall = (id, entry, callId, name, args, seq, since = Date.now()) => {
    if (typeof callId === 'string') {
      (entry.calls ??= new Map()).set(callId, {
        name,
        args,
        since: Number.isFinite(since) ? since : Date.now(),
        ...(typeof seq === 'number' && Number.isInteger(seq) ? { seq } : {}),
      })
    }
    showCall(id, entry)
  }
  const endCall = (id, entry, callId) => {
    entry.calls?.delete(callId)
    showCall(id, entry)
  }

  // A local agent CLI streams its thoughts and tool runs inside one LLM call, without
  // DSH tool/call events: mirror them onto the live turn so the group clock, work
  // grace, tool count and status views see what the CLI is doing.
  const noteLocalAgentEvent = (id, event) => {
    const entry = live.get(id)
    if (entry?.turn === undefined || event === undefined) return
    entry.local = true
    if (event.type === 'idle') {
      if (entry.localDoing !== undefined) {
        entry.localDoing = undefined
        showCall(id, entry)
      }
      return
    }
    if (event.type === 'thought' && entry.localDoing !== undefined && entry.localDoing.waiting !== true) {
      entry.localDoing = undefined
      showCall(id, entry)
    }
    if (rt.groupOwners.has(id)) rt.touchRoomTurn?.(id)
    if (event.type === 'text-block') {
      const text = event.text.trim()
      if (text !== '' && text !== HANDOFF_ACK && speaksInGroup(id, entry.info)) {
        const position = entry.texts.push(absoluteLinks(text, event.cwd)) - 1
        showSteps(id, entry, entry.texts.length)
        if (entry.shown > position) {
          const progress = entry.localProgress ??= new Map()
          progress.set(event.index, event.text)
        } else {
          entry.texts.pop()
        }
      }
      return
    }
    if (event.type !== 'activity' && event.type !== 'status') return
    const text = String(event.text ?? '').replace(/^\s*▸\s*/, '').trim()
    if (event.team === true) {
      if (event.type === 'activity' && text !== '') entry.localSideEffectTools = (entry.localSideEffectTools ?? 0) + 1
      return
    }
    if (event.team !== false && localTeamCall(text)) {
      if (event.type === 'activity' && text !== '') entry.localSideEffectTools = (entry.localSideEffectTools ?? 0) + 1
      return
    }
    const doing = localActivityOf(text)
    if (doing === undefined) return
    const waiting = event.waiting === true
    // ACP status refreshes rewrite the description (and may carry event.time)
    // without starting a new run. Keep since unless this is a new activity, the
    // first local doing, or a waiting-phase switch.
    const restart = event.type === 'activity'
      || entry.localDoing === undefined
      || (entry.localDoing.waiting === true) !== waiting
    const since = !restart && Number.isFinite(entry.localDoing?.since)
      ? entry.localDoing.since
      : (Number.isFinite(event.time) ? event.time : Date.now())
    entry.localDoing = waiting ? { ...doing, waiting: true, since } : { ...doing, since }
    showCall(id, entry)
    if (event.type === 'activity') {
      if (event.failed !== true) {
        entry.toolCount = (entry.toolCount ?? 0) + 1
        entry.workToolCount = (entry.workToolCount ?? 0) + 1
        const activeWork = rt.workOf?.(entry.info)
        if (activeWork !== undefined && rt.ownsWork?.(rt.selfOf(id), activeWork)) rt.markWorkWorked?.(activeWork)
        const taskWork = rt.taskBySession?.(id)?.task?.workId
        if (taskWork !== undefined) rt.markWorkWorked?.(taskWork)
        if (rt.groupOwners.has(id)) {
          rt.workRoomTurn?.(id, doing.tool)
          rt.markRoomReportsWorked?.(rt.groupOwners.get(id).roomId, rt.selfOf(id))
        }
        const taskOwner = rt.taskOwners?.get(id)
        if (taskOwner?.roomId !== undefined) rt.markRoomReportsWorked?.(taskOwner.roomId, taskOwner.botId)
      } else {
        entry.localSideEffectTools = (entry.localSideEffectTools ?? 0) + 1
      }
    }
  }

  const markExchangeTurn = (sessionId, turn) => {
    const turns = (state.exchangeTurns ??= {})[sessionId] ??= []
    if (!turns.includes(turn)) {
      turns.push(turn)
      if (turns.length > 400) turns.splice(0, turns.length - 400)
      void rt.save().catch(() => {})
    }
  }
  const unmarkExchangeTurn = (sessionId, turn) => {
    // `state.exchangeTurns` is absent on minimal/legacy states: an unguarded read here
    // throws synchronously out of the user/message handler, dropping the rest of the
    // message's bookkeeping (coordination continuation claims included) mid-turn.
    const turns = (state.exchangeTurns ??= {})[sessionId] ?? []
    if (!turns.includes(turn)) return
    state.exchangeTurns[sessionId] = turns.filter(other => other !== turn)
    void rt.save().catch(() => {})
  }

  const answersUser = info => info.role === 'request' && info.audience === 'user'
  const expectsReply = info => info.role === 'request'
  const isHiddenBotWorkTurn = (botId, info) => info !== undefined
    && ((info.role === 'request' && info.audience !== 'user')
      || info.role === 'room'
      || (rt.workOf?.(info) !== undefined && rt.ownsWork?.(botId, rt.workOf(info)) === true))
  const speaksInGroup = (id, info) => rt.groupOwners.has(id) && !(info !== undefined && expectsReply(info))

  const showSteps = (id, entry, upTo, lastParts) => {
    const info = entry.info
    if (entry.suppressedSubagent || entry.suppressedToolJobs || !speaksInGroup(id, info) || (info?.role === 'room' && stoppedRoomTurns.has(info.exchangeId))) return
    for (; entry.shown < upTo; entry.shown += 1) {
      const parts = entry.shown === entry.texts.length - 1 && lastParts !== undefined ? lastParts : [entry.texts[entry.shown]]
      const text = parts.map(stripWrittenCalls).filter(Boolean)
      if (text.length > 0) void rt.roomStepText?.(id, info, text, entry.shown === 0, { local: entry.local === true })
        ?.catch(error => rt.warn('ds-bot: step text from %s not posted: %s', id, error))
    }
  }

  const tellSender = (id, source, text, long, options) => answerSender(rt, id, source, text, long, options)

  rt.settleEffortReplay = (id, turn, sources, error) => {
    const failure = error === undefined ? undefined : turnFailure(error)
    const settled = new Set()
    let forgot = false
    for (const source of sources) {
      if (source?.kind !== SOURCE_KIND) continue
      if (typeof source.exchangeId === 'string' && source.exchangeId !== '') {
        rt.forgetDelivery?.(source.exchangeId)
        forgot = true
      }
      const key = source.coordWorkId ?? source.exchangeId
      if (key === undefined || settled.has(key)) continue
      settled.add(key)
      if (source.role === 'room') {
        const waiter = roomWaiters.get(source.exchangeId)
        if (waiter?.sessionId === id) {
          roomWaiters.delete(source.exchangeId)
          if (failure === undefined) waiter.resolve(null)
          else waiter.fail(failure)
          continue
        }
        if (waiter === undefined) {
          rt.finishLateRoomExchange?.(source.exchangeId)
          if (rt.settleUnadmittedRoomCall?.(id, source, failure)) continue
        }
      }
      if (source.coordWorkId !== undefined) {
        rt.settleUnadmittedDelivery?.(id, turn, source, failure)
      } else if (expectsReply(source) && !answersUser(source) && rt.closedWorkOf?.(source.exchangeId) === undefined) {
        const name = rt.botOf(rt.selfOf(id))?.name ?? 'The other Bot'
        if (failure === undefined) tellSender(id, source, `${name} was stopped before it could answer your message.`, undefined, { aborted: true })
        else tellSender(id, source, `${name} could not answer your message: its model call failed (${failureLine(failure)}).`, undefined, { failure })
      }
    }
    if ((forgot || settled.size > 0) && rt.groupOwners.has(id)) {
      void rt.settleRoomReports?.(rt.groupOwners.get(id).roomId).catch(err => rt.warn('ds-bot: group report settle in %s failed: %s', id, err))
    }
  }

  // Runs before a deleted Bot leaves the team: stops its sessions/subagents, settles
  // open works owned by this Bot in SQLite + legacy maps, and aborts outgoing works.
  async function releaseBot(botId, sessionIds) {
    const deletedBot = rt.botOf(botId)
    const deletedName = deletedBot?.name ?? 'The other Bot'
    const text = `${deletedName} was deleted before it could answer your message.`
    const cancelReason = `${deletedName} was deleted before this work finished.`
    const waiting = new Map()
    let clearedPreparing = false
    for (const id of sessionIds) {
      rt.abortRoomWaiters?.(id, { left: true })
      await stopSubagents(id)
      const entry = live.get(id)
      const held = [entry?.info, entry?.pending]
      for (const source of held) {
        if (source?.kind === SOURCE_KIND && source.coordWorkId === undefined && expectsReply(source) && !answersUser(source)) {
          waiting.set(source.exchangeId, [id, source])
        }
      }
      for (const pending of rt.unreadOf?.(id) ?? []) {
        if (typeof pending?.exchangeId === 'string' && pending.exchangeId !== '') {
          rt.forgetDelivery?.(pending.exchangeId)
        }
      }
      live.delete(id)
      dropLostUserPrompt(id)
      stoppedSubagentParents.delete(id)
      stoppedToolJobSessions.delete(id)
      stoppedJobIdsBySession.delete(id)
      subagentJobParents.delete(id)
      if (preparing.delete(id)) clearedPreparing = true
      setActivity(id, undefined)
    }
    if (clearedPreparing) rt.notifyLive?.()
    // Stop all non-terminal SQLite works owned by this deleted Bot so parent callers wake immediately.
    const existingDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    const ownedExecutions = []
    if (existingDb && !existingDb.readonly && !existingDb.isClosed()) {
      for (const work of existingDb.listWorks({ botId })) {
        if (['done', 'failed', 'stopped'].includes(work.status)) continue
        const tag = work.workRef ? ` #${work.workRef}` : ''
        const { executionSnapshots, ...res } = existingDb.stopWork(work.workId, {
          reason: cancelReason,
          by: 'system',
          cascadeChildren: true,
          captureExecution: true,
          // #3975-R3/P1-1: a deleted Bot's own works must never zombie-re-anchor reports onto
          // its dead foreground row; per-bot granularity keeps foreign cascade victims intact.
          deletingBotId: botId,
          summary: text,
          resultMeta: {
            role: 'reply',
            replyTo: work.workId,
            ...(work.workRef ? { workRef: work.workRef } : {}),
            senderName: deletedName,
            renderedText: `[Work${tag} stopped · ${deletedName}]\n${text}`,
            source: {
              replyTo: work.workId,
              ...(work.workRef ? { workRef: work.workRef } : {}),
              senderName: deletedName,
            },
          },
        })
        if (res.settled) {
          rt.emitWorkSettled?.({ outcome: 'stopped', ...res })
          ownedExecutions.push(...executionSnapshots)
        }
      }
      queueMicrotask(() => void rt.kickScheduler?.())
    }
    const outgoing = []
    for (const source of rt.forgetBotWork?.(botId, { onOutgoing: items => outgoing.push(...items) }) ?? []) {
      if (!waiting.has(source.exchangeId)) waiting.set(source.exchangeId, [rt.chatOf(botId), source])
    }
    for (const [id, source] of waiting.values()) tellSender(id, source, text)
    if (ownedExecutions.length > 0) {
      await rt.abortWorkExecution?.({ executionSnapshots: ownedExecutions }, { reason: cancelReason, by: 'system' }).catch(() => {})
    }
    for (const snapshot of outgoing) {
      await rt.abortWorkExecution?.(snapshot, { sender: deletedBot, reason: cancelReason }).catch(() => {})
    }
  }

  const claimTrigger = (sessionId, entry, info) => {
    entry.info = info
    if (rt.groupOwners.has(sessionId)) {
      if (info.role === 'room') roomWaiters.get(info.exchangeId)?.recordActivity?.(entry.turn)
      return
    }
    if (entry.userInput === true) return
    const work = rt.workOf?.(info)
    const internalWork = !answersUser(info) && rt.ownsWork?.(rt.selfOf(sessionId), work)
      && rt.workAsker(work)?.senderSessionId !== undefined
    if (internalWork || (expectsReply(info) && !answersUser(info)) || info.role === 'room' || (info.role === 'handoff' && info.resume !== true)) {
      markExchangeTurn(sessionId, entry.turn)
    }
  }

  // Bare silent handoff ack turns (new part receiving a handoff package while idle)
  // and idle engine switches should not surface as active "working" turns in the UI.
  const isQuietHandoff = entry => entry?.quietHandoffPending === true
    || (entry?.info?.handoff === true && entry.info.resume !== true && entry.answers !== true)
  const isQuietEngineSwitch = job => job?.engine === true && job.resume !== true && job.folder !== true
  const hasQuietEngineSwitchFor = (sessionId) => {
    const owner = rt.groupOwners.get(sessionId)
    const botId = owner?.botId ?? rt.chatOwners.get(sessionId)
    if (botId === undefined) return false
    for (const job of rt.switchJobs?.() ?? []) {
      if (isQuietEngineSwitch(job) && job.botId === botId && (job.roomId ?? undefined) === (owner?.roomId ?? undefined)) {
        return true
      }
    }
    return false
  }

  const activityView = () => {
    const merged = {}
    const dmActive = new Set()
    for (const [id, entry] of live) {
      if (entry.turn === undefined || rt.groupOwners.has(id) || rt.taskOwners?.has(id) || isQuietHandoff(entry)) continue
      const botId = rt.chatOwners.get(id) ?? id
      dmActive.add(botId)
    }
    for (const [id, value] of Object.entries(activity)) {
      if (isQuietHandoff(live.get(id))) continue
      if (!rt.groupOwners.has(id) && !rt.taskOwners?.has(id)) {
        const botId = rt.chatOwners.get(id) ?? id
        merged[botId] = value
        dmActive.add(botId)
      }
    }
    for (const [id, value] of Object.entries(activity)) {
      if (isQuietHandoff(live.get(id))) continue
      const owner = rt.groupOwners.get(id)
      if (owner !== undefined) merged[owner.botId] ??= value
    }
    for (const [id, map] of subagentsByParent) {
      if (map.size === 0) continue
      const owner = rt.groupOwners.get(id)
      const botId = owner?.botId ?? rt.chatOwners.get(id)
      if (botId !== undefined) merged[botId] ??= 'working'
    }
    for (const job of rt.switchJobs?.() ?? []) {
      if (isQuietEngineSwitch(job)) continue
      if (job.roomId === undefined) {
        merged[job.botId] = 'thinking'
        if (job.botId !== undefined) dmActive.add(job.botId)
      } else {
        merged[job.botId ?? job.roomId] ??= 'thinking'
      }
    }
    for (const id of preparing.keys()) {
      if (rt.taskOwners?.has(id)) continue
      const owner = rt.groupOwners.get(id)
      const botId = owner?.botId ?? rt.chatOwners.get(id)
      if (botId === undefined) continue
      if (owner === undefined && !dmActive.has(botId)) merged[botId] = 'working'
      else merged[botId] ??= 'working'
    }
    // Only answerable foreground DM approvals alert the Bot's own mascot; group approvals
    // live on the group row/island (#1623) and background task approvals live in the task deck.
    for (const approval of rt.approvalsView?.() ?? []) {
      if (approval.botId && approval.roomId === undefined && approval.taskId === undefined && approval.answerable !== false) {
        merged[approval.botId] = 'alert'
      }
    }
    for (const botId of Object.keys(rt.waitingView?.() ?? {})) merged[botId] ??= 'waiting'
    return merged
  }

  const doingOf = (entry, groupSessionId) => {
    const call = [...(entry.calls?.values() ?? [])].at(-1)
    const sanitize = value => rt.redactGroupVault?.(groupSessionId, value) ?? value
    if (call === undefined) {
      if (entry.localDoing === undefined) return {}
      const { since, ...local } = entry.localDoing
      return { ...sanitize(local), ...(Number.isFinite(since) ? { toolSince: since } : {}) }
    }
    const toolSince = Number.isFinite(call.since) ? { toolSince: call.since } : {}
    if (groupSessionId !== undefined && (call.name === 'request_secret' || call.name === VAULT_SHELL_TOOL)) return { tool: call.name, ...toolSince }
    const said = sanitize(entry.step)?.replace(/\s+/g, ' ').trim().slice(0, 160)
    let args
    try { args = JSON.parse(call.args || '{}') } catch { args = {} }
    const first = keys => sanitize(keys.map(key => args?.[key]).find(value => typeof value === 'string' && value.trim() !== ''))?.replace(/\s+/g, ' ').trim()
    const note = first(['description', 'justification'])
    const path = first(['file_path', 'path'])
    const url = first(['url'])
    let site
    try { site = url && new URL(url).host } catch { site = undefined }
    const target = path?.split(/[\\/]/).filter(Boolean).at(-1) ?? first(['query', 'pattern']) ?? site
    return { tool: call.name, ...toolSince, ...(said ? { said } : {}), ...(note ? { note: note.slice(0, 120) } : {}), ...(target ? { target: target.slice(0, 80) } : {}) }
  }

  const workView = () => {
    const bots = {}
    for (const [id, entry] of live) {
      if (entry.turn === undefined || rt.taskOwners?.has(id) || isQuietHandoff(entry)) continue
      const owner = rt.groupOwners.get(id)
      const botId = owner?.botId ?? rt.chatOwners.get(id)
      if (botId === undefined || (owner !== undefined && bots[botId] !== undefined)) continue
      bots[botId] = { since: entry.since, ...doingOf(entry, owner === undefined ? undefined : id), ...(owner ? { roomId: owner.roomId } : {}) }
    }
    for (const [id] of subagentsByParent) {
      const sub = subagentDoingOf(id)
      if (sub === undefined) continue
      const owner = rt.groupOwners.get(id)
      const botId = owner?.botId ?? rt.chatOwners.get(id)
      if (botId === undefined || bots[botId] !== undefined) continue
      bots[botId] = { ...sub, ...(owner ? { roomId: owner.roomId } : {}) }
    }
    for (const job of rt.switchJobs?.() ?? []) {
      if (job.botId === undefined || isQuietEngineSwitch(job)) continue
      const work = { since: job.since, switching: true, ...(job.folder === true ? { folder: true } : {}), ...(job.engine === true ? { engine: true } : {}), ...(job.roomId ? { roomId: job.roomId } : {}) }
      if (job.roomId === undefined) bots[job.botId] = work
      else bots[job.botId] ??= work
    }
    for (const [id, prep] of preparing) {
      if (rt.taskOwners?.has(id)) continue
      const owner = rt.groupOwners.get(id)
      const botId = owner?.botId ?? rt.chatOwners.get(id)
      if (botId === undefined) continue
      const existing = bots[botId]
      if (existing !== undefined && (owner !== undefined || existing.roomId === undefined)) continue
      bots[botId] = {
        since: prep.since,
        tool: 'capabilities',
        ...(owner ? { roomId: owner.roomId } : {}),
      }
    }
    return bots
  }

  const turnsView = () => {
    const turns = Object.fromEntries([...live]
      .filter(([, entry]) => entry.turn !== undefined && entry.since !== undefined && !isQuietHandoff(entry))
      .map(([id, entry]) => [id, entry.since]))
    for (const round of roomProgress.values()) {
      if (!Number.isFinite(round?.startedAt) || round.startedAt <= 0) continue
      const room = rt.roomOf?.(round.roomId)
      const roomSessionId = room ? (rt.sessionOfRoom?.(room) ?? room.id) : round.roomId
      if (roomSessionId && (turns[roomSessionId] === undefined || round.startedAt < turns[roomSessionId])) {
        turns[roomSessionId] = round.startedAt
      }
    }
    return turns
  }

  const steeredView = () => Object.fromEntries([...live]
    .filter(([, entry]) => entry.turn !== undefined && entry.steeredAt !== undefined)
    .map(([id, entry]) => [id, entry.steeredAt]))

  const roomWorkView = () => {
    const speaking = new Set([...roomProgress.values()].flatMap(round => round.slots
      .filter(slot => slot.status === 'speaking').map(slot => `${round.roomId}:${slot.id}`)))
    const rooms = {}
    const add = (roomId, botId, work) => {
      if (rooms[roomId]?.some(item => item.botId === botId)) return
      rooms[roomId] = [...(rooms[roomId] ?? []), { botId, ...work, ...(speaking.has(`${roomId}:${botId}`) ? { speaking: true } : {}) }]
    }
    for (const [id, entry] of live) {
      const owner = rt.groupOwners.get(id)
      if (entry.turn !== undefined && owner !== undefined && !isQuietHandoff(entry)) add(owner.roomId, owner.botId, { since: entry.since, ...doingOf(entry, id) })
    }
    for (const [id] of subagentsByParent) {
      const owner = rt.groupOwners.get(id)
      const sub = owner !== undefined ? subagentDoingOf(id) : undefined
      if (sub !== undefined) add(owner.roomId, owner.botId, sub)
    }
    for (const item of rt.activeRoomTasks?.() ?? []) {
      add(item.roomId, item.botId, { since: item.task.startedAt, tool: 'task', ...(item.task.title ? { note: item.task.title.slice(0, 120) } : {}) })
    }
    for (const job of rt.switchJobs?.() ?? []) {
      if (job.roomId !== undefined && !isQuietEngineSwitch(job)) add(job.roomId, job.botId, { since: job.since, switching: true, ...(job.folder === true ? { folder: true } : {}), ...(job.engine === true ? { engine: true } : {}), ...(job.botId === undefined ? { self: true } : {}) })
    }
    for (const [id, prep] of preparing) {
      const owner = rt.groupOwners.get(id)
      if (owner !== undefined) {
        add(owner.roomId, owner.botId, {
          since: prep.since,
          tool: 'capabilities',
          ...(prep.note ? { note: prep.note } : {}),
        })
      }
    }
    return rooms
  }

  const callDetail = (sessionId, callId, ownerSessionId = sessionId) => {
    let args
    try { args = JSON.parse(live.get(sessionId)?.calls?.get(callId)?.args ?? '{}') } catch { args = {} }
    const first = keys => keys.map(key => args?.[key]).find(value => typeof value === 'string' && value.trim() !== '')
    const redact = rt.groupVaultMask?.(ownerSessionId) ?? (value => value)
    const text = redact(first(['description', 'justification']))
    const code = redact(first(['command', 'cmd', 'file_path', 'path', 'url', 'query']))
    return { ...(text ? { text: text.trim().slice(0, 300) } : {}), ...(code ? { code: code.trim().slice(0, 400) } : {}) }
  }

  const placeOf = (id) => {
    const room = rt.roomOf(rt.groupOwners.get(id)?.roomId ?? rt.taskOwners?.get(id)?.roomId) ?? rt.roomOf(id)
    return room ? `group "${room.name}"` : 'own chat'
  }
  const noteTurnFailure = (id, failure) => {
    rt.noteFailure({
      source: 'turn',
      text: failure.message || 'the model call failed',
      code: failure.code,
      status: failure.status,
      requestId: failure.requestId,
      bot: rt.botOf(rt.selfOf(id))?.name ?? (rt.roomOf(id) ? undefined : 'unknown Bot'),
      where: placeOf(id),
      sessionId: id,
    })
  }

  const rememberFailure = (id, turn, failure, session) => {
    const bot = rt.botOf(rt.selfOf(id))
    if (bot === undefined || turn === undefined) return
    const provider = session?.requestHeader?.()?.config?.provider
    const message = failure.message ? cleanText(failure.message, { redact: rt.redactSecrets }).slice(0, 500) : ''
    const failures = bot.failures ??= {}
    const prev = failures[id]
    const consecutive = prev !== undefined && prev.turn !== turn ? (prev.consecutive ?? 1) + 1 : (prev?.consecutive ?? 1)
    failures[id] = { turn, ...failure, message, consecutive, ...(provider ? { provider } : {}), at: Date.now() }
    const keys = Object.keys(failures)
    if (keys.length > 6) {
      for (const key of keys.sort((a, b) => (failures[a].at ?? 0) - (failures[b].at ?? 0)).slice(0, keys.length - 6)) delete failures[key]
    }
    if (failure.code === INPUT_CONTENT_BLOCKED) {
      const owner = rt.groupOwners.get(id) ?? rt.taskOwners?.get(id) ?? rt.pastOwners?.get(id)
      const room = rt.roomOf(owner?.roomId)
      // The group ledger outlives any member's part. The provider did not identify which line it rejected.
      if (Number.isSafeInteger(room?.seq)) room.memoryReviewBlockedThrough = Math.max(room.memoryReviewBlockedThrough ?? 0, room.seq)
    }
    void rt.save().catch(() => {})
  }
  const forgetFailure = (id) => {
    const bot = rt.botOf(rt.selfOf(id))
    if (bot?.failures?.[id] === undefined) return
    delete bot.failures[id]
    if (Object.keys(bot.failures).length === 0) delete bot.failures
    void rt.save().catch(() => {})
  }

  const noteCutOffTurn = (id, { session, wroteNothing, outputTokens }) => {
    const route = session.requestHeader?.()?.config
    const ref = route?.provider && route?.model ? `${route.provider}/${route.model}` : undefined
    const tokens = rt.sessionTokens?.(session)
    const facts = [
      ref,
      Number.isFinite(tokens) && tokens > 0 ? `${tokens} tokens in` : undefined,
      Number.isFinite(outputTokens) && outputTokens >= 0 ? `${outputTokens} tokens out` : undefined,
    ].filter(Boolean)
    rt.noteFailure({
      level: 'warn',
      source: 'turn',
      code: 'MAX_TOKENS',
      text: `${wroteNothing
        ? 'the turn was cut off at the output limit before it wrote anything'
        : 'the turn was cut off at the output limit, so its answer is not complete'}${facts.length > 0 ? ` (${facts.join(', ')})` : ''}`,
      bot: rt.botOf(rt.selfOf(id))?.name ?? (rt.roomOf(id) ? undefined : 'unknown Bot'),
      where: placeOf(id),
      sessionId: id,
    })
  }

  const blockBot = (id, session, failure) => {
    const bot = rt.botOf(rt.selfOf(id))
    if (bot === undefined || failure?.code === undefined) return false
    const roomId = (rt.groupOwners.get(id) ?? rt.pastOwners?.get(id))?.roomId
    // In a group chat, the member's underlying DSH session is hidden from the user, so
    // automatic pauses (`TURN_PAUSED_SWITCH_LIMIT`, `TURN_PAUSED_LOOP`) must also surface
    // via `bot.blocked` / Inbox so the member never goes silently dark.
    const blocksSession = BLOCKING_CODES.has(failure.code)
      || HOST_BLOCKING_CODES.has(failure.code)
      || (roomId !== undefined && PAUSED_CODES.has(failure.code))
    if (!blocksSession) return false
    if (roomId !== undefined) {
      const room = rt.roomOf(roomId)
      if (room?.sessions?.[bot.id] !== id || !room.members.includes(bot.id) || rt.deletingRooms?.has(roomId)) return false
    }
    const provider = session?.requestHeader?.()?.config?.provider ?? splitRef(bot.appliedModel)?.provider
    bot.blocked = {
      code: failure.code,
      ...(failure.status === undefined ? {} : { status: failure.status }),
      ...(failure.requestId === undefined ? {} : { requestId: failure.requestId }),
      ...(provider ? { provider } : {}),
      sessionId: id,
      ...(roomId === undefined ? {} : { roomId }),
      at: Date.now(),
    }
    void rt.save().catch(() => {})
    return true
  }
  rt.blockBot = blockBot
  const unblockBot = (bot, sessionId, roomId) => {
    const blocked = bot?.blocked
    if (blocked == null || blocked.roomId !== roomId || (roomId !== undefined && blocked.sessionId !== sessionId)) return
    if (blocked.code === 'PART_SWITCH_FAILED' && rt.hasPendingPartSwitch?.(bot.id, blocked.roomId) === true) return
    delete bot.blocked
    void rt.save().catch(() => {})
  }

  // User-initiated dismissal of one or more `bot.blocked` failure notices from Inbox.
  // When `at` is provided, a newer failure (`bot.blocked.at > at`) is never swallowed.
  async function dismissBlocked(input) {
    if (rt.readOnly?.() !== undefined) return { dismissed: [] }
    const list = Array.isArray(input) ? input : [input]
    const dismissed = []
    const seen = new Set()
    for (const entry of list) {
      const botId = typeof entry === 'string' ? entry.trim() : typeof entry?.botId === 'string' ? entry.botId.trim() : ''
      if (botId === '' || seen.has(botId)) continue
      seen.add(botId)
      const bot = rt.botOf(botId)
      if (bot?.blocked == null) continue
      const at = typeof entry === 'object' && entry !== null && typeof entry.at === 'number' && Number.isFinite(entry.at)
        ? entry.at
        : undefined
      if (at !== undefined && Number.isFinite(bot.blocked.at) && bot.blocked.at > at) continue
      const blockedSessionId = typeof bot.blocked.sessionId === 'string' && bot.blocked.sessionId !== ''
        ? bot.blocked.sessionId
        : undefined
      const currentId = typeof rt.chatOf === 'function' ? rt.chatOf(botId) : undefined
      delete bot.blocked
      if (blockedSessionId !== undefined) dropLostUserPrompt(blockedSessionId)
      if (typeof currentId === 'string' && currentId !== '' && currentId !== blockedSessionId) {
        dropLostUserPrompt(currentId)
      }
      dismissed.push(botId)
    }
    if (dismissed.length > 0) await rt.save()
    return { dismissed }
  }

  function unblockBots({ ref, signedIn = false, keyed } = {}) {
    if (rt.readOnly?.() !== undefined) return
    let refs
    try { refs = ref === undefined ? undefined : rt.keyRefs?.() } catch {}
    const fixes = ({ code, provider }) => (signedIn && SIGN_IN_CODES.has(code))
      || (ref !== undefined && KEY_CODES.has(code) && (refs?.get(provider) ?? ref) === ref)
      || (code === 'MISSING_CREDENTIAL' && provider !== undefined && keyed?.has(provider) === true)
    const lifted = Object.values(state.bots ?? {}).filter(bot => bot.blocked != null && fixes(bot.blocked))
    if (lifted.length === 0) return
    for (const bot of lifted) delete bot.blocked
    void rt.save().catch(() => {})
    for (const bot of lifted) void rt.releaseKickoff(bot).catch(error => rt.warn('ds-bot: greeting of %s not sent again: %s', bot.name, error))
  }

  // Per-session runaway guard: tracks consecutive all-error tool steps and repeating
  // identical / 2-step tool call cycles across steps (and across auto part switches).
  const RECENT_CALL_WINDOW = Math.max(REPEAT_TOOL_CALL_PAUSE, REPEAT_TOOL_CYCLE_PAUSE * 2) + 4
  const runawayGuards = new Map()
  const guardOf = (id) => {
    let guard = runawayGuards.get(id)
    if (guard === undefined) {
      guard = { consecutiveErrorSteps: 0, stepTotal: 0, stepErrors: 0, recentCalls: [], errorNotes: [], pauseNote: undefined, pendingArgs: new Map(), ptcChildren: new Map(), checkedStepKey: undefined }
      runawayGuards.set(id, guard)
    }
    return guard
  }
  const clearRunawayGuard = (id) => {
    if (typeof id === 'string' && id !== '') runawayGuards.delete(id)
  }
  const carryRunawayGuard = (fromId, toId) => {
    const prev = runawayGuards.get(fromId)
    if (prev === undefined) return
    runawayGuards.delete(fromId)
    runawayGuards.set(toId, {
      consecutiveErrorSteps: prev.consecutiveErrorSteps,
      stepTotal: prev.stepTotal,
      stepErrors: prev.stepErrors,
      recentCalls: [...prev.recentCalls],
      errorNotes: [...prev.errorNotes],
      pauseNote: prev.pauseNote === undefined ? undefined : { ...prev.pauseNote, tools: [...prev.pauseNote.tools] },
      pendingArgs: new Map(),
      // Per-call child bookkeeping belongs to calls of the old part's steps: they settle
      // there or never, never into the fresh part the carry arms.
      ptcChildren: new Map(),
      checkedStepKey: undefined,
    })
  }
  // Tool-error outcomes that are no tool failure at all, so they must not count toward
  // the consecutive-error loop pause (#3003): the user themselves rejected the call or
  // cancelled its approval card, the call died with an abort (user Stop / computer
  // revoke), or the host self-healed behind the model's back. The repeated-identical-call
  // guard still sees them: their signatures stay in `recentCalls`.
  const NON_RUNAWAY_TOOL_ERROR_CODES = new Set([
    'APPROVAL_REJECTED', // ApprovalError: the user rejected the tool call
    'APPROVAL_CANCELLED', // ApprovalError: the approval card was cancelled
    'ABORTED', // the tool body was aborted mid-flight
    'ABORTED_BEFORE_DISPATCH', // the call never started (cancelled / superseded)
    'CUA_USER_DENIED', // ComputerUseDenied: the user did not allow the app (computer/index.js)
    'CUA_SESSION_RESTARTED', // ComputerUseSessionRestarted: host restarted the driver session (computer/index.js)
    'USER_ACTIVE', // DSH 0.3.0 CUA: user moved mouse / pressed key during system input
    'SYSTEM_INPUT_DENIED', // DSH 0.3.0 CUA: user denied explicit system input
    'SYSTEM_INPUT_APPROVAL_DENIED', // compatibility alias
    'SYSTEM_INPUT_APPROVAL_CANCELLED', // DSH 0.3.0 CUA: system input approval card dismissed
  ])
  const isNonRunawayToolError = (info) => {
    const code = info?.code
    return typeof code === 'string' && NON_RUNAWAY_TOOL_ERROR_CODES.has(code)
  }
  const rawContentText = (content) => (Array.isArray(content) ? content : [])
    .map(part => (part?.type === 'text' && typeof part.text === 'string' ? part.text : ''))
    .join('\n')
  // Decide whether an outer `run_code` CODE_RUN_FAILED result is an uncaught echo of a
  // non-runaway child tool refusal rather than an independent script failure (e.g. the
  // script caught the refusal and then threw ReferenceError or hit a timeout).
  const ptcCodeRunEchoesChildRefusal = (content, childEntry) => {
    const childMessage = typeof childEntry === 'string' ? childEntry : (childEntry?.message ?? '')
    const childTool = typeof childEntry === 'string' ? '' : (childEntry?.tool ?? '')
    const raw = rawContentText(content).trim().replace(/^error:\s*/i, '')
    // `@deepseek-ai/dsh-tool-executor-ptc` formats program failures as:
    // `code run failed (<kind>): <failureText>[\nCaptured output:...][\nFile sandbox:...]`
    const match = /^code run failed \(([^)]+)\):\s*([\s\S]*)$/i.exec(raw)
    if (!match) return false
    const kind = match[1].toLowerCase()
    if (kind !== 'exception' && kind !== 'error') return false
    // Strip captured logs, sandbox footers, and code-mode middle truncation markers
    // (`\n[code-mode: <N> characters omitted...]`) so a caught refusal printed to stdout
    // cannot disguise an independent error, while genuine `maxResultChars` head prefixes
    // remain recognizable.
    let failure = match[2]
    const codeModeCapIdx = failure.indexOf('\n[code-mode: ')
    const cappedByCodeMode = codeModeCapIdx !== -1 && /characters omitted/.test(failure.slice(codeModeCapIdx))
    if (cappedByCodeMode) failure = failure.slice(0, codeModeCapIdx)
    const logsIdx = failure.indexOf('\nCaptured output:\n')
    if (logsIdx !== -1) failure = failure.slice(0, logsIdx)
    const sandboxIdx = failure.indexOf('\nFile sandbox:')
    if (sandboxIdx !== -1) failure = failure.slice(0, sandboxIdx)
    failure = failure.trim()
    if (failure === '') return false
    // Extract the error headline: terminal line for Python tracebacks, or everything
    // before the first JS stack frame (`\n    at ...`).
    let headline
    if (/^Traceback \(most recent call last\):/i.test(failure)) {
      const lines = failure.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
      headline = lines.at(-1) ?? ''
    } else {
      const stackIdx = failure.search(/\r?\n\s+at\s+/)
      headline = (stackIdx === -1 ? failure : failure.slice(0, stackIdx)).replace(/\s+/g, ' ').trim()
    }
    if (headline === '') return false
    const probe = childMessage.slice(0, 80)
    const matchesToolCallBody = (body) => {
      if (body === '') return false
      if (probe === '' || body.startsWith(probe) || body.includes(probe)) return true
      if (!cappedByCodeMode) return false
      if (childMessage.startsWith(body)) return true
      const colonIdx = body.indexOf(':')
      if (colonIdx !== -1) {
        const prefix = body.slice(0, colonIdx).trim()
        const afterColon = body.slice(colonIdx + 1).trim()
        if (afterColon !== '') return childMessage.startsWith(afterColon)
        return childTool !== '' && (prefix === childTool || prefix.endsWith(`"${childTool}" failed`) || prefix.endsWith(childTool))
      }
      // Cut off before the colon inside a very long tool name.
      if (childTool !== '') {
        if (`${childTool}: ${childMessage}`.startsWith(body)) return true
        if (`tool "${childTool}" failed: ${childMessage}`.startsWith(body)) return true
      }
      return false
    }
    const toolCallErr = /^ToolCallError:\s*([\s\S]*)$/.exec(headline)
    if (toolCallErr) {
      return matchesToolCallBody(toolCallErr[1].trim())
    }
    // Without a `ToolCallError:` wrapper, only accept a bare echo whose headline starts
    // with the child refusal message itself (rejecting ReferenceError/TypeError/etc.).
    if (probe !== '' && headline.startsWith(probe)) return true
    if (cappedByCodeMode && probe !== '' && childMessage.startsWith(headline)) return true
    return false
  }
  // One concise line describing why a tool call errored: the durable error info's
  // message is not persisted, so the content text is the only source. It goes into the
  // pause's failure message (logs, diagnostics uploads) and the Continue prompt, so it
  // gets the same credential/path cleaning as turn failure messages.
  const toolErrorReasonOf = (content) => {
    const raw = rawContentText(content)
    if (raw.trim() === '') return undefined
    // Redact secrets BOTH before AND after whitespace collapse: the raw pass catches
    // secrets with consecutive spaces/line breaks, and the post-collapse pass catches
    // space-containing secrets split across adjacent text blocks joined by `\n`.
    const cleaned = cleanText(raw, { redact: rt.redactSecrets, maxLength: Infinity })
    const squashed = cleaned.trim().replace(/^error:\s*/i, '').replace(/\s+/g, ' ').trim()
    if (squashed === '') return undefined
    const reRedacted = cleanText(squashed, { redact: rt.redactSecrets, maxLength: Infinity }).trim()
    if (reRedacted === '') return undefined
    return reRedacted.length > 100 ? `${reRedacted.slice(0, 100)}…` : reRedacted
  }
  const noteGuardError = (guard, tool, reason) => {
    guard.errorNotes.push({ tool, ...(reason === undefined ? {} : { reason }) })
    if (guard.errorNotes.length > 4) guard.errorNotes.shift()
  }
  // What the pause records for the repair card and the Continue prompt: which tools
  // kept failing and the latest concise reason, so a resume does not repeat them blind.
  const pauseNoteOf = (kind, count, errorNotes, cycleTool) => {
    const tools = []
    for (const note of errorNotes) {
      if (!tools.includes(note.tool)) tools.push(note.tool)
    }
    const reason = errorNotes.findLast(note => note.reason !== undefined)?.reason
    return {
      kind,
      count,
      // A repeat/cycle pause names the looping call itself, never a stale error's tool.
      tools: cycleTool !== undefined ? [cycleTool] : tools.slice(0, 3),
      ...(reason === undefined ? {} : { reason }),
    }
  }
  const pauseNoteDetail = (note) => {
    if (note.kind === 'errors') {
      const tools = note.tools.length > 0 ? ` (${note.tools.map(tool => `"${tool}"`).join(', ')})` : ''
      // The reason is untrusted tool error text headed for the model's prompt: quoting
      // it as a JSON string keeps it a data literal instead of words that read as
      // instructions.
      return `the last ${note.count} steps in a row failed with tool errors${tools}${note.reason === undefined ? '' : `, most recently: ${JSON.stringify(note.reason)}`}`
    }
    if (note.kind === 'repeat') return `"${note.tools[0] ?? 'the same tool'}" was called ${note.count} times in a row with identical arguments`
    return `the same 2-step tool cycle repeated ${note.count} times in a row`
  }
  const callSignatureOf = (name, rawArgs) => {
    const text = typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs ?? '')
    return `${name}:${createHash('sha256').update(text).digest('hex').slice(0, 24)}`
  }
  const detectRepeatLoop = (recentCalls) => {
    const len = recentCalls.length
    if (len === 0) return undefined
    const last = recentCalls[len - 1]
    let same = 1
    for (let i = len - 2; i >= 0 && recentCalls[i] === last; i -= 1) same += 1
    if (same >= REPEAT_TOOL_CALL_PAUSE) return { kind: 'repeat', count: same, tool: last.split(':')[0] || 'tool' }
    if (len >= 4) {
      const prev = recentCalls[len - 2]
      if (prev !== last) {
        let pairs = 1
        for (let i = len - 3; i >= 1; i -= 2) {
          if (recentCalls[i] === last && recentCalls[i - 1] === prev) pairs += 1
          else break
        }
        if (pairs >= REPEAT_TOOL_CYCLE_PAUSE) return { kind: 'cycle2', count: pairs, tool: last.split(':')[0] || 'tool' }
      }
    }
    return undefined
  }
  const checkRunawayBeforeStep = (agent, payload) => {
    const id = agent?.id
    if (typeof id !== 'string' || payload?.signal?.aborted || !rt.isBotSession(id)) return
    const guard = runawayGuards.get(id)
    if (guard === undefined) return
    const stepKey = `${payload?.turn ?? ''}:${payload?.step ?? ''}`
    if (guard.checkedStepKey === stepKey) return
    guard.checkedStepKey = stepKey
    if (guard.stepTotal > 0) {
      // The error notes describe the live streak only: a step with any real success
      // ends it and drops the notes with it.
      if (guard.stepErrors === guard.stepTotal) guard.consecutiveErrorSteps += 1
      else {
        guard.consecutiveErrorSteps = 0
        guard.errorNotes.length = 0
      }
      guard.stepTotal = 0
      guard.stepErrors = 0
    }
    if (guard.consecutiveErrorSteps >= CONSECUTIVE_TOOL_ERROR_PAUSE) {
      const count = guard.consecutiveErrorSteps
      guard.pauseNote = pauseNoteOf('errors', count, guard.errorNotes)
      guard.consecutiveErrorSteps = 0
      guard.recentCalls.length = 0
      guard.errorNotes.length = 0
      guard.pendingArgs.clear()
      guard.ptcChildren.clear()
      rt.warn('ds-bot: pausing %s after %d consecutive tool-error steps', id, count)
      const note = guard.pauseNote
      const toolsClause = note.tools.length > 0 ? ` — the failing tools included ${note.tools.map(tool => `"${tool}"`).join(', ')}` : ''
      const reasonClause = note.reason === undefined ? '' : `, most recently: ${note.reason}`
      throw new LlmError(`Paused after ${count} consecutive tool-error steps${toolsClause}${reasonClause}. Reply with guidance or click Continue to resume.`, 'TURN_PAUSED_LOOP')
    }
    const repeat = detectRepeatLoop(guard.recentCalls)
    if (repeat !== undefined) {
      guard.pauseNote = pauseNoteOf(repeat.kind, repeat.count, guard.errorNotes, repeat.tool)
      guard.consecutiveErrorSteps = 0
      guard.recentCalls.length = 0
      guard.errorNotes.length = 0
      guard.pendingArgs.clear()
      guard.ptcChildren.clear()
      const msg = repeat.kind === 'repeat'
        ? `Paused after calling "${repeat.tool}" ${repeat.count} times in a row with identical arguments. Reply with guidance or click Continue to resume.`
        : `Paused after repeating the same 2-step tool cycle ${repeat.count} times in a row. Reply with guidance or click Continue to resume.`
      rt.warn('ds-bot: pausing %s (%s)', id, msg)
      throw new LlmError(msg, 'TURN_PAUSED_LOOP')
    }
  }

  // The repair card's Retry. A greeting that failed goes out again; otherwise the Bot
  // answers the user's last message, which is not sent again. A greeting on its way, or
  // a turn under way in the Bot's chat, answers already: a turn on top answers twice.
  async function resumeBot(bot, { sessionId, roomId } = {}) {
    if (rt.readOnly?.() !== undefined) return
    const currentId = rt.chatOf(bot.id)
    const blocked = bot.blocked
    const targetId = sessionId ?? (roomId === undefined || roomId === blocked?.roomId ? blocked?.sessionId : undefined)
    const targetRoom = roomId ?? rt.groupOwners.get(targetId)?.roomId
      ?? (sessionId === undefined ? blocked?.roomId : undefined)
    if (targetRoom !== undefined) {
      const room = rt.roomOf(targetRoom)
      const currentRoomSession = room?.sessions?.[bot.id]
      const targetIsPendingSwitch = typeof targetId === 'string' && targetId !== ''
        && rt.state?.switching?.[targetId]?.botId === bot.id
        && rt.state?.switching?.[targetId]?.roomId === targetRoom
        && rt.state?.switching?.[targetId]?.archiveOnly !== true
        && rt.state?.switching?.[targetId]?.orphanOnly !== true
      const pendingPartSwitch = room !== undefined
        && !rt.deletingRooms?.has(targetRoom)
        && room.members.includes(bot.id)
        && currentRoomSession === undefined
        && rt.hasPendingPartSwitch?.(bot.id, targetRoom) === true
        && (targetId === undefined || targetIsPendingSwitch)
      let memberSession = targetIsPendingSwitch && currentRoomSession !== undefined
        ? currentRoomSession
        : (targetId ?? currentRoomSession)
      const checkLiveGroupMember = (expectedSession) => {
        if (rt.readOnly?.() !== undefined) return undefined
        const liveRoom = rt.roomOf(targetRoom)
        const liveBot = rt.botOf(bot.id)
        if (liveRoom === undefined || liveRoom !== room || liveBot === undefined || liveBot !== bot
          || rt.deletingRooms?.has(targetRoom)
          || !liveRoom.members.includes(liveBot.id)) {
          return undefined
        }
        if (expectedSession !== undefined && liveRoom.sessions?.[liveBot.id] !== expectedSession) {
          return undefined
        }
        return { liveRoom, liveBot }
      }
      if (pendingPartSwitch) {
        if (typeof rt.ensureGroupMemberSession !== 'function') return
        const ensured = await rt.ensureGroupMemberSession(room, bot)
        memberSession = ensured?.id
        if (memberSession === undefined) return
        const liveAfterEnsure = checkLiveGroupMember(memberSession)
        if (liveAfterEnsure === undefined) return
        if (liveAfterEnsure.liveBot.blocked?.roomId === targetRoom
          && liveAfterEnsure.liveBot.blocked.code === 'PART_SWITCH_FAILED'
          && liveAfterEnsure.liveBot.blocked.sessionId !== memberSession) {
          liveAfterEnsure.liveBot.blocked = { ...liveAfterEnsure.liveBot.blocked, sessionId: memberSession }
          await rt.save().catch(() => {})
          if (checkLiveGroupMember(memberSession) === undefined) return
        }
      } else if (room === undefined || rt.deletingRooms?.has(targetRoom) || currentRoomSession !== memberSession || memberSession === undefined || !room.members.includes(bot.id)) {
        if (targetId === undefined || blocked?.sessionId === targetId) unblockBot(bot, blocked?.sessionId, targetRoom)
        return
      }
      const partRecovery = await rt.retryStalledPartSwitches?.({ botId: bot.id, roomId: targetRoom, sessionId: memberSession })
      const liveAfterRecovery = checkLiveGroupMember(memberSession)
      if (liveAfterRecovery === undefined) return
      const { liveRoom, liveBot } = liveAfterRecovery
      if (partRecovery?.attempted === true) {
        if (partRecovery.recovered !== true) return
        if (liveBot.blocked?.roomId === targetRoom && HOST_BLOCKING_CODES.has(liveBot.blocked.code)) {
          delete liveBot.blocked
          await rt.save().catch(() => {})
          if (checkLiveGroupMember(memberSession) === undefined) return
        }
        await rt.reconcileWedgedRoomWorks?.(targetRoom, liveBot.id)
        if (checkLiveGroupMember(memberSession) === undefined) return
        void rt.kickScheduler?.({ botId: liveBot.id })?.catch?.(() => {})
        void rt.recoverPendingRoomLedgerDispatches?.(targetRoom)?.catch?.(() => {})
        if (partRecovery.wokeSession !== true) {
          await rt.retryRoomMember(liveRoom, liveBot, memberSession)
        }
        return
      }
      await rt.reconcileWedgedRoomWorks?.(targetRoom, liveBot.id)
      if (checkLiveGroupMember(memberSession) === undefined) return
      await rt.retryRoomMember(liveRoom, liveBot, memberSession)
      return
    }
    if (sessionId !== undefined && sessionId !== currentId) return
    const partRecovery = await rt.retryStalledPartSwitches?.({ botId: bot.id, sessionId: currentId })
    if (rt.readOnly?.() !== undefined || rt.botOf(bot.id) !== bot || rt.chatOf(bot.id) !== currentId) return
    if (partRecovery?.attempted === true) {
      const dmBlockedByOther = blocked?.roomId === undefined && blocked?.code !== undefined && !HOST_BLOCKING_CODES.has(blocked.code)
      const hasForegroundDmFailure = dmBlockedByOther || bot.failures?.[currentId] !== undefined || runawayGuards.has(currentId)
      if (partRecovery.recovered !== true) {
        if (partRecovery.backgroundOnly !== true || !hasForegroundDmFailure) return
      } else {
        if (bot.blocked?.roomId === undefined && HOST_BLOCKING_CODES.has(bot.blocked?.code)) {
          delete bot.blocked
          await rt.save().catch(() => {})
          if (rt.readOnly?.() !== undefined || rt.botOf(bot.id) !== bot || rt.chatOf(bot.id) !== currentId) return
        }
        void rt.kickScheduler?.({ botId: bot.id })?.catch?.(() => {})
        if (partRecovery.wokeSession === true || (partRecovery.backgroundOnly === true && !hasForegroundDmFailure)) return
      }
    }
    // A runaway pause keeps a compact note of what kept failing: the Continue below must
    // carry it to the model or it repeats the same calls and pauses again in a ping-pong
    // (#3003). Read it before the guard clears, then reset the counters for the retry.
    const pauseNote = runawayGuards.get(currentId)?.pauseNote
    clearRunawayGuard(currentId)
    rt.clearAutoSwitchChain?.(currentId)
    rt.clearPartSwitchBackoff?.(currentId)
    rt.clearToolHistoryRecovery?.(currentId)
    if (await rt.releaseKickoff(bot)) return
    if (rt.readOnly?.() !== undefined || rt.botOf(bot.id) !== bot || rt.chatOf(bot.id) !== currentId) return
    if (rt.greetingOut?.(bot.id) || live.get(currentId)?.turn !== undefined) return
    const blockedCode = blocked?.roomId === undefined && !HOST_BLOCKING_CODES.has(blocked?.code) ? blocked?.code : undefined
    const code = blockedCode ?? bot.failures?.[currentId]?.code
    if (!PAUSED_CODES.has(code) && (lostUserPrompts.has(currentId) || lostPromptRecovery.has(currentId))) {
      await withLostPromptRecovery(currentId, async () => {
        const lost = lostUserPrompts.get(currentId)
        if (!Array.isArray(lost) || lost.length === 0) return
        const epoch = lostPromptEpoch.get(currentId) ?? 0
        // Own take does not bump the epoch. dismissBlocked, a real user/message,
        // or sendUser's clear does, and this replay must then stop.
        lostUserPrompts.delete(currentId)
        const stillHeld = () => (lostPromptEpoch.get(currentId) ?? 0) === epoch
          && rt.readOnly?.() === undefined
          && rt.botOf(bot.id) === bot
          && rt.chatOf(bot.id) === currentId
        const replayRpcIds = new Set()
        const dispatchedReplayRpcIds = new Set()
        let nextIndex = 0
        let keptPartialTail = false
        try {
          await rt.ensureCapabilities?.(currentId)
          if (!stillHeld()) return
          const agent = await rt.resolveAgent(currentId)
          if (!stillHeld()) return
          const reissued = []
          for (; nextIndex < lost.length; nextIndex += 1) {
            if (!stillHeld()) break
            const item = lost[nextIndex]
            if (typeof item.rpcId === 'string' && item.rpcId !== '') {
              const admitted = await rt.isAdmittedForSend?.({ ref: bot, sessionId: currentId, requestId: item.rpcId, callerSupplied: true })
              if (!stillHeld()) break
              if (admitted === true) continue
            }
            const freshRpcId = randomUUID()
            replayRpcIds.add(freshRpcId)
            replayingLostRpcIds.set(freshRpcId, currentId)
            await Promise.resolve(agent.followup(createUserMessage({
              content: item.content,
              source: { kind: 'user', rpcId: freshRpcId },
            })))
            dispatchedReplayRpcIds.add(freshRpcId)
            if (typeof item.rpcId === 'string' && item.rpcId !== '') {
              rt.noteReissuedPrompt?.(currentId, item.rpcId, freshRpcId)
              rt.noteSendPrompted?.(currentId, freshRpcId)
              reissued.push([item.rpcId, freshRpcId])
            }
          }
          const confirmedIds = new Set()
          for (const [fromRpcId, toRpcId] of reissued) {
            const persisted = await rt.waitForUserMessagePersisted?.(currentId, toRpcId)
            if (persisted !== true) continue
            const chain = rt.collectReissuedSourceIds?.(currentId, toRpcId) ?? [toRpcId]
            if (!chain.includes(fromRpcId)) chain.push(fromRpcId)
            for (const requestId of chain) {
              if (typeof requestId !== 'string' || requestId === '' || confirmedIds.has(requestId)) continue
              confirmedIds.add(requestId)
              rt.publishFeed?.('send-confirmed', {
                requestId,
                sessionId: currentId,
                chatId: bot.id,
                recovered: true,
              })
            }
          }
        } catch (error) {
          const remaining = lost.slice(nextIndex)
          if (remaining.length > 0 && !lostUserPrompts.has(currentId) && stillHeld()) {
            rememberLostUserPrompt(currentId, remaining)
            keptPartialTail = true
          }
          throw error
        } finally {
          for (const rpcId of replayRpcIds) {
            if (!keptPartialTail || !dispatchedReplayRpcIds.has(rpcId)) replayingLostRpcIds.delete(rpcId)
          }
        }
      })
      return
    }
    const text = PAUSED_CODES.has(code)
      ? (pauseNote === undefined || code !== 'TURN_PAUSED_LOOP'
          ? 'Your last turn was automatically paused to prevent a runaway loop, and the user clicked Continue. Re-evaluate your approach before repeating the same tool calls, then carry on.'
          : `Your last turn was automatically paused to prevent a runaway loop, and the user clicked Continue. The pause was triggered because ${pauseNoteDetail(pauseNote)}. Do not repeat that approach: change the parameters or the tool, try another way toward the goal, or explain to the user what is blocking you instead of calling the same failing tools again.`)
      : `Your last turn failed${code ? ` (${code})` : ''} and the user has fixed it. Answer the user's last unanswered message.`
    await rt.deliver({
      toId: bot.id,
      role: 'continue',
      text,
    })
  }
  ctx.on?.('subagent/start', function (info) {
    const childId = info?.id
    if (typeof childId !== 'string' || childId === '' || stoppedSubagents.has(childId)) return
    const parentId = carrierKeyOf(this)?.session?.id
      ?? subagentParent.get(childId)
      ?? ctx.get?.('agents')?.get?.(childId)?.session?.header?.parentSession
      ?? [...live.entries()].find(([, entry]) => [...(entry.calls?.values() ?? [])].some(call => call.name === 'subagent'))?.[0]
    if (parentId === undefined) return
    notedSubagentFailures.delete(childId)
    noteSubagentStart(parentId, childId, undefined)
  })
  ctx.on?.('subagent/end', function (info) {
    const parentId = carrierKeyOf(this)?.session?.id ?? subagentParent.get(info?.id)
    const helper = subagentsByParent.get(parentId)?.get(info?.id)?.label ?? endedSubagentLabels.get(info?.id)
    noteSubagentEnd(info?.id)
    endedSubagentLabels.delete(info?.id)
    const owner = rt.groupOwners.get(parentId)
    if (owner === undefined) return
    if (typeof info?.stopReason === 'string' && info.stopReason !== 'completed'
      && !stoppedSubagentParents.has(parentId) && !stoppedSubagents.has(info.id)) {
      noteSubagentFailure(parentId, info.id, { stopReason: info.stopReason, helper, closing: textOf(info?.lastAssistantMessage) })
    }
    void rt.goalSettled?.(rt.roomOf(owner.roomId)).catch(error => rt.warn('ds-bot: goal settle failed: %s', error))
    void rt.settleRoomReports?.(owner.roomId).catch(error => rt.warn('ds-bot: group report settle failed: %s', error))
  })

  ctx.on('agent/inbox/claimed', ({ agent, message } = {}) => {
    const id = agent?.id ?? agent?.session?.id
    if (id === undefined || !rt.isBotSession(id)) return
    const source = message?.source
    if (source?.kind === 'user' && rt.chatOwners.has(id) && Array.isArray(message?.content) && message.content.length > 0) {
      const rpcId = typeof source.rpcId === 'string' && source.rpcId !== '' ? source.rpcId : undefined
      if (
        source.handoff === true
        || source.principal !== undefined
        || (rpcId !== undefined && (rpcId.startsWith('im:') || rpcId.startsWith('api:')))
      ) return
      const entry = liveOf(id)
      const list = entry.claimedUser ??= []
      if (rpcId === undefined || !list.some(item => item.rpcId === rpcId)) {
        list.push({
          rpcId,
          content: message.content.map(block => (block !== null && typeof block === 'object' ? { ...block } : block)),
        })
      }
      return
    }
    if (source?.kind !== SOURCE_KIND) return
    if (source.coordWorkId !== undefined && (typeof source.exchangeId !== 'string' || source.exchangeId === '')) return
    const entry = liveOf(id)
    const list = entry.claimed ??= []
    if (source.exchangeId !== undefined && list.some(item => item.exchangeId === source.exchangeId)) return
    list.push(source)
  })

  // Forward-progress session events that prove a group member turn is still alive
  // and should reset ROOM_REPLY_TIMEOUT_MS. Bookkeeping and retry events (`llm/retry`,
  // `assistant/attempt`, `agent/inbox/spliced`, `turn/start`, `step/start`) must not
  // keep resetting the timeout while a provider stream is stalled.
  const ROOM_PROGRESS_EVENTS = new Set([
    'assistant/message',
    'tool/call',
    'tool/ptc-dispatch-start',
    'tool/ptc-dispatch',
    'tool/result',
    'subagent/catalog',
    'deliverables/presented',
  ])
  const ROOM_STREAM_PROGRESS_TYPES = new Set([
    'block-start',
    'block-end',
    'text-delta',
    'reasoning-delta',
    'tool-call-delta',
  ])
  const ROOM_STREAM_TOUCH_INTERVAL_MS = 5_000
  const lastRoomStreamTouch = new Map()
  ctx.on?.('agent/assistant-stream', ({ agent, frame } = {}) => {
    const id = agent?.id
    if (id === undefined || frame?.type !== 'chunk' || !rt.groupOwners.has(id)) return
    if (!ROOM_STREAM_PROGRESS_TYPES.has(frame.chunk?.type)) return
    const now = Date.now()
    if (now - (lastRoomStreamTouch.get(id) ?? 0) < ROOM_STREAM_TOUCH_INTERVAL_MS) return
    lastRoomStreamTouch.set(id, now)
    rt.touchRoomTurn?.(id)
  })

  ctx.on('session/event', (session, event) => {
    const id = session?.id
    if (id === undefined) return
    const ownerComposer = event.type === 'user/message' && rt.takeOwnerComposerPrompt?.(id, event.data?.source?.rpcId) === true
    const switchedEnd = event.type === 'turn/end' && live.get(id)?.switched === true && rt.pastOwners?.has(id)
    // A DSH Agent's plain Session is only watched for its running turn, for the phone's Stop.
    if (rt.agentOf?.(id) !== undefined && !rt.isBotSession(id)) {
      if (event.type === 'turn/start') {
        Object.assign(liveOf(id), { turn: event.data?.turn, since: event.time ?? Date.now() })
        bumpTurnGen(id)
      } else if (event.type === 'turn/end' && live.delete(id)) setActivity(id, undefined)
      return
    }
    if (!rt.isBotSession(id) && !rt.roomOf(id) && !switchedEnd) {
      if (live.delete(id)) setActivity(id, undefined)
      return
    }
    const entry = liveOf(id)
    if (rt.groupOwners.has(id) && ROOM_PROGRESS_EVENTS.has(event.type)) rt.touchRoomTurn?.(id)
    if (event.type === 'turn/end') lastRoomStreamTouch.delete(id)
    switch (event.type) {
      case 'job/registered': {
        const { owner, jobId, toolCall } = event.data ?? {}
        if (owner !== id || !rt.groupOwners.has(id) || entry.turn === undefined || typeof jobId !== 'string'
          || !entry.calls?.has(toolCall?.rootCallId ?? toolCall?.callId)) break
        let jobTurns = roomJobTurns.get(id)
        if (jobTurns === undefined) roomJobTurns.set(id, jobTurns = new Map())
        jobTurns.set(jobId, entry.turn)
        if (jobTurns.size > STOPPED_KEPT) jobTurns.delete(jobTurns.keys().next().value)
        break
      }
      case 'subagent/catalog': {
        const childId = event.data?.childId
        const label = typeof event.data?.label === 'string' ? event.data.label.trim() : undefined
        noteSubagentStart(id, childId, label, event.time ?? Date.now())
        break
      }
      case 'tool/call': {
        const name = String(event.data?.name ?? '')
        const callId = event.data?.callId
        const rawArgs = String(event.data?.arguments ?? '')
        startCall(id, entry, callId, name, rawArgs, event.seq, event.time)
        // A program is as quick as the tools it runs, so its sub-calls decide `worked`;
        // still track `run_code` / `cua_run_code` in `pendingArgs` so repeated failing programs pause.
        if (PROGRAM_TOOLS.has(name)) {
          if (callId !== undefined) {
            guardOf(id).pendingArgs.set(callId, { name, sig: callSignatureOf(name, rawArgs), program: true })
          }
          break
        }
        entry.toolCount = (entry.toolCount ?? 0) + 1
        if (name !== '') (entry.toolNames ??= []).push(name)
        if (USER_UI_TOOLS.has(name)) entry.uiToolCount = (entry.uiToolCount ?? 0) + 1
        if (callId !== undefined) {
          guardOf(id).pendingArgs.set(callId, { name, sig: callSignatureOf(name, rawArgs), program: false })
        }
        // Starting a work tool only arms the 15s group grace timer; clearing idle streaks
        // and marking worked wait until `tool/result` succeeds without error.
        if (isWorkTool(name) && rt.groupOwners.has(id)) rt.touchRoomWorkGrace?.(id, name)
        break
      }
      case 'tool/ptc-dispatch-start': {
        const name = String(event.data?.name ?? '')
        const subCallId = event.data?.subCallId
        const rawArgs = JSON.stringify(event.data?.arguments ?? {})
        startCall(id, entry, subCallId, name, rawArgs, undefined, event.time)
        entry.toolCount = (entry.toolCount ?? 0) + 1
        if (name !== '') (entry.toolNames ??= []).push(name)
        if (USER_UI_TOOLS.has(name)) entry.uiToolCount = (entry.uiToolCount ?? 0) + 1
        if (subCallId !== undefined) {
          guardOf(id).pendingArgs.set(subCallId, { name, sig: callSignatureOf(name, rawArgs) })
        }
        if (isWorkTool(name) && rt.groupOwners.has(id)) rt.touchRoomWorkGrace?.(id, name)
        break
      }
      case 'tool/ptc-dispatch': {
        const subCallId = event.data?.subCallId
        endCall(id, entry, subCallId)
        const guard = runawayGuards.get(id)
        const meta = guard?.pendingArgs.get(subCallId)
        if (meta !== undefined) {
          guard.pendingArgs.delete(subCallId)
          const isError = event.data?.isError === true || event.data?.ok === false || event.data?.error !== undefined
          // User-driven refusals, aborts and the host's own recovery envelopes are
          // neutral for the error streak: they neither count as failures nor reset it.
          const nonRunaway = isError && isNonRunawayToolError(event.data?.error)
          // The real dsh-tool-executor-ptc rethrows a child's refusal into the script,
          // so the parent `run_code` then fails with a generic CODE_RUN_FAILED. Track
          // per-parent child outcomes so the outer result can tell a failure the user
          // caused from one the program caused (#3003).
          const parentCallId = event.data?.parentCallId
          if (isError && typeof parentCallId === 'string') {
            let children = guard.ptcChildren.get(parentCallId)
            if (children === undefined) {
              guard.ptcChildren.set(parentCallId, children = { realError: false, lastFailingNonRunaway: false, nonRunawayMessages: [] })
            }
            if (!nonRunaway) children.realError = true
            children.lastFailingNonRunaway = nonRunaway
            if (nonRunaway) {
              const childMsg = rawContentText(event.data?.content).trim().replace(/^error:\s*/i, '').replace(/\s+/g, ' ').trim()
              children.nonRunawayMessages.push({ message: childMsg, tool: meta.name ?? '' })
            }
          }
          if (!nonRunaway) {
            guard.stepTotal += 1
            if (isError) {
              guard.stepErrors += 1
              noteGuardError(guard, meta.name, toolErrorReasonOf(event.data?.content))
            }
          }
          if (!isError && isWorkTool(meta.name)) {
            entry.workToolCount = (entry.workToolCount ?? 0) + 1
            const activeWork = rt.workOf?.(entry.info)
            if (activeWork !== undefined && rt.ownsWork?.(rt.selfOf(id), activeWork)) rt.markWorkWorked?.(activeWork)
            const taskWork = rt.taskBySession?.(id)?.task?.workId
            if (taskWork !== undefined) rt.markWorkWorked?.(taskWork)
            if (rt.groupOwners.has(id)) {
              rt.workRoomTurn?.(id, meta.name)
              rt.markRoomReportsWorked?.(rt.groupOwners.get(id).roomId, rt.selfOf(id))
            }
            const taskOwner = rt.taskOwners?.get(id)
            if (taskOwner?.roomId !== undefined) rt.markRoomReportsWorked?.(taskOwner.roomId, taskOwner.botId)
          }
        }
        break
      }
      case 'tool/result': {
        // Ignore compaction/pruning replacement records appended later for already-settled calls.
        if (event.surfaceOp === 'replace' || event.surfaceOp?.op === 'replace') break
        const message = event.data?.message
        const callId = message?.toolCallId ?? message?.source?.callId ?? event.data?.callId
        endCall(id, entry, callId)
        const guard = runawayGuards.get(id)
        const meta = guard?.pendingArgs.get(callId)
        if (meta !== undefined) {
          guard.pendingArgs.delete(callId)
          const isError = message?.isError === true || event.data?.isError === true || event.data?.error !== undefined
          // User-driven refusals, aborts and the host's own recovery envelopes are
          // neutral for the error streak (#3003): neither failures nor successes.
          const nonRunaway = isError && isNonRunawayToolError(event.data?.error)
          const reason = isError && !nonRunaway ? toolErrorReasonOf(message?.content) : undefined
          if (meta.program) {
            // Only failed `run_code` executions (e.g. syntax/sandbox errors with no sub-calls)
            // feed step error counts; successful programs are accounted for by their sub-calls.
            // Always record the top-level `run_code` signature for cross-step repeat detection
            // while avoiding polluting `recentCalls` with legitimate loops inside a single script.
            // A CODE_RUN_FAILED whose children never failed for real and whose last failing
            // child was a neutral user-driven refusal is the refusal's echo, not a program
            // failure: it stays neutral too, while real child errors keep it an error step.
            const children = guard.ptcChildren.get(callId)
            guard.ptcChildren.delete(callId)
            const neutralProgramFailure = isError && !nonRunaway
              && event.data?.error?.code === 'CODE_RUN_FAILED'
              && children !== undefined && children.realError === false && children.lastFailingNonRunaway === true
              && children.nonRunawayMessages.some(msg => ptcCodeRunEchoesChildRefusal(message?.content, msg))
            if (isError && !nonRunaway && !neutralProgramFailure) {
              guard.stepTotal += 1
              guard.stepErrors += 1
              noteGuardError(guard, meta.name, reason)
            }
            guard.recentCalls.push(meta.sig)
            if (guard.recentCalls.length > RECENT_CALL_WINDOW) guard.recentCalls.shift()
          } else {
            guard.ptcChildren.delete(callId)
            if (!nonRunaway) {
              guard.stepTotal += 1
              if (isError) {
                guard.stepErrors += 1
                noteGuardError(guard, meta.name, reason)
              }
            }
            if (!isError && isWorkTool(meta.name)) {
              entry.workToolCount = (entry.workToolCount ?? 0) + 1
              const activeWork = rt.workOf?.(entry.info)
              if (activeWork !== undefined && rt.ownsWork?.(rt.selfOf(id), activeWork)) rt.markWorkWorked?.(activeWork)
              const taskWork = rt.taskBySession?.(id)?.task?.workId
              if (taskWork !== undefined) rt.markWorkWorked?.(taskWork)
              if (rt.groupOwners.has(id)) {
                rt.workRoomTurn?.(id, meta.name)
                rt.markRoomReportsWorked?.(rt.groupOwners.get(id).roomId, rt.selfOf(id))
              }
              const taskOwner = rt.taskOwners?.get(id)
              if (taskOwner?.roomId !== undefined) rt.markRoomReportsWorked?.(taskOwner.roomId, taskOwner.botId)
            }
            guard.recentCalls.push(meta.sig)
            if (guard.recentCalls.length > RECENT_CALL_WINDOW) guard.recentCalls.shift()
          }
        }
        break
      }
      case 'turn/start': {
        // A model that could not be applied before is tried again now that a turn has
        // proved its Session can be reached; the first try may have come too early (#1937).
        if (rt.readOnly?.() === undefined) void rt.retryModel?.(rt.selfOf?.(id))
        const quietStart = entry.pending === undefined && entry.carry === undefined && entry.pendingUserInput !== true && hasQuietEngineSwitchFor(id)
        if (!quietStart) setActivity(id, 'thinking')
        entry.turn = event.data.turn
        bumpTurnGen(id)
        recordTurn(id, event.data?.turn)
        entry.since = event.time ?? Date.now()
        entry.quietHandoffPending = quietStart
        entry.texts = []
        entry.shown = 0
        entry.local = false
        entry.localProgress = undefined
        entry.step = undefined
        entry.info = undefined
        entry.toolCount = 0
        entry.toolNames = []
        entry.localSideEffectTools = 0
        entry.workToolCount = 0
        entry.uiToolCount = 0
        entry.localDoing = undefined
        entry.usage = undefined
        entry.suppressedSubagent = false
        entry.suppressedToolJobs = false
        entry.switched = false
        entry.lastSwitched = false
        entry.askedBackWork = undefined
        entry.lastAskedBackWork = undefined
        entry.claimed = []
        entry.claimedUser = []
        entry.replayingLostTurn = false
        entry.joined = []
        entry.later = []
        entry.retrying = false
        entry.answers = false
        entry.opened = false
        entry.userInput = entry.pendingUserInput === true
        entry.pendingUserInput = false
        entry.steeredAt = undefined
        entry.carried = false
        const claimedPending = entry.pending
        const claimedPendingText = entry.pendingText
        const claimedPendingImages = entry.pendingImages
        const claimedPendingFiles = entry.pendingFiles
        if (claimedPending !== undefined) {
          claimTrigger(id, entry, claimedPending)
          entry.pending = undefined
          entry.pendingText = undefined
          entry.pendingImages = undefined
          entry.pendingFiles = undefined
          if (isQuietHandoff(entry)) setActivity(id, undefined)
        }
        if (entry.carry !== undefined) {
          const carry = entry.carry
          entry.carry = undefined
          entry.texts = carry.texts
          entry.shown = carry.shown
          entry.answers = carry.answers
          entry.joined = carry.joined ?? []
          entry.later = carry.later ?? []
          entry.toolCount = carry.toolCount ?? 0
          entry.localSideEffectTools = carry.localSideEffectTools ?? 0
          entry.workToolCount = carry.workToolCount ?? 0
          entry.uiToolCount = carry.uiToolCount ?? 0
          entry.opened = true
          entry.carried = true
          entry.userInput = Boolean(entry.userInput || carry.userInput)
          if (entry.userInput === true && !rt.groupOwners.has(id) && !rt.taskOwners?.has(id)) {
            unmarkExchangeTurn(id, entry.turn)
          }
          if (carry.info !== undefined) claimTrigger(id, entry, carry.info)
          if (carry.info !== undefined && claimedPending !== undefined
            && claimedPending.exchangeId !== carry.info.exchangeId
            && (expectsReply(claimedPending) || claimedPending.role === 'room') && !answersUser(claimedPending)) {
            entry.joined = [...entry.joined, {
              info: claimedPending,
              text: claimedPendingText ?? '',
              ...(claimedPendingImages?.length ? { images: claimedPendingImages } : {}),
              ...(claimedPendingFiles?.length ? { files: claimedPendingFiles } : {}),
            }]
          }
        }
        rt.notifyTurnLifecycle?.({
          type: 'turn/started',
          sessionId: id,
          turn: entry.turn,
          time: entry.since,
        })
        break
      }
      case 'user/message': {
        const source = event.data?.source
        // Forward every user/message (including silent notes with coordNoteSeq) to dsh-adapter
        // before filtering pure context notices so SQLite inbox acks happen at durable commit time.
        rt.notifyTurnLifecycle?.({
          type: 'turn/user-message',
          sessionId: id,
          turn: entry.turn,
          source,
          time: event.time ?? Date.now(),
        })
        if (source?.kind === SOURCE_KIND && typeof source.exchangeId === 'string' && source.exchangeId !== '') {
          rt.forgetDelivery?.(source.exchangeId)
        }
        if (source?.handoff !== true && source?.resume !== true && (source?.kind === 'user' || (source?.kind === SOURCE_KIND && source.role === 'continue'))) {
          clearRunawayGuard(id)
          rt.clearAutoSwitchChain?.(id)
        }
        if (source !== undefined) {
          rt.clearToolHistoryRecovery?.(id, { source, messageId: event.data?.id ?? event.data?.message?.id })
        }
        if (source?.kind === 'user') {
          if (Array.isArray(entry.claimedUser) && entry.claimedUser.length > 0) {
            entry.claimedUser = source.rpcId !== undefined
              ? entry.claimedUser.filter(item => item.rpcId !== source.rpcId)
              : entry.claimedUser.slice(1)
          }
          if (typeof source.rpcId === 'string' && source.rpcId !== '' && replayingLostRpcIds.delete(source.rpcId)) {
            entry.replayingLostTurn = true
          } else {
            dropLostUserPrompt(id)
          }
        }
        if (source?.kind === SOURCE_KIND && Array.isArray(entry.claimed) && entry.claimed.length > 0) {
          if (typeof source.exchangeId === 'string' && source.exchangeId !== '') {
            entry.claimed = entry.claimed.filter(item => item.exchangeId !== source.exchangeId)
          } else {
            const idx = entry.claimed.findIndex(item => typeof item.exchangeId !== 'string' || item.exchangeId === '')
            if (idx !== -1) entry.claimed.splice(idx, 1)
          }
        }
        if (source?.kind === SOURCE_KIND && source.role === 'answer' && source.work !== undefined && source.work === entry.askedBackWork) {
          entry.askedBackWork = undefined
        }
        // Pure context notices inform the model without opening/claiming a turn or expecting a reply.
        if (source?.kind === SOURCE_KIND && (source.role === 'task-handoff' || source.silent === true || source.role === 'note' || source.role === 'cancelled' || source.role === 'stopped')) break
        if (source?.kind === 'subagent-settled' || source?.kind === 'agent-message') {
          const childId = typeof source.senderSessionId === 'string' ? source.senderSessionId : undefined
          if (source.kind === 'subagent-settled' && childId !== undefined) {
            noteSubagentEnd(childId)
            if (rt.groupOwners.has(id)) {
              const roomId = rt.groupOwners.get(id).roomId
              void rt.goalSettled?.(rt.roomOf(roomId)).catch(error => rt.warn('ds-bot: goal settle failed: %s', error))
              void rt.settleRoomReports?.(roomId).catch(error => rt.warn('ds-bot: group report settle failed: %s', error))
            }
          }
          if (stoppedSubagentParents.has(id) || (childId !== undefined && stoppedSubagents.has(childId))) {
            entry.suppressedSubagent = true
            cancelAgentKeepingInbox(id, { kind: 'hook', reason: 'ds-bot/stopped' })
            break
          }
          if (source.kind === 'subagent-settled' && childId !== undefined) {
            const stopReason = noticeStopReason(source, event.data?.content)
            const label = endedSubagentLabels.get(childId)
            endedSubagentLabels.delete(childId)
            if (stopReason !== undefined && rt.groupOwners.has(id)) noteSubagentFailure(id, childId, { stopReason, helper: label })
          }
        } else if (source?.kind === 'tool-jobs') {
          if (isToolJobSuppressed(id, source, event.data?.content, { consume: true })) {
            entry.suppressedToolJobs = true
            cancelAgentKeepingInbox(id, { kind: 'hook', reason: 'ds-bot/stopped' })
            break
          }
        } else if (isWakingWorkSource(source)) {
          stoppedSubagentParents.delete(id)
          clearToolJobSuppression(id)
        }
        const extractRelayPayload = (content) => {
          const blocks = Array.isArray(content) ? content : []
          const text = textOf(blocks).replace(/^\[(?:[^\r\n]*\]\r?\n|[^\]\r\n]*\])/, '')
          const images = blocks.filter(block => block?.type === 'image' && block.attachment !== undefined && !block.offloaded).map(block => block.attachment)
          const files = blocks.filter(block => block?.type === 'file' && block.attachment !== undefined).map(block => block.attachment)
          return { text, ...(images.length > 0 ? { images } : {}), ...(files.length > 0 ? { files } : {}) }
        }
        const bare = info => info?.handoff === true && info.resume !== true
        const opened = entry.opened === true
        if (entry.turn !== undefined && !bare(source)
          && (source?.kind === 'user' || source?.kind === REPLY_KIND || source?.kind === 'schedule' || source?.kind === SOURCE_KIND)) {
          entry.opened = true
        }
        // Only mark a mid-turn steer once the Bot actually reads/commits the
        // user message inside the running turn (never while it still sits unread
        // in inbox['next-step']), so the activity row keeps the previous turn's
        // real elapsed time until the steer takes effect.
        if (entry.turn !== undefined && opened && source?.kind === 'user') {
          entry.steeredAt = event.time ?? Date.now()
        }
        if (entry.turn !== undefined) {
          entry.hadUserMessage = true
          entry.quietHandoffPending = false
        }
        const isHumanUserInput = source?.kind === 'user' || source?.kind === REPLY_KIND
        if (entry.turn !== undefined && (isHumanUserInput || source?.kind === 'schedule' || source?.kind === SOURCE_KIND)) {
          if (bare(source)) {
            if (entry.answers) break
            setActivity(id, undefined)
          } else {
            entry.answers = true
            if (bare(entry.info)) {
              unmarkExchangeTurn(id, entry.turn)
              entry.info = undefined
            } else if (isHumanUserInput && !rt.groupOwners.has(id) && !rt.taskOwners?.has(id)) {
              unmarkExchangeTurn(id, entry.turn)
            }
            if (activity[id] === undefined) setActivity(id, 'thinking')
          }
        } else if (isHumanUserInput && Number.isInteger(event.data?.turn) && !rt.groupOwners.has(id) && !rt.taskOwners?.has(id)) {
          unmarkExchangeTurn(id, event.data.turn)
        }
        if (source?.kind === SOURCE_KIND && source.role === 'post' && rt.roomOf(id)) {
          const roomId = rt.roomOf(id).id
          const files = (Array.isArray(event.data.content) ? event.data.content : []).filter(block => block?.type === 'file' && block.attachment !== undefined).map(block => block.attachment)
          const presented = presentedFiles(source.presented)
          queueRoomMessage(roomId, {
            text: textOf(event.data.content).replace(/^\[Group post from (?:[^\r\n]*\]\r?\n|[^\]\r\n]*\])/, ''),
            ...(files.length > 0 ? { files } : {}),
            ...(presented.length > 0 ? { presented } : {}),
            botId: source.senderSessionId,
            name: source.senderName,
            reportBack: source.reportBack === true,
            ...(source.externalPost === true ? { externalPost: true } : {}),
            ...(source.exchangeId ? { exchangeId: source.exchangeId } : {}),
            ...(source.reportId ? { reportId: source.reportId } : {}),
            ...(source.fromTaskId ? { fromTaskId: source.fromTaskId } : {}),
            ...(source.claims === undefined ? {} : { claims: source.claims }),
            ...(source.changes === undefined ? {} : { changes: source.changes }),
            ...(source.duration === undefined ? {} : { duration: source.duration }),
            ...(source.member ? { member: true } : {}),
            ...(source.mentions ? { mentions: source.mentions } : {}),
            ...(source.route ? { route: source.route } : {}),
            ...(source.sub ? { sub: source.sub } : {}),
            ...(source.late ? { late: true } : {}),
            ...(source.worked ? { worked: true } : {}),
            ...(source.progress ? { progress: true } : {}),
            ...(source.quiet ? { quiet: true } : {}),
            ...(source.failed ? { failed: source.failed } : {}),
            ...(source.resumed ? { resumed: true } : {}),
            ...(source.resumedPause ? { resumedPause: true } : {}),
            ...(Array.isArray(source.resumedWorkIds) ? { resumedWorkIds: source.resumedWorkIds } : {}),
            ...(source.resumeWorkId ? { resumeWorkId: source.resumeWorkId } : {}),
            ...(source.resumeBy ? { resumeBy: source.resumeBy } : {}),
            ...(source.parentWorkId ? { parentWorkId: source.parentWorkId } : {}),
            ...(source.returnAddress ? { returnAddress: source.returnAddress } : {}),
            ...(source.wakeSnapshot !== undefined ? { wakeSnapshot: source.wakeSnapshot } : {}),
            ...(Number.isInteger(source.throughSeq) ? { throughSeq: source.throughSeq } : {}),
            ...(source.via !== undefined ? { via: source.via } : {}),
            ...(source.resultOnly ? { resultOnly: true } : {}),
            ...(source.again ? { again: true } : {}),
            ...(source.stopped ? { stopped: true } : {}),
            ...(source.done ? { done: true } : {}),
            ...(source.askedBy ? { askedBy: source.askedBy } : {}),
            ...(source.batch ? { batch: source.batch } : {}),
            ...(source.batchEnd ? { batchEnd: true } : {}),
            ...(source.explicitDelegate ? { explicitDelegate: true } : {}),
            ...(source.dedupAdmitted === true ? { dedupAdmitted: true } : {}),
            ...(Array.isArray(source.dedupDuplicateIds) ? { dedupDuplicateIds: [...source.dedupDuplicateIds] } : {}),
            ...(typeof source.fullText === 'string' && source.fullText !== '' ? { fullText: source.fullText } : {}),
            ...(source.callerExchangeId ? { callerExchangeId: source.callerExchangeId } : {}),
            ...(source.callerId ? { callerId: source.callerId } : {}),
            ...(source.parentBatchKey ? { parentBatchKey: source.parentBatchKey } : {}),
            ...(source.fromRoomId ? { fromRoomId: source.fromRoomId } : {}),
            ...(source.fromPart ? { fromPart: source.fromPart } : {}),
            ...(source.logged !== undefined ? { logged: source.logged } : {}),
            ...(source.called ? { called: true } : {}),
            ...(Number.isInteger(source.stopGen) ? { stopGen: source.stopGen } : {}),
          })
          rt.roomRelayTaken?.(roomId, source.exchangeId)
        } else if (source?.kind === SOURCE_KIND && source.role === 'kickoff' && rt.roomOf(id)) {
          queueRoomMessage(rt.roomOf(id).id, { text: '', kickoff: true })
        } else if (source?.kind === SOURCE_KIND && source.role === 'goal' && rt.roomOf(id)) {
          const roomId = rt.roomOf(id).id
          queueRoomMessage(roomId, {
            text: textOf(event.data.content).replace(/^\[(?:[^\r\n]*\]\r?\n|[^\]\r\n]*\])/, ''),
            ...(source.exchangeId ? { exchangeId: source.exchangeId } : {}),
            ...(source.goal !== undefined ? { goal: source.goal } : {}),
            ...(source.goalId !== undefined ? { goalId: source.goalId } : {}),
            ...(source.via !== undefined ? { via: source.via } : {}),
          })
          rt.roomRelayTaken?.(roomId, source.exchangeId)
        } else if (source?.kind === SOURCE_KIND) {
          if (Array.isArray(source.joined) && source.joined.length > 0) {
            const existingIds = new Set((entry.joined ?? []).map(item => item?.info?.exchangeId).filter(Boolean))
            const restored = source.joined.filter(item => item?.info?.exchangeId !== undefined && !existingIds.has(item.info.exchangeId))
            if (restored.length > 0) entry.joined = [...(entry.joined ?? []), ...restored]
          }
          const markTaken = () => {
            if (source.work !== undefined && source.replyTo !== undefined) rt.takenWork?.(source.work, source.replyTo)
          }
          if (entry.turn === undefined) {
            markTaken()
            const payload = extractRelayPayload(event.data.content)
            entry.pending = source
            entry.pendingText = payload.text
            entry.pendingImages = payload.images
            entry.pendingFiles = payload.files
          } else if (!opened && !entry.suppressedSubagent && !entry.suppressedToolJobs) {
            markTaken()
            claimTrigger(id, entry, source)
          } else if ((source.role === 'reply' || source.role === 'answer' || source.role === 'ask_back')
            && source.work !== undefined && source.work !== rt.workOf?.(entry.info)
            && !(entry.later ?? []).some(item => item.info.exchangeId === source.exchangeId)) {
            // Arrived mid-turn for a different work than the one currently running:
            // defer handback until the running turn finishes instead of losing it.
            entry.later = [...(entry.later ?? []), { info: source, ...extractRelayPayload(event.data.content) }]
          } else if ((expectsReply(source) || source.role === 'room') && !answersUser(source)
            && source.exchangeId !== entry.info?.exchangeId
            && !(entry.joined ?? []).some(joined => joined.info.exchangeId === source.exchangeId)) {
            // A request that lands inside a running turn is answered in its own hidden turn
            // once the running turn finishes so the sender never receives the wrong turn's text.
            entry.joined = [...(entry.joined ?? []), { info: source, ...extractRelayPayload(event.data.content) }]
          } else {
            markTaken()
          }
        } else if (source?.kind === 'schedule' && rt.roomOf(id)) {
          queueRoomMessage(rt.roomOf(id).id, { text: reminderText(textOf(event.data.content)) })
        } else if (source?.kind === REFERENCE_KIND && rt.roomOf(id)) {
          attachReference(roomInbox.get(rt.roomOf(id).id), source, textOf(event.data.content))
        } else if (source?.kind === 'subagent-settled') {
          const run = rt.subWorkRun?.(source.senderSessionId, new Set())
          if (run !== undefined) {
            const info = { kind: SOURCE_KIND, role: 'reply', work: run.parent, replyTo: run.id, exchangeId: run.id, senderSessionId: source.senderSessionId }
            if (entry.turn === undefined) {
              rt.takenWork?.(run.parent, run.id)
              entry.pending = info
            } else if (entry.info === undefined && !opened) {
              rt.takenWork?.(run.parent, run.id)
              entry.opened = true
              entry.answers = true
              claimTrigger(id, entry, info)
            } else {
              rt.takenWork?.(run.parent, run.id)
            }
          }
        } else if (source?.kind === 'user' || source?.kind === REPLY_KIND) {
          if (source.kind === REPLY_KIND && source.coordDirectContinuation === true
            && typeof source.coordWorkId === 'string' && source.coordWorkId !== '' && entry.info === undefined) {
            entry.info = source
          }
          if (rt.roomOf(id) && source.kind === 'user') {
            const content = Array.isArray(event.data.content) ? event.data.content : []
            const images = content.filter(block => block?.type === 'image' && !block.offloaded).map(block => block.attachment)
            const files = content.filter(block => block?.type === 'file' && block.attachment !== undefined).map(block => block.attachment)
            queueRoomMessage(rt.roomOf(id).id, {
              text: textOf(event.data.content),
              ...(images.length > 0 ? { images } : {}),
              ...(files.length > 0 ? { files } : {}),
              ...(viaOf(source) ? { via: viaOf(source) } : {}),
              ...(typeof source.rpcId === 'string' && source.rpcId.trim() !== '' ? { rpcId: source.rpcId.trim() } : {}),
              // The host identity of the original user message, as the event
              // and the inbox entry share it: the approval review binds
              // ledger lines to their source with it.
              ...(typeof event.data?.id === 'string' ? { messageId: event.data.id } : {}),
              ...(Number.isInteger(event.seq) ? { eventSeq: event.seq, eventSession: id } : {}),
            })
          }
          const own = rt.chatOwners.get(id)
          if (own !== undefined && !rt.taskOwners?.has(id)) {
            // Input in the gap before this session's turn starts is claimed at
            // turn/start (`pendingUserInput`); input inside a live turn unmarks it
            // right away so a human line can never sit in a hidden turn.
            if (entry.turn === undefined) entry.pendingUserInput = true
            else entry.userInput = true
            if (Number.isInteger(entry.turn)) unmarkExchangeTurn(id, entry.turn)
            rt.userWrote(own)
            rt.resetBotLoops?.(own)
          }
          let dropped = false
          const question = state.questions[id]
          if (question !== undefined) {
            rt.closeCard(id, question, 'replied', { session, source, ownerComposer })
            delete state.questions[id]
            dropped = true
          }
          const view = state.views?.[id]
          if (view !== undefined) {
            rt.closeCard(id, view, 'replied', { session, source, ownerComposer })
            delete state.views[id]
            dropped = true
          }
          if (dropped) void rt.save().catch(() => {})
        }
        break
      }
      case 'agent/inbox/spliced': {
        if (rt.roomOf(id)) rt.nudgeRoom?.(rt.roomOf(id).id)
        const insertedList = event.data?.inserted ?? []
        if (insertedList.some(message => isWakingWorkSource(message?.source))) {
          stoppedSubagentParents.delete(id)
          clearToolJobSuppression(id)
        }
        if (stoppedSubagentParents.has(id)) {
          for (const inserted of insertedList) {
            if (inserted?.source?.kind === 'subagent-settled' || stoppedSubagents.has(inserted?.source?.senderSessionId)) {
              const liveAgent = liveAgentInMemory(id)
              if (liveAgent !== undefined) liveAgent.inbox?.remove(inserted.id)
              else void (rt.resolveLiveAgent ?? rt.resolveAgent)(id).then(agent => agent?.inbox?.remove(inserted.id)).catch(() => {})
            }
          }
        }
        for (const inserted of insertedList) {
          if (inserted?.source?.kind === 'tool-jobs' && isToolJobSuppressed(id, inserted.source, inserted.content)) {
            const liveAgent = liveAgentInMemory(id)
            if (liveAgent !== undefined) {
              if (liveAgent.inbox?.remove(inserted.id)) {
                isToolJobSuppressed(id, inserted.source, inserted.content, { consume: true })
              }
            } else if (serviceOf(ctx, 'agents') === undefined) {
              void (rt.resolveLiveAgent ?? rt.resolveAgent)(id).then((agent) => {
                if (agent?.inbox?.remove(inserted.id)) {
                  isToolJobSuppressed(id, inserted.source, inserted.content, { consume: true })
                }
              }).catch(() => {})
            }
          }
        }
        break
      }
      case 'assistant/message': {
        const content = event.data?.message?.content ?? []
        const blocks = Array.isArray(content) ? content : []
        const progress = entry.localProgress
        entry.localProgress = undefined
        const texts = blocks.map(block => block?.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '' ? block.text : '')
        const fullText = textOf(blocks)
        const parts = texts.filter((part, index) => part !== '' && progress?.get(index) !== part)
        const text = parts.join('\n\n').trim()
        const folder = rt.sessionFolder?.(session)
        const localParts = entry.local === true && speaksInGroup(id, entry.info)
          ? parts.map(part => absoluteLinks(part, folder)) : undefined
        const roomParts = localParts === undefined ? undefined : rt.withoutLocalRoomRetryEchoes?.(id, entry.info, localParts) ?? localParts
        const reply = roomParts === undefined ? absoluteLinks(text, folder) : roomParts.join('\n\n').trim()
        const called = blocks.some(block => block?.type === 'tool-call')
        const messageUsage = event.data?.usage ?? usageChunk(event.data?.stream)
        if (messageUsage !== undefined) entry.usage = messageUsage
        if (reply !== '' && reply !== HANDOFF_ACK) {
          ;(entry.texts ??= []).push(reply)
          if (entry.turn !== undefined) showSteps(id, entry, called ? entry.texts.length : entry.texts.length - 1, roomParts)
        }
        entry.lastText = fullText
        entry.lastTextBlock = texts.findLast(Boolean)
        entry.lastRoomParts = roomParts
        entry.lastCalled = called
        // The live doing-line is display-only: reasoning markup a gateway inlined
        // into the text stream never shows in it.
        entry.step = called && text !== HANDOFF_ACK ? stripReasoning(stripWrittenCalls(text)) || undefined : undefined
        break
      }
      case 'turn/end': {
        entry.quietHandoffPending = false
        setActivity(id, undefined)
        const cut = entry.cut
        entry.cut = undefined
        const steerCut = cut !== undefined && event.data?.reason?.kind === 'aborted'
          && event.data.reason.reason?.kind === 'hook' && event.data.reason.reason.reason === STEER_CUT
        if (steerCut) {
          entry.carry = { info: entry.info, joined: entry.joined ?? [], later: entry.later ?? [], texts: entry.texts.slice(0, cut.texts), shown: entry.shown, answers: entry.answers, toolCount: entry.toolCount ?? 0, localSideEffectTools: entry.localSideEffectTools ?? 0, workToolCount: entry.workToolCount ?? 0, uiToolCount: entry.uiToolCount ?? 0, userInput: true }
        }
        const info = entry.info
        const joined = entry.joined ?? []
        const later = entry.later ?? []
        const claimed = entry.claimed ?? []
        const claimedUser = entry.claimedUser ?? []
        const replayingLostTurn = entry.replayingLostTurn === true
        const askedBackWork = entry.askedBackWork
        const texts = entry.texts.slice(entry.shown)
        const wroteText = entry.texts.length > 0
        const shown = entry.shown > 0 || (info?.retried === true && promisedOpenings.delete(info.exchangeId))
        const { lastText, lastTextBlock, lastRoomParts, lastCalled } = entry
        const localRoom = entry.local === true && speaksInGroup(id, info)
        const usage = entry.usage
        const toolCount = entry.toolCount ?? 0
        const toolNames = entry.toolNames ?? []
        const localSideEffectTools = entry.localSideEffectTools ?? 0
        const workToolCount = entry.workToolCount ?? 0
        const uiToolCount = entry.uiToolCount ?? 0
        const suppressedSubagent = entry.suppressedSubagent === true
        const suppressedToolJobs = entry.suppressedToolJobs === true
        const hadUserMessage = entry.hadUserMessage === true
        const userInput = entry.userInput === true
        const switched = entry.switched === true
        const overflowFailure = entry.overflowFailure === true
        const watched = entry.turn !== undefined
        const turn = Number.isInteger(event.data?.turn) ? event.data.turn : entry.turn
        const since = entry.since
        entry.turn = undefined
        entry.info = undefined
        entry.texts = []
        entry.shown = 0
        entry.local = false
        entry.localProgress = undefined
        entry.step = undefined
        entry.toolCount = 0
        entry.toolNames = []
        entry.localSideEffectTools = 0
        entry.workToolCount = 0
        entry.uiToolCount = 0
        entry.suppressedSubagent = false
        entry.suppressedToolJobs = false
        entry.hadUserMessage = false
        entry.userInput = false
        entry.switched = false
        entry.overflowFailure = false
        entry.lastSwitched = switched
        entry.askedBackWork = undefined
        entry.lastAskedBackWork = askedBackWork
        entry.claimed = []
        entry.claimedUser = []
        entry.replayingLostTurn = false
        entry.joined = []
        entry.later = []
        entry.since = undefined
        entry.steeredAt = undefined
        entry.tool = undefined
        entry.localDoing = undefined
        entry.calls = undefined
        entry.lastText = undefined
        entry.lastTextBlock = undefined
        entry.lastRoomParts = undefined
        entry.lastCalled = undefined
        entry.usage = undefined
        if (steerCut) {
          rt.dropRoomStepEcho?.(id)
          rt.clearGroupPresented?.(id)
          break
        }
        const reason = event.data?.reason
        const rawFailure = reason?.kind === 'error' && !switched ? turnFailure(reason.error ?? reason.failure) : undefined
        const failure = rawFailure !== undefined && overflowFailure
          ? { ...rawFailure, code: rawFailure.code === REQUEST_TOO_LARGE ? REQUEST_TOO_LARGE : 'CONTEXT_WINDOW_EXCEEDED' }
          : rawFailure
        const claimedRoomSources = claimed.filter(source => source?.role === 'room' && source.exchangeId !== info?.exchangeId)
        const settleUncommittedClaimedRoom = (sources, { fail = false } = {}) => {
          for (const source of sources) {
            if (source.exchangeId === undefined) continue
            stoppedRoomTurns.delete(source.exchangeId)
            const waiter = roomWaiters.get(source.exchangeId)
            if (waiter?.sessionId === id) {
              roomWaiters.delete(source.exchangeId)
              if (fail) waiter.fail(failure)
              else waiter.resolve(null)
            } else if (waiter === undefined) {
              rt.finishLateRoomExchange?.(source.exchangeId)
              rt.settleUnadmittedRoomCall?.(id, source, fail ? failure : undefined)
            }
          }
        }
        if (!switched) {
          for (const source of claimed) {
            if (typeof source?.exchangeId === 'string' && source.exchangeId !== '') {
              rt.forgetDelivery?.(source.exchangeId)
            }
          }
        }
        const suppressed = suppressedSubagent || suppressedToolJobs
        if (suppressed) {
          rt.dropRoomStepEcho?.(id)
          rt.clearGroupPresented?.(id)
          // Joined and later items are redelivered on their own and do not close this
          // turn's room info or pre-step claimed room sources.
          if (!switched) {
            settleUncommittedClaimedRoom(
              info?.role === 'room' && info.exchangeId !== undefined
                ? [info, ...claimedRoomSources]
                : claimedRoomSources,
              { fail: failure !== undefined },
            )
          }
          if (joined.length === 0 && later.length === 0) {
            if (rt.groupOwners.has(id)) {
              const roomId = rt.groupOwners.get(id).roomId
              void rt.goalSettled?.(rt.roomOf(roomId)).catch(error => rt.warn('ds-bot: goal settle in %s failed: %s', id, error))
              void rt.settleRoomReports?.(roomId).catch(error => rt.warn('ds-bot: group report settle in %s failed: %s', id, error))
            }
            break
          }
        }
        if (failure !== undefined) noteTurnFailure(id, failure)
        if (failure?.code === 'HOSTED_ENGINE_ROUTE') {
          const config = session.requestHeader?.()?.config
          const ref = config?.provider && config?.model ? `${config.provider}/${config.model}` : undefined
          if (ref !== undefined) void rt.routeRefused(ref, rt.botOf(rt.selfOf(id))).catch(error => rt.warn('ds-bot: %s still failing: %s', ref, error))
        }
        // A turn refused before its request left because the Session's selection names
        // a provider with no adapter, or a model DSH no longer serves, applies the Bot's
        // model again and rewrites that selection, so the next turn can run (#1937).
        if ((failure?.code === 'NO_ADAPTER' || failure?.code === 'UNKNOWN_MODEL') && rt.readOnly?.() === undefined) {
          const bot = rt.botOf(rt.selfOf(id))
          if (bot !== undefined) {
            void Promise.resolve(rt.reapplyModel?.(bot, id))
              .catch(error => rt.warn('ds-bot: model for %s still not applied: %s', bot.name, error))
          } else {
            const room = rt.roomOf?.(id)
            if (room !== undefined) {
              void Promise.resolve(rt.selectRoomSession?.(id, room, { force: true }))
                .catch(error => rt.warn('ds-bot: model for the group Session %s not applied: %s', id, error))
            }
          }
        }
        if (switched) {
          rt.dropRoomStepEcho?.(id)
          break
        }
        const owner = rt.chatOwners.get(id)
        const groupOwner = rt.groupOwners.get(id)
        const cutOff = watched && failure === undefined && reason?.kind === 'max-tokens'
        const route = session.requestHeader?.()?.config
        const outputTokens = Number(usage?.outputTokens)
        const usedBudget = Number.isFinite(outputTokens) && Number(route?.maxTokens) > 0 && outputTokens >= Number(route.maxTokens)
        const wroteNothing = cutOff && !wroteText && !usedBudget
        const premature = cutOff && prematureCutOff(usage, route)
        rt.noteCutOffTurn?.(id, { withoutText: wroteNothing, premature })
        if (cutOff) noteCutOffTurn(id, { session, wroteNothing, ...(premature ? { outputTokens } : {}) })
        if (!suppressed && failure !== undefined) {
          if (claimedUser.length > 0) rememberLostUserPrompt(id, claimedUser)
          const endedGuard = runawayGuards.get(id)
          endedGuard?.pendingArgs.clear()
          endedGuard?.ptcChildren.clear()
          if (watched) rememberFailure(id, turn, failure, session)
          if (blockBot(id, session, failure) && owner !== undefined && info?.role === 'kickoff') rt.holdKickoffAgain(owner)
          if (groupOwner !== undefined) rt.blockTasks?.(groupOwner.roomId, groupOwner.botId, { cause: 'failed', code: failure.code, ...(failure.status ? { status: failure.status } : {}) })
        } else if (!suppressed && (reason?.kind === 'completed' || reason?.kind === 'yielded')) {
          if (!replayingLostTurn) dropLostUserPrompt(id)
          clearRunawayGuard(id)
          rt.clearAutoSwitchChain?.(id, { turn, respectHandoffTurn: true })
          rt.clearToolHistoryRecovery?.(id, { turn, respectHandoffTurn: true })
          forgetFailure(id)
          unblockBot(rt.botOf(rt.selfOf(id)), id, (groupOwner ?? rt.pastOwners?.get(id))?.roomId)
          // Reasoning markup a gateway inlined comes off before the pass test:
          // `<think>…</think>[PASS]` is still a pass, never an unblock signal.
          const rawReply = stripReasoning(texts.join('\n\n').trim())
          const explicitPassOnly = workToolCount === 0 && rawReply !== '' && (/^\s*[[【(（]\s*pass\s*[\]】)）]|^\s*pass\s*[.。!！]?\s*$/i.test(rawReply))
          if (groupOwner !== undefined && info?.resumed === true) rt.blockTasks?.(groupOwner.roomId, groupOwner.botId, { cause: 'restarted' }, since)
          else if (groupOwner !== undefined && !explicitPassOnly) rt.unblockTasks?.(groupOwner.roomId, groupOwner.botId)
          if (owner !== undefined && !rt.taskOwners?.has(id) && (info === undefined || info.role === 'continue' || userInput)) rt.userAnswered(owner)
        } else {
          const guard = runawayGuards.get(id)
          if (guard !== undefined) {
            guard.pendingArgs.clear()
            guard.ptcChildren.clear()
            if (reason?.kind === 'aborted') {
              guard.stepTotal = 0
              guard.stepErrors = 0
            }
          }
        }
        if (owner !== undefined && info?.role === 'kickoff') rt.clearSentKickoff?.(owner)
        const wroteCall = failure === undefined && reason?.kind === 'completed' && lastCalled !== true && writesToolCall(lastText)
        const promisedOnly = !wroteCall && failure === undefined && reason?.kind === 'completed'
          && toolCount === 0 && lastCalled !== true && info?.role === 'room' && !info.resultRef
          && promisesWork(lastText) && !rt.callsRoomMember?.(id, info, lastText)
        const retry = !suppressed && (wroteCall || promisedOnly) && info?.retried !== true && !(info?.role === 'room' && stoppedRoomTurns.has(info.exchangeId))
        const carryRoomSteps = retry && localRoom && info?.exchangeId !== undefined
        const held = rt.groupOwners.has(id) && !carryRoomSteps ? rt.takeRoomSteps?.(id) ?? '' : ''
        entry.retrying = retry
        if (retry) {
          const retryDeliveryKey = hasCoordClaimOnInfo(info)
            ? `coord-retry:${info.coordWorkId}:${randomUUID()}`
            : undefined
          const onRetryFailed = (label, error) => {
            entry.retrying = false
            rt.warn(label, id, error)
            if (error?.delivered === true) {
              // The retry message was already enqueued into the agent before a post-enqueue
              // flush error; retain the active claim and let the queued retry turn settle it.
              return
            }
            if (typeof info?.coordWorkId === 'string' && info.coordWorkId !== '') {
              try {
                const work = rt.coordDb?.getWork?.(info.coordWorkId)
                const claimEvidenceMatches = typeof info.coordClaimToken !== 'string' || info.coordClaimToken === ''
                  || work?.claimToken === info.coordClaimToken
                const deliveryEvidenceMatches = typeof info.coordDeliveryKey !== 'string' || info.coordDeliveryKey === ''
                  || work?.activeDeliveryKey === info.coordDeliveryKey
                  || (retryDeliveryKey !== undefined && work?.activeDeliveryKey === retryDeliveryKey)
                const evidenceMatches = claimEvidenceMatches && deliveryEvidenceMatches
                if (work?.status === 'running' && evidenceMatches) {
                  rt.coordDb?.settleWork?.({
                    workId: info.coordWorkId,
                    outcome: 'failed',
                    force: true,
                    error: { code: error?.code ?? 'coordination/retry_dispatch_failed', message: error?.message ?? String(error) },
                  })
                  void rt.kickScheduler?.().catch(() => {})
                } else if (!evidenceMatches) {
                  // A superseded retry is not the holder of the work's current claim. Its failure
                  // must never yield or otherwise mutate the newer delivery generation.
                  return
                } else if (work && work.status !== 'done' && work.status !== 'failed' && work.status !== 'stopped' && work.claimToken) {
                  rt.coordDb?.yieldWork?.({
                    workId: info.coordWorkId,
                    claimToken: work.claimToken,
                    expectedRevision: work.claimedRevision,
                    expectedInboxSeq: work.claimedInboxSeq,
                  })
                }
              } catch {}
            }
            if (rt.groupOwners.has(id)) {
              void rt.settleRoomReports?.(rt.groupOwners.get(id).roomId).catch(err => rt.warn('ds-bot: group report settle in %s failed: %s', id, err))
            }
          }
          if (promisedOnly) {
            const opening = carryRoomSteps ? lastRoomParts ?? [] : [stripWrittenCalls(lastText ?? '')].filter(Boolean)
            if ((carryRoomSteps && shown) || opening.length > 0) rememberStopped(promisedOpenings, info.exchangeId)
            if (opening.length > 0) void rt.roomStepText?.(id, info, opening, !shown, { local: carryRoomSteps })?.catch(() => {})
            roomWaiters.get(info.exchangeId)?.touch()
            void retryPromisedWork(id, info, { retryDeliveryKey }).catch(error => onRetryFailed('ds-bot: asking %s to run its promised work failed: %s', error))
          } else {
            void retryWrittenCall(id, info, { retryDeliveryKey }).catch(error => onRetryFailed('ds-bot: asking %s to run its written tool call failed: %s', error))
          }
        }
        const replyText = () => {
          const reply = (wroteCall ? texts.map(stripWrittenCalls) : texts).join('\n\n').trim()
          if (wroteCall && reply === '') return 'Tried to run a tool but wrote the call as text, so it did not run.'
          if (cutOff) return reply === '' && wroteText ? CUT_OFF_NOTE : cutOffText(reply)
          return reply
        }
        let echoed = false
        // The turn's group output split into the step narration still held in the
        // debounce buffer and the final reply (#2731). The steps publish strictly
        // before the reply through whichever path settles the turn: a live round
        // waiter takes them synchronously ahead of resolving, a late turn awaits
        // their post before the answer goes out.
        const groupReply = () => {
          echoed = true
          return rt.withRoomSteps?.(id, held, replyText(), { local: localRoom, info, lastTextBlock }) ?? { steps: held, reply: replyText() }
        }
        // In-round delivery of the held steps: the waiter is still live here, so the
        // lines go out as its own step posts — `said`/`posted` count them and they
        // precede the reply the member's turn publishes next.
        const postHeldSteps = (steps) => {
          if (steps === '') return
          try {
            void rt.postRoomStep?.(id, info ?? {}, steps)?.catch?.(error => rt.warn('ds-bot: step lines of %s not posted before the reply: %s', id, error?.message ?? error))
          } catch (error) {
            rt.warn('ds-bot: step lines of %s not posted before the reply: %s', id, error?.message ?? error)
          }
        }
        const name = rt.botOf(rt.selfOf(id))?.name ?? 'The other Bot'
        // Deduplicate per-turn failure notices to the same caller when a `coordWorkId`
        // turn and a steered legacy work fail together under one `failure.requestId`.
        const notifiedFailureCallers = new Set()
        const answer = (source, reply) => {
          if (!expectsReply(source) || answersUser(source)) return
          if (rt.closedWorkOf?.(source.exchangeId)?.status === 'cancelled') return
          if (failure !== undefined) {
            const failureText = `${name} could not answer your message: its model call failed (${failureLine(failure)}). Tell the user if it matters; do not retry right away.`
            const callerKey = typeof failure.requestId === 'string' && failure.requestId !== '' && typeof source.senderSessionId === 'string'
              ? `${source.senderSessionId}\u0000${source.senderRoomId ?? ''}\u0000${source.senderPart ?? ''}`
              : undefined
            if (callerKey !== undefined && notifiedFailureCallers.has(callerKey)) {
              if (typeof source.exchangeId === 'string' && source.exchangeId !== '') {
                rt.closeWork?.(source.exchangeId, name, failureText, { failed: true, error: failure, deliverDirect: true })
              }
              return
            }
            if (callerKey !== undefined) notifiedFailureCallers.add(callerKey)
            tellSender(id, source, failureText, undefined, { failure })
          } else if (reply !== '' || reason?.kind === 'aborted') {
            tellSender(id, source, reply !== '' ? reply : `${name} was stopped before it could answer your message.`, undefined, {
              ...(reason?.kind === 'aborted' ? { aborted: true } : { worked: workToolCount > 0 }),
            })
          }
        }
        const finish = (source, reply) => {
          const work = rt.workOf?.(source)
          if (!rt.ownsWork?.(rt.selfOf(id), work)) return answer(source, reply)
          if (rt.closedWorkOf?.(work)?.status === 'cancelled') return
          const asker = rt.workAsker(work)
          if (failure !== undefined || reason?.kind === 'aborted') return answer(asker, reply)
          const currentState = rt.workStateOf?.(work)
          if (currentState === 'need_input' || currentState === 'paused' || askedBackWork === work) return
          if (rt.waitsWork(work)) return rt.holdWork(work, reply)
          const text = rt.answerText(work, reply, name)
          const opts = { worked: workToolCount > 0 }
          if (text.length <= MESSAGE_INLINE_MAX) return tellSender(id, asker, text, undefined, opts)
          void rt.attachLong(text, `Answer from ${name}.txt`)
            .then(long => tellSender(id, asker, text, long, opts))
            .catch(error => rt.warn('ds-bot: answer from %s not sent: %s', name, error))
        }
        // Silent close-out: only pure Bot-triggered own-chat turns without human
        // input are hidden as whole `exchangeTurns`. Never mark a human or mixed
        // turn as hidden — doing so would erase its tool calls, reasoning, file
        // changes, and deliverables; individual `[PASS]` sentinel blocks are
        // stripped per-block by host projections and the desktop renderer.
        const silentReply = replyText()
        const botTriggeredRole = info?.kind === SOURCE_KIND && !answersUser(info)
          && ['reply', 'report', 'task-report', 'ask_back', 'answer', 'request'].includes(info.role)
        if (!retry && !rt.groupOwners.has(id) && !rt.taskOwners?.has(id)
          && botTriggeredRole && !userInput
          && failure === undefined && (reason?.kind === 'completed' || reason?.kind === 'yielded')
          && uiToolCount === 0
          && state.questions?.[id] === undefined
          && state.views?.[id] === undefined
          && isSilentTurnText(silentReply)) {
          markExchangeTurn(id, turn)
        }

        // Notify SQLite coordination adapter (`dsh-adapter.js`) once per non-retried turn end.
        if (!retry) {
          const reasonKind = reason?.kind
          const cancelCause = reason?.reason?.kind
          const lifecycleType = failure !== undefined
            ? 'turn/failed'
            : reasonKind === 'yielded'
              ? 'turn/yielded'
              : reasonKind === 'aborted'
                ? 'turn/aborted'
                : 'turn/ended'
          rt.notifyTurnLifecycle?.({
            type: lifecycleType,
            sessionId: id,
            turn,
            reasonKind,
            ...(cancelCause !== undefined ? { cancelCause } : {}),
            ...(failure !== undefined ? { failure } : {}),
            text: replyText(),
            toolCount: toolCount + localSideEffectTools,
            toolNames,
            workToolCount,
            uiToolCount,
            info,
            isUserTurn: info === undefined,
            hadUserMessage,
          })
          if (failure !== undefined && typeof failure.requestId === 'string' && failure.requestId !== ''
            && info?.coordWorkId !== undefined && typeof info.senderSessionId === 'string') {
            notifiedFailureCallers.add(`${info.senderSessionId}\u0000${info.senderRoomId ?? ''}\u0000${info.senderPart ?? ''}`)
          }
        }

        const duration = since === undefined ? undefined : Date.now() - since
        // Route live room waiters / non-coordDb legacy exchanges (never double-deliver coordWorkId turns).
        if (!retry && !suppressed && info?.role === 'room') {
          const waiter = roomWaiters.get(info.exchangeId)
          const stopped = stoppedRoomTurns.delete(info.exchangeId)
          if (waiter !== undefined) {
            if (failure !== undefined) {
              roomWaiters.delete(info.exchangeId)
              waiter.fail(failure)
            } else {
              waiter.setTurn?.(turn)
              const abortedTurn = reason?.kind === 'aborted'
              // The waiter must still be registered when the held steps post: `postStep`
              // reads it to deliver them as in-round step lines instead of falling back
              // to a slow out-of-round post that would race the reply.
              const split = abortedTurn ? undefined : groupReply()
              if (!abortedTurn) postHeldSteps(split.steps)
              roomWaiters.delete(info.exchangeId)
              waiter.resolve(abortedTurn ? null : state.questions[id] !== undefined || state.views[id] !== undefined ? { answer: true, text: split.reply } : split.reply)
            }
          } else if (!stopped && reason?.kind !== 'aborted') {
            roomWaiters.delete(info.exchangeId)
            rt.finishLateRoomExchange?.(info.exchangeId, { publishing: true })
            if (failure !== undefined) void rt.lateRoomFailure?.(id, info, failure)
            else {
              const split = groupReply()
              void Promise.resolve(rt.lateRoomReply?.(id, info, split.reply, { shown, toolCount: workToolCount, turn, duration, steps: split.steps }))
                .catch(error => rt.warn('ds-bot: a late reply in %s was lost: %s', id, error))
            }
          } else {
            roomWaiters.delete(info.exchangeId)
            rt.finishLateRoomExchange?.(info.exchangeId)
            rt.clearGroupPresented?.(id)
          }
          if (claimedRoomSources.length > 0 && (failure !== undefined || reason?.kind === 'aborted')) {
            settleUncommittedClaimedRoom(claimedRoomSources, { fail: failure !== undefined })
          }
        } else if (!retry && !suppressed && speaksInGroup(id, info)) {
          if (failure !== undefined) {
            const owner = rt.groupOwners.get(id)
            const waiterExchanges = new Set(
              claimedRoomSources
                .map(source => source.exchangeId)
                .filter((exchangeId) => {
                  if (exchangeId === undefined) return false
                  const waiter = roomWaiters.get(exchangeId)
                  return waiter !== undefined && (
                    waiter.sessionId === id
                    || (owner !== undefined && waiter.botId === owner.botId && waiter.roomId === owner.roomId)
                  )
                }),
            )
            const inRound = info === undefined && rt.failRoomTurn?.(id, failure) === true
            if (!inRound) {
              const claimedRoom = info === undefined ? claimedRoomSources.at(-1) : undefined
              settleUncommittedClaimedRoom(
                claimedRoom === undefined ? claimedRoomSources : claimedRoomSources.filter(source => source !== claimedRoom),
                { fail: true },
              )
              const stopped = claimedRoom?.exchangeId !== undefined && stoppedRoomTurns.delete(claimedRoom.exchangeId)
              if (stopped) {
                rt.finishLateRoomExchange?.(claimedRoom.exchangeId)
                rt.clearGroupPresented?.(id)
                rt.settleUnadmittedRoomCall?.(id, claimedRoom)
              } else {
                if (claimedRoom?.exchangeId !== undefined) {
                  rt.finishLateRoomExchange?.(claimedRoom.exchangeId, { publishing: true })
                }
                void rt.lateRoomFailure?.(id, info ?? claimedRoom ?? {}, failure)
              }
            } else {
              settleUncommittedClaimedRoom(
                claimedRoomSources.filter(source => source.exchangeId !== undefined && !waiterExchanges.has(source.exchangeId)),
                { fail: true },
              )
            }
          } else if (reason?.kind !== 'aborted') {
            const split = groupReply()
            void Promise.resolve(rt.lateRoomReply?.(id, info ?? {}, split.reply, { shown, toolCount: workToolCount, turn, duration, steps: split.steps }))
              .catch(error => rt.warn('ds-bot: a late reply in %s was lost: %s', id, error))
          } else {
            rt.clearGroupPresented?.(id)
            settleUncommittedClaimedRoom(claimedRoomSources)
            if (reason?.reason?.kind !== 'disposed' && info?.role === 'ask_back' && info.coordWorkId !== undefined) {
              void rt.abortRoomClarification?.(id, info).catch(error => rt.warn('ds-bot: settling aborted group clarification failed: %s', error))
            }
          }
        } else if (!retry && !suppressed && info !== undefined && info.coordWorkId === undefined) {
          finish(info, replyText())
        }

        // Settle non-coordDb legacy Bot works claimed during preStep that failed before `user/message`.
        if (!retry && !rt.groupOwners.has(id) && (failure !== undefined || reason?.kind === 'aborted')) {
          const settledExchanges = new Set([info?.exchangeId].filter(Boolean))
          const infoWork = rt.workOf?.(info)
          for (const source of claimed) {
            if (source.coordWorkId !== undefined) continue
            if (source.exchangeId !== undefined && settledExchanges.has(source.exchangeId)) continue
            const sourceWork = rt.workOf?.(source)
            if (infoWork !== undefined && sourceWork !== undefined && sourceWork === infoWork) continue
            if (source.exchangeId !== undefined) settledExchanges.add(source.exchangeId)
            finish(source, '')
          }
        }

        const readCoordWork = (workId) => {
          if (typeof workId !== 'string' || workId === '') return undefined
          const db = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
          if (!db || db.isClosed?.() || typeof db.getWork !== 'function') return undefined
          try {
            return db.getWork(workId)
          } catch {
            return undefined
          }
        }
        const isCoordDeliveryActive = (source) => {
          if (typeof source?.coordWorkId !== 'string' || source.coordWorkId === '') return true
          const work = readCoordWork(source.coordWorkId)
          if (work === undefined) return true
          if (['done', 'failed', 'stopped', 'paused', 'needs_verification'].includes(work.status)) return false
          const hasClaimToken = typeof source.coordClaimToken === 'string' && source.coordClaimToken !== ''
          const hasDeliveryKey = typeof source.coordDeliveryKey === 'string' && source.coordDeliveryKey !== ''
          if (hasClaimToken || hasDeliveryKey) {
            if (work.status !== 'running') return false
            if (hasClaimToken && work.claimToken !== source.coordClaimToken) return false
            if (hasDeliveryKey && work.activeDeliveryKey !== source.coordDeliveryKey) return false
          }
          return true
        }
        const releaseDisposedCoordClaim = (source) => {
          if (typeof source?.coordWorkId !== 'string' || source.coordWorkId === '') return
          if (rt.hasActiveWorkClaim?.(source.coordWorkId, source.coordClaimToken) !== true) return
          if (rt.hasActiveSessionClaim?.(id) !== true) return
          const work = readCoordWork(source.coordWorkId)
          if (work !== undefined && typeof work.sessionId === 'string' && work.sessionId !== '' && work.sessionId !== id) return
          rt.notifyTurnLifecycle?.({
            type: 'turn/aborted',
            sessionId: id,
            turn,
            reasonKind: 'aborted',
            cancelCause: 'disposed',
            info: source,
            isUserTurn: false,
            hadUserMessage: false,
          })
        }
        const isDisposedDeliveryError = (error) => (
          error?.code === 'plugin/disposed'
          || error?.code === 'host/stopped'
          || error?.stopped === true
        )
        const settleBlockedCoordDelivery = (source, settleFailure, options) => {
          if (typeof source?.coordWorkId !== 'string' || source.coordWorkId === '') return false
          if (typeof rt.settleUnadmittedDelivery !== 'function') return false
          const work = readCoordWork(source.coordWorkId)
          if (work?.kind === 'room_work') return false
          if (work !== undefined && typeof work.sessionId === 'string' && work.sessionId !== '' && work.sessionId !== id) return false
          const hasLiveClaim = rt.hasActiveWorkClaim?.(source.coordWorkId, source.coordClaimToken) === true
          if (!hasLiveClaim && !hasCoordClaimOnInfo(source) && work?.status !== 'running') return false
          const settled = rt.settleUnadmittedDelivery(id, turn, source, settleFailure, options)
          if (settled === false) return false
          if (typeof settleFailure?.requestId === 'string' && settleFailure.requestId !== '' && typeof source.senderSessionId === 'string') {
            notifiedFailureCallers.add(`${source.senderSessionId}\u0000${source.senderRoomId ?? ''}\u0000${source.senderPart ?? ''}`)
          }
          return true
        }
        const disposedTurn = reason?.kind === 'aborted' && reason?.reason?.kind === 'disposed'
        const unrecoverableFailure = failure !== undefined && UNRECOVERABLE_SESSION_FAILURE_CODES.has(failure.code)

        // Hand back deferred replies/answers/ask_backs that landed inside another work's turn.
        for (const item of later) {
          const isCoordLater = typeof item.info.coordWorkId === 'string' && item.info.coordWorkId !== ''
          if (isCoordLater) {
            if (!isCoordDeliveryActive(item.info)) continue
            if (disposedTurn) {
              releaseDisposedCoordClaim(item.info)
              continue
            }
            if (!suppressed && unrecoverableFailure && settleBlockedCoordDelivery(item.info, failure, { toolCount: 0 })) {
              continue
            }
          }
          void trackHandback(id, rt.deliver({
            fromId: item.info.senderSessionId,
            fromName: item.info.senderName,
            toId: rt.selfOf(id),
            sessionId: id,
            text: item.text,
            ...(item.images?.length ? { images: item.images } : {}),
            ...(item.files?.length ? { files: item.files } : {}),
            role: item.info.role,
            exchangeId: item.info.exchangeId,
            ...(item.info.replyTo ? { replyTo: item.info.replyTo } : {}),
            ...(item.info.work ? { work: item.info.work } : {}),
            ...(item.info.workRef ? { workRef: item.info.workRef } : {}),
            ...(item.info.askWork ? { askWork: item.info.askWork } : {}),
            ...(item.info.senderRoomId ? { fromRoomId: item.info.senderRoomId } : {}),
            ...(item.info.senderPart ? { fromPart: item.info.senderPart } : {}),
            ...coordDeliveryFields(item.info),
            ...(isCoordLater ? { shouldEnqueue: () => isCoordDeliveryActive(item.info) } : {}),
            deferred: true,
          })).catch((error) => {
            if (isCoordLater && error?.delivered !== true && !isDisposedDeliveryError(error) && isCoordDeliveryActive(item.info)) {
              settleBlockedCoordDelivery(item.info, turnFailure(error), { toolCount: 0 })
            }
            rt.warn('ds-bot: deferred later delivery failed: %s', error)
          })
        }

        // Hand back requests/room calls that joined a running turn (and settle live roomWaiters on abort/fail).
        const activeJoined = []
        for (const request of joined) {
          if (request.info.role === 'room' && stoppedRoomTurns.delete(request.info.exchangeId)) {
            const waiter = roomWaiters.get(request.info.exchangeId)
            roomWaiters.delete(request.info.exchangeId)
            waiter?.resolve(null)
            rt.finishLateRoomExchange?.(request.info.exchangeId)
            continue
          }
          if (request.info.role !== 'room' && rt.closedWorkOf?.(request.info.exchangeId)?.status === 'cancelled') continue
          if (request.info.role !== 'room' && typeof request.info.coordWorkId === 'string' && request.info.coordWorkId !== '' && !isCoordDeliveryActive(request.info)) continue
          activeJoined.push(request)
        }
        const roomScopeOf = (info) => (info.askedBy !== undefined
          ? `${info.roomId}\0${info.askedBy}\0${info.workId ?? info.batchKey ?? ''}`
          : undefined)
        const liveWaiterRooms = new Set()
        const liveWaiterScopes = new Set()
        const latestWaiterlessRoom = new Map()
        const latestWaiterlessScope = new Map()
        for (const request of activeJoined) {
          if (request.info.role !== 'room' || request.info.roomId === undefined) continue
          const scope = roomScopeOf(request.info)
          if (roomWaiters.has(request.info.exchangeId)) {
            if (failure === undefined && reason?.kind !== 'aborted') {
              liveWaiterRooms.add(request.info.roomId)
              if (scope !== undefined) liveWaiterScopes.add(scope)
            }
          } else {
            latestWaiterlessRoom.set(request.info.roomId, request.info.exchangeId)
            if (scope !== undefined) latestWaiterlessScope.set(scope, request.info.exchangeId)
          }
        }
        for (const request of activeJoined) {
          const isCoordRequest = request.info.role !== 'room' && typeof request.info.coordWorkId === 'string' && request.info.coordWorkId !== ''
          if (isCoordRequest && disposedTurn) {
            releaseDisposedCoordClaim(request.info)
            continue
          }
          if (!suppressed && (failure !== undefined || reason?.kind === 'aborted')) {
            if (request.info.role === 'room') {
              const waiter = roomWaiters.get(request.info.exchangeId)
              if (failure !== undefined) {
                roomWaiters.delete(request.info.exchangeId)
                if (waiter !== undefined) waiter.fail(failure)
                else {
                  rt.finishLateRoomExchange?.(request.info.exchangeId, { publishing: true })
                  void rt.lateRoomFailure?.(id, request.info, failure)
                }
                continue
              }
              if (waiter !== undefined) {
                roomWaiters.delete(request.info.exchangeId)
                waiter.resolve(null)
                continue
              }
              if (reason?.reason?.kind === 'disposed') {
                rt.finishLateRoomExchange?.(request.info.exchangeId)
                continue
              }
            } else if (isCoordRequest) {
              // `dsh-adapter.js` keeps activeClaims across user-turn aborts/failures expecting
              // a dedicated deferred turn; only unrecoverable session failures settle directly
              // through coordDb so blocked/paused sessions are never auto-woken or stranded.
              // If the item cannot be settled through coordDb (e.g. room_work or claimless wait),
              // fall back to legacy `answer()` rather than silently dropping it.
              if (unrecoverableFailure) {
                if (!settleBlockedCoordDelivery(request.info, failure, { toolCount: 0 })) {
                  answer(request.info, '')
                }
                continue
              }
            } else {
              answer(request.info, '')
              continue
            }
          }
          if (request.info.role === 'room' && request.info.roomId !== undefined && !roomWaiters.has(request.info.exchangeId)) {
            if (request.info.askedBy !== undefined) {
              const scope = roomScopeOf(request.info)
              if (liveWaiterScopes.has(scope) || latestWaiterlessScope.get(scope) !== request.info.exchangeId) {
                rt.finishLateRoomExchange?.(request.info.exchangeId)
                continue
              }
            } else if (liveWaiterRooms.has(request.info.roomId) || latestWaiterlessRoom.get(request.info.roomId) !== request.info.exchangeId) {
              rt.finishLateRoomExchange?.(request.info.exchangeId)
              continue
            }
          }
          void trackHandback(id, rt.deliver({
            fromId: request.info.senderSessionId,
            toId: rt.selfOf(id),
            sessionId: id,
            text: request.text,
            ...(request.images?.length ? { images: request.images } : {}),
            ...(request.files?.length ? { files: request.files } : {}),
            role: request.info.role,
            exchangeId: request.info.exchangeId,
            ...(request.info.workRef ? { workRef: request.info.workRef } : {}),
            ...(request.info.role === 'room' ? { roomId: request.info.roomId, askedBy: request.info.askedBy, resultRef: request.info.resultRef, ...(request.info.workId ? { work: request.info.workId } : {}), ...(request.info.batchKey ? { batchKey: request.info.batchKey } : {}), ...(request.info.resumedUpstream ? { resumedUpstream: true } : {}), note: 'you read this call during your last task; answer it now' } : {}),
            ...(request.info.senderRoomId ? { fromRoomId: request.info.senderRoomId } : {}),
            ...(request.info.senderPart ? { fromPart: request.info.senderPart } : {}),
            ...coordDeliveryFields(request.info),
            ...(isCoordRequest ? { shouldEnqueue: () => isCoordDeliveryActive(request.info) } : {}),
            deferred: true,
          })).catch((error) => {
            if (request.info.role === 'room' && error?.delivered !== true) rt.finishLateRoomExchange?.(request.info.exchangeId)
            else if (isCoordRequest && error?.delivered !== true && !isDisposedDeliveryError(error) && isCoordDeliveryActive(request.info)) {
              settleBlockedCoordDelivery(request.info, turnFailure(error), { toolCount: 0 })
            }
            rt.warn('ds-bot: deferred request delivery failed: %s', error)
          })
        }

        if (!echoed && !retry) rt.dropRoomStepEcho?.(id)
        if (rt.groupOwners.has(id)) {
          const roomId = rt.groupOwners.get(id).roomId
          void rt.goalSettled?.(rt.roomOf(roomId)).catch(error => rt.warn('ds-bot: goal settle in %s failed: %s', id, error))
          void rt.settleRoomReports?.(roomId).catch(error => rt.warn('ds-bot: group report settle in %s failed: %s', id, error))
        }
        break
      }
    }
  })

  ctx.on('subagent/start', function (info) {
    const id = carrierKeyOf(this)?.session?.id
    const entry = id === undefined ? undefined : live.get(id)
    const work = rt.workOf?.(entry?.info)
    const self = id === undefined ? undefined : rt.selfOf(id)
    if (work === undefined || self === undefined || !rt.chatOwners.has(id) || typeof info?.id !== 'string' || typeof info?.runId !== 'string' || !rt.ownsWork?.(self, work)) return
    rt.openWork?.(info.runId, { from: self, parent: work, name: 'subagent', child: info.id })
  })
  ctx.on('subagent/end', (info) => {
    if (typeof info?.id !== 'string') return
    rt.settleSubWork?.(typeof info.runId === 'string' ? info.runId : info.id, subEndText(info), info.id)
  })
  ctx.on('tools/result', (exec, result) => {
    if (!SUBAGENT_TOOLS.has(exec?.name) || result?.isError || typeof result?.value?.subagentId !== 'string') return
    const description = exec.arguments?.description
    rt.nameSubWork?.(result.value.subagentId, `subagent${typeof description === 'string' && description.trim() !== '' ? ` ${description.trim()}` : ''}`)
  })

  const markSteerCut = (id) => {
    const entry = live.get(id)
    if (entry?.turn !== undefined) entry.cut = { texts: entry.texts.length }
  }

  // DSH's prompt admission wraps any unexpected failure as 'session/agent-busy' and
  // keeps the real cause in details.reason (#424). Preserve error diagnostics cleanly.
  const controller = ctx.sessionController
  const controllerTarget = controller?.[cordisSymbols.original] ?? controller
  if (controllerTarget != null && typeof controllerTarget.prompt === 'function') {
    const hadOwnPrompt = Object.hasOwn(controllerTarget, 'prompt')
    const prompt = controllerTarget.prompt
    const admitted = async function (request, ...rest) {
      try {
        return await prompt.call(this, request, ...rest)
      } catch (error) {
        const id = request?.sessionId
        if (id === undefined || (rt.roomOf(id) === undefined && !rt.isBotSession(id))) throw error
        const reason = typeof error?.details?.reason === 'string' && error.details.reason !== ''
          ? cleanText(error.details.reason, { redact: rt.redactSecrets })
          : undefined
        rt.noteFailure({
          source: 'prompt',
          text: `prompt rejected for ${placeOf(id)}${reason === undefined ? '' : `: ${reason}`}`,
          code: error?.code,
          where: placeOf(id),
          sessionId: id,
        })
        if (reason !== undefined) {
          error.message = `${error?.message ?? 'prompt rejected'} — ${reason}`
          error.details = { ...error.details, reason }
        }
        throw error
      }
    }
    ctx.effect(() => {
      controllerTarget.prompt = admitted
      return () => {
        if (controllerTarget.prompt === admitted) {
          if (hadOwnPrompt) controllerTarget.prompt = prompt
          else delete controllerTarget.prompt
        }
      }
    }, 'ds-bot: prompt rejection reasons')
  }

  const forgetSessionTurn = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return
    const entry = live.get(sessionId)
    if (entry !== undefined && entry.turn === undefined && entry.carry === undefined && entry.pending === undefined && entry.pendingUserInput !== true) live.delete(sessionId)
    latestTurns.delete(sessionId)
    dropLostUserPrompt(sessionId)
    lastRoomStreamTouch.delete(sessionId)
    stoppedSubagentParents.delete(sessionId)
    stoppedToolJobSessions.delete(sessionId)
    roomJobTurns.delete(sessionId)
    if (preparing.delete(sessionId)) rt.notifyLive?.()
    if ((rt.runningJobs?.(sessionId)?.length ?? 0) === 0) subagentJobParents.delete(sessionId)
    clearRunawayGuard(sessionId)
  }
  ctx.on?.('agent/disposed', ({ agent }) => {
    const id = agent?.id
    if (id !== undefined && !rt.isBotSession?.(id) && rt.roomOf?.(id) === undefined) forgetSessionTurn(id)
  })
  rt.onSessionReleased?.(forgetSessionTurn)

  const callSeq = (sessionId, callId) => live.get(sessionId)?.calls?.get(callId)?.seq

  Object.assign(rt, { live, liveOf, latestTurnOf: id => latestTurns.get(id), hasPendingHandback, roomWaiters, roomProgress, roomInbox, activityView, workView, agentWorkView, roomWorkView, turnsView, steeredView, callDetail, callSeq, doingOf, beginPreparing, noteLocalAgentEvent, stopRoomTurn, stopChat, stopAgent, stopSubagent, releaseBot, forgetSessionTurn, unblockBots, dismissBlocked, resumeBot, clearLostUserPrompt, withLostPromptRecovery, markSteerCut, clearActivity: id => setActivity(id, undefined), hasSubagents, subagentsForWork, descendantSubagentIds, stopSubagents, suppressToolJobs, stopSessionJobs, adoptLiveTurnMaps, isHiddenBotWorkTurn, checkRunawayBeforeStep, carryRunawayGuard, clearRunawayGuard })
}
