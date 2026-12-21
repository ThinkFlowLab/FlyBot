// Scheduled tasks. DSH's schedule service stores each task with the Session it belongs
// to and, when it is due, sends its prompt to that Session as a new message. This
// module lists the team's tasks for Settings, creates and removes them there, and moves
// a Bot's tasks along when its chat goes on in a fresh part, so the Bot keeps seeing
// them. A group chat's task lives on the group's own Session, so the reminder reaches
// the group like a message from the user (see reminderText). DSH 0.2.0 mounts the service only with its Automation tasks bundle on, so
// the service is optional and every endpoint reports whether it is there.

import { defineTool } from '@deepseek-ai/dsh-tools'
import { isContextOnlySource } from './context-messages.js'
import { createScriptSchedules, isScriptTaskId } from './script-schedules.js'
import { GROUP_SCHEDULE_LOCKED, redactDeep } from './secrets.js'
import { threadCurrentOfPart, threadOfPart } from './threads.js'

const MAX_TITLE = 120

// DSH's schedule service fans out one `[SCHEDULE CHANGE]` notice per involved Session
// on EVERY edit — even one that changes nothing. Those notices pile up in a busy or
// high-frequency chat and surface as the notification storm of #2373. DS Bot therefore
// (a) never writes a no-op change itself, and (b) coalesces pending notices for the same
// task so only the newest one survives. Only genuine changes may still notify.

// `formatScheduleLocalTime` exists on dsh-schedule 0.2.2-rc.x; older optional installs
// may lack it entirely, and in strict pnpm plugin isolation the dynamic import may not
// resolve at all. The no-op fast path only needs to mirror DSH's own edit output shape,
// so when the real formatter cannot be imported a local `Intl` reproduction of the exact
// same shape (`YYYY-MM-DDTHH:mm:ss±HH:MM` in the record's zone) is used instead of
// silently degrading back into a real notice-storming edit.
const localFallbackFormatters = {
  formatScheduleLocalTime(record, instant) {
    const tzid = record?.kind === 'rrule' && typeof record.rrule === 'string'
      ? /(?:^|\n)DTSTART(?:;[^:\n;]*)*;TZID=([^:\n;]+)/m.exec(record.rrule)?.[1]
      : undefined
    const timeZone = record?.kind === 'rrule'
      ? (tzid ?? 'UTC')
      : (typeof record?.timeZone === 'string' && record.timeZone !== '' ? record.timeZone : 'UTC')
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-CA', {
        timeZone,
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit',
        hourCycle: 'h23', timeZoneName: 'longOffset',
      }).formatToParts(new Date(instant))
        .filter(part => part.type !== 'literal')
        .map(part => [part.type, part.value]),
    )
    const offset = parts.timeZoneName === 'GMT' ? '+00:00' : parts.timeZoneName.slice(3)
    return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${offset}`
  },
}
let scheduleFmtPromise = null
const scheduleFormatters = () => {
  if (scheduleFmtPromise === null) {
    scheduleFmtPromise = import('@deepseek-ai/dsh-schedule')
      .then(mod => (typeof mod?.formatScheduleLocalTime === 'function' ? mod : localFallbackFormatters))
      .catch(() => localFallbackFormatters)
  }
  return scheduleFmtPromise
}

// Only real text blocks carry text: a leading non-text block (an image or file ref) must
// not contribute a `''` that puts a phantom newline in front of the first line.
const textOfContent = content => (Array.isArray(content)
  ? content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n')
  : String(content ?? ''))

// DSH marks one administrative `[SCHEDULE CHANGE]` notice (dsh-schedule's notify()) with
// the same source.kind 'schedule' as a genuine reminder delivery. The first line still
// separates them without ambiguity: every delivery frames its content as JSON field lines
// under `[SCHEDULE REMINDER]` / `[SCHEDULE REMINDER BATCH]`, so a prompt that even starts
// with or mentions `[SCHEDULE CHANGE]` can never move it to the first line. The header
// must be its own line: `[SCHEDULE CHANGE]ing the plan` is user text, not a notice.
// parts.js reuses this single matcher when it hands queued input to a fresh part.
const SCHEDULE_CHANGE_FIRST_LINE = /^\[SCHEDULE CHANGE\](?:\r?\n|$)/
export const isScheduleChangeNotice = (message) => message?.source?.kind === 'schedule'
  && SCHEDULE_CHANGE_FIRST_LINE.test(textOfContent(message.content).trimStart())

// A `[SCHEDULE CHANGE]` notice's task id, or undefined for any other message
// (including genuine `[SCHEDULE REMINDER]` deliveries, which must never be coalesced).
const scheduleChangeTaskId = (message) => {
  if (!isScheduleChangeNotice(message)) return undefined
  const text = textOfContent(message.content)
  const match = /^schedule_id_json: (.*)$/m.exec(text)
  if (match === null) return undefined
  try {
    const id = JSON.parse(match[1])
    return typeof id === 'string' && id !== '' ? id : undefined
  } catch {
    return undefined
  }
}
// A time input reports HH:mm, or HH:mm:ss when the browser's picker shows seconds.
const TIME = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/
const withSeconds = time => (time.length === 5 ? `${time}:00` : time)

const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })
const refused = message => Object.assign(new Error(message), { code: 'bot/refused' })

const SCHEDULE_PLUGIN_MODULE = '@deepseek-ai/dsh-schedule'
const SCHEDULE_PATCH_ID = 'schedule'
const SCHEDULE_BUNDLE_RE = /^@deepseek-ai\/dsh-(?:experimental-)?(?:automation|schedule)(?:-bundle)?$/i
const ENABLE_ATTACH_WAIT_MS = 3_000

// What a group sees of a due reminder: DSH frames it for one Session's model
// ("[SCHEDULE REMINDER]" with JSON fields); the group gets each prompt as one line.
export function reminderText(text) {
  const prompts = []
  const one = /^reminder_prompt_json: (.*)$/m.exec(text)
  const batch = /^reminders_json: (.*)$/m.exec(text)
  try {
    if (one) prompts.push(JSON.parse(one[1]))
    if (batch) for (const entry of JSON.parse(batch[1])) prompts.push(entry.reminder_prompt)
  } catch {
    // A framing this module cannot read goes to the group as it came.
    return text
  }
  const lines = prompts.filter(prompt => typeof prompt === 'string' && prompt.trim() !== '')
  return lines.length === 0 ? text : lines.map(prompt => `[Scheduled task] ${prompt}`).join('\n')
}

// The create request that gives a stored record its timing again, for a move.
function requestOf(record) {
  const base = { title: record.title, prompt: record.prompt }
  if (record.kind === 'after' || record.kind === 'at') return { ...base, at: record.scheduledAt }
  if (record.kind === 'every') return { ...base, every_seconds: record.everySeconds }
  if (record.kind === 'daily') return { ...base, daily: { time: record.time, time_zone: record.timeZone } }
  if (record.kind === 'weekly') return { ...base, weekly: { time: record.time, time_zone: record.timeZone, weekdays: record.weekdays } }
  if (record.kind === 'cron') return { ...base, cron: { expression: record.expression, time_zone: record.timeZone } }
  return null
}

// DSH 0.2.2 keeps tasks Host-wide, each with a delivery target, and changes them through
// edit(); DSH 0.2.1 keeps them by Session. Both are served.
const hostWide = service => typeof service.edit === 'function'
// The existing Session a task delivers to; a task that opens new Sessions has none.
const sessionOf = entry => entry.target === undefined ? entry.sessionId : entry.target.kind === 'session' ? entry.target.sessionId : undefined
const scheduleCoordinates = new Set(['id', 'sessionId', 'botId', 'roomId', 'kind', 'state', 'status',
  'involvedSessionIds', 'scheduledAt', 'createdAt', 'updatedAt', 'deliveryFloorEndsAt'])

function projectSchedule(task, mask) {
  return Object.fromEntries(Object.entries(task).map(([key, value]) => {
    if (scheduleCoordinates.has(key)) return [key, value]
    if (key === 'target' && value?.kind === 'session') {
      const { kind, sessionId, ...fields } = value
      return [key, { kind, sessionId, ...redactDeep(fields, mask) }]
    }
    return [key, redactDeep(value, mask)]
  }))
}
const TIMING_KINDS = { at: 'at', every_seconds: 'every', daily: 'daily', weekly: 'weekly' }
const OWN_TASK_TOOLS = ['schedule_edit', 'schedule_view']
// DSH 0.2.2's list page: 100 by default, at most 500.
const LIST_PAGE = 100
const LIST_READ_LIMIT = 500
const OTHER_TASK_REFUSAL = 'This task belongs to another chat. A Bot reads and changes only the tasks of its own chat.'
const sameOwner = (a, b) => a !== undefined && b !== undefined && a.botId === b.botId && a.roomId === b.roomId
const timingOf = (selector) => {
  const [key] = Object.keys(selector)
  return { kind: TIMING_KINDS[key], [key]: selector[key] }
}

// The settings form's timing as a create request selector.
function selectorOf(when) {
  const zone = typeof when?.timeZone === 'string' && when.timeZone !== '' ? when.timeZone : 'UTC'
  switch (when?.kind) {
    case 'at': {
      const at = new Date(String(when.at ?? ''))
      if (Number.isNaN(at.getTime())) throw invalid('Pick a date and time')
      if (at.getTime() <= Date.now()) throw invalid('Pick a time in the future')
      return { at: at.toISOString() }
    }
    case 'daily':
      if (!TIME.test(String(when.time))) throw invalid('Pick a time of day')
      return { daily: { time: withSeconds(when.time), time_zone: zone } }
    case 'weekly': {
      if (!TIME.test(String(when.time))) throw invalid('Pick a time of day')
      const weekdays = [...new Set((Array.isArray(when.weekdays) ? when.weekdays : []).map(Number))].filter(day => Number.isInteger(day) && day >= 1 && day <= 7).sort()
      if (weekdays.length === 0) throw invalid('Pick at least one day')
      return { weekly: { time: withSeconds(when.time), time_zone: zone, weekdays } }
    }
    case 'every': {
      const minutes = Number(when.minutes)
      if (!Number.isInteger(minutes) || minutes < 1 || minutes > 7 * 24 * 60) throw invalid('Repeat every 1 minute to 7 days')
      return { every_seconds: minutes * 60 }
    }
    default:
      throw invalid('Pick when it runs')
  }
}

export function install(rt) {
  const { ctx, state } = rt
  const SCHEDULE_ATTACH_GRACE_MS = rt.config?.scheduleAttachWaitMs ?? 10_000
  let service = null
  let disposed = false
  let restartRequired = false
  let enableInFlight = null
  let scheduleDeadline = typeof ctx.inject === 'function' ? Date.now() + SCHEDULE_ATTACH_GRACE_MS : 0
  let scheduleGraceTimer
  const attachWaiters = new Set()

  const settleAttachWaiters = (attached) => {
    for (const resolve of [...attachWaiters]) resolve(attached)
    attachWaiters.clear()
  }
  const waitForAttach = (ms = ENABLE_ATTACH_WAIT_MS) => {
    if (service !== null) return Promise.resolve(true)
    if (disposed) return Promise.resolve(false)
    return new Promise((resolve) => {
      const done = (attached) => {
        clearTimeout(timer)
        attachWaiters.delete(done)
        resolve(attached)
      }
      const timer = setTimeout(() => done(service !== null), ms)
      timer.unref?.()
      attachWaiters.add(done)
    })
  }

  const clearGraceTimer = () => {
    if (scheduleGraceTimer === undefined) return
    clearTimeout(scheduleGraceTimer)
    scheduleGraceTimer = undefined
  }

  // DSH injects its schedule service after the plugin starts; while inside the attach
  // grace window, parts wait before archiving so unmoved reminders are not destroyed.
  const schedulesPending = () => !disposed && service === null && Date.now() < scheduleDeadline

  const armGraceRetry = () => {
    if (scheduleGraceTimer !== undefined || !schedulesPending()) return
    const wait = Math.max(1, scheduleDeadline - Date.now())
    scheduleGraceTimer = setTimeout(() => {
      scheduleGraceTimer = undefined
      if (disposed) return
      void rt.retireParts?.()
      void rt.retireTasks?.()
      void rt.heldBack?.()?.catch?.(error => rt.warn('ds-bot: handing on input kept in earlier parts failed: %s', error))
    }, wait)
    scheduleGraceTimer.unref?.()
  }

  const hasGroupScheduleService = () => service !== null && hostWide(service)
  const setService = (next) => {
    const available = hasGroupScheduleService()
    service = next
    if (rt.installed && available !== hasGroupScheduleService()) {
      rt.syncScopedTools?.()
      rt.notifyLocalAgentToolsChanged?.()
    }
  }

  const attach = (sub) => {
    if (disposed) return
    const own = sub.schedule
    setService(own)
    restartRequired = false
    clearGraceTimer()
    settleAttachWaiters(true)
    sub.effect(() => () => {
      if (service === own) {
        setService(null)
        if (!disposed) scheduleDeadline = Date.now() + SCHEDULE_ATTACH_GRACE_MS
      }
    }, 'ds-bot: schedule service')
    void rt.retireParts?.()
    void rt.retireTasks?.()
    void rt.heldBack?.()?.catch?.(error => rt.warn('ds-bot: handing on input kept in earlier parts failed: %s', error))
  }
  if (typeof ctx.inject === 'function') {
    ctx.effect(() => () => {
      disposed = true
      clearGraceTimer()
      settleAttachWaiters(false)
    }, 'ds-bot: schedule attach grace')
    ctx.inject(['schedule'], attach)
  } else if (ctx.get?.('schedule') !== undefined) attach({ schedule: ctx.get('schedule'), effect: (execute, label) => ctx.effect(execute, label) })

  // Only read pluginManager via ctx.get(...): real Cordis throws when accessing an
  // uninjected service property directly on ctx.
  const pluginManagerOf = () => ctx.get?.('pluginManager')
  const diagnosticOf = (entry) => {
    const raw = entry?.diagnostic ?? entry?.error?.diagnostic ?? (typeof entry?.error === 'string' ? entry.error : undefined)
    return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : undefined
  }
  async function findScheduleTarget(pm) {
    if (pm === undefined) return null
    if (typeof pm.listPlugins === 'function') {
      const plugins = await Promise.resolve(pm.listPlugins()).catch(() => [])
      const row = Array.isArray(plugins)
        ? plugins.find(entry => entry?.moduleName === SCHEDULE_PLUGIN_MODULE || entry?.patchId === SCHEDULE_PATCH_ID)
        : undefined
      if (row !== undefined) return { kind: 'plugin', row }
    }
    if (typeof pm.listBundles === 'function') {
      const bundles = await Promise.resolve(pm.listBundles()).catch(() => [])
      const bundle = Array.isArray(bundles)
        ? bundles.find(entry => typeof entry?.name === 'string' && SCHEDULE_BUNDLE_RE.test(entry.name))
        : undefined
      if (bundle !== undefined) return { kind: 'bundle', bundle }
    }
    return null
  }

  // The Bot (and group chat) a task's Session speaks for, the group chat for a group's
  // own Session, or nothing for a Session outside the team.
  const ownerOf = (sessionId) => {
    const chat = rt.chatOwners.get(sessionId)
    if (chat !== undefined) return { botId: chat }
    const room = rt.roomOf(sessionId)
    if (room !== undefined) return { roomId: room.id }
    return rt.groupOwners.get(sessionId) ?? rt.pastOwners.get(sessionId)
  }

  const scripts = createScriptSchedules(rt)
  rt.inScheduledCheck = scripts.inScheduledCheck
  rt.canScriptSchedule = (sessionId) => {
    if (!scripts.isAvailable() || rt.readOnly?.() !== undefined || rt.isBotSession?.(sessionId) !== true || rt.taskOwners?.has(sessionId)) return false
    if (rt.chatOwners?.has(sessionId)) return rt.botOf(rt.chatOwners.get(sessionId)) !== undefined
    const groupOwner = rt.groupOwners?.get(sessionId)
    if (groupOwner !== undefined) {
      const room = rt.roomOf(groupOwner.roomId)
      return room !== undefined && room.members?.includes(groupOwner.botId) && rt.botOf(groupOwner.botId) !== undefined
    }
    return false
  }

  function groupScheduleRoomFor(sessionId) {
    if (rt.chatOwners.has(sessionId) || rt.taskOwners.has(sessionId)) return undefined
    const owner = rt.groupOwners.get(sessionId)
    if (owner === undefined || rt.botOf(owner.botId) === undefined) return undefined
    const room = rt.roomOf(owner.roomId)
    return room?.members.includes(owner.botId) ? room : undefined
  }
  rt.canScheduleInGroup = sessionId => rt.readOnly() === undefined && hasGroupScheduleService() && groupScheduleRoomFor(sessionId) !== undefined

  const createdGroupSchedules = new WeakMap()
  rt.discardGroupSchedule = async (exec) => {
    const created = createdGroupSchedules.get(exec)
    if (created === undefined) return
    createdGroupSchedules.delete(exec)
    const { schedule, id, scheduledAt, updatedAt } = created
    const firstRunAt = Date.parse(scheduledAt)
    // An admitted delivery may not have a recorded receipt if persistence failed.
    if (Date.now() < firstRunAt && typeof updatedAt === 'string') {
      try {
        const controller = new AbortController()
        const { signal } = controller
        // DSH checks cancellation inside its schedule transaction, which can outwait a timer.
        signal.throwIfAborted = () => {
          if (Date.now() >= firstRunAt) controller.abort()
          AbortSignal.prototype.throwIfAborted.call(signal)
        }
        const result = await schedule.edit({ id, action: 'delete', expectedUpdatedAt: updatedAt }, undefined, signal)
        if (result?.deleted === true) return
      } catch { /* The delete could not be confirmed. */ }
    }
    throw new Error(`Scheduled task ${id} was created and may already have run. Do not retry. Unlock the vault on the writable host and check Settings → Scheduled tasks.`)
  }

  rt.teamTools.push(defineTool({
    name: 'group_schedule_create',
    description: 'At the user’s explicit request, schedule a message to be delivered as a user message in your current group chat. Returns the group name, task ID and next occurrence in UTC and in the recurrence’s time zone. After downtime only the latest missed occurrence is delivered; delivery can repeat after a crash.',
    parameters: {
      title: { type: 'string', required: true, description: 'Short task name in the user’s language, at most 120 characters. Leave timing to rrule.' },
      prompt: { type: 'string', required: true, description: 'The message or instruction to post to this group at each occurrence.' },
      rrule: {
        type: 'string',
        required: true,
        description: 'Use the same RFC 5545 recurrence format as schedule_create: a DTSTART line followed by an RRULE line. Use Z for UTC or TZID with an IANA zone for local time. The first delivery must be in the future; for a one-time task use FREQ=DAILY;COUNT=1. Example: "DTSTART;TZID=Asia/Singapore:20300101T090000\nRRULE:FREQ=DAILY".',
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          groupName: { type: 'string', required: true },
          id: { type: 'string', required: true },
          scheduledAt: { type: 'string', required: true },
          scheduledAtLocal: { type: 'string', required: true },
        },
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      const extra = Object.keys(args).find(key => !['title', 'prompt', 'rrule'].includes(key))
      if (extra !== undefined) throw invalid(`Unexpected argument "${extra}". This tool always targets your current group.`)
      await rt.load()
      const { formatScheduleLocalTime } = await scheduleFormatters()
      await rt.loadSecrets?.()
      const readOnly = rt.readOnly()
      if (readOnly !== undefined) throw Object.assign(new Error(readOnly), { code: 'bot/read-only' })
      const agent = exec.agent
      const depth = Math.max(agent?.session?.header?.delegationDepth ?? 0, agent?.options?.subagentDepth ?? 0)
      const room = depth === 0 ? groupScheduleRoomFor(agent?.id) : undefined
      if (room === undefined) throw invalid('Only a Bot speaking as a member of its current group chat can schedule a message there.')
      if (!hasGroupScheduleService()) throw invalid('Automation tasks for group chats are unavailable in DSH.')
      const title = args.title.trim()
      const prompt = args.prompt.trim()
      if (title === '') throw invalid('Give the task a name')
      if (title.length > MAX_TITLE) throw invalid(`Keep the name under ${MAX_TITLE} characters`)
      if (prompt === '') throw invalid('Say what the Bot should do')
      const schedule = service
      const target = { kind: 'session', sessionId: rt.sessionOfRoom(room) }
      if (rt.groupVaultUnavailable?.()) throw new Error(GROUP_SCHEDULE_LOCKED)
      const task = await schedule.create({
        title, prompt,
        timing: { kind: 'rrule', rrule: args.rrule },
        target,
      }, undefined, exec.signal)
      createdGroupSchedules.set(exec, { schedule, id: task.id, scheduledAt: task.scheduledAt, updatedAt: task.updatedAt })
      return {
        groupName: room.name,
        id: task.id,
        scheduledAt: task.scheduledAt,
        scheduledAtLocal: formatScheduleLocalTime(task, task.scheduledAt),
      }
    },
  }))

  // The part that now carries the thread a task's Session belongs to: a Bot's chat and an
  // older chat still open beside it each go on in their own thread. A group member's own
  // part has none here.
  const currentSessionOf = (owner, sessionId) => {
    if (owner === undefined || (owner.botId !== undefined && owner.roomId !== undefined)) return undefined
    if (owner.botId !== undefined) {
      const bot = rt.botOf(owner.botId)
      if (bot === undefined) return undefined
      // A background task's Session holds no schedules: the hand-off moves them to the
      // foreground chat, and a task may not make one. One found there was left by a move
      // that failed, so it goes back to the foreground chat.
      if (threadOfPart(bot, sessionId)?.thread === 'task') return rt.chatOf(owner.botId)
      return threadCurrentOfPart(bot, sessionId)
    }
    const room = rt.roomOf(owner.roomId)
    return room === undefined ? undefined : rt.sessionOfRoom(room)
  }
  const known = owner => owner !== undefined && (owner.botId === undefined ? rt.roomOf(owner.roomId) !== undefined : rt.botOf(owner.botId) !== undefined)
  const roomOfSchedule = (entry) => {
    const id = sessionOf(entry)
    return id === undefined ? undefined : (ownerOf(id) ?? rt.taskOwners?.get(id))?.roomId
  }
  async function roomsMatchingSchedules(mask) {
    const schedule = service
    try {
      const rooms = new Set(scripts.roomsMatching(mask))
      if (schedule === null) {
        if (schedulesPending() || await findScheduleTarget(pluginManagerOf()) !== null) return Object.keys(state.rooms)
        return [...rooms]
      }
      for (const entry of await schedule.catalog()) {
        const roomId = roomOfSchedule(entry)
        if (roomId !== undefined && redactDeep(entry, mask) !== entry) rooms.add(roomId)
      }
      return [...rooms]
    } catch {
      return Object.keys(state.rooms)
    }
  }

  const projectScheduleContent = (sessionId, content, mask = rt.groupVaultMask(sessionId), locked = rt.groupVaultUnavailable()) => {
    if (mask === undefined || !Array.isArray(content)) return content
    const projectText = (text) => {
      if (locked) return mask(text)
      return text.split('\n').map((line) => {
        const json = /^(\w+_json: )(.*)$/.exec(line)
        if (json !== null) {
          try {
            const value = JSON.parse(json[2])
            const masked = redactDeep(value, mask)
            return masked === value ? line : json[1] + JSON.stringify(masked)
          } catch { /* DSH's ordinary text fallback still needs masking. */ }
        }
        return mask(line)
      }).join('\n')
    }
    return content.map(block => block?.type === 'text' && typeof block.text === 'string'
      ? { ...block, text: projectText(block.text) }
      : redactDeep(block, mask))
  }

  // A group's own relay Session: its current part (`roomOwners`, plus the first part the
  // room id itself answers for) or an earlier part still lying around (`pastOwners` keeps
  // one with a roomId and no botId, unlike a member's own segments). Member sessions and
  // Bot chats are never relay Sessions.
  const isRelaySession = (sessionId) => rt.roomOf(sessionId) !== undefined
    || (rt.pastOwners?.get(sessionId)?.roomId !== undefined && rt.pastOwners.get(sessionId).botId === undefined)

  // Every `[SCHEDULE CHANGE]` notice a relay Session's durable inbox still holds, in both
  // pending lists, is noise the relay never reads. Removing each one durably (one splice
  // per notice) also covers copies persisted before this filter existed: they must never
  // sit ahead of a genuine delivery, because the loop claims only the head of next-turn
  // per turn, so a stranded head notice would end the waking turn as a noise-only no-op
  // and leave the real reminder queued behind it.
  const purgeRelayNotices = (inbox) => {
    if (typeof inbox?.remove !== 'function') return
    for (const pending of [...inbox.nextStep ?? [], ...inbox.nextTurn ?? []]) {
      if (!isScheduleChangeNotice(pending)) continue
      if (typeof pending.id !== 'string' || pending.id === '') continue
      try { inbox.remove(pending.id) } catch { /* a notice that already left the inbox is gone anyway */ }
    }
  }

  async function projectScheduledStep(sessionId, decision, step, agent) {
    if (!decision?.messages?.some(message => message.source?.kind === 'schedule')) return decision
    // A group chat's own Session is only the relay: it never reads its messages, but every
    // admitted one commits as `user/message` and is forwarded to the group as a post from
    // the user. A `[SCHEDULE CHANGE]` notice declares itself "not a delivery of the task",
    // so it is dropped from admission here — before it can be logged, queued as a fake user
    // post or invite the members ahead of the task's time. Genuine reminders always enter.
    // Bots' and members' own chats keep the notice as informational context — but only
    // when the batch carries genuine input for it to ride on (see the collapse below).
    const relay = isRelaySession(sessionId)
    const messages = relay ? decision.messages.filter(message => !isScheduleChangeNotice(message)) : decision.messages
    // A `[SCHEDULE CHANGE]` notice is never a reason to wake a model step: it declares
    // itself "not a delivery of the task and needs no action". The delivery path makes
    // it a waking kind ('schedule' is in parts.js' WAKING_KINDS — the genuine reminder
    // needs that), so a notice alone used to open a whole turn the model answered with
    // [PASS], and its commit then surfaced in the chat as a phantom "Routine started"
    // row. Defense in depth for notices persisted in an inbox before this gate existed:
    // when every waking input of the batch is such a notice and nothing but context-only
    // messages (runtime/time context, snapshots — the same non-waking sources
    // isContextOnlySource classifies) would survive, the step itself has no input to run.
    // The collapse mirrors parts.js' takeOverStep: a reject ends the opening
    // step as a no-op without a model call (the turn's ending is recorded as 'blocked',
    // which turns.js deliberately does not read as a failure, unlike 'error'); it also
    // passes straight through the outer clock listeners, so no time-context message revives
    // the empty batch into a wasted step. Past the first step an empty batch ends the turn
    // completed instead of degrading it to blocked.
    //
    // The exact cost of the mid-turn empty enter, verified against the real loop and the
    // real dsh-time-context plugin (schedules.test.js): the loop claims synchronously
    // inside send(), so only input written without any insertion event (a reload-window
    // delivery) can still reach this collapse. The clock listeners compose outside this
    // listener in production (they are prepended, and a reload may reorder them either
    // way), and they append their reading to ANY non-reject decision whose injection is
    // due — including this emptied one. After a turn-ending plain-text step (or finished
    // tool turn): when the clock is not due, enter:[] hits the loop's empty-batch break
    // and the turn ends with 0 extra model calls; when the clock is due, exactly 1 extra
    // clock-only step runs. Mid-tool-chain (while tool results still drive the next step),
    // enter:[] lets the normal follow-up step proceed cleanly instead of degrading the
    // turn to blocked, and never truncates queued input. Reject would truncate tool-chain
    // turns and strand queued input (the reject path never re-reads the inbox), so the
    // bounded single clock step is the correct trade.
    //
    // The gate is noise-driven, not relay-driven: on a relay Session notices are dropped
    // outright above, while on a member's or Bot's own chat they stay as context — so the
    // batch collapses only when the notices (dropped or merely present) were its every
    // waking input. A genuine [SCHEDULE REMINDER] delivery or any other real input beside
    // them never collapses, and there the notice rides along as the readable context it
    // exists to be. What a pure notice wake loses is nothing: committed or not, the notice
    // is identical noise, and anything it announces is visible in schedule_list.
    const noiseOnly = decision.messages.some(isScheduleChangeNotice)
      && !messages.some(message => !isContextOnlySource(message?.source) && !isScheduleChangeNotice(message))
    if (noiseOnly) {
      // dsh-agent-loop's step-1 reject path closes the turn without re-reading the inbox,
      // so anything still queued in next-turn would sit until some unrelated later wake.
      // Once the driver is fully idle, its remaining input is re-driven through the public
      // send/inbox surface (the same move parts.js' wake() performs), so a genuine reminder
      // stranded behind a pre-upgrade notice starts its turn at once. Mid-turn the empty
      // batch needs no such push: the turn's normal break re-reads the inbox itself.
      if (step === 1 && typeof rt.redriveInbox === 'function' && agent !== undefined && agent !== null) {
        const redrive = rt.redriveInbox
        void agent.whenIdle?.().then(() => {
          if (redrive(agent)) rt.warn('ds-bot: re-drove input stranded behind a collapsed schedule notice on %s', sessionId)
        }).catch(() => {})
      }
      return step === 1 ? { kind: 'reject' } : { kind: 'enter', messages: [] }
    }
    if (rt.groupVaultMask(sessionId) === undefined) return messages === decision.messages ? decision : { ...decision, messages }
    await rt.loadSecrets()
    return { ...decision, messages: messages.map(message => message.source?.kind === 'schedule'
      ? { ...message, content: projectScheduleContent(sessionId, message.content) }
      : message) }
  }

  // A Host-wide task delivering to this team Session (or already migrated from an earlier
  // part / retired task session onto that owner's current Session), or nothing.
  const teamTask = async (id, sessionId) => {
    const owner = ownerOf(sessionId)
    if (owner === undefined) return undefined
    const entry = (await service.catalog()).find(task => task.id === id)
    if (entry === undefined) return undefined
    const actual = sessionOf(entry)
    if (actual === sessionId) return entry
    const current = currentSessionOf(owner, sessionId)
      ?? (owner.botId !== undefined && owner.roomId !== undefined
        ? rt.roomOf(owner.roomId)?.sessions?.[owner.botId]
        : undefined)
    return current !== undefined && actual === current ? entry : undefined
  }

  async function schedulesView({ remote = false } = {}) {
    const scriptReady = scripts.isAvailable()
    if (scriptReady || scripts.hasTasks()) await rt.loadSecrets?.()
    const scriptTasks = scripts.hasTasks() ? scripts.listViewTasks(Date.now()) : []
    if (service === null) {
      if (restartRequired) {
        return {
          available: false,
          tasks: scriptTasks,
          restartRequired: true,
          ...(scriptReady || scriptTasks.length > 0 ? { scriptAvailable: scriptReady, canPause: true } : {}),
        }
      }
      const pm = pluginManagerOf()
      const target = await findScheduleTarget(pm)
      let canEnable = false
      let reason
      let error
      let pending = false
      if (target?.kind === 'plugin') {
        const { row } = target
        const entryId = row.entryId ?? row.id
        if (row.enabled === false) {
          reason = 'disabled'
          canEnable = !remote && row.readOnlyReason === undefined && typeof entryId === 'string' && entryId !== '' && typeof pm.setPluginEnabled === 'function'
        } else if (row.fiberPhase === 'failed' || row.status === 'error' || diagnosticOf(row) !== undefined) {
          reason = 'error'
          if (!remote) error = diagnosticOf(row)
        } else if (schedulesPending() || row.fiberPhase === 'pending' || row.fiberPhase === 'loading' || row.fiberPhase === 'unloading') {
          pending = true
        } else {
          // Enabled plugin with no live fiber past the startup/enable grace window
          // (e.g. Cordis failed to import the module before creating a fiber):
          // surface startup failure with recovery guidance instead of looping forever.
          reason = 'error'
        }
      } else if (target?.kind === 'bundle') {
        const { bundle } = target
        if (bundle.enabled === false) {
          reason = 'disabled'
          canEnable = !remote && bundle.readOnlyReason === undefined && typeof pm.setBundleEnabled === 'function'
        } else if (diagnosticOf(bundle) !== undefined) {
          reason = 'error'
          if (!remote) error = diagnosticOf(bundle)
        } else if (schedulesPending()) {
          pending = true
        }
      } else if (schedulesPending()) {
        pending = true
      }
      return {
        available: false,
        tasks: scriptTasks,
        ...(scriptReady || scriptTasks.length > 0 ? { scriptAvailable: scriptReady, canPause: true } : {}),
        ...(canEnable ? { canEnable: true } : {}),
        ...(reason !== undefined ? { reason } : {}),
        ...(error !== undefined ? { error } : {}),
        ...(pending ? { pending: true } : {}),
      }
    }
    await rt.loadSecrets()
    const now = Date.now()
    const tasks = []
    for (const entry of await service.catalog()) {
      const sessionId = sessionOf(entry)
      const owner = sessionId === undefined ? undefined : ownerOf(sessionId)
      if (!known(owner)) continue
      // The state DSH derives for its own view: a task past its next firing reads
      // overdue; a paused one stays paused; any other is finished. catalog() carries
      // the status but not this state, so it is derived the same way here.
      const state = entry.status === 'active' ? (now >= Date.parse(entry.scheduledAt) ? 'overdue' : 'scheduled')
        : entry.status === 'paused' ? 'paused' : 'finished'
      const task = { ...entry, sessionId, ...owner, state }
      const mask = rt.groupVaultMask(sessionId)
      tasks.push(mask === undefined ? task : projectSchedule(task, mask))
    }
    const merged = scriptTasks.length > 0
      ? [...tasks, ...scripts.listViewTasks(now)]
        .sort((a, b) => String(a.scheduledAt ?? '').localeCompare(String(b.scheduledAt ?? '')) || String(a.id).localeCompare(String(b.id)))
      : tasks
    // DSH 0.2.1 keeps tasks by Session and has no pause.
    return {
      available: true,
      canPause: hostWide(service),
      ...(scriptReady || scriptTasks.length > 0 ? { scriptAvailable: scriptReady } : {}),
      tasks: merged,
    }
  }

  const endpoints = {
    schedules: (_body, meta) => schedulesView(meta),
    async 'schedule-enable'() {
      const readOnly = rt.readOnly?.()
      if (readOnly !== undefined) throw Object.assign(new Error(readOnly), { code: 'bot/read-only' })
      if (service !== null || restartRequired) return schedulesView()
      if (enableInFlight !== null) return enableInFlight
      enableInFlight = (async () => {
        const pm = pluginManagerOf()
        if (pm === undefined) throw refused('Scheduled tasks cannot be turned on from here.')
        const target = await findScheduleTarget(pm)
        if (target === null) throw refused('Scheduled tasks are not available in this installation.')
        let outcome
        if (target.kind === 'plugin') {
          const { row } = target
          const entryId = row.entryId ?? row.id
          if (row.readOnlyReason !== undefined) throw refused('Scheduled tasks cannot be changed here.')
          if (typeof entryId !== 'string' || entryId === '' || typeof pm.setPluginEnabled !== 'function') {
            throw refused('Scheduled tasks cannot be turned on from here.')
          }
          outcome = await pm.setPluginEnabled(entryId, true)
        } else {
          const { bundle } = target
          if (bundle.readOnlyReason !== undefined) throw refused('Scheduled tasks cannot be changed here.')
          if (typeof pm.setBundleEnabled !== 'function') {
            throw refused('Scheduled tasks cannot be turned on from here.')
          }
          outcome = await pm.setBundleEnabled(bundle.name, true)
        }
        if (outcome?.application === 'overridden' || outcome?.outcome === 'overridden') {
          throw refused('Scheduled tasks are locked by your configuration.')
        }
        if (outcome?.error !== undefined || outcome?.application === 'failed' || outcome?.application === 'cancelled') {
          const diagnostic = typeof outcome?.error?.diagnostic === 'string' ? outcome.error.diagnostic.trim() : ''
          if (diagnostic !== '') throw refused(diagnostic)
          const code = outcome?.error?.code
          if (code === 'management-required' || code === 'unaddressable') {
            throw refused('Scheduled tasks cannot be changed here.')
          }
          throw refused('Could not turn on scheduled tasks.')
        }
        if (outcome?.application === 'restart-required') {
          restartRequired = true
          return schedulesView()
        }
        scheduleDeadline = Math.max(scheduleDeadline, Date.now() + SCHEDULE_ATTACH_GRACE_MS)
        await waitForAttach()
        return schedulesView()
      })().finally(() => { enableInFlight = null })
      return enableInFlight
    },
    async 'schedule-create'(body, meta) {
      if (body.mode === 'script') {
        if (meta?.remote) throw refused('Check-script tasks can only be created on this computer.')
        await scripts.createTask(body)
        return schedulesView(meta)
      }
      if (service === null) throw invalid('Automation tasks are off in DSH')
      const bot = rt.botOf(body.target)
      const room = rt.roomOf(body.target)
      if (bot === undefined && room === undefined) throw invalid('No such Bot or group chat')
      const title = String(body.title ?? '').trim()
      const prompt = String(body.prompt ?? '').trim()
      if (title === '') throw invalid('Give the task a name')
      if (title.length > MAX_TITLE) throw invalid(`Keep the name under ${MAX_TITLE} characters`)
      if (prompt === '') throw invalid('Say what the Bot should do')
      const sessionId = bot ? rt.chatOf(bot.id) : rt.sessionOfRoom(room)
      const selector = selectorOf(body.when)
      if (hostWide(service)) await service.create({ title, prompt, timing: timingOf(selector), target: { kind: 'session', sessionId } })
      else await service.create(sessionId, { title, prompt, ...selector })
      return schedulesView()
    },
    async 'schedule-delete'(body) {
      if (isScriptTaskId(body.id)) {
        await scripts.deleteTask(body.id)
        return schedulesView()
      }
      if (service === null) throw invalid('Automation tasks are off in DSH')
      if (ownerOf(body.sessionId) === undefined) throw invalid('No such task')
      if (hostWide(service)) {
        // Ids are Host-wide here, so the task must still deliver to the team Session named.
        if (await teamTask(body.id, body.sessionId) === undefined) throw invalid('No such task')
        await service.edit({ id: body.id, action: 'delete' })
      } else {
        await service.delete({ sessionId: body.sessionId, id: body.id })
      }
      return schedulesView()
    },
    // Pause keeps the task and its timing; resume picks the next time it comes round.
    // The edit names the version it read, so a delivery that ended a one-time task or a
    // Bot's own change in between is not overwritten; a conflict reads the task again.
    async 'schedule-pause'(body) {
      if (isScriptTaskId(body.id)) {
        await scripts.setPaused(body.id, body.active === true)
        return schedulesView()
      }
      if (service === null) throw invalid('Automation tasks are off in DSH')
      if (!hostWide(service)) throw invalid('No such task')
      const active = body.active === true
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const entry = await teamTask(body.id, body.sessionId)
        if (entry === undefined || entry.status === 'ended') throw invalid('No such task')
        if (entry.status === (active ? 'active' : 'paused')) return schedulesView()
        // A one-time task whose time has come is about to be delivered: paused now, it
        // would never run and could never resume.
        if (!active && (entry.kind === 'at' || entry.kind === 'after') && Date.parse(entry.scheduledAt) <= Date.now()) throw invalid('This task is due now and can’t be paused.')
        const patch = { active }
        // A task left on an earlier part (a move that failed) resumes on the chat's
        // current part: DSH refuses to resume onto an archived Session.
        const current = active ? currentSessionOf(ownerOf(body.sessionId), body.sessionId) : undefined
        if (current !== undefined && current !== body.sessionId) patch.target = { kind: 'session', sessionId: current }
        let result
        try {
          result = await service.edit({ id: body.id, action: 'update', patch, expectedUpdatedAt: entry.updatedAt ?? null })
        } catch (error) {
          // A one-time task whose time has passed has nothing left to resume to.
          if (error?.code === 'not_future' || error?.details?.code === 'not_future' || /no future occurrence/i.test(error?.message ?? '')) throw invalid('Pick a time in the future')
          if (/is archived/i.test(error?.message ?? '')) throw invalid('This task’s chat has ended. Delete the task and make it again.')
          throw error
        }
        if (result?.code === 'schedule_conflict') continue
        if (result?.code === 'schedule_not_found') throw invalid('No such task')
        return schedulesView()
      }
      throw invalid('The task just changed. Try again.')
    },
    async 'schedule-run'(body) {
      if (!isScriptTaskId(body.id)) throw invalid('Only check-script tasks can run here.')
      const result = await scripts.runTask(body.id, { dryRun: body.dryRun === true, scheduled: false })
      return { result, view: await schedulesView() }
    },
    async 'schedule-test'(body) {
      const result = await scripts.testDraft(body)
      return { result }
    },
  }

  let scheduleMoves = Promise.resolve()
  const movesFrom = fromId => (state.legacyScheduleMoves ?? []).filter(move => move.fromId === fromId)
  const saveMoves = moves => {
    if (moves.length === 0) delete state.legacyScheduleMoves
    else state.legacyScheduleMoves = moves
    return rt.save({ required: true })
  }
  const forgetMoves = moves => saveMoves((state.legacyScheduleMoves ?? []).filter(move => !moves.includes(move)))

  async function moveLegacySchedules(schedule, fromId, toId, canStopActivity) {
    const records = await schedule.list({ sessionId: fromId })
    const active = new Set(records.map(record => record.id))
    const stale = movesFrom(fromId).filter(move => !active.has(move.id))
    if (stale.length > 0) await forgetMoves(stale)
    const toStop = []
    for (const record of records) {
      let move = movesFrom(fromId).find(move => move.id === record.id && typeof move.copyId === 'string')
      if (move === undefined) {
        const request = requestOf(record)
        if (request === null || (request.at !== undefined && Date.parse(request.at) <= Date.now())) continue
        const copy = await schedule.create(toId, request)
        move = { fromId, id: record.id, copyId: copy.id }
        const other = (state.legacyScheduleMoves ?? []).filter(item => item.fromId !== fromId || item.id !== record.id)
        await saveMoves([...other, move])
      } else {
        // The earlier destination may already have moved or forwarded its reminders.
        // Keep the exact copy and ensure its receipt made it to disk before deleting.
        await rt.save({ required: true })
      }
      try {
        await schedule.delete({ sessionId: fromId, id: record.id })
      } catch (error) {
        if (!canStopActivity) throw error
        toStop.push(move)
        rt.warn('ds-bot: earlier copy of task %s not removed: %s', record.title, error?.message ?? error)
        continue
      }
      await forgetMoves([move])
    }
    if (toStop.length > 0) return () => forgetMoves(toStop)
  }

  async function moveSchedules(fromId, toId, { stopActivity = false, resolveTarget } = {}) {
    if (fromId === toId && typeof resolveTarget !== 'function') return
    if (service === null) {
      if (schedulesPending()) {
        armGraceRetry()
        throw Object.assign(new Error('schedule service is still attaching'), { code: 'schedule/pending' })
      }
      return
    }
    const schedule = service
    // A switch must see any reminders moved into its earlier part before it archives it.
    // When `resolveTarget` is provided, re-evaluate the live destination inside the
    // serialized `scheduleMoves` chain so recovery cannot move a reminder onto a part
    // whose own migration already ran.
    const move = scheduleMoves.then(async () => {
      const targetId = typeof resolveTarget === 'function' ? resolveTarget() : toId
      if (targetId === undefined || fromId === targetId) return
      if (!hostWide(schedule)) return moveLegacySchedules(schedule, fromId, targetId, stopActivity)
      // Moving in place keeps the next firing and carries paused tasks forward too.
      for (const entry of await schedule.catalog()) {
        // A task already delivering to the destination never shows up here: with
        // `fromId !== targetId` its `sessionOf` is the target, not `fromId`, so the
        // filter above already keeps it out — no separate skip is needed or reachable.
        if (entry.status === 'ended' || sessionOf(entry) !== fromId) continue
        await schedule.edit({ id: entry.id, action: 'update', patch: { target: { kind: 'session', sessionId: targetId } } })
      }
    })
    scheduleMoves = move.catch(() => {})
    return move
  }

  // DSH 0.2.2's task ids are Host-wide, so a Bot's schedule tools reach only the tasks
  // that deliver to its own chat, or to the same group place, in any of its parts.
  ctx.on('tools/pre-execute', async (exec, next) => {
    const decision = await next()
    if (decision.kind !== 'allow' || !OWN_TASK_TOOLS.includes(exec.name) || service === null || !hostWide(service)) return decision
    await rt.load()
    const caller = exec.agent?.id
    if (!rt.isBotSession(caller)) return decision
    const entry = (await service.catalog()).find(task => task.id === exec.arguments?.id)
    // An unknown id gets DSH's own not-found result.
    if (entry === undefined) return decision
    const target = sessionOf(entry)
    if (target !== undefined && sameOwner(ownerOf(caller), ownerOf(target))) return decision
    return { kind: 'deny', reason: OTHER_TASK_REFUSAL }
  })
  // schedule_list pages over every Host task and cannot filter by Session, and only the
  // tool formats its items. So the tool is asked for the Host range that holds the
  // caller's page (catalog() keeps list()'s order), and the other chats' tasks in that
  // range are dropped. A page whose tasks span more than one Host page comes back
  // short; total still counts all of the caller's tasks, so the next offset goes on.
  //
  // `schedule_edit` writes every field it is given, and DSH announces every write to all
  // involved Sessions. Batch rewrites (the migration pattern of #2373) mostly re-write
  // what is already stored, so a patch whose every field already matches the record is
  // answered from cache and never reaches the service at all. Whenever ANY field is a
  // real change, the complete caller patch goes through untouched: fields are never
  // stripped against an unguarded catalog snapshot, because a concurrent write in
  // between would silently drop part of the update while reporting success.
  //
  // Both filters share this single `tools/execute` listener so plugin hook registration
  // order stays identical for downstream listeners (such as secret redaction).
  ctx.on('tools/execute', async function listOwnSchedules(exec, next) {
    if (service === null || !hostWide(service)) return next()
    if (exec.name === 'schedule_edit') {
      // The no-op fast path answers from cache instead of running the tool, so it must never
      // bypass DSH's own caller authorization: a call without an Agent is `internal_error` in
      // DSH, and a delegated subagent is refused as `subagent_session`. Both must reach the
      // real tool unchanged.
      const agent = exec.agent
      if (agent === undefined || agent === null) return next()
      const delegationDepth = Math.max(agent.session?.header?.delegationDepth ?? 0, agent.options?.subagentDepth ?? 0)
      if (!Number.isSafeInteger(delegationDepth) || delegationDepth < 0 || delegationDepth > 0) return next()
      const args = exec.arguments
      if (args?.action !== 'update' || typeof args.id !== 'string' || args.id === '') return next()
      let entry
      try {
        await rt.load()
        entry = (await service.catalog()).find(task => task.id === args.id)
      } catch {
        return next()
      }
      if (entry === undefined) return next()
      // The optimistic lock is part of the write contract: a caller editing against a stale
      // `updatedAt` must hit the real service so it gets `schedule_conflict` and nothing
      // changes — even when every field it passed already matches the current record.
      if (args.expectedUpdatedAt !== undefined && args.expectedUpdatedAt !== (entry.updatedAt ?? null)) return next()

      // Explicit timing (`rrule`, and any other timing selector) or `target` fields are NEVER
      // no-ops, even when their value matches the stored record: DSH validates the target
      // Session on ANY explicit timing or target update (an archived target session must be
      // rejected even if nothing about the timing or destination would change), and a timing
      // re-arm recomputes the next occurrence. Only `title`, `prompt` and the `active:false`
      // pause of an already-paused task can ever be answered from cache.
      const TIMING_OR_TARGET_FIELDS = ['rrule', 'at', 'every', 'cron', 'timezone', 'timing', 'target']
      if (TIMING_OR_TARGET_FIELDS.some(field => args[field] !== undefined)) return next()

      // A field counts as "same as stored" only toward the pure no-op decision below. The
      // fields themselves are NEVER rewritten: without `expectedUpdatedAt` the caller's lock
      // is unguarded, so this catalog snapshot can already be stale the moment it is read.
      // Stripping a field whose stored value a concurrent writer changed in between would
      // silently drop part of the caller's requested patch while reporting success — the
      // complete caller patch must reach DSH's authoritative atomic update untouched.
      const same = (field) => {
        if (field === 'title') return typeof args.title === 'string' && args.title.trim() === entry.title
        if (field === 'prompt') return typeof args.prompt === 'string' && args.prompt.trim() === entry.prompt
        if (field === 'active') {
          // active:true is NEVER a no-op, even on an already-active task: DSH validates the
          // target and recomputes the next fire time (and answers not_future when a one-time
          // task has no occurrence left), so it must always reach the real service. Only
          // active:false on an already-paused task cannot change anything at all.
          return args.active === false && entry.status === 'paused'
        }
        return false
      }
      const fields = ['title', 'prompt', 'active'].filter(field => args[field] !== undefined)
      if (fields.length === 0) return next()
      const anyChanging = fields.some(field => !same(field))
      if (anyChanging) return next()

      // Nothing in the patch would change: answer with the task as it stands, in the exact
      // shape DSH's own edit result takes, so the caller believes the write it asked for.
      // Any failure to reproduce that shape falls back to the real edit rather than risking
      // a malformed cached answer.
      try {
        const mod = await scheduleFormatters()
        if (mod === null) return next()
        const { involvedSessionIds: _involved, createdAt: _created, executionActive: _execution, deliveryFloorEndsAt: _floor, lastDelivery, ...record } = entry
        return {
          isError: false,
          value: {
            ...record,
            ...(typeof entry.scheduledAt === 'string'
              ? { scheduledAtLocal: mod.formatScheduleLocalTime(entry, entry.scheduledAt) }
              : {}),
            ...(lastDelivery === undefined ? {} : {
              lastDelivery: {
                scheduledAt: lastDelivery.scheduledAt,
                deliveredAt: lastDelivery.deliveredAt,
                targetSessionId: lastDelivery.targetSessionId,
              },
            }),
          },
        }
      } catch {
        return next()
      }
    }
    if (exec.name !== 'schedule_list') return next()
    await rt.load()
    const own = rt.isBotSession(exec.agent?.id) ? ownerOf(exec.agent.id) : undefined
    if (own === undefined) return next()
    const asked = exec.arguments ?? {}
    const limit = asked.limit ?? LIST_PAGE
    const offset = asked.offset ?? 0
    const mine = entry => {
      const target = sessionOf(entry)
      return target !== undefined && sameOwner(own, ownerOf(target))
    }
    // An invalid page gets DSH's own input error; a page it accepts anyway is still narrowed.
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > LIST_READ_LIMIT || !Number.isSafeInteger(offset) || offset < 0) {
      const result = await next()
      if (result.isError || !Array.isArray(result.value?.items)) return result
      const items = result.value.items.filter(mine)
      const total = (await service.catalog()).filter(entry => mine(entry) && (asked.active === undefined || (entry.status === 'active') === asked.active)).length
      return { ...result, value: { ...result.value, items, shown: items.length, total } }
    }
    const pool = (await service.catalog()).filter(entry => asked.active === undefined || (entry.status === 'active') === asked.active)
    const positions = pool.flatMap((entry, at) => (mine(entry) ? [at] : []))
    const page = positions.slice(offset, offset + limit)
    const from = page[0] ?? pool.length
    exec.arguments = { ...asked, offset: from, limit: page.length === 0 ? 1 : Math.min(LIST_READ_LIMIT, page.at(-1) - from + 1) }
    let result
    try {
      result = await next()
    } finally {
      exec.arguments = asked
    }
    if (result.isError || !Array.isArray(result.value?.items)) return result
    const items = result.value.items.filter(mine).slice(0, limit)
    return { ...result, value: { ...result.value, items, shown: items.length, total: positions.length, limit, offset } }
  })

  // DSH injects one `[SCHEDULE CHANGE]` notice per involved Session per edit, with no
  // cross-edit deduplication. A batch rewrite therefore leaves several obsolete notices
  // for the same task pending in one chat, and they surface one batch per turn as noise.
  // Every notice already describes the task's CURRENT state and needs no action, so when
  // a newer notice for the same task arrives, pending older ones for it are obsolete and
  // are dropped here; reminders and messages of any other kind are never touched.
  // A group relay Session drops the notice outright instead: its agent never reads it,
  // while any copy left pending in nextStep can be promoted into a waking followup when a
  // folder switch moves the group on to a fresh part. Member sessions and Bot chats keep
  // theirs — their agents genuinely read it — and a notice without a parseable task id is
  // still a noise notice on a relay Session, so the immediate drop precedes the id check.
  //
  // The relay purge sweeps the whole inbox on every insertion, not just the new arrival:
  // the event fires inside send() BEFORE the driver is woken, so notices persisted before
  // this filter existed leave the queue while there is still time — a waking delivery's
  // first claim then picks the genuine input behind them instead of the noise copy, which
  // is the exact race that used to strand a real reminder behind a pre-upgrade notice.
  ctx.on('agent/inbox/inserted', ({ agent, message } = {}) => {
    if (message === undefined || message === null) return
    const inbox = agent?.inbox
    if (typeof inbox?.remove !== 'function') return
    if (isRelaySession(agent?.id)) {
      purgeRelayNotices(inbox)
      return
    }
    const taskId = scheduleChangeTaskId(message)
    if (taskId === undefined) return
    const insertedId = message.id
    for (const list of [inbox.nextStep ?? [], inbox.nextTurn ?? []]) {
      for (const pending of [...list]) {
        if (pending === message || (insertedId !== undefined && pending?.id === insertedId)) continue
        if (scheduleChangeTaskId(pending) !== taskId) continue
        if (typeof pending?.id !== 'string' || pending.id === '') continue
        try { inbox.remove(pending.id) } catch { /* a notice that already left the inbox is gone anyway */ }
      }
    }
  })

  // A relay Session resumed or created under this version may carry notices its inbox
  // persisted before the insertion filter existed. They leave before anything can claim,
  // forward or promote them: the creation listeners run before the agent is handed out,
  // and the insertion sweep above covers every later arrival. State is adopted
  // synchronously inside rt.load(), so a loaded store answers at once; only a creation
  // from inside the load itself (an adopt listener resolving an agent) defers the sweep
  // past it — awaiting rt.load() directly here would deadlock that very load.
  ctx.on('agent/created', ({ agent } = {}) => {
    if (agent === undefined || agent === null || typeof agent.inbox?.remove !== 'function') return
    if (rt.hasLoaded?.() === true) {
      if (isRelaySession(agent.id)) purgeRelayNotices(agent.inbox)
      return
    }
    void rt.load().then(() => {
      if (isRelaySession(agent.id)) purgeRelayNotices(agent.inbox)
    }).catch(() => {})
  })

  async function blockedScheduleSessionIds() {
    const blocked = new Set()
    const schedule = service
    if (schedule !== null) {
      for (const entry of await schedule.catalog()) {
        if (entry.status === 'active' || entry.executionActive === true) {
          const id = sessionOf(entry)
          if (id !== undefined) blocked.add(id)
        }
        if (entry.executionActive === true) {
          for (const id of entry.involvedSessionIds ?? []) blocked.add(id)
        }
      }
    }
    return blocked
  }

  Object.assign(rt, { scheduleEndpoint: (endpoint, body, meta) => endpoints[endpoint](body ?? {}, meta ?? {}), moveSchedules, schedulesPending,
    blockedScheduleSessionIds, roomsMatchingSchedules, projectScheduleContent, projectScheduledStep, scriptSchedules: scripts })
}
