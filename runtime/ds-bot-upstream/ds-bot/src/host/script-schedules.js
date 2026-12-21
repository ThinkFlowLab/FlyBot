// Code Mode scheduled tasks: run a sandboxed TypeScript/JS check script via DSH's
// `ctx.ptcRuntime` on a schedule. Returning empty/false finishes silently with zero
// model tokens; returning a prompt wakes the target Bot or group chat with standard
// `[SCHEDULE REMINDER]` framing. Persistent per-task KV state (`state.get/set`) lets
// check scripts deduplicate across ticks, and a consecutive-error circuit breaker
// pauses broken scripts and notifies the target once instead of failing silently.

import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { scopeTarget } from '@deepseek-ai/dsh-scope'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'
import { VAULT_SHELL_TOOL } from './constants.js'
import { removeFileWithRetry, replaceFile, writeFileFlushed } from './files.js'
import { GROUP_SCHEDULE_LOCKED, redactDeep } from './secrets.js'
import { serviceOf } from './services.js'

export const SCRIPT_TASK_PREFIX = 'sc_'
export const SCRIPT_SCHEDULES_FILE = 'script-schedules.json'

const MAX_TITLE = 120
const MAX_SCRIPT_CHARS = 32_000
const MAX_PROMPT_CHARS = 16_000
const MAX_RESULT_PROMPT_CHARS = 32_000
const MAX_SUMMARY_CHARS = 240
const MAX_ERROR_CHARS = 1_000
const MAX_STATE_KEYS = 64
const MAX_STATE_BYTES = 64 * 1024
const MAX_TOOL_CALLS = 25
const MAX_CONCURRENT_CHECKS = 3
const DEFAULT_TIMEOUT_MS = 30_000
const MIN_TIMEOUT_MS = 1_000
const MAX_TIMEOUT_MS = 120_000
const DEFAULT_MAX_CONSECUTIVE_ERRORS = 3
const ERROR_BACKOFF_MS = 15_000
const MAX_TIMER_DELAY_MS = 2_147_483_647
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/

// Tools never exposed inside an unattended check script: shell, mutating, UI,
// capability-admin, and recursive scheduling tools stay out of the check sandbox.
// Allowed read/query/MCP tools still run through DSH's ToolExecutionPipeline and
// privacy/secret guards.
const DISALLOWED_SCRIPT_TOOLS = new Set([
  'run_code',
  'bash', 'pwsh', VAULT_SHELL_TOOL,
  'write', 'edit', 'apply_patch', 'str_replace_editor', 'working_directory',
  'terminal_open', 'terminal_send', 'terminal_close',
  'schedule_create', 'schedule_edit', 'schedule_delete', 'schedule_list', 'schedule_view',
  'group_schedule_create', 'schedule_script',
  'create_bot', 'update_bot', 'delete_bot', 'stop_bot', 'note_bot',
  'create_group', 'update_group', 'delete_group', 'delete_section', 'group_relay',
  'delegate_work', 'cancel_work', 'ask_back', 'answer_work', 'post_to_group', 'send_message',
  'ask_user', 'show_view', 'present', 'open_canvas', 'open_reader', 'prepare_ds_bot_issue',
  'request_secret', 'request_connector', 'retry_connector',
  'save_capability', 'delete_capability', 'attach_capability', 'detach_capability',
  'use_pack', 'drop_pack',
  'subagent', 'subagent_fork',
  'install_plugin', 'uninstall_plugin', 'plugin_manager',
  'bot_remember', 'bot_forget',
  'group_goal', 'group_task', 'group_todo',
  'mail_send', 'browser_handoff', 'computer_handoff',
])

const GROUP_DISALLOWED_SCRIPT_TOOLS = new Set(['read_own_chat'])
const FORBIDDEN_STATE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

// Comment- and string-aware stripping so static escape checks never false-positive
// on ordinary text like `"Message from 'CI'"` or `// import (later)`.
function stripCommentsAndStrings(code) {
  let out = ''
  let i = 0
  const n = code.length
  while (i < n) {
    const ch = code[i]
    const next = code[i + 1]
    if (ch === '/' && next === '/') {
      i += 2
      while (i < n && code[i] !== '\n') i += 1
      out += ' '
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < n && !(code[i] === '*' && code[i + 1] === '/')) i += 1
      i = Math.min(n, i + 2)
      out += ' '
      continue
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      const quote = ch
      i += 1
      while (i < n) {
        if (code[i] === '\\') { i += 2; continue }
        if (quote === '`' && code[i] === '$' && code[i + 1] === '{') {
          out += ' '
          i += 2
          let depth = 1
          while (i < n && depth > 0) {
            if (code[i] === '{') depth += 1
            else if (code[i] === '}') depth -= 1
            if (depth > 0) out += code[i]
            i += 1
          }
          continue
        }
        if (code[i] === quote) { i += 1; break }
        i += 1
      }
      out += ' "" '
      continue
    }
    out += ch
    i += 1
  }
  return out
}

// Static defense-in-depth on code outside strings/comments, paired with runtime
// global lockdown (`wrapHardenedProgram`), `privacy.js` (`tools/execute`), and
// read-only `sandboxPolicy`.
const HOST_ESCAPE_CODE_RE = /(?:\bimport\s*(?:\(|[\w*{])|\brequire\s*\(|(?:^|[^\w.$])eval\s*\(|\bnew\s+Function\b|\bgetBuiltinModule\b|\b(?:binding|dlopen)\s*\()/
const HOST_ESCAPE_RAW_RE = /\bgetBuiltinModule\b/

function wrapHardenedProgram(script, programFormat) {
  const lockedBody = [
    'const __lockdown = (g) => {',
    '  for (const k of ["process", "fetch", "WebSocket", "XMLHttpRequest", "EventSource", "Buffer", "require", "module", "exports", "global", "eval", "Function"]) {',
    '    try { delete g[k]; } catch {}',
    '    try { Object.defineProperty(g, k, { value: undefined, writable: false, configurable: false }); } catch {}',
    '  }',
    '};',
    '__lockdown(globalThis);',
    'return await (async function(process, globalThis, global, self, window, fetch, WebSocket, XMLHttpRequest, EventSource, Buffer, require, module, exports, Function) {',
    '  "use strict";',
    script,
    '}).call(undefined);',
  ].join('\n')
  return (programFormat ?? 'function-body') === 'function-body'
    ? lockedBody
    : `await (async () => {\n${lockedBody}\n})()`
}

const VIEW_COORDINATES = new Set([
  'id', 'mode', 'kind', 'status', 'state', 'pausedReason',
  'sessionId', 'botId', 'roomId', 'runnerBotId',
  'scheduledAt', 'createdAt', 'updatedAt',
  'timeoutMs', 'checkCount', 'triggerCount', 'consecutiveErrors',
  'lastCheckedAt', 'lastTriggeredAt', 'lastOutcome',
])

const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })
const refused = message => Object.assign(new Error(message), { code: 'bot/refused' })

export const isScriptTaskId = id => typeof id === 'string' && id.startsWith(SCRIPT_TASK_PREFIX)

function validTimeZone(zone) {
  if (typeof zone !== 'string' || zone.trim() === '') return 'UTC'
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone }).format(0)
    return zone
  } catch {
    throw invalid(`Unknown time zone: ${zone}`)
  }
}

function zonedParts(ms, timeZone) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      weekday: 'short',
      hourCycle: 'h23',
    }).formatToParts(new Date(ms))
      .filter(part => part.type !== 'literal')
      .map(part => [part.type, part.value]),
  )
  const weekdayMap = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 }
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour) % 24,
    minute: Number(parts.minute),
    second: Number(parts.second),
    weekday: weekdayMap[parts.weekday] ?? 1,
  }
}

function zonedWallTimeToUtcMs(year, month, day, hour, minute, second, timeZone) {
  const targetUtc = Date.UTC(year, month - 1, day, hour, minute, second)
  let guess = targetUtc
  for (let i = 0; i < 3; i += 1) {
    const p = zonedParts(guess, timeZone)
    const actualAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second)
    const diff = targetUtc - actualAsUtc
    if (diff === 0) break
    guess += diff
  }
  return guess
}

export function normalizeWhen(when, nowMs = Date.now()) {
  if (when === null || typeof when !== 'object') throw invalid('Pick when it runs')
  const kind = when.kind
  switch (kind) {
    case 'at': {
      const parsed = Date.parse(String(when.at ?? ''))
      if (!Number.isFinite(parsed)) throw invalid('Pick a date and time')
      if (parsed <= nowMs) throw invalid('Pick a time in the future')
      return { kind: 'at', at: new Date(parsed).toISOString() }
    }
    case 'every': {
      const minutes = Number(when.minutes)
      if (!Number.isInteger(minutes) || minutes < 1 || minutes > 7 * 24 * 60) {
        throw invalid('Repeat every 1 minute to 7 days')
      }
      return { kind: 'every', minutes }
    }
    case 'daily': {
      const m = TIME_RE.exec(String(when.time ?? ''))
      if (m === null) throw invalid('Pick a time of day')
      const time = `${m[1]}:${m[2]}:${m[3] ?? '00'}`
      return { kind: 'daily', time, timeZone: validTimeZone(when.timeZone) }
    }
    case 'weekly': {
      const m = TIME_RE.exec(String(when.time ?? ''))
      if (m === null) throw invalid('Pick a time of day')
      const time = `${m[1]}:${m[2]}:${m[3] ?? '00'}`
      const weekdays = [...new Set((Array.isArray(when.weekdays) ? when.weekdays : []).map(Number))]
        .filter(day => Number.isInteger(day) && day >= 1 && day <= 7)
        .sort((a, b) => a - b)
      if (weekdays.length === 0) throw invalid('Pick at least one day')
      return { kind: 'weekly', time, timeZone: validTimeZone(when.timeZone), weekdays }
    }
    default:
      throw invalid('Pick when it runs')
  }
}

export function computeNextOccurrence(when, fromMs = Date.now()) {
  if (when === null || typeof when !== 'object') return null
  switch (when.kind) {
    case 'at': {
      const ms = Date.parse(when.at)
      return Number.isFinite(ms) && ms > fromMs ? new Date(ms).toISOString() : null
    }
    case 'every': {
      const minutes = Number(when.minutes)
      if (!Number.isFinite(minutes) || minutes < 1) return null
      return new Date(fromMs + minutes * 60_000).toISOString()
    }
    case 'daily':
    case 'weekly': {
      const m = TIME_RE.exec(String(when.time ?? ''))
      if (m === null) return null
      const hour = Number(m[1])
      const minute = Number(m[2])
      const second = Number(m[3] ?? '0')
      const zone = validTimeZone(when.timeZone)
      const base = zonedParts(fromMs, zone)
      const allowedDays = when.kind === 'weekly' ? new Set(when.weekdays ?? []) : null
      if (allowedDays !== null && allowedDays.size === 0) return null
      const limit = when.kind === 'daily' ? 3 : 9
      for (let offset = 0; offset < limit; offset += 1) {
        const probe = new Date(Date.UTC(base.year, base.month - 1, base.day + offset, 12, 0, 0))
        const y = probe.getUTCFullYear()
        const mo = probe.getUTCMonth() + 1
        const d = probe.getUTCDate()
        const candidate = zonedWallTimeToUtcMs(y, mo, d, hour, minute, second, zone)
        if (candidate <= fromMs) continue
        if (allowedDays !== null && !allowedDays.has(zonedParts(candidate, zone).weekday)) continue
        return new Date(candidate).toISOString()
      }
      return null
    }
    default:
      return null
  }
}

function firstLine(text, max = MAX_SUMMARY_CHARS) {
  const line = String(text ?? '').trim().split(/\r?\n/, 1)[0]?.trim() ?? ''
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

export function interpretCheckResult(value, fallbackPrompt = '', title = '') {
  if (value === null || value === undefined || value === false) {
    return { outcome: 'noop', prompt: null, summary: null }
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed === '') return { outcome: 'noop', prompt: null, summary: null }
    const prompt = trimmed.slice(0, MAX_RESULT_PROMPT_CHARS)
    return { outcome: 'triggered', prompt, summary: firstLine(prompt) }
  }
  if (value === true) {
    const fallback = String(fallbackPrompt ?? '').trim() || `Scheduled check triggered: ${title}`
    const prompt = fallback.slice(0, MAX_RESULT_PROMPT_CHARS)
    return { outcome: 'triggered', prompt, summary: firstLine(prompt) }
  }
  if (typeof value === 'object' && !Array.isArray(value)) {
    const summary = typeof value.summary === 'string' && value.summary.trim() !== ''
      ? firstLine(value.summary)
      : null
    if (value.wake === false || value.trigger === false) {
      return { outcome: 'noop', prompt: null, summary }
    }
    if (typeof value.prompt === 'string' && value.prompt.trim() !== '') {
      const prompt = value.prompt.trim().slice(0, MAX_RESULT_PROMPT_CHARS)
      return { outcome: 'triggered', prompt, summary: summary ?? firstLine(prompt) }
    }
    if (value.wake === true || value.trigger === true) {
      const fallback = String(fallbackPrompt ?? '').trim() || `Scheduled check triggered: ${title}`
      const prompt = fallback.slice(0, MAX_RESULT_PROMPT_CHARS)
      return { outcome: 'triggered', prompt, summary: summary ?? firstLine(prompt) }
    }
    return { outcome: 'noop', prompt: null, summary }
  }
  return { outcome: 'noop', prompt: null, summary: null }
}

function formatScheduledReminder(task, prompt, scheduledAt) {
  return [
    '[SCHEDULE REMINDER]',
    `schedule_id_json: ${JSON.stringify(task.id)}`,
    `title_json: ${JSON.stringify(task.title)}`,
    `scheduled_at_json: ${JSON.stringify(scheduledAt)}`,
    `reminder_prompt_json: ${JSON.stringify(prompt)}`,
  ].join('\n')
}

function toJsonValue(value, fallback = null) {
  if (value === undefined) return fallback
  try {
    return JSON.parse(JSON.stringify(value))
  } catch {
    return fallback
  }
}

function contentToText(content) {
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}

const MAX_APPROVAL_DISPLAY_CHARS = 500
const WEEKDAY_EN = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
const WEEKDAY_ZH = ['周一', '周二', '周三', '周四', '周五', '周六', '周日']

function formatWeekdayRanges(days, names, rangeSep, listSep) {
  const sorted = [...new Set(days.filter(d => Number.isInteger(d) && d >= 1 && d <= 7))].sort((a, b) => a - b)
  const parts = []
  for (let i = 0; i < sorted.length; ) {
    let end = i
    while (end + 1 < sorted.length && sorted[end + 1] === sorted[end] + 1) end += 1
    if (end - i >= 2) parts.push(`${names[sorted[i] - 1]}${rangeSep}${names[sorted[end] - 1]}`)
    else if (end === i + 1) parts.push(names[sorted[i] - 1], names[sorted[end] - 1])
    else parts.push(names[sorted[i] - 1])
    i = end + 1
  }
  return parts.join(listSep)
}

function formatWhenSummary(when) {
  if (!when || typeof when !== 'object') return { en: 'schedule', zh: '计划' }
  switch (when.kind) {
    case 'every': {
      const minutes = Number(when.minutes)
      return {
        en: minutes === 1 ? 'every 1 min' : `every ${minutes} min`,
        zh: `每 ${minutes} 分钟`,
      }
    }
    case 'daily': {
      const tz = when.timeZone || 'UTC'
      return {
        en: `daily ${when.time} ${tz}`,
        zh: `每天 ${when.time} ${tz}`,
      }
    }
    case 'weekly': {
      const days = Array.isArray(when.weekdays) ? when.weekdays : []
      const enDays = formatWeekdayRanges(days, WEEKDAY_EN, '-', ',')
      const zhDays = formatWeekdayRanges(days, WEEKDAY_ZH, '至', '、')
      const tz = when.timeZone || 'UTC'
      return {
        en: `weekly ${enDays} ${when.time} ${tz}`.trim(),
        zh: `每周${zhDays} ${when.time} ${tz}`.trim(),
      }
    }
    case 'at':
      return {
        en: `once at ${when.at}`,
        zh: `单次 ${when.at}`,
      }
    default: {
      const fallback = String(when.kind ?? 'schedule')
      return { en: fallback, zh: fallback }
    }
  }
}

function clipInline(text, max) {
  const oneLine = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (oneLine.length <= max) return oneLine
  return `${oneLine.slice(0, Math.max(1, max - 1))}…`
}

function clipScriptBlock(script, max) {
  const raw = String(script ?? '')
  if (raw.length <= max) return raw
  if (max <= 16) return `${raw.slice(0, Math.max(1, max - 1))}…`
  const probeSuffix = `\n… (${raw.length} chars truncated)`
  const cut = Math.max(1, max - probeSuffix.length)
  const suffix = `\n… (${raw.length - cut} chars truncated)`
  if (cut + suffix.length <= max) return `${raw.slice(0, cut)}${suffix}`
  return `${raw.slice(0, Math.max(1, max - 1))}…`
}

function taskExecutionConfig(task) {
  return {
    title: String(task?.title ?? ''),
    script: String(task?.script ?? ''),
    prompt: String(task?.prompt ?? ''),
    when: task?.when ?? null,
    timeoutMs: task?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    status: task?.status ?? 'active',
  }
}

function taskConfigFingerprint(task) {
  return JSON.stringify(taskExecutionConfig(task))
}

function clampTimeout(ms) {
  if (ms === undefined || ms === null) return DEFAULT_TIMEOUT_MS
  const n = Number(ms)
  if (!Number.isFinite(n)) throw invalid('Invalid timeout')
  return Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, Math.round(n)))
}

function validateScriptText(script) {
  const text = String(script ?? '').trim()
  if (text === '') throw invalid('Write a check script')
  if (text.length > MAX_SCRIPT_CHARS) throw invalid(`Keep the check script under ${MAX_SCRIPT_CHARS} characters`)
  if (HOST_ESCAPE_RAW_RE.test(text) || HOST_ESCAPE_CODE_RE.test(stripCommentsAndStrings(text))) {
    throw refused('Check scripts cannot import host modules or invoke eval/Function/process internals directly. Use tools.* instead.')
  }
  return text
}

function projectTaskWithMask(task, mask) {
  return Object.fromEntries(Object.entries(task).map(([key, value]) => (
    VIEW_COORDINATES.has(key) ? [key, value] : [key, redactDeep(value, mask)]
  )))
}

function statKeyOf(path) {
  const st = statSync(path)
  return `${st.ino}:${st.ctimeMs}:${st.mtimeMs}:${st.size}`
}

export function scheduleScriptRoutes(rt) {
  const refuseRemote = message => Object.assign(new Error(message), { code: 'bot/refused' })
  return {
    'schedule-run': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        return rt.scheduleEndpoint('schedule-run', body)
      },
    },
    'schedule-test': {
      readOnly: false,
      handler: async ({ body, remote }) => {
        if (remote) throw refuseRemote('Testing draft check scripts is only available on this computer.')
        await rt.load()
        return rt.scheduleEndpoint('schedule-test', body)
      },
    },
  }
}

export function createScriptSchedules(rt) {
  const { ctx } = rt
  const filePath = typeof rt.home === 'string' && rt.home !== '' ? join(rt.home, SCRIPT_SCHEDULES_FILE) : undefined
  const runningIds = new Set()
  const inflightControllers = new Set()
  const scriptCheckScope = new AsyncLocalStorage()
  const inScheduledCheck = () => scriptCheckScope.getStore() === true
  let cache = null
  let cacheStatKey = ''
  let storeCorrupt = false
  let writeChain = Promise.resolve()
  let timer
  let driving = false
  let driveAgain = false
  let disposed = false

  const ptcRuntimeOf = () => ctx.get?.('ptcRuntime')
  const isAvailable = () => filePath !== undefined && ptcRuntimeOf() !== undefined

  function loadStore() {
    if (filePath === undefined) {
      cache = { version: 1, tasks: [] }
      cacheStatKey = ''
      storeCorrupt = false
      return cache
    }
    let key = ''
    try {
      key = statKeyOf(filePath)
    } catch {
      cache = { version: 1, tasks: [] }
      cacheStatKey = ''
      storeCorrupt = false
      return cache
    }
    if (cache !== null && key === cacheStatKey) return cache
    try {
      const raw = JSON.parse(readFileSync(filePath, 'utf8'))
      if (raw === null || typeof raw !== 'object' || !Array.isArray(raw.tasks)) {
        throw new Error('unexpected script-schedules.json format')
      }
      const tasks = raw.tasks.filter(t => t && typeof t.id === 'string')
      cache = { version: 1, tasks }
      cacheStatKey = key
      storeCorrupt = false
    } catch (error) {
      rt.warn?.('ds-bot: could not read %s: %s', SCRIPT_SCHEDULES_FILE, error?.message ?? error)
      storeCorrupt = true
      cache = { version: 1, tasks: [] }
      cacheStatKey = key
    }
    return cache
  }

  function mutateStore(mutator, { signal, cancelMessage = 'The approval was cancelled.' } = {}) {
    const run = writeChain.then(async () => {
      if (signal?.aborted) throw refused(cancelMessage)
      if (filePath === undefined) throw invalid('Bot home directory is not configured.')
      const readOnly = rt.readOnly?.()
      if (readOnly !== undefined) throw Object.assign(new Error(readOnly), { code: 'bot/read-only' })
      const lease = typeof rt.teamWriteLease === 'function' ? rt.teamWriteLease() : undefined
      const useLease = lease !== undefined && typeof rt.assertTeamWriteLease === 'function'
      const fence = useLease ? () => rt.assertTeamWriteLease(lease, 'script-schedules') : undefined
      fence?.()
      const current = loadStore()
      if (storeCorrupt) {
        throw new Error(`${SCRIPT_SCHEDULES_FILE} is unreadable; refusing to overwrite existing data.`)
      }
      const draft = structuredClone(current)
      const result = await mutator(draft)
      const checkNotAborted = () => {
        if (signal?.aborted) throw refused(cancelMessage)
      }
      const checkBeforeReplace = () => {
        checkNotAborted()
        fence?.()
      }
      checkNotAborted()
      mkdirSync(rt.home, { recursive: true })
      const temp = join(rt.home, `.${SCRIPT_SCHEDULES_FILE}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`)
      try {
        checkNotAborted()
        await writeFileFlushed(
          temp,
          `${JSON.stringify(draft, null, 2)}\n`,
          signal ? { encoding: 'utf8', signal } : 'utf8',
        )
        checkNotAborted()
        await replaceFile(temp, filePath, checkBeforeReplace, {
          sync: useLease,
          signal,
          onAbort: () => refused(cancelMessage),
        })
      } catch (error) {
        await removeFileWithRetry(temp).catch(() => {})
        if (signal?.aborted) throw refused(cancelMessage)
        throw error
      }
      cache = draft
      try { cacheStatKey = statKeyOf(filePath) } catch { cacheStatKey = `${Date.now()}` }
      return result
    })
    writeChain = run.catch(() => {})
    return run
  }

  function targetOwner(task) {
    if (task.target?.kind === 'bot') return { botId: task.target.botId }
    if (task.target?.kind === 'room') return { roomId: task.target.roomId }
    return undefined
  }

  function targetExists(task) {
    if (task.target?.kind === 'bot') return rt.botOf(task.target.botId) !== undefined
    if (task.target?.kind === 'room') return rt.roomOf(task.target.roomId) !== undefined
    return false
  }

  function resolveDeliverySessionId(task) {
    if (task.target?.kind === 'bot') {
      const bot = rt.botOf(task.target.botId)
      return bot === undefined ? undefined : rt.chatOf(bot.id)
    }
    if (task.target?.kind === 'room') {
      const room = rt.roomOf(task.target.roomId)
      return room === undefined ? undefined : rt.sessionOfRoom(room)
    }
    return undefined
  }

  function resolveExecutionContext(task) {
    if (task.target?.kind === 'bot') {
      const bot = rt.botOf(task.target.botId)
      if (bot === undefined) throw invalid('Target Bot no longer exists.')
      const sessionId = rt.chatOf(bot.id)
      const cwd = rt.workDirOf?.({ botId: bot.id }) ?? bot.workDir ?? rt.teamFolder?.() ?? process.cwd()
      return { sessionId, cwd, bot, isGroup: false }
    }
    if (task.target?.kind === 'room') {
      const room = rt.roomOf(task.target.roomId)
      if (room === undefined) throw invalid('Target group chat no longer exists.')
      // Never fall back to a Bot's private 1-on-1 chat session (`rt.chatOf`) for a group check:
      // group checks must run inside an actual group member session so own-chat secrets stay isolated.
      const preferredBotId = task.runnerBotId !== undefined && room.members?.includes(task.runnerBotId)
        ? task.runnerBotId
        : (room.admin ?? room.members?.[0])
      const runnerSessionId = (preferredBotId !== undefined ? room.sessions?.[preferredBotId] : undefined)
        ?? (room.members ?? []).map(id => room.sessions?.[id]).find(Boolean)
      if (runnerSessionId === undefined) {
        throw invalid('This group chat has no active member session yet. Send a message in the group first.')
      }
      const bot = preferredBotId === undefined ? undefined : rt.botOf(preferredBotId)
      const cwd = rt.workDirOf?.({ botId: bot?.id, roomId: room.id })
        ?? room.workDir ?? bot?.workDir ?? rt.teamFolder?.() ?? process.cwd()
      return { sessionId: runnerSessionId, cwd, bot, isGroup: true }
    }
    throw invalid('No such Bot or group chat')
  }

  async function withAgent(sessionId, work, { mountCapabilities = false } = {}) {
    if (sessionId === undefined) return work(undefined)
    const run = async () => {
      if (mountCapabilities) await rt.ensureCapabilities?.(sessionId)?.catch?.(() => {})
      const agent = typeof rt.resolveAgent === 'function'
        ? await rt.resolveAgent(sessionId).catch(() => undefined)
        : ctx.get?.('agents')?.get?.(sessionId)
      return work(agent)
    }
    if (typeof rt.withSessionLease === 'function' && typeof rt.resolveAgent === 'function') {
      return rt.withSessionLease(sessionId, run)
    }
    return run()
  }

  // Enforce both `tools/pre-execute` and `tools/execute` (`privacy.js` mounts its
  // `run_code` private-Bot/host-file/escape scanner on `tools/execute`).
  async function checkScriptPolicy(script, title, agent, signal) {
    if (typeof ctx.waterfall !== 'function') return
    const toolsSvc = serviceOf(ctx, 'tools')
    const carrier = toolsSvc !== undefined && agent !== undefined ? scopeTarget(toolsSvc, agent) : toolsSvc
    const exec = {
      callId: `sc-policy:${randomUUID()}`,
      rootCallId: `sc-policy:${randomUUID()}`,
      name: 'run_code',
      arguments: { code: script, description: title || 'Scheduled check', sandbox_permissions: 'read-only' },
      ...(agent === undefined ? {} : { agent }),
      signal,
    }
    const callWaterfall = (event, payload, terminal) => (
      carrier !== undefined
        ? ctx.waterfall(carrier, event, payload, terminal)
        : ctx.waterfall(event, payload, terminal)
    )
    const decision = await callWaterfall('tools/pre-execute', exec, async () => ({ kind: 'allow' }))
    if (decision?.kind !== 'allow') {
      throw refused(decision?.reason || 'Check script denied by security policy.')
    }
    const result = await callWaterfall('tools/execute', exec, async () => ({ isError: false, value: null, content: [] }))
    if (result?.isError) {
      throw refused(result.error?.message || contentToText(result.content) || 'Check script denied by security policy.')
    }
  }

  function buildToolBindings(agent, sessionId, isGroup, signal) {
    const toolsSvc = serviceOf(ctx, 'tools')
    const listTools = typeof toolsSvc?.definitions === 'function'
      ? () => toolsSvc.definitions(agent)
      : (typeof toolsSvc?.getAll === 'function' ? () => toolsSvc.getAll(agent) : undefined)
    if (toolsSvc === undefined || listTools === undefined) return {}
    const resolveTool = typeof toolsSvc.executable === 'function'
      ? (name, scope, step) => toolsSvc.executable(name, scope, step)
      : (typeof toolsSvc.get === 'function' ? (name, scope) => toolsSvc.get(name, scope) : undefined)
    const hidden = sessionId === undefined ? undefined : rt.hiddenToolsFor?.(sessionId)
    const rawDefs = listTools()
    const hasPtcContainer = Array.isArray(rawDefs) && rawDefs.some(def => def?.name === 'run_code' || def?.name === 'cua_run_code')
    // On DSH 0.3.0 when an agent's active root is PTC (`run_code` / `cua_run_code`),
    // `tools.getAll(agent)` exposes only the container tool. Read the agent's own
    // scope-restricted `tools.registrations` source so scheduled check scripts still
    // see the agent's permitted non-container tools without ever bypassing per-agent
    // `restrict()` boundaries or expanding when no PTC root is active.
    const useScopedRegistrations = typeof toolsSvc.definitions !== 'function'
      && hasPtcContainer
      && typeof toolsSvc.registrations?.getAll === 'function'
      && typeof toolsSvc.registrations?.get === 'function'
    const defs = useScopedRegistrations ? toolsSvc.registrations.getAll(agent) : rawDefs
    const effectiveResolve = useScopedRegistrations
      ? (name, scope) => toolsSvc.registrations.get(name, scope)
      : resolveTool
    const hasPipeline = effectiveResolve !== undefined && typeof ctx.waterfall === 'function'
    const pipeline = hasPipeline ? new ToolExecutionPipeline(ctx, { get: effectiveResolve }) : null
    const rootCallId = `sc-run:${randomUUID()}`
    let callCount = 0
    const functions = Object.create(null)

    for (const def of defs) {
      if (!def || typeof def.name !== 'string') continue
      if (DISALLOWED_SCRIPT_TOOLS.has(def.name)) continue
      if (isGroup && GROUP_DISALLOWED_SCRIPT_TOOLS.has(def.name)) continue
      if (hidden?.has(def.name)) continue
      if (effectiveResolve !== undefined && !effectiveResolve(def.name, agent)) continue
      const toolName = def.name
      functions[toolName] = async (rawArgs) => scriptCheckScope.run(true, async () => {
        if (signal.aborted) throw new Error(`Check timed out or aborted before calling ${toolName}`)
        callCount += 1
        if (callCount > MAX_TOOL_CALLS) {
          throw new Error(`Check script exceeded maximum tool calls (${MAX_TOOL_CALLS})`)
        }
        const args = rawArgs === undefined ? {} : toJsonValue(rawArgs, undefined)
        if (args === undefined || args === null || typeof args !== 'object' || Array.isArray(args)) {
          throw new Error(`Tool ${toolName} expects a JSON object argument`)
        }
        const callId = `${rootCallId}:${callCount}`
        if (pipeline !== null) {
          const prepared = await pipeline.prepare({
            callId,
            rootCallId,
            name: toolName,
            schema: { name: toolName, description: def.description ?? '', parameters: def.parameters ?? {} },
            arguments: args,
            ...(agent === undefined ? {} : { agent }),
            signal,
          })
          const dispatched = prepared.kind === 'dispatch'
            ? await pipeline.dispatch(prepared.exec)
            : prepared
          const settled = await pipeline.complete(prepared.exec, dispatched)
          if (settled.isError) {
            throw new Error(settled.error?.message || contentToText(settled.content) || `Tool ${toolName} failed`)
          }
          if (settled.value !== undefined) return toJsonValue(settled.value, contentToText(settled.content))
          return contentToText(settled.content)
        }
        if (typeof def.execute !== 'function') {
          throw new Error(`Tool ${toolName} is not executable`)
        }
        const exec = {
          callId,
          rootCallId,
          name: toolName,
          arguments: args,
          ...(agent === undefined ? {} : { agent }),
          signal,
        }
        if (typeof ctx.waterfall === 'function') {
          const carrier = toolsSvc !== undefined && agent !== undefined ? scopeTarget(toolsSvc, agent) : toolsSvc
          const runWf = (event, payload, terminal) => (
            carrier !== undefined ? ctx.waterfall(carrier, event, payload, terminal) : ctx.waterfall(event, payload, terminal)
          )
          const decision = await runWf('tools/pre-execute', exec, async () => ({ kind: 'allow' }))
          if (decision?.kind !== 'allow') throw new Error(decision?.reason || `Tool ${toolName} denied`)
          const executed = await runWf('tools/execute', exec, async () => {
            const value = await def.execute(args, exec)
            return { isError: false, value, content: [] }
          })
          if (executed?.isError) throw new Error(executed.error?.message || contentToText(executed.content) || `Tool ${toolName} failed`)
          return toJsonValue(executed?.value, contentToText(executed?.content))
        }
        const raw = await def.execute(args, exec)
        return toJsonValue(raw, String(raw ?? ''))
      })
    }
    return functions
  }

  function buildStateBindings(initialState) {
    const working = Object.create(null)
    if (initialState && typeof initialState === 'object' && !Array.isArray(initialState)) {
      for (const [k, v] of Object.entries(initialState)) {
        if (!FORBIDDEN_STATE_KEYS.has(k)) working[k] = toJsonValue(v, null)
      }
    }
    let dirty = false
    const plainSnapshot = () => {
      const out = {}
      for (const [k, v] of Object.entries(working)) out[k] = v
      return out
    }
    const assertBudget = () => {
      const keys = Object.keys(working)
      if (keys.length > MAX_STATE_KEYS) {
        throw new Error(`Task state exceeded maximum keys (${MAX_STATE_KEYS})`)
      }
      const bytes = Buffer.byteLength(JSON.stringify(plainSnapshot()), 'utf8')
      if (bytes > MAX_STATE_BYTES) {
        throw new Error(`Task state exceeded maximum size (${MAX_STATE_BYTES} bytes)`)
      }
    }
    const assertKey = (key, usage) => {
      if (typeof key !== 'string' || key === '' || FORBIDDEN_STATE_KEYS.has(key)) {
        throw new Error(`${usage} requires a valid non-empty string key`)
      }
    }
    const functions = Object.assign(Object.create(null), {
      async get(args) {
        const key = typeof args === 'string' ? args : args?.key
        assertKey(key, 'state.get(key)')
        return Object.hasOwn(working, key) ? toJsonValue(working[key], null) : null
      },
      async set(args) {
        const key = Array.isArray(args) ? args[0] : args?.key
        const val = Array.isArray(args) ? args[1] : args?.value
        assertKey(key, 'state.set({ key, value })')
        const cloned = toJsonValue(val, null)
        const prev = Object.hasOwn(working, key) ? working[key] : undefined
        const had = Object.hasOwn(working, key)
        working[key] = cloned
        try {
          assertBudget()
        } catch (error) {
          if (had) working[key] = prev
          else delete working[key]
          throw error
        }
        dirty = true
        return true
      },
      async delete(args) {
        const key = typeof args === 'string' ? args : args?.key
        assertKey(key, 'state.delete(key)')
        if (!Object.hasOwn(working, key)) return false
        delete working[key]
        dirty = true
        return true
      },
      async keys() {
        return Object.keys(working)
      },
    })
    return { functions, getState: plainSnapshot, isDirty: () => dirty }
  }

  function sanitizeOutcome(sessionId, outcome) {
    const mask = sessionId === undefined ? undefined : rt.groupVaultMask?.(sessionId)
    if (mask === undefined) return outcome
    return {
      ...outcome,
      ...(outcome.prompt ? { prompt: redactDeep(outcome.prompt, mask) } : {}),
      ...(outcome.summary ? { summary: redactDeep(outcome.summary, mask) } : {}),
      ...(outcome.error ? { error: redactDeep(outcome.error, mask) } : {}),
      ...(Array.isArray(outcome.logs) ? { logs: redactDeep(outcome.logs, mask) } : {}),
      ...(outcome.state ? { state: redactDeep(outcome.state, mask) } : {}),
    }
  }

  async function executeScript(task, { dryRun = false } = {}) {
    const startedAt = Date.now()
    const controller = new AbortController()
    inflightControllers.add(controller)
    let hardTimer
    let sessionId

    try {
      const runtime = ptcRuntimeOf()
      if (runtime === undefined) {
        throw invalid('Code Mode runtime (ptcRuntime) is not available in this host.')
      }
      if (task.target?.kind === 'room' && rt.groupVaultUnavailable?.()) {
        throw new Error(GROUP_SCHEDULE_LOCKED)
      }
      const script = validateScriptText(task.script)
      const resolvedCtx = resolveExecutionContext(task)
      sessionId = resolvedCtx.sessionId
      const { cwd, isGroup } = resolvedCtx
      const timeoutMs = clampTimeout(task.timeoutMs)
      hardTimer = setTimeout(() => controller.abort(new Error(`Check script timed out after ${timeoutMs}ms`)), timeoutMs + 5_000)
      hardTimer.unref?.()

      await rt.loadSecrets?.()
      return await withAgent(sessionId, async (agent) => {
        // Fail closed: never execute with a missing caller agent (would bypass per-Bot
        // tool restrictions and privacy fences).
        if (agent === undefined) {
          throw new Error(`Could not activate target session ${sessionId ?? ''}`.trim())
        }
        await checkScriptPolicy(script, task.title, agent, controller.signal)
        const toolFunctions = buildToolBindings(agent, sessionId, isGroup, controller.signal)
        const stateBox = buildStateBindings(task.state)
        const taskFunctions = Object.assign(Object.create(null), {
          async info() {
            return {
              id: task.id ?? 'draft',
              title: task.title ?? '',
              targetKind: task.target?.kind ?? 'bot',
              lastCheckedAt: task.lastCheckedAt ?? null,
              lastTriggeredAt: task.lastTriggeredAt ?? null,
              checkCount: task.checkCount ?? 0,
              triggerCount: task.triggerCount ?? 0,
            }
          },
        })
        const bindings = [
          {
            global: 'tools',
            functions: toolFunctions,
            errorClass: { name: 'ToolCallError', memberNameProperty: 'toolName' },
          },
          { global: 'state', functions: stateBox.functions },
          { global: 'task', functions: taskFunctions },
        ]
        const program = wrapHardenedProgram(script, runtime.programFormat)
        const basePolicy = ctx.get?.('sandboxPolicy')?.resolve?.({ session: agent?.session })
        const sandboxPolicy = basePolicy && typeof basePolicy === 'object'
          ? { ...basePolicy, mode: 'read-only', workspaceRoot: cwd }
          : undefined
        const spec = {
          program,
          bindings,
          cwd,
          timeoutMs,
          ...(sandboxPolicy === undefined ? {} : { sandboxPolicy }),
          signal: controller.signal,
        }
        const resolved = typeof runtime.resolve === 'function' ? await runtime.resolve(spec) : spec
        const result = await scriptCheckScope.run(true, () => runtime.run(resolved))
        const durationMs = Date.now() - startedAt
        const rawLogs = Array.isArray(result?.output)
          ? result.output.map(entry => (typeof entry === 'string' ? entry : (typeof entry?.text === 'string' ? entry.text : String(entry))))
          : (Array.isArray(result?.logs) ? result.logs.map(String) : [])
        const logs = rawLogs.slice(0, 50)
        const failure = result?.error ?? result?.failure
        if (failure !== undefined) {
          const detail = String(failure.message || failure.kind || 'Script failed').slice(0, MAX_ERROR_CHARS)
          return sanitizeOutcome(sessionId, {
            outcome: 'error',
            error: detail,
            prompt: null,
            summary: null,
            logs,
            durationMs,
            state: stateBox.getState(),
            stateDirty: false,
          })
        }
        const interpreted = interpretCheckResult(result?.value, task.prompt, task.title)
        return sanitizeOutcome(sessionId, {
          ...interpreted,
          error: null,
          logs,
          durationMs,
          state: stateBox.getState(),
          stateDirty: !dryRun && stateBox.isDirty(),
        })
      }, { mountCapabilities: true })
    } catch (error) {
      return sanitizeOutcome(sessionId, {
        outcome: 'error',
        error: String(error?.message ?? error).slice(0, MAX_ERROR_CHARS),
        prompt: null,
        summary: null,
        logs: [],
        durationMs: Date.now() - startedAt,
        state: task.state ?? {},
        stateDirty: false,
      })
    } finally {
      if (hardTimer !== undefined) clearTimeout(hardTimer)
      inflightControllers.delete(controller)
    }
  }

  async function deliverWake(task, prompt, occurrenceAt) {
    const sessionId = resolveDeliverySessionId(task)
    if (sessionId === undefined) throw invalid('Target Bot or group chat no longer exists.')
    const framed = formatScheduledReminder(task, prompt, occurrenceAt)
    const message = createUserMessage({ content: [{ type: 'text', text: framed }], source: { kind: 'schedule' } })
    await withAgent(sessionId, async (agent) => {
      if (agent === undefined) throw new Error(`Could not activate target session ${sessionId}`)
      if (typeof agent.followup === 'function') {
        agent.followup(message)
        await ctx.get?.('sessions')?.flush?.(agent.session)
      } else if (typeof agent.send === 'function') {
        await agent.send(message)
      } else if (typeof agent.inbox?.enqueue === 'function') {
        agent.inbox.enqueue(message)
      } else {
        throw new Error(`Target agent ${sessionId} cannot accept scheduled messages`)
      }
    })
  }

  async function runTask(id, { dryRun = false, scheduled = false, armAfter = true } = {}) {
    const readOnly = rt.readOnly?.()
    if (readOnly !== undefined) throw Object.assign(new Error(readOnly), { code: 'bot/read-only' })
    const store = loadStore()
    const snapshot = store.tasks.find(item => item.id === id)
    if (snapshot === undefined) throw invalid('No such task')
    if (dryRun) {
      const outcome = await executeScript(snapshot, { dryRun: true })
      return {
        id: snapshot.id,
        dryRun: true,
        outcome: outcome.outcome,
        prompt: outcome.prompt,
        summary: outcome.summary,
        error: outcome.error,
        logs: outcome.logs,
        durationMs: outcome.durationMs,
      }
    }
    if (runningIds.has(id)) {
      return { id, outcome: 'busy', prompt: null, summary: 'Check is already running', error: null, logs: [], durationMs: 0 }
    }
    runningIds.add(id)
    const startedUpdatedAt = snapshot.updatedAt
    try {
      if (!targetExists(snapshot)) {
        await mutateStore((draft) => {
          const t = draft.tasks.find(item => item.id === id)
          if (!t || t.updatedAt !== startedUpdatedAt) return
          t.status = 'paused'
          t.pausedReason = 'target_missing'
          t.updatedAt = new Date().toISOString()
        })
        return { id, outcome: 'paused', prompt: null, summary: null, error: 'Target no longer exists', logs: [], durationMs: 0 }
      }
      const outcome = await executeScript(snapshot, { dryRun: false })
      const nowMs = Date.now()
      const nowIso = new Date(nowMs).toISOString()

      // Guard against mid-run deletion, pause, or edit before delivering or committing.
      const latest = loadStore().tasks.find(item => item.id === id)
      if (latest === undefined || latest.updatedAt !== startedUpdatedAt || (scheduled && latest.status !== 'active')) {
        return {
          id,
          dryRun: false,
          outcome: 'stale',
          prompt: null,
          summary: 'Task changed while check was running',
          error: null,
          logs: outcome.logs,
          durationMs: outcome.durationMs,
        }
      }

      // Deliver wake BEFORE committing dedup state so a delivery failure never burns
      // the script's cursor and instead counts toward the error circuit breaker.
      let effectiveOutcome = outcome
      if (outcome.outcome === 'triggered' && outcome.prompt) {
        try {
          await deliverWake(latest, outcome.prompt, nowIso)
        } catch (deliveryError) {
          const errMsg = `Delivery failed: ${String(deliveryError?.message ?? deliveryError).slice(0, MAX_ERROR_CHARS)}`
          rt.warn?.('ds-bot: script schedule %s %s', id, errMsg)
          effectiveOutcome = {
            ...outcome,
            outcome: 'error',
            error: errMsg,
            stateDirty: false,
          }
        }
      }

      let circuitBreakerPrompt = null
      await mutateStore((draft) => {
        const t = draft.tasks.find(item => item.id === id)
        if (!t || t.updatedAt !== startedUpdatedAt) return
        t.checkCount = (t.checkCount ?? 0) + 1
        t.lastCheckedAt = nowIso
        t.lastOutcome = effectiveOutcome.outcome
        t.updatedAt = nowIso
        if (effectiveOutcome.stateDirty) t.state = effectiveOutcome.state
        if (effectiveOutcome.outcome === 'error') {
          t.consecutiveErrors = (t.consecutiveErrors ?? 0) + 1
          t.lastError = effectiveOutcome.error
          const limit = t.maxConsecutiveErrors ?? DEFAULT_MAX_CONSECUTIVE_ERRORS
          if (t.consecutiveErrors >= limit) {
            t.status = 'paused'
            t.pausedReason = 'error_limit'
            circuitBreakerPrompt = `Scheduled check "${t.title}" paused after ${t.consecutiveErrors} consecutive errors.\nLast error: ${effectiveOutcome.error}`
          }
        } else {
          t.consecutiveErrors = 0
          t.lastError = null
          t.lastSummary = effectiveOutcome.summary ?? (effectiveOutcome.outcome === 'noop' ? 'No action needed' : t.lastSummary)
          if (effectiveOutcome.outcome === 'triggered') {
            t.triggerCount = (t.triggerCount ?? 0) + 1
            t.lastTriggeredAt = nowIso
          }
        }
        if (scheduled && t.status === 'active') {
          const next = computeNextOccurrence(t.when, nowMs)
          if (next === null) t.status = 'ended'
          else t.scheduledAt = next
        }
      })

      if (circuitBreakerPrompt !== null) {
        await deliverWake(latest, circuitBreakerPrompt, nowIso).catch((err) => {
          rt.warn?.('ds-bot: script schedule %s circuit-breaker notice failed: %s', id, err?.message ?? err)
        })
      }

      return {
        id,
        dryRun: false,
        outcome: effectiveOutcome.outcome,
        prompt: effectiveOutcome.prompt,
        summary: effectiveOutcome.summary,
        error: effectiveOutcome.error,
        logs: effectiveOutcome.logs,
        durationMs: effectiveOutcome.durationMs,
      }
    } finally {
      runningIds.delete(id)
      if (armAfter) armTimer()
    }
  }

  async function testDraft({ target, title, script, prompt, timeoutMs }) {
    const readOnly = rt.readOnly?.()
    if (readOnly !== undefined) throw Object.assign(new Error(readOnly), { code: 'bot/read-only' })
    const resolvedTarget = resolveTargetInput(target)
    const validScript = validateScriptText(script)
    const draftTask = {
      id: 'draft',
      title: String(title ?? '').trim() || 'Check draft',
      target: resolvedTarget,
      script: validScript,
      prompt: String(prompt ?? '').trim(),
      timeoutMs: clampTimeout(timeoutMs),
      state: {},
    }
    const outcome = await executeScript(draftTask, { dryRun: true })
    return {
      outcome: outcome.outcome,
      prompt: outcome.prompt,
      summary: outcome.summary,
      error: outcome.error,
      logs: outcome.logs,
      durationMs: outcome.durationMs,
    }
  }

  function resolveTargetInput(target) {
    const bot = rt.botOf(target)
    if (bot !== undefined) return { kind: 'bot', botId: bot.id }
    const room = rt.roomOf(target)
    if (room !== undefined) return { kind: 'room', roomId: room.id }
    throw invalid('No such Bot or group chat')
  }

  function clearTimer() {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
  }

  function armTimer(minDelayMs = 0) {
    clearTimer()
    if (disposed || driving || rt.readOnly?.() !== undefined || !isAvailable()) return
    const { tasks } = loadStore()
    let nextAt
    for (const task of tasks) {
      if (task.status !== 'active' || runningIds.has(task.id)) continue
      const at = Date.parse(task.scheduledAt)
      if (!Number.isFinite(at)) continue
      nextAt = nextAt === undefined ? at : Math.min(nextAt, at)
    }
    if (nextAt === undefined) return
    const delay = Math.max(minDelayMs, Math.min(nextAt - Date.now(), MAX_TIMER_DELAY_MS))
    timer = setTimeout(() => {
      timer = undefined
      void driveDue()
    }, delay)
    timer.unref?.()
  }

  async function driveDue() {
    if (disposed || rt.readOnly?.() !== undefined || !isAvailable()) return
    if (driving) { driveAgain = true; return }
    driving = true
    let hadPersistFailure = false
    try {
      do {
        driveAgain = false
        const now = Date.now()
        const due = loadStore().tasks.filter(task => (
          task.status === 'active'
          && !runningIds.has(task.id)
          && Date.parse(task.scheduledAt) <= now
        ))
        let cursor = 0
        const worker = async () => {
          while (!disposed && cursor < due.length) {
            const task = due[cursor]
            cursor += 1
            try {
              await runTask(task.id, { dryRun: false, scheduled: true, armAfter: false })
            } catch (error) {
              hadPersistFailure = true
              rt.warn?.('ds-bot: script schedule %s failed: %s', task.id, error?.message ?? error)
            }
          }
        }
        const concurrency = Math.min(MAX_CONCURRENT_CHECKS, due.length)
        await Promise.all(Array.from({ length: concurrency }, worker))
      } while (driveAgain && !disposed && !hadPersistFailure)
    } finally {
      driving = false
      armTimer(hadPersistFailure ? ERROR_BACKOFF_MS : 0)
    }
  }

  function projectViewTask(task, now) {
    const owner = targetOwner(task)
    if (owner === undefined || !targetExists(task)) return null
    const sessionId = resolveDeliverySessionId(task)
    const state = task.status === 'active'
      ? (now >= Date.parse(task.scheduledAt) ? 'overdue' : 'scheduled')
      : task.status === 'paused' ? 'paused' : 'finished'
    const base = {
      id: task.id,
      mode: 'script',
      kind: task.when?.kind ?? 'every',
      title: task.title,
      prompt: task.prompt ?? '',
      script: task.script,
      scheduledAt: task.scheduledAt,
      ...(task.when?.kind === 'every' ? { everySeconds: task.when.minutes * 60 } : {}),
      ...(task.when?.time ? { time: task.when.time } : {}),
      ...(task.when?.timeZone ? { timeZone: task.when.timeZone } : {}),
      ...(task.when?.weekdays ? { weekdays: task.when.weekdays } : {}),
      status: task.status,
      state,
      ...(task.pausedReason ? { pausedReason: task.pausedReason } : {}),
      sessionId,
      ...owner,
      timeoutMs: task.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      checkCount: task.checkCount ?? 0,
      triggerCount: task.triggerCount ?? 0,
      consecutiveErrors: task.consecutiveErrors ?? 0,
      lastCheckedAt: task.lastCheckedAt ?? null,
      lastTriggeredAt: task.lastTriggeredAt ?? null,
      lastOutcome: task.lastOutcome ?? null,
      lastSummary: task.lastSummary ?? null,
      lastError: task.lastError ?? null,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
    }
    const mask = sessionId === undefined ? undefined : rt.groupVaultMask?.(sessionId)
    return mask === undefined ? base : projectTaskWithMask(base, mask)
  }

  function listViewTasks(now = Date.now()) {
    const out = []
    for (const task of loadStore().tasks) {
      const projected = projectViewTask(task, now)
      if (projected !== null) out.push(projected)
    }
    return out
  }

  async function createTask({ target, title, script, prompt = '', when, timeoutMs, runnerBotId }, { signal, cancelMessage } = {}) {
    if (!isAvailable()) throw invalid('Code Mode runtime (ptcRuntime) is not available in this host.')
    const resolvedTarget = resolveTargetInput(target)
    if (resolvedTarget.kind === 'room' && rt.groupVaultUnavailable?.()) {
      throw new Error(GROUP_SCHEDULE_LOCKED)
    }
    const cleanTitle = String(title ?? '').trim()
    if (cleanTitle === '') throw invalid('Give the task a name')
    if (cleanTitle.length > MAX_TITLE) throw invalid(`Keep the name under ${MAX_TITLE} characters`)
    const cleanScript = validateScriptText(script)
    const cleanPrompt = String(prompt ?? '').trim()
    if (cleanPrompt.length > MAX_PROMPT_CHARS) throw invalid(`Keep the prompt under ${MAX_PROMPT_CHARS} characters`)
    const nowMs = Date.now()
    const normalizedWhen = normalizeWhen(when, nowMs)
    const scheduledAt = computeNextOccurrence(normalizedWhen, nowMs)
    if (scheduledAt === null) throw invalid('Pick a time in the future')
    const nowIso = new Date(nowMs).toISOString()
    const record = {
      id: `${SCRIPT_TASK_PREFIX}${randomUUID().slice(0, 12)}`,
      mode: 'script',
      title: cleanTitle,
      target: resolvedTarget,
      ...(resolvedTarget.kind === 'room' && typeof runnerBotId === 'string' && runnerBotId !== '' ? { runnerBotId } : {}),
      script: cleanScript,
      prompt: cleanPrompt,
      when: normalizedWhen,
      status: 'active',
      pausedReason: null,
      scheduledAt,
      createdAt: nowIso,
      updatedAt: nowIso,
      timeoutMs: clampTimeout(timeoutMs),
      maxConsecutiveErrors: DEFAULT_MAX_CONSECUTIVE_ERRORS,
      checkCount: 0,
      triggerCount: 0,
      consecutiveErrors: 0,
      lastCheckedAt: null,
      lastTriggeredAt: null,
      lastOutcome: null,
      lastSummary: null,
      lastError: null,
      state: {},
    }
    await mutateStore((draft) => {
      draft.tasks.push(record)
    }, { signal, cancelMessage })
    armTimer()
    return record
  }

  async function deleteTask(id, { signal, cancelMessage } = {}) {
    const removed = await mutateStore((draft) => {
      const idx = draft.tasks.findIndex(item => item.id === id)
      if (idx === -1) return false
      draft.tasks.splice(idx, 1)
      return true
    }, { signal, cancelMessage })
    if (!removed) throw invalid('No such task')
    armTimer()
  }

  async function setPaused(id, active) {
    const nowMs = Date.now()
    await mutateStore((draft) => {
      const task = draft.tasks.find(item => item.id === id)
      if (task === undefined || task.status === 'ended') throw invalid('No such task')
      if (task.status === (active ? 'active' : 'paused')) return
      if (!active && task.when?.kind === 'at' && Date.parse(task.scheduledAt) <= nowMs) {
        throw invalid('This task is due now and can’t be paused.')
      }
      if (active) {
        const next = computeNextOccurrence(task.when, nowMs)
        if (next === null) throw invalid('Pick a time in the future')
        task.scheduledAt = next
        task.status = 'active'
        task.pausedReason = null
        task.consecutiveErrors = 0
        task.lastError = null
      } else {
        task.status = 'paused'
        task.pausedReason = 'user'
      }
      task.updatedAt = new Date(nowMs).toISOString()
    })
    armTimer()
  }

  async function updateTask(id, patch, { signal, cancelMessage, expectedFingerprint } = {}) {
    const updated = await mutateStore((draft) => {
      const nowMs = Date.now()
      const task = draft.tasks.find(item => item.id === id)
      if (task === undefined) throw invalid('No such task')
      if (task.target?.kind === 'room' && rt.groupVaultUnavailable?.()) {
        throw new Error(GROUP_SCHEDULE_LOCKED)
      }
      if (expectedFingerprint !== undefined && taskConfigFingerprint(task) !== expectedFingerprint) {
        throw Object.assign(
          new Error('This scheduled check changed while approval was pending. Inspect it and ask for approval again.'),
          { code: 'bot/stale' },
        )
      }
      if (patch.title !== undefined) {
        const cleanTitle = String(patch.title).trim()
        if (cleanTitle === '') throw invalid('Give the task a name')
        if (cleanTitle.length > MAX_TITLE) throw invalid(`Keep the name under ${MAX_TITLE} characters`)
        task.title = cleanTitle
      }
      if (patch.prompt !== undefined) {
        const cleanPrompt = String(patch.prompt).trim()
        if (cleanPrompt.length > MAX_PROMPT_CHARS) throw invalid(`Keep the prompt under ${MAX_PROMPT_CHARS} characters`)
        task.prompt = cleanPrompt
      }
      if (patch.script !== undefined) {
        const nextScript = validateScriptText(patch.script)
        if (nextScript !== task.script) {
          task.script = nextScript
          task.consecutiveErrors = 0
          task.lastError = null
        }
      }
      if (patch.timeoutMs !== undefined) task.timeoutMs = clampTimeout(patch.timeoutMs)
      if (patch.when !== undefined) {
        const normalizedWhen = normalizeWhen(patch.when, nowMs)
        const next = computeNextOccurrence(normalizedWhen, nowMs)
        if (next === null) throw invalid('Pick a time in the future')
        task.when = normalizedWhen
        task.scheduledAt = next
        if (task.status === 'ended') task.status = 'active'
      }
      if (patch.active !== undefined) {
        if (patch.active === true) {
          const next = computeNextOccurrence(task.when, nowMs)
          if (next === null) throw invalid('Pick a time in the future')
          task.scheduledAt = next
          task.status = 'active'
          task.pausedReason = null
          task.consecutiveErrors = 0
          task.lastError = null
        } else {
          task.status = 'paused'
          task.pausedReason = 'user'
        }
      }
      task.updatedAt = new Date(nowMs).toISOString()
      return structuredClone(task)
    }, { signal, cancelMessage })
    armTimer()
    return updated
  }

  function roomsMatching(mask) {
    const rooms = new Set()
    for (const task of loadStore().tasks) {
      if (task.target?.kind === 'room' && redactDeep(task, mask) !== task) {
        rooms.add(task.target.roomId)
      }
    }
    return [...rooms]
  }

  // Strictly resolve active caller ownership (rejecting subagents, task sessions,
  // archived parts, and removed group members). Group callers bind execution to their
  // own `botId` (`runnerBotId`) rather than escalating to `room.admin`.
  function callerScope(exec) {
    const agent = exec?.agent
    const id = agent?.id
    if (typeof id !== 'string' || id === '') throw invalid('This tool requires a Bot chat session.')
    const depth = Math.max(agent?.session?.header?.delegationDepth ?? 0, agent?.options?.subagentDepth ?? 0)
    if (depth > 0) throw refused('Subagents cannot manage scheduled check scripts.')
    if (rt.taskOwners?.has(id)) throw refused('Background tasks cannot manage scheduled check scripts.')
    const chatBotId = rt.chatOwners?.get(id)
    if (chatBotId !== undefined && rt.botOf(chatBotId) !== undefined) {
      return { targetId: chatBotId, kind: 'bot', owner: { botId: chatBotId } }
    }
    const groupOwner = rt.groupOwners?.get(id)
    if (groupOwner !== undefined) {
      const room = rt.roomOf(groupOwner.roomId)
      if (room !== undefined && room.members?.includes(groupOwner.botId) && rt.botOf(groupOwner.botId) !== undefined) {
        return { targetId: room.id, kind: 'room', owner: { roomId: room.id }, runnerBotId: groupOwner.botId }
      }
    }
    throw invalid('Only an active Bot chat or active group member can manage scheduled check scripts.')
  }

  function ownsTask(scope, task) {
    if (scope.kind === 'room') {
      if (task.target?.kind !== 'room' || task.target.roomId !== scope.owner.roomId) return false
      // Inside a group, a non-admin member only manages scripts it runs (never admin scripts).
      const room = rt.roomOf(scope.owner.roomId)
      if (room?.admin !== scope.runnerBotId && task.runnerBotId !== scope.runnerBotId) return false
      return true
    }
    return task.target?.kind === 'bot' && task.target.botId === scope.owner.botId
  }

  // Mirrors `privacy.js` approval contract: always requires explicit user approval
  // (including under Full access via DS Bot's local pending card path), fail-closed
  // when approval/session is unavailable, route via `rt.requestActionApproval`, and
  // require `'allowed-once'`.
  async function requireScriptApproval(exec, toolName, { action, title, script, when, prompt = '', timeoutMs = DEFAULT_TIMEOUT_MS, active, previous }) {
    if (exec.signal?.aborted) throw refused('The approval was cancelled.')
    const approval = ctx.get?.('approval')
    if (approval === undefined || typeof approval.request !== 'function' || exec.agent?.session === undefined) {
      throw refused('Scheduled check scripts require user approval, and approval is unavailable in this session.')
    }
    const cleanPrompt = String(prompt ?? '').trim()
    const whenSummary = formatWhenSummary(when)
    const shortTitle = clipInline(title, 28)
    const prevPrompt = previous ? String(previous.prompt ?? '').trim() : ''
    const prevTimeoutMs = previous ? (previous.timeoutMs ?? DEFAULT_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS
    const titleChanged = previous !== undefined && title !== previous.title
    const scriptChanged = previous !== undefined && script !== previous.script
    const promptChanged = previous !== undefined && cleanPrompt !== prevPrompt
    const whenChanged = previous !== undefined && JSON.stringify(when) !== JSON.stringify(previous.when)
    const timeoutChanged = previous !== undefined && timeoutMs !== prevTimeoutMs
    const resuming = previous !== undefined && (
      (active === true && previous.status !== 'active')
      || (whenChanged && previous.status === 'ended' && active !== false)
    )
    const activeReset = previous !== undefined && active === true && previous.status === 'active'
    const onlyResume = resuming && !titleChanged && !scriptChanged && !promptChanged && !whenChanged && !timeoutChanged

    const changedFields = []
    if (resuming || activeReset) changedFields.push('active')
    if (titleChanged) changedFields.push('title')
    if (whenChanged) changedFields.push('when')
    if (timeoutChanged) changedFields.push('timeoutMs')
    if (promptChanged) changedFields.push('prompt')
    if (scriptChanged) changedFields.push('script')

    const enHeader = action === 'Create'
      ? `Create scheduled check script "${shortTitle}" (${whenSummary.en})?`
      : onlyResume
        ? `Resume scheduled check script "${shortTitle}" (${whenSummary.en})?`
        : resuming
          ? (whenChanged
            ? `Update and resume scheduled check script "${shortTitle}"?`
            : `Update and resume scheduled check script "${shortTitle}" (${whenSummary.en})?`)
          : (whenChanged
            ? `Update scheduled check script "${shortTitle}"?`
            : `Update scheduled check script "${shortTitle}" (${whenSummary.en})?`)
    const zhHeader = action === 'Create'
      ? `创建定时检查脚本「${shortTitle}」（${whenSummary.zh}）吗？`
      : onlyResume
        ? `恢复运行定时检查脚本「${shortTitle}」（${whenSummary.zh}）吗？`
        : resuming
          ? (whenChanged
            ? `更新并恢复运行定时检查脚本「${shortTitle}」吗？`
            : `更新并恢复运行定时检查脚本「${shortTitle}」（${whenSummary.zh}）吗？`)
          : (whenChanged
            ? `更新定时检查脚本「${shortTitle}」吗？`
            : `更新定时检查脚本「${shortTitle}」（${whenSummary.zh}）吗？`)

    const buildDisplay = (lang) => {
      const isEn = lang === 'en'
      const lines = [isEn ? enHeader : zhHeader]
      if (resuming) {
        const prevStatusZh = previous.status === 'paused' ? '已暂停' : previous.status === 'ended' ? '已结束' : previous.status
        lines.push(isEn ? `Status: ${previous.status} → active (resume)` : `状态：${prevStatusZh} → 恢复运行`)
      } else if (activeReset) {
        lines.push(isEn ? 'Status: reset active schedule' : '状态：重置启用计划')
      }
      if (titleChanged) {
        lines.push(isEn
          ? `Title: "${clipInline(previous.title, 24)}" → "${clipInline(title, 24)}"`
          : `名称：「${clipInline(previous.title, 24)}」→「${clipInline(title, 24)}」`)
      }
      if (whenChanged) {
        const prevWhen = formatWhenSummary(previous.when)
        lines.push(isEn
          ? `Schedule: ${prevWhen.en} → ${whenSummary.en}`
          : `计划：${prevWhen.zh} → ${whenSummary.zh}`)
      }
      if (timeoutChanged) {
        lines.push(isEn ? `Timeout: ${prevTimeoutMs}ms → ${timeoutMs}ms` : `超时：${prevTimeoutMs}ms → ${timeoutMs}ms`)
      } else if (action === 'Create' && timeoutMs !== DEFAULT_TIMEOUT_MS) {
        lines.push(isEn ? `Timeout: ${timeoutMs}ms` : `超时：${timeoutMs}ms`)
      }
      const mustShowScript = action === 'Create' || scriptChanged
      const reservedForScript = mustShowScript ? 100 : 0
      const showPrompt = promptChanged || ((action === 'Create' || resuming) && cleanPrompt !== '')
      if (showPrompt) {
        const label = isEn ? 'Prompt: ' : '唤醒提示词：'
        const cleared = isEn ? '(cleared)' : '（已清空）'
        const baseLen = lines.join('\n').length
        const availableForPrompt = MAX_APPROVAL_DISPLAY_CHARS - baseLen - 1 - reservedForScript - (reservedForScript > 0 ? 1 : 0) - label.length
        const promptCap = Math.min(promptChanged ? 160 : 140, Math.max(40, availableForPrompt))
        lines.push(`${label}${cleanPrompt === '' ? cleared : clipInline(cleanPrompt, promptCap)}`)
      }
      const prefix = lines.join('\n')
      const remaining = MAX_APPROVAL_DISPLAY_CHARS - prefix.length - 1
      if (scriptChanged) {
        const scriptLabel = isEn ? 'Script updated:\n' : '脚本已修改：\n'
        const codeBudget = remaining - scriptLabel.length
        if (codeBudget >= 12) return `${prefix}\n${scriptLabel}${clipScriptBlock(script, codeBudget)}`
        return `${prefix}\n${scriptLabel.trimEnd()}`.slice(0, MAX_APPROVAL_DISPLAY_CHARS)
      }
      if (remaining < 24) return prefix.slice(0, MAX_APPROVAL_DISPLAY_CHARS)
      return `${prefix}\n${clipScriptBlock(script, remaining)}`
    }
    const en = buildDisplay('en')
    const zh = buildDisplay('zh')
    const outcome = await (rt.requestActionApproval ?? (req => approval.request(req)))({
      agent: exec.agent,
      toolName,
      ...(exec.callId !== undefined ? { callId: exec.callId } : {}),
      reason: en,
      displayReason: { en, zh },
      ...(exec.signal ? { signal: exec.signal } : {}),
    }, {
      kind: 'script-schedule',
      arguments: {
        action,
        title,
        when,
        script,
        timeoutMs,
        ...(cleanPrompt !== '' ? { prompt: cleanPrompt } : {}),
        ...(active !== undefined ? { active } : {}),
        ...(changedFields.length > 0 ? { changedFields } : {}),
      },
    })
    if (outcome === 'allowed-once') return
    // DSH's `never` policy on non-full-access headless/delegated sessions also answers 'rejected'.
    throw refused(outcome === 'rejected'
      ? 'The scheduled check script was not approved (declined by the user or approval prompts are disabled in this session).'
      : outcome === 'cancelled'
        ? 'The approval was cancelled.'
        : 'Approval is unavailable or turned off for this session.')
  }

  const whenParamSchema = {
    type: 'object',
    description: 'Schedule timing: { kind: "every", minutes: 5 }, { kind: "daily", time: "09:00", timeZone: "Asia/Shanghai" }, { kind: "weekly", time: "09:00", timeZone: "UTC", weekdays: [1,2,3,4,5] }, or { kind: "at", at: "2030-01-01T09:00:00Z" }.',
    properties: {
      kind: { type: 'string', enum: ['every', 'daily', 'weekly', 'at'], required: true },
      minutes: { type: 'number' },
      time: { type: 'string' },
      timeZone: { type: 'string' },
      weekdays: { type: 'array', items: { type: 'number' } },
      at: { type: 'string' },
    },
    additionalProperties: false,
  }

  if (Array.isArray(rt.teamTools)) rt.teamTools.push(
    defineTool({
      name: 'schedule_script',
      description: 'Manage zero-token Code Mode check-script scheduled tasks for this chat or group. On each tick, the TypeScript/JS script runs via await tools.<name>(args) and await state.get(key) / state.set({ key, value }) / state.delete(key) / state.keys(); returning null/false/empty finishes silently with 0 tokens, while returning a non-empty prompt string wakes this chat. User approval is requested when creating or changing a script, title, prompt, schedule, timeout, or resuming a task.',
      parameters: {
        action: { type: 'string', enum: ['create', 'list', 'edit', 'delete', 'run'], required: true, description: 'Operation to perform.' },
        id: { type: 'string', description: 'Task id (sc_...), required for edit, delete, and run.' },
        title: { type: 'string', description: 'Short check name (at most 120 chars), required for create.' },
        script: { type: 'string', description: 'Async TypeScript/JS function body using tools.* and state.get(key)/state.set({ key, value }). Return null/false for 0-token no-op, or a prompt string to wake this chat.' },
        when: whenParamSchema,
        prompt: { type: 'string', description: 'Optional fallback prompt used when the script returns true.' },
        active: { type: 'boolean', description: 'For edit: false to pause, true to resume.' },
        timeout_ms: { type: 'number', description: 'Optional timeout per check in milliseconds (1000-120000, default 30000).' },
        dry_run: { type: 'boolean', description: 'For run: when true (default), runs without saving state or waking the chat.' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      async execute(args, exec) {
        await rt.load()
        const scope = callerScope(exec)
        switch (args.action) {
          case 'list': {
            const items = loadStore().tasks
              .filter(task => ownsTask(scope, task))
              .map(task => ({
                id: task.id,
                title: task.title,
                status: task.status,
                pausedReason: task.pausedReason ?? null,
                when: task.when,
                scheduledAt: task.scheduledAt,
                checkCount: task.checkCount ?? 0,
                triggerCount: task.triggerCount ?? 0,
                lastCheckedAt: task.lastCheckedAt ?? null,
                lastTriggeredAt: task.lastTriggeredAt ?? null,
                lastOutcome: task.lastOutcome ?? null,
                lastSummary: task.lastSummary ?? null,
                lastError: task.lastError ?? null,
              }))
            return { available: isAvailable(), items }
          }
          case 'create': {
            if (scope.kind === 'room' && rt.groupVaultUnavailable?.()) {
              throw new Error(GROUP_SCHEDULE_LOCKED)
            }
            const cleanTitle = String(args.title ?? '').trim()
            if (cleanTitle === '') throw invalid('Give the task a name')
            if (cleanTitle.length > MAX_TITLE) throw invalid(`Keep the name under ${MAX_TITLE} characters`)
            const cleanScript = validateScriptText(args.script)
            const cleanPrompt = String(args.prompt ?? '').trim()
            if (cleanPrompt.length > MAX_PROMPT_CHARS) throw invalid(`Keep the prompt under ${MAX_PROMPT_CHARS} characters`)
            const normalizedTimeoutMs = clampTimeout(args.timeout_ms)
            const nowMs = Date.now()
            const normalizedWhen = normalizeWhen(args.when, nowMs)
            if (computeNextOccurrence(normalizedWhen, nowMs) === null) throw invalid('Pick a time in the future')
            await requireScriptApproval(exec, 'schedule_script', {
              action: 'Create',
              title: cleanTitle,
              script: cleanScript,
              when: normalizedWhen,
              prompt: cleanPrompt,
              timeoutMs: normalizedTimeoutMs,
            })
            if (exec.signal?.aborted) throw refused('The approval was cancelled.')
            const created = await createTask({
              target: scope.targetId,
              title: cleanTitle,
              script: cleanScript,
              prompt: cleanPrompt,
              when: normalizedWhen,
              timeoutMs: normalizedTimeoutMs,
              ...(scope.runnerBotId === undefined ? {} : { runnerBotId: scope.runnerBotId }),
            }, { signal: exec.signal })
            return {
              id: created.id,
              title: created.title,
              status: created.status,
              scheduledAt: created.scheduledAt,
            }
          }
          case 'edit': {
            const existing = loadStore().tasks.find(item => item.id === args.id)
            if (existing === undefined || !ownsTask(scope, existing)) throw invalid('No such task')
            if (existing.target?.kind === 'room' && rt.groupVaultUnavailable?.()) {
              throw new Error(GROUP_SCHEDULE_LOCKED)
            }
            const cleanTitle = args.title !== undefined ? String(args.title).trim() : existing.title
            if (args.title !== undefined) {
              if (cleanTitle === '') throw invalid('Give the task a name')
              if (cleanTitle.length > MAX_TITLE) throw invalid(`Keep the name under ${MAX_TITLE} characters`)
            }
            const cleanScript = args.script !== undefined ? validateScriptText(args.script) : existing.script
            const cleanPrompt = args.prompt !== undefined ? String(args.prompt).trim() : (existing.prompt ?? '')
            if (cleanPrompt.length > MAX_PROMPT_CHARS) throw invalid(`Keep the prompt under ${MAX_PROMPT_CHARS} characters`)
            const existingTimeoutMs = existing.timeoutMs ?? DEFAULT_TIMEOUT_MS
            const normalizedTimeoutMs = args.timeout_ms !== undefined ? clampTimeout(args.timeout_ms) : existingTimeoutMs
            const nowMs = Date.now()
            const normalizedWhen = args.when !== undefined ? normalizeWhen(args.when, nowMs) : existing.when
            if (args.when !== undefined || args.active === true) {
              if (computeNextOccurrence(normalizedWhen, nowMs) === null) throw invalid('Pick a time in the future')
            }
            // Any edit that alters executable behavior or wake prompt inputs — script body,
            // fallback wake prompt, title (used as fallback wake prompt when `prompt` is empty),
            // timeout (affects whether the script completes and wakes the Bot), schedule timing
            // (which can also reactivate an ended task), or resuming (`active: true`) — requires
            // explicit user approval. Pausing (`active: false`) or no-op edits stay unblocked.
            const scriptChanged = args.script !== undefined && cleanScript !== existing.script
            const promptChanged = args.prompt !== undefined && cleanPrompt !== (existing.prompt ?? '')
            const whenChanged = args.when !== undefined && JSON.stringify(normalizedWhen) !== JSON.stringify(existing.when)
            const titleChanged = args.title !== undefined && cleanTitle !== existing.title
            const timeoutChanged = args.timeout_ms !== undefined && normalizedTimeoutMs !== existingTimeoutMs
            const reactivates = (args.active === true && existing.status !== 'active')
              || (args.when !== undefined && existing.status === 'ended' && args.active !== false)
            const activeReset = args.active === true && existing.status === 'active'
            const pauseOnly = args.active === false && existing.status !== 'paused'
            const needsApproval = scriptChanged
              || promptChanged
              || whenChanged
              || titleChanged
              || timeoutChanged
              || reactivates
              || activeReset
            if (!needsApproval && !pauseOnly) {
              if (exec.signal?.aborted) throw refused('The operation was cancelled.')
              return {
                id: existing.id,
                title: existing.title,
                status: existing.status,
                scheduledAt: existing.scheduledAt,
              }
            }
            const expectedFingerprint = needsApproval ? taskConfigFingerprint(existing) : undefined
            if (needsApproval) {
              await requireScriptApproval(exec, 'schedule_script', {
                action: 'Update',
                title: cleanTitle,
                script: cleanScript,
                when: normalizedWhen,
                prompt: cleanPrompt,
                timeoutMs: normalizedTimeoutMs,
                ...(args.active !== undefined ? { active: args.active } : {}),
                previous: {
                  title: existing.title,
                  script: existing.script,
                  prompt: existing.prompt ?? '',
                  when: existing.when,
                  timeoutMs: existingTimeoutMs,
                  status: existing.status,
                },
              })
              if (exec.signal?.aborted) throw refused('The approval was cancelled.')
            }
            const updated = await updateTask(args.id, {
              ...(titleChanged ? { title: cleanTitle } : {}),
              ...(scriptChanged ? { script: cleanScript } : {}),
              ...(promptChanged ? { prompt: cleanPrompt } : {}),
              ...(whenChanged || (args.when !== undefined && existing.status === 'ended') ? { when: normalizedWhen } : {}),
              ...(args.active !== undefined ? { active: args.active } : {}),
              ...(timeoutChanged ? { timeoutMs: normalizedTimeoutMs } : {}),
            }, {
              signal: exec.signal,
              cancelMessage: needsApproval ? 'The approval was cancelled.' : 'The operation was cancelled.',
              expectedFingerprint,
            })
            return {
              id: updated.id,
              title: updated.title,
              status: updated.status,
              scheduledAt: updated.scheduledAt,
            }
          }
          case 'delete': {
            const existing = loadStore().tasks.find(item => item.id === args.id)
            if (existing === undefined || !ownsTask(scope, existing)) throw invalid('No such task')
            await deleteTask(args.id, { signal: exec.signal, cancelMessage: 'The operation was cancelled.' })
            return { id: args.id, deleted: true }
          }
          case 'run': {
            const existing = loadStore().tasks.find(item => item.id === args.id)
            if (existing === undefined || !ownsTask(scope, existing)) throw invalid('No such task')
            return runTask(args.id, { dryRun: args.dry_run !== false, scheduled: false })
          }
          default:
            throw invalid(`Unknown action: ${args.action}`)
        }
      },
    }),
  )

  const notifyToolsChanged = () => {
    try { rt.syncScopedTools?.() } catch {}
    try { rt.notifyLocalAgentToolsChanged?.() } catch {}
  }

  // Start timer when ptcRuntime attaches or is already present, and tear down cleanly.
  if (typeof ctx.inject === 'function') {
    ctx.inject(['ptcRuntime'], (sub) => {
      if (disposed) return
      armTimer()
      notifyToolsChanged()
      sub.effect(() => () => {
        clearTimer()
        notifyToolsChanged()
      }, 'ds-bot: script schedules ptc timer')
    })
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      disposed = true
      clearTimer()
      for (const controller of [...inflightControllers]) {
        controller.abort(new Error('Host shutting down'))
      }
      inflightControllers.clear()
    }, 'ds-bot: script schedules lifecycle')
  }
  if (isAvailable()) armTimer()

  return {
    isAvailable,
    inScheduledCheck,
    hasTasks: () => listViewTasks(Date.now()).length > 0,
    listViewTasks,
    createTask,
    deleteTask,
    setPaused,
    updateTask,
    runTask,
    testDraft,
    roomsMatching,
    driveDue,
    armTimer,
  }
}
