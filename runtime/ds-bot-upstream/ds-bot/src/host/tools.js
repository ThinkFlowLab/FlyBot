// Team tools: the roster, bot-to-bot delegations & notes, group chat settings and posts,
// and question/view cards. Backed by `rt.coordDb` + `rt.kickScheduler()` + D1/D4 adapter.
import { randomUUID } from 'node:crypto'
import { isAbsolute, join, resolve } from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { readAvatar } from './avatar.js'
import { carryPrefixReusableCompaction, createSystemPromptPinner } from './cache-prefix.js'
import {
  CATALOG_PACK_TOOLS,
  COLORS,
  EXTRA_COLORS,
  GROUP_ONLY_TOOLS,
  MESSAGE_INLINE_MAX,
  ROLE_MAX,
  ROOM_MODES,
  SOURCE_KIND,
  TASK_HIDDEN_TEAM_TOOLS,
  TEXT_KEPT,
  VAULT_SHELL_TOOL,
} from './constants.js'
import { expandHome, within } from './folders.js'
import { missingFileRefs } from './claims.js'
import { absoluteLinks } from './links.js'
import { isLocalAgentRoute, splitProfileRoute } from './local-agents/engines.js'
import { NAME_MAX } from './requests.js'
import { serviceOf } from './services.js'
import { roomNote, roomRequest, waitsOnMember } from './room-message.js'
import { splitRef, unquote } from './text.js'
import { activeTasksOf, foregroundAddress, ownChatSessions } from './threads.js'
import { captureMentionRefs, mentionSpans } from '../shared/mentions.js'
import { stripToolCallTags } from '../shared/assistant-text.js'
import { inlineToolSchemaRefs, plainToolSchema } from './tool-schema.js'
import { resolveViewInput, showViewDescription, showViewParameters, viewCardText } from '../deep-view/core.js'
import { viewCardImText } from '../deep-view/im-format.js'
import { BUILTIN_PACKS, install as installBuiltinPacks } from './builtin-packs.js'
import { mergeCapabilityLibrary } from './catalog-skills.js'

export const output = { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] }
export const GROUP_REF = { type: 'string', required: true, description: 'Exact group chat name from list_bots' }

function clonePlainJson(value, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object') return value
  if (seen.has(value)) return undefined
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      const out = []
      for (const item of value) {
        if (typeof item === 'function' || typeof item === 'symbol') continue
        out.push(clonePlainJson(item, seen))
      }
      return out
    }
    const out = {}
    for (const [key, entry] of Object.entries(value)) {
      if (entry === undefined || typeof entry === 'function' || typeof entry === 'symbol') continue
      const cloned = clonePlainJson(entry, seen)
      if (cloned !== undefined) out[key] = cloned
    }
    return out
  } finally {
    seen.delete(value)
  }
}

function detachParameters(parameters) {
  if (parameters === null || typeof parameters !== 'object') return parameters
  try {
    return structuredClone(parameters)
  } catch {
    // Non-cloneable schema properties (e.g. helper functions/symbols) must still
    // produce a detached copy instead of leaking the host's live mutable object.
    return clonePlainJson(parameters)
  }
}

export function projectToolSchemaEntry(entry) {
  if (entry === null || typeof entry !== 'object' || typeof entry.name !== 'string') return undefined
  return {
    name: entry.name,
    description: entry.description,
    parameters: detachParameters(entry.parameters),
    ...(entry.deferLoading === true ? { deferLoading: true } : {}),
  }
}

function rawToolEntriesOf(ctx, agent, { preferDefinitions = false } = {}) {
  const tools = ctx?.tools
  // On DSH <= 0.2.2, `tools.schemas(agent)` calls `definitions(agent).map(projectToolSchema)`
  // which deep-clones every parameter schema (`snapshotJsonValue` / `walkJsonValue`). When a
  // caller only needs tool names (e.g. masking), prefer `definitions(agent)` on real hosts
  // where `schemas` is inherited from the prototype rather than an own mock/spy override, while
  // still preferring `getAll(agent)` on DSH >= 0.2.3 so PTC root selection stays authoritative.
  const enumerate = preferDefinitions && typeof tools?.getAll !== 'function' && typeof tools?.definitions === 'function'
    && (typeof tools?.schemas !== 'function' || !Object.hasOwn(tools, 'schemas'))
    ? () => tools.definitions(agent)
    : typeof tools?.schemas === 'function' ? () => tools.schemas(agent)
      : typeof tools?.getAll === 'function' ? () => tools.getAll(agent)
        : typeof tools?.definitions === 'function' ? () => tools.definitions(agent)
          : undefined
  if (enumerate === undefined) return undefined
  let entries
  try {
    entries = enumerate()
  } catch {
    return undefined
  }
  if (!Array.isArray(entries)) return undefined
  // A PTC-rooted host serves `run_code` as its whole model-facing list: the
  // underlying tools never enumerate, so masking and bridging decisions must
  // treat this as non-enumerable (undefined), not as "the Agent serves exactly
  // one tool" — or every bridged and blind-denied tool falls away (#2553).
  if (entries.length === 1 && entries[0] !== null && typeof entries[0] === 'object' && entries[0]?.name === 'run_code') return undefined
  return entries
}

// The model-facing tool schemas an Agent is served, enumerated through whichever
// API the host's tools service offers: `tools.schemas(scope)` on DSH up to
// 0.2.2, `tools.getAll(scope)` since 0.2.3-alpha.1 renamed it (the entries of
// the root the scope selects), `tools.definitions(scope)` as the last resort.
// getAll() entries are full definitions; only the model-facing schema fields
// are projected, as `projectToolSchema()` does inside DSH. `undefined` means the
// host offers no enumeration — or it refused this read (e.g. a PTC-rooted host
// whose root is not selected yet) — not that the Agent serves no tools; callers
// that mask by enumeration must then decide how to fail, never crash with
// `ctx.tools.schemas is not a function` (#2553).
export function toolSchemasOf(ctx, agent) {
  const entries = rawToolEntriesOf(ctx, agent)
  if (entries === undefined) return undefined
  // Only entries with a string name mean anything to the masking callers, and
  // the projected schema is detached from the host's live definition: callers
  // compare and re-register these, so they must not alias or leak a mutable
  // parameters object another fiber rewrites.
  const projected = []
  for (const entry of entries) {
    const schema = projectToolSchemaEntry(entry)
    if (schema !== undefined) projected.push(schema)
  }
  return projected
}

// Lightweight name-only enumeration for masking callers: skips schema
// projection and parameter deep-cloning while preserving the exact same
// DSH 0.2.2 / 0.2.3 / PTC non-enumerable contract as `toolSchemasOf` (#3000).
export function toolNamesOf(ctx, agent) {
  const entries = rawToolEntriesOf(ctx, agent, { preferDefinitions: true })
  if (entries === undefined) return undefined
  const names = new Set()
  for (const entry of entries) {
    if (entry !== null && typeof entry === 'object' && typeof entry.name === 'string') {
      names.add(entry.name)
    }
  }
  return names
}

// Probe a finite set of tool names when bulk enumeration is unavailable (e.g. a
// PTC-rooted host whose bulk list exposes only `run_code`), preserving per-Agent
// scoping and restrictions (#2553). DSH 0.2.3 renamed the registration lookup:
// `tools.get(name, scope)` reads only the entries of the scope's selected root
// (a PTC root: only `run_code`), while the scope's registrations — the program
// bindings a PTC root's programs call, inherited scheduling tools included —
// resolve through `registered(name, scope)` (#2624 P1). Up to 0.2.2, `get` is
// itself the registration lookup, so it stays the fallback.
export function toolSchemasByName(ctx, agent, names) {
  const lookup = (tools) => typeof tools?.registered === 'function' ? name => tools.registered(name, agent)
    : typeof tools?.get === 'function' ? name => tools.get(name, agent)
      : undefined
  const get = lookup(ctx?.tools) ?? lookup(agent?.ctx?.tools)
  if (get === undefined) return undefined
  const projected = []
  for (const name of names ?? []) {
    if (typeof name !== 'string' || name === '') continue
    let entry
    try {
      entry = get(name)
    } catch {
      return undefined
    }
    const schema = projectToolSchemaEntry(entry)
    if (schema !== undefined) projected.push(schema)
  }
  return projected
}
const BLOCKING_QUESTION_TOOL = 'ask_user_question'
const GOAL_TOOLS = ['create_goal', 'update_goal', 'get_goal']
const DELEGATION_TOOLS = ['subagent', 'subagent_fork', 'subagent_codex', 'subagent_claude_code', 'list_subagent_models', 'send_message', 'interrupt_agent', 'list_agents', 'workflow', 'ralph', 'spawn_teammate', 'wait_agent', 'team_task_create', 'team_task_get', 'team_task_list', 'team_task_update']
const HIDDEN_TOOL_GROUPS = [[BLOCKING_QUESTION_TOOL, ...GOAL_TOOLS], DELEGATION_TOOLS]
const HIDDEN_TOOLS = HIDDEN_TOOL_GROUPS.flat()
const HIDDEN_SECTIONS = new Set([...HIDDEN_TOOLS.map(name => `tool:${name}`), 'tool:goal', 'team:policy'])
// DSH's subagent control plugin registers a required `subagent:identity` runtime context
// telling every root Session `Your name is "lead".` after the user message, which overrides
// `bot-identity`. Shadowing it on each Bot Session's scope suppresses it in both `assemble()`
// and `refreshContext()`; `team:identity` covers older DSH builds (#2795).
const HIDDEN_CONTEXTS = new Set(['subagent:identity', 'team:identity'])
const LOCAL_CLI_SECTIONS = new Set(['bot-team-rules', 'bot-identity', 'bot-memory', 'feature-packs'])
const GOAL_REFUSAL = 'Bot chats do not run /goal. To give a group a goal, use Set a goal in its + menu.'
const SCHEDULE_TARGET_TOOLS = ['schedule_create', 'schedule_edit']
const TASK_HIDDEN_GLOBAL_TOOLS = ['browser_handoff', 'plugin_manager', ...SCHEDULE_TARGET_TOOLS]
const MAIN_ONLY_TOOLS = BUILTIN_PACKS['team-admin'].tools
const RELAY_ONLY_TOOL = 'group_relay'
const SCHEDULE_TARGET_REFUSAL = 'A Bot’s scheduled tasks run in its own chat. Use target "this_session".'
const GROUP_SCHEDULE_TARGET_REFUSAL = `${SCHEDULE_TARGET_REFUSAL} To create a scheduled message in your current group chat, use group_schedule_create.`
const SCHEDULE_UPDATE_FIELDS = new Set(['id', 'action', 'title', 'prompt', 'rrule', 'target', 'active', 'expectedUpdatedAt'])
const DELEGATION_REFUSAL = 'Bots do not start subagents, teammates or workflows. Do the work yourself, or delegate it to another Bot with delegate_work.'
const MODE_PARAM = {
  type: 'string',
  enum: ROOM_MODES,
  description: '"everyone" invites every member to answer a plain user message in turn, with the admin first. "admin" (the default) sends a plain user message to the admin, who can assign work with delegate_work. The user can address members with @Name in either mode.',
}
// Roster storage cuts a longer role label, so the tools refuse one rather than save it cut.
function roleProblem(role) {
  if (role === undefined || role === null) return undefined
  const label = String(role).trim()
  return label.length > ROLE_MAX ? `the role label "${label}" is ${label.length} characters long; a role label is at most ${ROLE_MAX}.` : undefined
}
const WORK_DIR_PARAM = { type: 'string', description: 'Full path of the folder to work in, where commands and file tools start. Only when the user asks for it' }
const EXTRA_DIRS_PARAM = { type: 'array', items: { type: 'string' }, description: 'Full paths of more folders to work in besides the working folder, such as other projects; the file tools change files there without asking again. Replaces the list; an empty list removes them. Only when the user asks for it' }
const SECTION_PARAM = { type: 'string', description: 'Sidebar section name to group Bots and group chats that work on the same project together; creates the section if it does not exist' }
const AVATAR_PARAM = {
  type: 'string',
  description: 'Profile picture: a local image path (a relative path starts in your working folder) or a data URL. PNG, JPEG, WebP, or GIF; square, 256x256 recommended, up to 120 KB. Images are not resized.',
}
const WORKING_DIRECTORY_TOOL = 'working_directory'

const oneLine = (text, max) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, max)

export function install(rt) {
  const { ctx, state } = rt
  installBuiltinPacks(rt)

  const hasCoordDb = () => rt.coordDb != null && !rt.coordDb.isClosed?.()
  const writableCoordDb = () => hasCoordDb() && rt.coordDb.readonly !== true && rt.readOnly?.() === undefined

  const yieldTurn = (exec, reason) => {
    if (typeof rt.yieldToolTurn === 'function') rt.yieldToolTurn(exec, reason)
    else exec.concludeTurn?.()
  }

  const callerBot = exec => rt.botOf(rt.selfOf(exec.agent?.id))
  // A photo the user names for a Bot or a group: the same input and checks either way, and
  // never a file out of a private Bot's folder, which no other Bot reads from.
  const readPhoto = (input, exec) => readAvatar(String(input), {
    baseDir: rt.sessionFolder?.(exec.agent?.session ?? exec.agent),
    isData: rt.inData,
    isClosed: path => rt.privateOwnerOf?.(path, { self: rt.selfOf(exec.agent?.id) }),
  })
  const callerRoom = (exec) => {
    const roomId = (rt.groupOwners.get(exec.agent?.id) ?? rt.pastOwners?.get(exec.agent?.id))?.roomId
    return roomId ? { fromRoomId: roomId } : {}
  }
  const callerPart = (exec) => {
    const sessionId = exec.agent?.id
    return sessionId === undefined || callerRoom(exec).fromRoomId !== undefined ? {} : { fromPart: sessionId }
  }
  const callerImOrigin = (exec) => {
    const sessionId = exec.agent?.id
    if (sessionId === undefined) return undefined
    const taskOrigin = rt.taskBySession?.(sessionId)?.task?.imOrigin
    if (taskOrigin !== undefined) return taskOrigin
    const owner = rt.groupOwners.get(sessionId)
    if (owner !== undefined) {
      const room = rt.roomOf(owner.roomId)
      return room === undefined ? undefined : rt.captureImOrigin?.(rt.sessionOfRoom(room))
    }
    return rt.captureImOrigin?.(sessionId)
  }

  const sectionNameOf = id => (state.sections ?? []).find(sec => sec.id === id)?.name

  const roomLine = (room, self) => {
    const members = room.members.map(rt.botOf).filter(Boolean)
      .map(bot => `${bot.name}${bot.id === room.admin ? ' (admin)' : ''}${bot.id === self ? ' (you)' : ''}`)
    const section = sectionNameOf(room.sectionId)
    const parts = [
      `members: ${members.join(', ')}`,
      section ? `section: ${section}` : '',
      room.mode === 'admin' && room.admin ? 'plain messages go to the admin first' : 'every member replies in turn',
      room.notice ? `notice: ${room.notice.split('\n')[0].slice(0, 100)}` : '',
      room.workDir ? `members work in ${room.workDir} here` : '',
      room.extraDirs?.length ? `members also work in ${room.extraDirs.join(', ')} here` : '',
      room.permission ? `members work with the ${room.permission} permissions here` : '',
      room.goal !== undefined ? `goal: "${room.goal.title}" (${room.goal.status}${room.goal.status === 'active' || room.goal.status === 'paused' ? `, stage ${Math.min(room.goal.current + 1, room.goal.stages.length)}/${room.goal.stages.length}` : ''})` : '',
    ].filter(Boolean)
    return `- "${room.name}" — ${parts.join('; ')}`
  }
  const visibleRooms = self => Object.values(state.rooms).filter(room => rt.isMain(self) || room.members.includes(self))
  const teamNames = () => Object.values(state.bots).map(bot => bot.name).join(', ')
  const groupNames = self => visibleRooms(self).map(room => `"${room.name}"`).join(', ') || 'none'
  const pickRoom = (ref, self) => {
    const matches = rt.findRooms(ref).filter(room => visibleRooms(self).includes(room))
    if (matches.length === 1) return { room: matches[0] }
    if (matches.length > 1) return { error: `Several group chats are called "${unquote(ref)}". Rename one first.` }
    return { error: `No group chat called "${unquote(ref)}" that you can see. Groups: ${groupNames(self)}.` }
  }

  const canSeeBotDetails = (bot, self) => bot.private !== true || bot.id === self
  const capabilitySummary = (bot, byName) => {
    const format = (names) => [...new Set(names ?? [])]
      .map(name => byName.get(name))
      .filter(Boolean)
      .map(item => `${item.name} (${item.kind})`)
    const attached = format(bot.capabilities)
    const catalog = format(bot.packs)
    if (attached.length === 0 && catalog.length === 0) return ''
    const parts = []
    if (attached.length > 0) parts.push(`capabilities: ${attached.join(', ')}`)
    if (catalog.length > 0) parts.push(`catalog: ${catalog.join(', ')}`)
    return `\n  ${parts.join('; ')}`
  }
  const botLine = (bot, self, byName) => {
    if (!canSeeBotDetails(bot, self)) return `- ${bot.name} (${[bot.role, 'private Bot, closed to other Bots'].filter(Boolean).join(', ')})`
    const model = bot.appliedModel ?? bot.model
    const section = sectionNameOf(bot.sectionId)
    const tags = [bot.role, section ? `section "${section}"` : '', model ? `model ${model}` : '', bot.workDir ? `works in ${bot.workDir}` : '', bot.extraDirs?.length ? `also works in ${bot.extraDirs.join(', ')}` : '', rt.isMain(bot.id) ? 'Main Bot' : '', bot.private === true ? 'private' : '', bot.id === self ? 'you' : ''].filter(Boolean).join(', ')
    const job = bot.instructions ? ` — ${bot.instructions.split('\n')[0].slice(0, 120)}` : ''
    const now = bot.id === self ? '' : `\n  now: ${rt.statusOf(bot.id)}`
    const caps = capabilitySummary(bot, byName)
    return `- ${bot.name}${tags ? ` (${tags})` : ''}${job}${now}${caps}`
  }
  const listScope = (args, self) => {
    const all = Object.values(state.bots)
    const bot = args.bot ? rt.findBot(args.bot) : undefined
    if (args.bot && bot === undefined) return { error: `No Bot named ${args.bot}. Team: ${teamNames()}` }
    if (!args.group) {
      const rooms = visibleRooms(self).filter(room => bot === undefined || room.members.includes(bot.id))
      return { bots: bot ? [bot] : all, rooms, none: bot ? `Group chats: ${bot.name} is in none you can see.` : 'Group chats: none you can see.' }
    }
    const { room, error } = pickRoom(args.group, self)
    if (error !== undefined) return { error }
    const members = all.filter(member => room.members.includes(member.id))
    if (bot !== undefined && !room.members.includes(bot.id)) return { error: `${bot.name} is not in group "${room.name}". Members: ${members.map(member => member.name).join(', ')}` }
    return { bots: bot ? [bot] : members, rooms: [room] }
  }

  rt.teamTools.push(defineTool({
    name: 'list_bots',
    description: 'List every Bot on the user\'s team with its role, attached capabilities (MCP servers, skills, packs), what it does and what it is doing right now, and the group chats you can see. Give bot or group to list only that Bot or that group\'s members; with both, the Bot must be in the group.',
    parameters: {
      bot: { type: 'string', description: 'Exact name of one Bot to list, with the group chats you can see that it is in' },
      group: { type: 'string', description: 'Exact group chat name: list only its members and that group' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const self = rt.selfOf(exec.agent?.id)
      if (Object.keys(state.bots).length === 0) return 'No Bots yet.'
      const { bots, rooms, none, error } = listScope(args, self)
      if (error !== undefined) return error
      const byName = new Map((rt.capabilityLibraryView?.() ?? []).map(item => [item.name, item]))
      const lines = [
        'Bots:',
        ...bots.map(bot => botLine(bot, self, byName)),
        '',
        rooms.length === 0 ? none : 'Group chats:',
        ...rooms.map(room => roomLine(room, self)),
      ]
      if (rt.isMain(self) && !args.bot && !args.group && (state.sections ?? []).length > 0) {
        const counts = rt.sectionEntryCounts?.() ?? new Map()
        lines.push('', 'Sidebar sections:')
        for (const section of state.sections ?? []) {
          const count = counts.get(section.id) ?? 0
          lines.push(`- "${section.name}" [${section.id}] — ${count} ${count === 1 ? 'entry' : 'entries'}${count === 0 ? ' (empty)' : ''}`)
        }
      }
      return lines.join('\n')
    },
  }))

  rt.teamTools.push(defineTool({
    name: 'delete_section',
    description: 'Main Bot only. Delete one empty sidebar section by its exact id from the Sidebar sections list in list_bots. It never moves or deletes entries; use the sidebar menu to ungroup a section that still has entries.',
    parameters: {
      section_id: { type: 'string', required: true, description: 'Exact section id in brackets after its name in the Sidebar sections list' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const self = rt.selfOf(exec.agent?.id)
      if (!rt.isMain(self)) return 'Only a Main Bot can delete sidebar sections.'
      try {
        const deleted = await rt.deleteEmptySection(args.section_id, { actorId: self })
        return `Deleted empty sidebar section "${deleted.name}" [${deleted.id}].`
      } catch (error) {
        if (error?.code === 'SECTION_UNKNOWN') return error.message
        if (error?.code === 'SECTION_FORBIDDEN') return error.message
        if (error?.code === 'SECTION_NOT_EMPTY') {
          const count = error.count ?? rt.sectionEntryCounts?.().get(args.section_id) ?? 0
          return `Not deleted: section [${args.section_id}] still has ${count} ${count === 1 ? 'entry' : 'entries'}. Move its entries out first, or use the sidebar menu's Ungroup section to dissolve it.`
        }
        throw error
      }
    },
  }))

  const activeSessions = (botId) => {
    const bot = rt.botOf(botId)
    const own = bot === undefined ? [rt.chatOf(botId)] : ownChatSessions(bot)
    const running = [...new Set([...own, ...rt.groupSessionsOf(botId)])]
      .filter(sessionId => sessionId !== undefined && rt.live.get(sessionId)?.turn !== undefined)
    return { running, idle: running.length === 0 }
  }
  const whereOf = (sessionId) => {
    const room = rt.roomOf(rt.groupOwners.get(sessionId)?.roomId)
    if (room) return `group "${room.name}"`
    if (rt.taskOwners?.has(sessionId)) return 'a background task'
    return 'its own chat'
  }
  const refuse = (message) => { throw new Error(message) }

  // Active works in `rt.coordDb` that the calling turn is executing.
  const worksOf = (exec) => {
    const sid = exec.agent?.id
    const turn = rt.live.get(sid)
    const task = rt.taskBySession?.(sid)?.task
    const taskWork = task?.workId ?? task?.exchangeId
    const dbWork = rt.resolveWorkForSession?.(sid, { ensureForeground: false })?.workId
    return [...new Set([rt.workOf?.(turn?.info), taskWork, dbWork].filter(Boolean))]
  }
  const tooLong = text => `Not sent: the message has ${text.length} characters, more than ${MESSAGE_INLINE_MAX}, and this DeepSeek Harness cannot send it as a file. Write it to a file in your working folder and send its path instead.`

  const groupRefusal = (room, sender, target) => {
    if (room.members.includes(target.id)) return undefined
    const add = rt.isMain(sender.id) || rt.isAdminOf(room, sender.id) ? ', or add it yourself with update_group first' : ''
    return `Not sent: ${target.name} is not in "${room.name}", and work for this group stays in it. Ask the user to add ${target.name} to the group${add}.`
  }

  const callInGroup = async (room, sender, target, message, follows, { worked = false, callerExchangeId, callerId, parentBatchKey, parentWorkId, returnAddress } = {}) => {
    if (waitsOnMember(rt.coordDb ?? state.roomBatches, room.id, sender.id, target.id, { callerWorkId: parentWorkId })) {
      refuse(`Not sent: ${target.name} is already waiting for your result. Write the result or blocking question in your reply, or use ask_back.`)
    }
    const call = `@${target.name}`
    const everyone = room.members.map(rt.botOf).filter(Boolean)
    const alreadyCalls = mentionSpans(message, everyone).some(span => !span.all && span.bot?.id === target.id)
    const posted = await rt.postToRoom(room, sender, alreadyCalls ? message : `${call} ${message}`, {
      progress: true,
      explicitDelegate: true,
      ...(worked ? { worked: true } : {}),
      ...(callerExchangeId ? { callerExchangeId } : {}),
      ...(callerId ? { callerId } : {}),
      ...(parentBatchKey ? { parentBatchKey } : {}),
      ...(parentWorkId ? { parentWorkId } : {}),
      ...(returnAddress ? { returnAddress } : {}),
      route: { ...roomRequest([target.id]), expectsResult: true, ...(follows ? { follows } : {}) },
    })
    if (posted?.paused === true) {
      return { receipt: `Paused in "${room.name}": no progress detected on this chain. The call to ${target.name} waits until the user continues or writes in the group.` }
    }
    // A fully duplicate post woke nobody: the exact same task is already executing, so no
    // group child work exists and NO result can ever come back. The reply must say exactly
    // that — persisting "Its result returns in the group" as the request's `delivered`
    // receipt would be a promise nothing keeps.
    if (posted?.duplicate === true) {
      return {
        duplicate: true,
        receipt: `Not sent again: ${target.name} is already executing this exact task, so nothing new started in "${room.name}" and no result returns from it. Your message stands in the group, where its members read it.`,
      }
    }
    return { receipt: `Called ${target.name} in "${room.name}". Its result returns in the group. Nothing went to its own chat.` }
  }

  const calledInPosts = new Map()
  const keptUp = new Map()
  const turnOf = exec => rt.live.get(exec.agent?.id)?.turn

  const upstreamRefusal = (exec, sender, target, said, args) => {
    const plain = `Not sent: ${target.name} is waiting for the result of the work you are doing, and your answer reaches it by itself once everything you handed on is back.`
    const turn = rt.live.get(exec.agent?.id)
    const workId = rt.workOf?.(turn?.info) ?? rt.resolveWorkForSession?.(exec.agent?.id, { ensureForeground: false })?.workId
    const resolved = workId ? rt.resolveWork?.(workId) : undefined
    const asker = resolved !== undefined && rt.ownsWork?.(sender.id, workId) ? rt.botOf(resolved.work.from) : undefined
    const answers = asker !== undefined && (args.deliver_to ?? args.reply_to) !== 'user' && args.when !== 'queue' && rt.upstreamOf([workId]).has(target.id)
    if (!answers) return `${plain} Finish the work and end your turn; to ask ${target.name} a blocking question, call ask_back.`
    const to = asker.id === target.id ? target.name : `${asker.name} as your answer, and reaches ${target.name} with ${asker.name}'s answer`
    if (turn?.texts?.slice(turn.shown ?? 0).join('').trim() !== '') {
      return `${plain} Your message was not kept: this turn already wrote text, and that goes up to ${to}. Write the message in your final answer, or call ask_back if you need input.`
    }
    const before = keptUp.get(exec.agent?.id)
    const again = before?.turn === turn?.turn && before?.work === workId
    const replacedEarlier = !again && rt.hasHeldWork?.(workId) === true
    const text = again ? `${before.text}\n\n${said}` : said
    for (const [id, kept] of keptUp) if (rt.live.get(id)?.turn !== kept.turn) keptUp.delete(id)
    keptUp.set(exec.agent?.id, { turn: turn?.turn, work: workId, text: text.slice(0, TEXT_KEPT + 1) })
    rt.holdWork?.(workId, text)
    const cut = text.length > TEXT_KEPT
    const kept = again
      ? `Your message was kept as your answer, after what was kept before in this turn${cut ? `, but only the first ${TEXT_KEPT} characters of all of it` : ''}.`
      : replacedEarlier
        ? `${cut ? `Only its first ${TEXT_KEPT} characters were` : 'Your message was'} kept as your answer, in place of what was kept for this work before this turn.`
        : `${cut ? `Only its first ${TEXT_KEPT} characters were` : 'Your message was'} kept as your answer.`
    const whole = cut ? ' To send all of it, write it in full as your answer.' : ''
    return `${plain} ${kept}${whole} If you end your turn without writing any text, ${cut ? 'that part' : 'it'} goes up to ${to}; any text you write for this work from now on goes up instead.`
  }

  // Sends a zero-wake silent note via `rt.coordDb` + `rt.dispatchNote` (D1).
  async function sendSilentNote({ senderId, senderName, targetId, targetSession, role = 'note', text, files = [], length, workRef, senderAddress, dedupKey }) {
    const exchangeId = randomUUID()
    const key = dedupKey ?? `${role}:${exchangeId}`
    const targetAddr = foregroundAddress(targetId)
    const resolvedSession = targetSession ?? rt.resolveLogicalSession?.(targetAddr) ?? rt.chatOf(targetId)
    const header = role === 'cancelled'
      ? `[Work${workRef ? ` #${workRef}` : ''} cancelled by ${senderName} · no reply needed]`
      : role === 'stopped'
        ? `[Stopped by ${senderName} · no reply needed]`
        : `[Note from ${senderName} · FYI only, no reply needed]`
    const renderedText = `${header}\n${text}`
    const message = createUserMessage({
      content: [
        { type: 'text', text: renderedText },
        ...(files ?? []).map(attachment => ({ type: 'file', attachment })),
      ],
      source: {
        kind: SOURCE_KIND,
        form: 'relay',
        role,
        exchangeId,
        senderName,
        silent: true,
        ...(senderId ? { senderSessionId: senderId } : {}),
        ...(workRef ? { workRef } : {}),
      },
    })
    const dispatchLease = rt.teamWriteLease?.()
    const hasLiveWriteLease = () => {
      if (rt.readOnly?.() !== undefined) return false
      if (typeof rt.teamWriteLease !== 'function') return true
      if (dispatchLease === undefined) return false
      if (typeof rt.assertTeamWriteLease === 'function') {
        try {
          rt.assertTeamWriteLease(dispatchLease)
        } catch {
          return false
        }
      } else if (rt.teamWriteLease() === undefined) {
        return false
      }
      return true
    }
    const fgWork = writableCoordDb() && hasLiveWriteLease() ? rt.ensureForegroundWorkForBot?.(targetId) : undefined
    const notePayload = {
      role,
      text,
      renderedText,
      ...(files.length > 0 ? { files } : {}),
      ...(length !== undefined ? { length } : {}),
      ...(workRef ? { workRef } : {}),
      fromId: senderId,
      fromName: senderName,
      toId: targetId,
      exchangeId,
    }
    if (typeof rt.dispatchNote === 'function') {
      const dispatchResult = await rt.dispatchNote(targetAddr, message, {
        ...(fgWork ? { workId: fgWork.workId } : {}),
        ...(resolvedSession ? { sessionId: resolvedSession } : {}),
        senderAddress: senderAddress ?? (senderId ? foregroundAddress(senderId) : 'system:user'),
        senderBotId: senderId,
        dedupKey: key,
        idempotencyKey: key,
        bodyPreview: oneLine(text, 400),
        payload: notePayload,
      })
      const deliveredNow = dispatchResult === undefined
        ? true
        : (dispatchResult === true || dispatchResult?.delivered === true)
      const queuedInDb = dispatchResult?.queuedInDb === true
      const leaseStillValid = hasLiveWriteLease()
      if (!deliveredNow && !queuedInDb) {
        const readOnlyReason = rt.readOnly?.()
        const error = new Error(
          readOnlyReason !== undefined
            ? `Not sent: silent note could not be delivered (${readOnlyReason})`
            : !leaseStillValid
              ? 'Not sent: silent note could not be delivered because this host lost the team write lease.'
              : 'Not sent: silent note could not be delivered to the target Bot.',
        )
        error.code = readOnlyReason !== undefined ? 'bot/read-only' : (!leaseStillValid ? 'ELOCKLOST' : 'bot/note-not-delivered')
        error.delivered = false
        error.queued = false
        throw error
      }
      if (!leaseStillValid) {
        const error = new Error(
          deliveredNow
            ? 'Silent note was delivered, but this host lost the team write lease before finalizing history; do not retry blindly.'
            : 'Silent note was queued in the coordination store, but this host lost the team write lease before delivery could be confirmed; do not retry blindly.',
        )
        error.code = 'ELOCKLOST'
        error.delivered = deliveredNow
        error.queued = queuedInDb
        throw error
      }
      void Promise.resolve(rt.recordPairExchange?.({
        id: exchangeId,
        from: senderId,
        to: targetId,
        role,
        text,
        sessionId: resolvedSession,
        workRef,
        length,
        files,
        delivered: deliveredNow || queuedInDb,
      })).catch(err => rt.warn?.('ds-bot: recording pair exchange failed: %s', err?.message ?? err))
      return exchangeId
    }
    if (!hasLiveWriteLease()) {
      const readOnlyReason = rt.readOnly?.()
      const error = new Error(
        readOnlyReason !== undefined
          ? `Not sent: silent note could not be delivered (${readOnlyReason})`
          : 'Not sent: silent note could not be delivered because this host lost the team write lease.',
      )
      error.code = readOnlyReason !== undefined ? 'bot/read-only' : 'ELOCKLOST'
      error.delivered = false
      throw error
    }
    if (fgWork !== undefined) {
      rt.coordDb.receiveMessage({
        workId: fgWork.workId,
        kind: 'note',
        dedupKey: key,
        senderAddress: senderAddress ?? (senderId ? foregroundAddress(senderId) : 'system:user'),
        senderBotId: senderId,
        bodyPreview: oneLine(text, 400),
        payload: notePayload,
        wake: false,
      })
    }
    return rt.deliver({
      ...(senderId ? { fromId: senderId } : { fromName: senderName }),
      toId: targetId,
      ...(resolvedSession ? { sessionId: resolvedSession } : {}),
      text,
      files,
      ...(length !== undefined ? { length } : {}),
      role,
      wake: false,
      ...(workRef ? { workRef } : {}),
      exchangeId,
    })
  }

  // Dispatches a delegated work request in a single atomic SQLite transaction + `rt.kickScheduler()`.
  async function dispatchDelegation({ sender, target, text, fromSessionId, fromPart, parentWorkId, imOrigin, follows, toUser = false, when = 'now', request }) {
    const status = rt.statusOf(target.id)
    const long = await rt.attachLong(text, `Work from ${sender.name}.txt`)
    if (long === undefined) {
      if (request !== undefined) request.unsent = true
      return tooLong(text)
    }
    const exchangeId = randomUUID()
    const senderReturn = rt.returnAddress?.({ sessionId: fromSessionId, fromPart, botId: sender.id, workId: parentWorkId })
      ?? foregroundAddress(sender.id)

    const markUnsent = (err) => {
      if (err && typeof err === 'object' && err.requestOutcome === undefined) {
        err.requestOutcome = 'unsent'
      }
      return err
    }
    const transientDispatchError = error => error?.code === 'EIO' || error?.code === 'coordination/dispatch-timeout' || error?.code === 'session/activation-timeout'

    if (writableCoordDb() && typeof rt.kickScheduler === 'function') {
      if (toUser) {
        const fgTarget = rt.ensureForegroundWorkForBot?.(target.id)
        if (fgTarget === undefined) throw markUnsent(new Error(`Unknown Bot ${target.name}.`))
        const userPayload = {
          role: 'request',
          audience: 'user',
          fromId: sender.id,
          fromName: sender.name,
          toId: target.id,
          text: long.text,
          renderedText: `[Work from ${sender.name} · the user sees your reply here]\n${long.text}`,
          source: {
            senderName: sender.name,
            audience: 'user',
            ...(follows ? { follows } : {}),
          },
          ...(long.files?.length ? { files: long.files } : {}),
          ...(long.length !== undefined ? { length: long.length, ...(Number.isFinite(long.displayLength) ? { displayLength: long.displayLength } : {}) } : {}),
          ...(follows ? { follows } : {}),
          exchangeId,
          pairExchange: { id: exchangeId, from: sender.id, to: target.id },
        }
        let admittedSeq
        if (typeof rt.admitUserDelegation === 'function') {
          const admitted = rt.admitUserDelegation({
            callerBotId: sender.id,
            calleeBotId: target.id,
            title: text,
            dedupKey: request?.dedupKey ?? `delegate_user:${exchangeId}`,
            senderAddress: senderReturn,
            senderBotId: sender.id,
            senderName: sender.name,
            text: long.text,
            bodyPreview: oneLine(text, 400),
            payload: userPayload,
            fgWorkId: fgTarget.workId,
          })
          if (admitted?.deduplicated !== true) admittedSeq = admitted?.seq
        } else {
          const received = rt.coordDb.receiveMessage({
            workId: fgTarget.workId,
            kind: 'request',
            dedupKey: request?.dedupKey ?? `delegate_user:${exchangeId}`,
            senderAddress: senderReturn,
            senderBotId: sender.id,
            bodyPreview: oneLine(text, 400),
            payload: userPayload,
            priority: 'foreground',
            wake: true,
          })
          if (received?.deduplicated !== true) admittedSeq = received?.message?.seq
        }

        let userDispatchError
        try {
          await rt.kickScheduler({ botId: target.id, workId: fgTarget.workId, throwOnError: true })
        } catch (error) {
          userDispatchError = error
          const fgNow = rt.coordDb?.getWork?.(fgTarget.workId)
          const heldOrAdopted = error?.delivered === true
            || error?.adoptedLive === true
            || fgNow?.status === 'needs_verification'
            || fgNow?.status === 'paused'
          if (!transientDispatchError(error) && !heldOrAdopted) {
            if (error?.delivered !== true && admittedSeq !== undefined && fgNow !== undefined && fgNow.status !== 'running' && fgNow.status !== 'needs_verification' && fgNow.activeDeliveryKey === null) {
              const dropped = rt.coordDb?.dropUnreadInboxSeq?.(fgTarget.workId, admittedSeq)
              if (dropped === true && error?.sendAttempted !== true) markUnsent(error)
            }
            throw error
          }
        }

        const finalFg = rt.coordDb?.getWork?.(fgTarget.workId)
        const finalFgStatus = finalFg?.status
        const userDeliveredNow = userDispatchError?.delivered === true
          || (userDispatchError === undefined && admittedSeq !== undefined && finalFgStatus === 'running' && (finalFg?.lastDeliveredSeq ?? 0) >= admittedSeq)

        void Promise.resolve(rt.recordPairExchange?.({
          id: exchangeId,
          from: sender.id,
          to: target.id,
          role: 'request',
          text: long.text,
          sessionId: rt.chatOf(target.id),
          follows,
          length: long.length,
          ...(Number.isFinite(long.displayLength) ? { displayLength: long.displayLength } : {}),
          files: long.files,
          audience: 'user',
          delivered: typeof rt.markPairExchangeDelivered !== 'function' || userDeliveredNow,
        })).catch(err => rt.warn?.('ds-bot: recording pair exchange failed: %s', err?.message ?? err))

        const transientUserIo = transientDispatchError(userDispatchError) && userDispatchError?.delivered !== true
        const userIoLabel = userDispatchError?.code === 'EIO' ? 'an I/O error' : 'a delivery error'
        const userRetryReason = userDispatchError?.code === 'coordination/dispatch-timeout' || userDispatchError?.code === 'session/activation-timeout' ? 'delivery timed out before it reached the session' : 'a transient I/O error'
        if (finalFgStatus === 'needs_verification' || finalFgStatus === 'paused') {
          return userDispatchError !== undefined
            ? `Delivery to ${target.name} hit ${userIoLabel} and could not be verified, so its chat is paused waiting for verification (the user can continue or cancel it from the paused work card once storage recovers). Do not re-send it (to avoid duplicate execution), and do not point the user to ${target.name}'s chat as if it already started.`
            : `Queued for ${target.name}, whose chat is currently paused waiting for verification (the user must continue or cancel it from the paused work card before it runs). Do not re-send it; tell the user to check ${target.name}'s paused card.`
        }
        if (transientUserIo && finalFgStatus === 'queued') {
          return `Delegated to ${target.name} (queued for retry after ${userRetryReason}; not delivered yet). Once delivered, it will answer the user in its own chat and nothing comes back to you; do not re-send it.`
        }
        return `Delegated to ${target.name}. It will answer the user in its own chat; nothing comes back to you, so point the user to ${target.name}'s chat instead of relaying.`
      }

      const targetChat = rt.chatOf(target.id)
      let created
      try {
        created = rt.openCall({
          workId: exchangeId,
          parentWorkId,
          callerBotId: sender.id,
          calleeBotId: target.id,
          returnAddr: senderReturn,
          title: text,
          imOrigin,
          sessionId: targetChat,
          priority: when === 'queue' ? 'background' : 'interactive',
          initialMessage: {
            dedupKey: request?.dedupKey ?? `call:${exchangeId}:request`,
            senderAddress: senderReturn,
            senderBotId: sender.id,
            bodyPreview: oneLine(text, 400),
            payload: {
              role: 'request',
              fromId: sender.id,
              fromName: sender.name,
              toId: target.id,
              ...(fromPart ? { fromPart } : {}),
              text: long.text,
              source: {
                senderName: sender.name,
                ...(fromPart ? { senderPart: fromPart } : {}),
                ...(follows ? { follows } : {}),
              },
              ...(long.files?.length ? { files: long.files } : {}),
              ...(long.length !== undefined ? { length: long.length, ...(Number.isFinite(long.displayLength) ? { displayLength: long.displayLength } : {}) } : {}),
              ...(follows ? { follows } : {}),
              when,
              exchangeId,
              pairExchange: { id: exchangeId, from: sender.id, to: target.id, work: exchangeId },
            },
          },
          meta: { ...(fromPart ? { fromPart } : {}), when },
        })
      } catch (error) {
        if (error?.code === 'coordination/wait_cycle') {
          if (request !== undefined) request.unsent = true
          refuse(`Not sent: ${target.name} is already waiting on your work chain. Finish your work and reply, or use ask_back to ask a blocking question.`)
        }
        if (error?.code === 'coordination/privacy_escalation') {
          if (request !== undefined) request.unsent = true
          refuse(`Not sent: privacy boundary prevents delegating this work to ${target.name}.`)
        }
        throw error
      }

      const boundSessionId = targetChat

      try {
        await rt.recordPairExchange?.({
          id: exchangeId,
          from: sender.id,
          to: target.id,
          role: 'request',
          text: long.text,
          sessionId: boundSessionId,
          workRef: created.workRef,
          follows,
          length: long.length,
          ...(Number.isFinite(long.displayLength) ? { displayLength: long.displayLength } : {}),
          files: long.files,
          work: created.workId,
          delivered: typeof rt.markPairExchangeDelivered !== 'function',
        })
      } catch (error) {
        rt.dropWork?.(created.workId)
        throw markUnsent(error)
      }

      let dispatchError
      try {
        await rt.kickScheduler({ botId: target.id, workId: created.workId, throwOnError: true })
      } catch (error) {
        dispatchError = error
        const w = rt.coordDb?.getWork?.(created.workId)
        const heldOrAdopted = error?.adoptedLive === true
          || w?.status === 'needs_verification'
          || w?.status === 'paused'
        if (!transientDispatchError(error) && !heldOrAdopted) {
          if (error?.delivered !== true && w !== undefined && w.status !== 'running' && w.status !== 'needs_verification' && w.activeDeliveryKey === null) {
            rt.dropWork?.(created.workId)
            if (error?.sendAttempted !== true) markUnsent(error)
          }
          throw error
        }
      }

      const finalWork = rt.coordDb?.getWork?.(created.workId)
      const finalStatus = finalWork?.status
      if ((finalStatus === 'failed' || finalStatus === 'stopped')
        && dispatchError?.delivered !== true
        && (dispatchError !== undefined || (finalWork?.deliveryAttempt ?? 0) === 0)) {
        const fatalErr = dispatchError ?? new Error(finalWork?.error?.message ?? `Could not deliver work to ${target.name}.`)
        if (fatalErr?.sendAttempted !== true) markUnsent(fatalErr)
        throw fatalErr
      }

      const label = created.workRef ? ` work #${created.workRef}` : ''
      const workNoun = label || ' work'
      const theWork = label || ' the work'
      const parentResolved = parentWorkId ? rt.resolveWork?.(parentWorkId) : undefined
      const asker = parentResolved !== undefined && rt.ownsWork?.(sender.id, parentWorkId) ? rt.botOf(parentResolved.work.from)?.name : undefined
      const transientIo = transientDispatchError(dispatchError) && dispatchError?.delivered !== true
      const receiptState = (finalStatus === 'needs_verification' || finalStatus === 'paused')
        ? 'needs_verification'
        : finalStatus === 'queued'
          ? 'queued'
          : 'running'
      const retryReason = dispatchError?.code === 'coordination/dispatch-timeout' || dispatchError?.code === 'session/activation-timeout' ? 'delivery timed out before it reached the session' : 'a transient I/O error'
      const queuedReason = transientIo
        ? `queued for retry after ${retryReason}; not delivered yet`
        : `queued while ${target.name} is busy`
      const ioLabel = dispatchError?.code === 'EIO' ? 'an I/O error' : 'a delivery error'
      const receipts = {
        needs_verification: `Delivery of${workNoun} to ${target.name} hit ${ioLabel} and could not be verified, so${theWork} is paused waiting for verification (the user can continue or cancel it from the paused work card once storage recovers). Do not re-send it (to avoid duplicate execution) and do not wait or poll.`,
        queued: when === 'queue'
          ? (transientIo
            ? `Queued${label} for ${target.name} (kept queued for retry after ${retryReason}; not delivered yet): it will run and return the result once delivered and done. Do not re-send, wait, or poll.`
            : `Queued${label} for ${target.name}: it will run and return the result once done. Do not wait or poll.`)
          : `Delegated${label} to ${target.name} (${queuedReason}). Its result returns automatically and closes${theWork} ${transientIo ? 'once delivered and done; do not re-send, wait, or poll' : 'when done; do not wait or poll'}.`,
        running: when === 'queue'
          ? `Queued${label} for ${target.name}: it will run and return the result once done. Do not wait or poll.`
          : `Delegated${label} to ${target.name}. Its result returns automatically and closes${theWork} when done; do not wait or poll.`,
      }
      const sent = receipts[receiptState]
      const notes = [
        status === 'idle' ? '' : `${target.name} now: ${status}.`,
        asker ? `When you have handed on everything, end your turn: each completed sub-work brings you back, and your answer goes to ${asker} once all of it is back.` : '',
      ].filter(Boolean)
      const out = [sent, ...notes].join(' ')
      const chat = rt.chatOf(target.id)
      const elsewhere = activeSessions(target.id).running.filter(sessionId => sessionId !== chat)
      if (elsewhere.length === 0) return out
      const stop = rt.isMain(sender.id) ? ' If it must not go on there, use stop_bot.' : ''
      return `${out} This request does not reach its work in ${elsewhere.map(whereOf).join(' and ')}.${stop}`
    }

    // Fallback when `rt.coordDb` / `rt.kickScheduler` are absent (narrow unit tests).
    const opened = toUser ? undefined : rt.openWork?.(exchangeId, { from: sender.id, to: target.id, parent: parentWorkId, ...(fromPart ? { fromPart } : {}), ...(imOrigin ? { imOrigin } : {}), goal: text })
    const workRef = opened?.ref
    await rt.deliver({
      fromId: sender.id,
      toId: target.id,
      ...(fromPart ? { fromPart } : {}),
      text: long.text,
      files: long.files,
      length: long.length,
      ...(Number.isFinite(long.displayLength) ? { displayLength: long.displayLength } : {}),
      role: 'request',
      ...(follows ? { follows } : {}),
      steer: when !== 'queue' && !toUser,
      exchangeId,
      ...(workRef ? { workRef } : {}),
      ...(toUser ? { audience: 'user' } : {}),
    })
    return toUser
      ? `Delegated to ${target.name}. It will answer the user in its own chat; nothing comes back to you.`
      : `Delegated${workRef ? ` work #${workRef}` : ''} to ${target.name}. Its result returns automatically when done; do not wait or poll.`
  }

  // Prevents concurrent resume-work clicks from double-resuming the same paused work.
  const resumingWorks = new Set()
  async function resumePausedWork(id) {
    const rawKey = String(id ?? '').trim()
    if (rawKey === '' || resumingWorks.has(rawKey)) return false
    resumingWorks.add(rawKey)
    try {
      await rt.load()
      const dbWork = rt.coordDb?.getWork?.(rawKey) ?? rt.resolveWork?.(rawKey)?.work
      if (dbWork?.roomId && dbWork?.originKind === 'group' && typeof rt.resumeRoomPause === 'function') {
        return await rt.resumeRoomPause(dbWork.roomId, { workId: dbWork.workId }) === true
      }
      const res = rt.resumeWork?.(rawKey, { resumeChain: true, resetProgress: true, reason: 'user_resume' })
      return res?.resumed === true
    } finally {
      resumingWorks.delete(rawKey)
    }
  }

  async function cancelWorkByUser(id, reason = 'Cancelled by the user.') {
    await rt.load()
    const resolved = rt.resolveWork?.(id)
    if (resolved === undefined) return false
    const snapshot = rt.cancelWork?.(resolved.id, { by: 'user', reason, cascadeChildren: true })
    if (snapshot === undefined) return false
    await rt.abortWorkExecution?.(snapshot, { reason, by: 'user' }).catch(() => {})
    if (snapshot.to && rt.botOf(snapshot.to) !== undefined && snapshot.state !== 'paused') {
      await sendSilentNote({
        senderName: 'The user',
        targetId: snapshot.to,
        targetSession: snapshot.toSession,
        role: 'cancelled',
        text: reason,
        workRef: snapshot.ref,
        dedupKey: `cancel:${resolved.id}`,
      }).catch(error => rt.warn?.('ds-bot: silent cancel notice failed: %s', error))
    }
    void rt.kickScheduler?.().catch(() => {})
    return true
  }

  // --- Collaboration & Interactive Tools ---

  rt.teamTools.push(defineTool({
    name: 'delegate_work',
    description: 'Delegate a concrete task or specific question to another Bot on the team. By default, the final reply returns to the caller and closes the tracked work. Do not delegate back to a Bot already waiting on your work. In a group chat, set the "to" parameter to the exact name of one group member. Mentions in your group replies are for display only. In your own chat, use note_bot for silent updates, or cancel_work to stop open work. Never delegate thanks, acknowledgements, wrap-ups, or "收工/待命".',
    parameters: {
      to: { type: 'string', required: true, description: 'Exact Bot name from list_bots' },
      goal: { type: 'string', required: true, description: 'Self-contained task to execute or specific question to answer; the other Bot cannot see this conversation' },
      follow_up_to: { type: 'string', description: 'For a distinct task prompted by a completed result, cite the reference in this turn (e.g. W7 in chat, G12 in a group). Acknowledgements are not follow-ups.' },
      deliver_to: {
        type: 'string',
        enum: ['me', 'user'],
        description: 'Applies to delegations from a Bot chat. "me" (default) returns the result privately to you and closes the work. "user" sends the response to the user in the receiving Bot\'s chat.',
      },
      when: {
        type: 'string',
        enum: ['now', 'queue'],
        description: 'Applies to work delegated from a Bot chat that returns to you. "now" (default) delivers promptly when the receiving Bot is available. "queue" schedules the work at background priority.',
      },
      request_id: {
        type: 'string',
        description: `Your own name for this request, up to ${NAME_MAX} characters, so a repeat with the same goal is not sent twice. A request_id names one request: with other content it is refused.`,
      },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const sender = callerBot(exec)
      if (sender === undefined) return 'Only Bots on the team can use delegate_work.'
      const target = rt.findBot(args.to)
      if (target === undefined) return `No Bot named ${args.to}. Team: ${Object.values(state.bots).map(bot => bot.name).join(', ')}`
      if (target.id === sender.id) return 'You cannot delegate work to yourself.'
      const rawGoal = String(args.goal ?? args.message ?? '')
      if (rawGoal.trim() === '') return 'Specify a concrete goal or question to delegate.'
      const name = typeof args.request_id === 'string' ? args.request_id.trim() : ''
      if (name.length > NAME_MAX) return `The request_id is ${name.length} characters long; a request name is at most ${NAME_MAX}.`
      const text = absoluteLinks(rawGoal, rt.sessionFolder?.(exec.agent?.session ?? exec.agent))
      const taskRoomId = rt.taskOwners?.get(exec.agent?.id)?.roomId
      if (taskRoomId !== undefined) {
        refuse('Group background task sessions have been retired. Use delegate_work from the active group chat to assign work to a member.')
      }
      const room = rt.roomOf(rt.groupOwners.get(exec.agent?.id)?.roomId)
      const deliverTo = args.deliver_to === 'user' || args.reply_to === 'user' ? 'user' : 'me'
      const when = args.when === 'queue' ? 'queue' : 'now'
      const trigger = rt.live.get(exec.agent?.id)?.info
      const resultRef = trigger?.resultRef ?? (trigger?.role === 'reply' ? trigger.workRef ?? rt.workRefOf?.(trigger.replyTo) ?? trigger.replyTo : undefined)
      const followUp = String(args.follow_up_to ?? '').trim().replace(/^#/, '').toUpperCase()
      const request = name === '' ? undefined : rt.requestIdentity({
        caller: sender.id,
        context: room === undefined ? 'chat' : `room:${room.id}`,
        name,
        payload: {
          to: target.id,
          goal: rawGoal.replace(/\r\n?/g, '\n').trim(),
          deliver_to: deliverTo,
          when,
          ...(followUp ? { followUp } : {}),
        },
      })
      const answer = (outcome) => {
        if (outcome.status === 'replay') return outcome.receipt
        if (outcome.status === 'conflict') refuse(`Not sent: request_id "${name}" was already used for a different request. A request_id names one request; send this one under a new name.`)
        if (outcome.status === 'uncertain') refuse(`Not sent again: the outcome of request_id "${name}" is not known (the delivery failed, or DS Bot restarted while it was in flight), so it was not sent again. Check whether ${target.name} got it before sending it under a new name.`)
        if (outcome.status === 'expired') return `Nothing was sent again: request_id "${name}" was admitted before, but its receipt is no longer kept, so only the fact that it was sent is left. Send the work under a new request_id if it must be done again.`
        if (outcome.status === 'readonly') refuse(`Not sent: this window cannot save the Bot team, so it cannot record the request_id "${name}". Send it from the window that owns the team, or leave the request_id out.`)
        return outcome.receipt
      }
      if (request !== undefined) {
        const seen = await rt.knownRequest(request)
        if (seen !== undefined) return answer(seen)
      }
      const fromResult = (trigger?.role === 'reply' || Boolean(trigger?.resultRef)) && !trigger?.work
      const userTurn = rt.live.get(exec.agent?.id)?.userInput === true
      if (fromResult && !userTurn && resultRef !== undefined) {
        if (!followUp) {
          refuse(`Not sent: this is a result, not a new request. Report it to the user or leave a silent note. Only for a distinct next task, cite ${resultRef} in follow_up_to.`)
        }
        if (followUp !== resultRef.toUpperCase()) {
          refuse(`Not sent: follow_up_to must identify the completed work that opened this turn (${resultRef}).`)
        }
      }
      if (room !== undefined) {
        const refusal = groupRefusal(room, sender, target)
        if (refusal !== undefined) refuse(refusal)
        const activeWorks = worksOf(exec)
        if (waitsOnMember(rt.coordDb ?? state.roomBatches, room.id, sender.id, target.id, { callerWorkId: activeWorks[0] }) || rt.upstreamOf(activeWorks).has(target.id)) {
          refuse(`Not sent: ${target.name} is already waiting for your result. Write the result or blocking question in your reply.`)
        }
        const callerWorked = (rt.live.get(exec.agent?.id)?.workToolCount ?? 0) > 0
        const parentBatchKey = rt.activeRoomBatchKey?.(exec.agent?.id, trigger)
        const parentWorkId = activeWorks[0]
        const retAddr = rt.returnAddress?.({ sessionId: exec.agent?.id, botId: sender.id, roomId: room.id, workId: parentWorkId })
        const send = async () => {
          const outcome = await callInGroup(room, sender, target, text.trim(), followUp, {
            worked: callerWorked,
            callerExchangeId: trigger?.exchangeId,
            callerId: trigger?.askedBy,
            ...(parentBatchKey ? { parentBatchKey } : {}),
            ...(parentWorkId ? { parentWorkId } : {}),
            ...(retAddr ? { returnAddress: retAddr } : {}),
          })
          // A duplicate woke nobody and opened no call: it is never recorded as an
          // explicit delegation of this turn.
          if (outcome?.duplicate !== true) rt.markExplicitRoomCall?.(trigger?.exchangeId, target.id)
          return outcome?.receipt ?? outcome
        }
        return request === undefined ? await send() : answer(await rt.admitRequest(request, send))
      }
      const posted = calledInPosts.get(exec.agent?.id)
      const postedIn = posted !== undefined && posted.turn === turnOf(exec) ? posted.calls.get(target.id) : undefined
      if (postedIn !== undefined) refuse(`Not sent: you called ${target.name} in "${postedIn}" in this turn, and it works on that there. Send each task one way only; to add to it, post in that group.`)
      const works = worksOf(exec)
      if (rt.upstreamOf(works).has(target.id)) return upstreamRefusal(exec, sender, target, text.trim(), { reply_to: deliverTo, when })
      const send = async () => {
        const toUser = deliverTo === 'user'
        const parentWorkId = toUser ? undefined : (works[0] ?? rt.resolveWorkForSession?.(exec.agent?.id)?.workId)
        const imOrigin = !toUser ? callerImOrigin(exec) : undefined
        const fromPart = callerPart(exec).fromPart
        return dispatchDelegation({
          sender,
          target,
          text,
          fromSessionId: exec.agent?.id,
          fromPart,
          parentWorkId,
          imOrigin,
          follows: followUp || undefined,
          toUser,
          when,
          request,
        })
      }
      return request === undefined ? await send() : answer(await rt.admitRequest(request, send))
    },
  }))

  rt.teamTools.push(defineTool({
    name: 'ask_back',
    description: 'While doing a delegated work (#W…), ask the calling Bot a blocking question or request a decision without closing the work. Your turn yields immediately until the caller calls answer_work or cancel_work.',
    parameters: {
      question: { type: 'string', required: true, description: 'Specific question or decision needed to continue this work' },
      work_id: { type: 'string', description: 'Optional work ref (e.g. W1) or id; defaults to the work this turn is handling' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const sender = callerBot(exec)
      if (sender === undefined) return 'Only Bots on the team can use ask_back.'
      const question = String(args.question ?? '').trim()
      if (question === '') return 'Write the question you need answered.'
      const turn = rt.live.get(exec.agent?.id)
      const explicit = typeof args.work_id === 'string' && args.work_id.trim() !== '' ? args.work_id.trim() : undefined
      const resolved = explicit !== undefined
        ? rt.resolveWork?.(explicit)
        : (() => {
            const active = rt.workOf?.(turn?.info) ?? rt.resolveWorkForSession?.(exec.agent?.id, { ensureForeground: false })?.workId
            return active ? rt.resolveWork?.(active) : undefined
          })()
      if (resolved === undefined) {
        const closed = explicit !== undefined ? rt.closedWorkOf?.(explicit) : undefined
        if (closed !== undefined) refuse(`Work #${closed.ref ?? closed.id} is already ${closed.status}; you cannot ask back on a closed work.`)
        refuse('No open delegated work found for this turn.')
      }
      if (resolved.work.to !== sender.id) refuse(`Work #${resolved.work.ref ?? resolved.id} is not assigned to you.`)
      const caller = rt.botOf(resolved.work.from)
      if (caller === undefined) refuse('The calling Bot is no longer on the team.')
      const body = absoluteLinks(question, rt.sessionFolder?.(exec.agent?.session ?? exec.agent))
      const long = await rt.attachLong(body, `Question from ${sender.name}.txt`)
      if (long === undefined) return tooLong(body)
      const askExchangeId = randomUUID()
      const outcome = rt.askBackWork?.(resolved.id, question, {
        bodyPreview: oneLine(body, 400),
        payload: {
          role: 'ask_back',
          askWork: resolved.id,
          ...(resolved.work.ref ? { workRef: resolved.work.ref } : {}),
          fromId: sender.id,
          fromName: sender.name,
          toId: caller.id,
          text: long.text,
          ...(long.files?.length ? { files: long.files } : {}),
          ...(long.length !== undefined ? { length: long.length, ...(Number.isFinite(long.displayLength) ? { displayLength: long.displayLength } : {}) } : {}),
          exchangeId: askExchangeId,
          pairExchange: { id: askExchangeId, from: sender.id, to: caller.id, work: resolved.id },
        },
      })
      if (outcome?.error === 'ask_cycle') {
        refuse(`Cannot ask ${caller.name} back because it is already waiting on a question to you. Ask the user directly instead.`)
      }
      if (outcome?.error !== undefined) {
        refuse(`Cannot ask back on work #${resolved.work.ref ?? resolved.id}: ${outcome.error}.`)
      }
      if (turn !== undefined) turn.askedBackWork = resolved.id
      void Promise.resolve(rt.recordPairExchange?.({
        id: askExchangeId,
        from: sender.id,
        to: caller.id,
        role: 'ask_back',
        text: long.text,
        workRef: resolved.work.ref,
        length: long.length,
        ...(Number.isFinite(long.displayLength) ? { displayLength: long.displayLength } : {}),
        files: long.files,
        work: resolved.id,
        delivered: typeof rt.markPairExchangeDelivered !== 'function',
      })).catch(err => rt.warn?.('ds-bot: recording pair exchange failed: %s', err?.message ?? err))
      if (!(await rt.wakeRoomClarification?.(outcome?.targetWorkId, 'ask', outcome?.message)) && typeof rt.kickScheduler === 'function') {
        await rt.kickScheduler({ botId: caller.id, workId: outcome.targetWorkId })
      }
      yieldTurn(exec, 'waiting_ask_back')
      const ref = resolved.work.ref ? `#${resolved.work.ref}` : resolved.id
      return `Sent your question on work ${ref} to ${caller.name}. Your turn is paused until ${caller.name} calls answer_work or cancel_work.`
    },
  }))

  rt.teamTools.push(defineTool({
    name: 'answer_work',
    description: 'Answer a teammate\'s ask_back question on a work you delegated (#W…), resuming that work.',
    parameters: {
      answer: { type: 'string', required: true, description: 'The information or decision needed to unblock the teammate' },
      work_id: { type: 'string', description: 'Optional work ref (e.g. W1) or id; defaults to the question waiting on you' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const sender = callerBot(exec)
      if (sender === undefined) return 'Only Bots on the team can use answer_work.'
      const answerText = String(args.answer ?? '').trim()
      if (answerText === '') return 'Write the answer to send.'
      const turn = rt.live.get(exec.agent?.id)
      const explicit = typeof args.work_id === 'string' && args.work_id.trim() !== '' ? args.work_id.trim() : undefined
      let resolved
      if (explicit !== undefined) {
        resolved = rt.resolveWork?.(explicit)
      } else if (turn?.info?.askWork !== undefined) {
        resolved = rt.resolveWork?.(turn.info.askWork)
      } else {
        const waiting = rt.needInputWorksFor?.(sender.id) ?? []
        if (waiting.length === 1) resolved = waiting[0]
        else if (waiting.length > 1) refuse(`Multiple works need your answer (${waiting.map(item => `#${item.work.ref ?? item.id}`).join(', ')}); pass work_id.`)
      }
      if (resolved === undefined) {
        const closed = explicit !== undefined ? rt.closedWorkOf?.(explicit) : undefined
        if (closed !== undefined) refuse(`Work #${closed.ref ?? closed.id} is already ${closed.status}; do not reply to a closed work.`)
        refuse('No work is currently waiting for your answer.')
      }
      if (resolved.work.from !== sender.id) refuse(`Work #${resolved.work.ref ?? resolved.id} was not delegated by you.`)
      if (resolved.work.state !== 'need_input') {
        refuse(`Work #${resolved.work.ref ?? resolved.id} is ${resolved.work.state}, not waiting for an answer.`)
      }
      const worker = rt.botOf(resolved.work.to)
      if (worker === undefined) refuse('The assigned Bot is no longer on the team.')
      const body = absoluteLinks(answerText, rt.sessionFolder?.(exec.agent?.session ?? exec.agent))
      const long = await rt.attachLong(body, `Answer from ${sender.name}.txt`)
      if (long === undefined) return tooLong(body)
      const senderAddr = rt.returnAddress?.({ sessionId: exec.agent?.id, botId: sender.id }) ?? foregroundAddress(sender.id)
      const answerExchangeId = randomUUID()
      const outcome = rt.answerWork?.(resolved.id, long.text, {
        senderBotId: sender.id,
        senderAddress: senderAddr,
        payload: {
          role: 'answer',
          work: resolved.id,
          ...(resolved.work.ref ? { workRef: resolved.work.ref } : {}),
          fromId: sender.id,
          fromName: sender.name,
          toId: worker.id,
          text: long.text,
          ...(long.files?.length ? { files: long.files } : {}),
          ...(long.length !== undefined ? { length: long.length, ...(Number.isFinite(long.displayLength) ? { displayLength: long.displayLength } : {}) } : {}),
          exchangeId: answerExchangeId,
          pairExchange: { id: answerExchangeId, from: sender.id, to: worker.id, work: resolved.id },
        },
      })
      if (outcome?.error !== undefined) refuse(`Could not answer work #${resolved.work.ref ?? resolved.id}: ${outcome.error}.`)
      void Promise.resolve(rt.recordPairExchange?.({
        id: answerExchangeId,
        from: sender.id,
        to: worker.id,
        role: 'answer',
        text: long.text,
        sessionId: resolved.work.toSession,
        workRef: resolved.work.ref,
        length: long.length,
        ...(Number.isFinite(long.displayLength) ? { displayLength: long.displayLength } : {}),
        files: long.files,
        work: resolved.id,
        delivered: typeof rt.markPairExchangeDelivered !== 'function',
      })).catch(err => rt.warn?.('ds-bot: recording pair exchange failed: %s', err?.message ?? err))
      const ref = resolved.work.ref ? `#${resolved.work.ref}` : resolved.id
      const roomWoken = await rt.wakeRoomClarification?.(resolved.id, 'answer')
      if (!roomWoken) {
        if (outcome?.workWoken !== true && outcome?.work?.status === 'running') {
          if (typeof rt.recoverStrandedRunningWorkAsync === 'function') {
            await rt.recoverStrandedRunningWorkAsync(resolved.id, { reason: 'answer_work_stranded_running' })
          } else {
            rt.recoverStrandedRunningWork?.(resolved.id, { reason: 'answer_work_stranded_running' })
          }
        }
        let dispatchError
        if (typeof rt.kickScheduler === 'function') {
          try {
            await rt.kickScheduler({ botId: worker.id, workId: resolved.id, throwOnError: true, suppressParentNotify: false })
          } catch (error) {
            if (error?.delivered !== true) dispatchError = error
          }
        }
        const latest = rt.existingCoordDb?.()?.getWork(resolved.id)
        if (latest?.status === 'failed' || latest?.status === 'stopped') {
          const detail = dispatchError?.message ?? latest.error?.message
          refuse(`Recorded your answer for ${worker.name} on work ${ref}, but resuming failed (${latest.status}${detail ? `: ${detail}` : ''}).`)
        }
        if (latest?.status === 'paused' || latest?.status === 'needs_verification') {
          const detail = dispatchError?.message ?? latest.pauseReason ?? latest.status
          if (dispatchError !== undefined) {
            refuse(`Recorded your answer for ${worker.name} on work ${ref}, but the work paused (${detail}).`)
          }
          return `Answered ${worker.name} on work ${ref}, but the work is paused (${detail}); use cancel_work to drop it if no longer needed.`
        }
        if (latest?.status === 'queued') {
          if (dispatchError !== undefined) {
            return `Answered ${worker.name} on work ${ref}; initial wake hit a transient error (${dispatchError.message ?? dispatchError}), so it is queued and will retry automatically. Reply [PASS] if nothing needs to be told to the user.`
          }
          return `Answered ${worker.name} on work ${ref}; it is queued and will resume once ${worker.name} is free. Reply [PASS] if nothing needs to be told to the user.`
        }
        if (dispatchError !== undefined) {
          refuse(`Recorded your answer for ${worker.name} on work ${ref}, but could not wake ${worker.name}: ${dispatchError.message ?? dispatchError}.`)
        }
      }
      return `Answered ${worker.name} on work ${ref}; it will resume and return the result when done. Reply [PASS] if nothing needs to be told to the user.`
    },
  }))

  rt.teamTools.push(defineTool({
    name: 'cancel_work',
    description: 'Silently cancel an open, waiting, or paused work you delegated (#W… or Bot name). Aborts in-flight execution and records the reason in the Bot\'s context WITHOUT waking it to reply.',
    parameters: {
      target: { type: 'string', required: true, description: 'Work ref (e.g. W1), work id, or exact Bot name from list_bots' },
      reason: { type: 'string', description: 'Optional brief reason why the work is no longer needed' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const sender = callerBot(exec)
      if (sender === undefined) return 'Only Bots on the team can use cancel_work.'
      const key = String(args.target ?? '').trim()
      if (key === '') return 'Specify a work ref (e.g. W1) or Bot name to cancel.'
      const reason = String(args.reason ?? '').trim()
      const byRef = rt.resolveWork?.(key)
      let matches = []
      if (byRef !== undefined) {
        if (byRef.work.from !== sender.id && !rt.isMain(sender.id)) {
          refuse(`Only ${rt.botOf(byRef.work.from)?.name ?? 'the caller'} or a Main Bot can cancel work #${byRef.work.ref ?? byRef.id}.`)
        }
        matches = [byRef]
      } else {
        const closed = rt.closedWorkOf?.(key)
        if (closed !== undefined) return `Work #${closed.ref ?? closed.id} is already ${closed.status}; nothing left to cancel.`
        const bot = rt.findBot(key)
        if (bot === undefined) return `No open work or Bot named "${key}".`
        matches = rt.openWorksBetween?.(sender.id, bot.id) ?? []
        if (matches.length === 0 && rt.isMain(sender.id) && hasCoordDb()) {
          matches = rt.coordDb.listWorks({ botId: bot.id, activeOnly: true, limit: 100 })
            .filter(w => w.kind !== 'foreground' && w.originKind !== 'request_dedup')
            .map(w => rt.resolveWork?.(w.workId))
            .filter(Boolean)
        }
        if (matches.length === 0) return `No open delegated work for ${bot.name}; nothing to cancel (do not send a wrap-up request).`
      }
      const cancelledRefs = []
      const senderAddr = rt.returnAddress?.({ sessionId: exec.agent?.id, botId: sender.id })
      for (const item of matches) {
        const snapshot = rt.cancelWork?.(item.id, { by: sender.id, reason, cascadeChildren: true })
        if (snapshot === undefined) continue
        cancelledRefs.push(snapshot.ref ? `#${snapshot.ref}` : snapshot.id)
        await rt.abortWorkExecution?.(snapshot, { reason, by: sender.id }).catch(() => {})
        if (snapshot.to && rt.botOf(snapshot.to) !== undefined && snapshot.state !== 'paused') {
          const note = reason || `Work ${snapshot.ref ? `#${snapshot.ref} ` : ''}was cancelled.`
          await sendSilentNote({
            senderId: sender.id,
            senderName: sender.name,
            senderAddress: senderAddr,
            targetId: snapshot.to,
            targetSession: snapshot.toSession,
            role: 'cancelled',
            text: note,
            workRef: snapshot.ref,
            dedupKey: `cancel:${item.id}`,
          }).catch(error => rt.warn?.('ds-bot: silent cancel notice failed: %s', error))
        }
      }
      void rt.kickScheduler?.().catch(() => {})
      return `Cancelled ${cancelledRefs.join(', ')} silently. The Bot was not woken and will not reply.`
    },
  }))

  rt.teamTools.push(defineTool({
    name: 'note_bot',
    description: 'Leave a one-way silent FYI note in another Bot\'s context WITHOUT waking it or triggering a reply. Use this for wrap-ups, status updates, or facts the Bot only needs next time it works.',
    parameters: {
      to: { type: 'string', required: true, description: 'Exact Bot name from list_bots' },
      note: { type: 'string', required: true, description: 'Factual note to leave silently (no reply will come back)' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const sender = callerBot(exec)
      if (sender === undefined) return 'Only Bots on the team can use note_bot.'
      const room = rt.roomOf(rt.groupOwners.get(exec.agent?.id)?.roomId)
      if (room !== undefined) refuse('In a group chat, write a normal reply to share an update with members. Mentions in that reply are for display only.')
      const target = rt.findBot(args.to)
      if (target === undefined) return `No Bot named ${args.to}. Team: ${Object.values(state.bots).map(bot => bot.name).join(', ')}`
      if (target.id === sender.id) return 'You cannot leave a note for yourself.'
      const rawNote = String(args.note ?? '').trim()
      if (rawNote === '') return 'Write a note to leave.'
      const text = absoluteLinks(rawNote, rt.sessionFolder?.(exec.agent?.session ?? exec.agent))
      const long = await rt.attachLong(text, `Note from ${sender.name}.txt`)
      if (long === undefined) return tooLong(text)
      await sendSilentNote({
        senderId: sender.id,
        senderName: sender.name,
        senderAddress: rt.returnAddress?.({ sessionId: exec.agent?.id, botId: sender.id }),
        targetId: target.id,
        role: 'note',
        text: long.text,
        files: long.files,
        length: long.length,
        ...(Number.isFinite(long.displayLength) ? { displayLength: long.displayLength } : {}),
      })
      return `Left a silent note for ${target.name}. It was not woken and will not reply; it will read this note next time it works.`
    },
  }))

  rt.teamTools.push(defineTool({
    name: 'stop_bot',
    description: 'Main Bot only. Stop another Bot\'s running turn, background tasks, and open delegated works immediately. Logs why silently in its context without waking it to reply.',
    parameters: {
      bot: { type: 'string', required: true, description: 'Exact Bot name from list_bots' },
      reason: { type: 'string', description: 'Why it was stopped; logged silently for its next run' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const sender = callerBot(exec)
      if (sender === undefined || !rt.isMain(sender.id)) refuse('Only a Main Bot can stop other Bots.')
      const target = rt.findBot(args.bot)
      if (target === undefined) refuse(`No Bot named ${args.bot}. Team: ${Object.values(state.bots).map(bot => bot.name).join(', ')}`)
      if (target.id === sender.id) refuse('You cannot stop yourself.')
      const { running } = activeSessions(target.id)
      const activeTasks = (target.tasks ?? []).filter(task => task && ['running', 'waiting_work', 'waiting_approval'].includes(task.status))
      const openWorks = hasCoordDb()
        ? rt.coordDb.listWorks({ botId: target.id, activeOnly: true, limit: 200 })
            .filter(w => w.kind !== 'foreground' && w.originKind !== 'request_dedup')
        : []
      if (running.length === 0 && activeTasks.length === 0 && openWorks.length === 0) {
        refuse(`${target.name} is not running right now, so there is nothing to stop. Use delegate_work to assign work.`)
      }
      const nonTaskRunning = running.filter(sessionId => !rt.taskOwners?.has(sessionId))
      const originalTurns = new Map(nonTaskRunning.map(sessionId => [sessionId, rt.live.get(sessionId)?.turn]))
      const why = String(args.reason ?? '').trim() || `Stopped by ${sender.name}; previous turn was ended on purpose.`
      for (const work of openWorks) {
        const snapshot = rt.cancelWork?.(work.workId, { by: sender.id, reason: why, cascadeChildren: true })
        if (snapshot === undefined) continue
        const result = await rt.abortWorkExecution?.(snapshot, { reason: why, by: sender.id }).catch(() => {})
        for (const { sessionId, turn } of result?.cancelledTurns ?? []) {
          if (originalTurns.get(sessionId) === turn) originalTurns.delete(sessionId)
        }
      }
      const places = nonTaskRunning.map(whereOf)
      if (activeTasks.length > 0) {
        await rt.stopAllTasksOfBot?.(target, why, { tasks: activeTasks })
        places.push(`${activeTasks.length} background task${activeTasks.length === 1 ? '' : 's'}`)
      }
      for (const [sessionId, turn] of originalTurns) {
        // The work stop may have removed a queued delivery while the original turn kept running.
        if (rt.live.get(sessionId)?.turn !== turn) continue
        const agent = await (rt.resolveLiveAgent ?? rt.resolveAgent)(sessionId).catch(() => undefined)
        if (rt.live.get(sessionId)?.turn === turn) {
          agent?.cancel({ kind: 'hook', reason: 'ds-bot/stopped' }, { keepInbox: true })
        }
      }
      if (places.length === 0 && openWorks.length > 0) {
        places.push(`${openWorks.length} open work${openWorks.length === 1 ? '' : 's'}`)
      }
      await sendSilentNote({
        senderId: sender.id,
        senderName: sender.name,
        senderAddress: rt.returnAddress?.({ sessionId: exec.agent?.id, botId: sender.id }),
        targetId: target.id,
        role: 'stopped',
        text: why,
      }).catch(error => rt.warn?.('ds-bot: silent stop notice failed: %s', error))
      void rt.kickScheduler?.().catch(() => {})
      return `Stopped ${target.name} in ${places.join(' and ')}. The reason was logged silently; ${target.name} was not woken to reply.`
    },
  }))

  rt.teamTools.push(defineTool({
    name: 'create_bot',
    description: 'Main Bot only. Create a new Bot on the user\'s team. It appears in the sidebar and greets the user.',
    parameters: {
      name: { type: 'string', required: true, description: 'Short display name, e.g. "Researcher" or "Editor"' },
      role: { type: 'string', required: true, description: `Short role label shown under the name; at most ${ROLE_MAX} characters` },
      instructions: { type: 'string', required: true, description: 'What this Bot is responsible for and its unique boundaries; keep concise and do not repeat project rules already in AGENTS.md' },
      brief: { type: 'string', description: 'Why the user wants it, passed to the new Bot as its first context' },
      model: { type: 'string', description: 'Model the Bot runs on, as provider/model or a model id. Only when the user names one; otherwise the team default model from DS Bot settings, or the model you run on.' },
      effort: { type: 'string', description: 'Thinking level for the model, as list_bot_models shows it. Only when the user names one.' },
      work_dir: WORK_DIR_PARAM,
      section: SECTION_PARAM,
      avatar: AVATAR_PARAM,
    },
    output,
    async execute(args, exec) {
      await rt.load()
      if (!rt.isMain(rt.selfOf(exec.agent?.id))) return 'Only the Main Bot can create Bots. Ask the Main Bot instead.'
      const badRole = roleProblem(args.role)
      if (badRole) return `Could not create the Bot: ${badRole}`
      try {
        const avatar = args.avatar ? await readPhoto(args.avatar, exec) : undefined
        const workDir = args.work_dir ? await rt.cleanWorkDir(args.work_dir) : undefined
        const name = String(args.name ?? '').trim()
        await rt.approveFolder(exec, { path: workDir, who: { en: `the new Bot ${name}`, zh: `新 Bot ${name} ` } })
        const creator = callerBot(exec)
        const fallbackModels = [state.prefs.defaultBotModel, creator?.model]
        const bot = await rt.createBot({ name: args.name, role: args.role, instructions: args.instructions, brief: args.brief, avatar: avatar === undefined ? undefined : { image: avatar }, model: args.model, fallbackModels, workDir, effort: args.effort, section: args.section, createdBy: creator?.id })
        return `Created ${bot.name}${workDir ? `, working in ${workDir}` : ''}. It is greeting the user now.`
      } catch (error) {
        return `Could not create the Bot: ${error.message}`
      }
    },
  }))

  rt.teamTools.push(defineTool({
    name: 'update_bot',
    description: 'Change a Bot\'s name, role, color, profile picture, model, thinking level, working folder, extra folders, or instructions. Every Bot may change itself; only a Main Bot may change another Bot.',
    parameters: {
      bot: { type: 'string', description: 'Current name of the Bot to change; leave out to change yourself' },
      name: { type: 'string', description: 'New name' },
      role: { type: 'string', description: `New role label; at most ${ROLE_MAX} characters` },
      instructions: { type: 'string', description: 'Replacement instructions; keep concise and focused on role boundaries instead of duplicating project rules in AGENTS.md' },
      color: { type: 'string', description: `One of ${[...COLORS, ...EXTRA_COLORS].join(', ')}` },
      avatar: { ...AVATAR_PARAM, description: `${AVATAR_PARAM.description} An empty string removes the photo and shows the Bot's character again.` },
      model: { type: 'string', description: 'Move the Bot to another model, as provider/model or a model id. It stays on what it runs on: only the user moves a Bot between DS Bot models and a local agent CLI, or between two CLIs, in its settings.' },
      effort: { type: 'string', description: 'Thinking level for the Bot\'s model, as list_bot_models shows; an empty string returns to the model\'s default' },
      work_dir: { ...WORK_DIR_PARAM, description: `${WORK_DIR_PARAM.description}; an empty string returns it to the team workspace` },
      extra_dirs: EXTRA_DIRS_PARAM,
      section: { ...SECTION_PARAM, description: `${SECTION_PARAM.description}; an empty string removes the Bot from its section (Main Bot only)` },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const self = rt.selfOf(exec.agent?.id)
      const caller = rt.botOf(self)
      if (caller === undefined) return 'Only Bots on the team can use update_bot.'
      const bot = args.bot ? rt.findBot(args.bot) : caller
      if (bot === undefined) return `No Bot named ${args.bot}.`
      if (bot.id !== caller.id && !rt.isMain(self)) return 'Only a Main Bot can change another Bot. Leave out bot to change yourself, or ask a Main Bot with delegate_work.'
      const badRole = roleProblem(args.role)
      if (badRole) return `Could not update the Bot: ${badRole} Nothing was changed.`
      try {
        const { name: newName, role, instructions, color, model, effort, section } = args
        let image
        if (args.avatar !== undefined) {
          const input = typeof args.avatar === 'string' ? args.avatar.trim() : args.avatar
          image = input === null || input === '' ? null : await readPhoto(input, exec)
        }
        const moving = typeof args.work_dir === 'string'
        const workDir = moving ? await rt.cleanWorkDir(args.work_dir) : undefined
        if (moving && workDir !== bot.workDir) await rt.approveFolder(exec, { path: workDir, botId: bot.id, who: { en: bot.name, zh: ` ${bot.name} ` } })
        const extraDirs = args.extra_dirs === undefined ? undefined : await rt.cleanExtraDirs(args.extra_dirs)
        if (extraDirs !== undefined) await rt.approveExtraDirs(exec, { paths: extraDirs, before: bot.extraDirs, botId: bot.id, extra: true, who: { en: bot.name, zh: ` ${bot.name} ` } })
        const roleBefore = bot.role
        const instructionsBefore = bot.instructions
        const workDirBefore = bot.workDir
        const avatar = image === undefined ? undefined : { ...rt.botOf(bot.id)?.avatar, image }
        const next = await rt.updateBot(bot.id, { name: newName, role, instructions, color, ...(avatar !== undefined ? { avatar } : {}), ...(model ? { model } : {}), ...(effort === undefined ? {} : { effort }), ...(section === undefined ? {} : { section }), ...(moving ? { workDir: workDir ?? '' } : {}), ...(extraDirs === undefined ? {} : { extraDirs }) }, self, exec.agent?.id)
        const extras = extraDirs === undefined ? '' : extraDirs.length === 0 ? (bot.id === caller.id ? ' You have no extra folders now.' : ' It has no extra folders now.') : ` ${bot.id === caller.id ? 'You' : 'It'} also work${bot.id === caller.id ? '' : 's'} in ${extraDirs.join(', ')}.`
        let hygieneNote = ''
        if (next.role !== roleBefore || next.workDir !== workDirBefore || next.instructions !== instructionsBefore) {
          const canSeeMem = next.id === caller.id || next.private !== true
          const memCount = canSeeMem && typeof rt.botMemoryEntryCount === 'function'
            ? await rt.botMemoryEntryCount(next.id).catch(() => 0)
            : 0
          const library = mergeCapabilityLibrary(state.capabilities?.items)
          const skillNames = new Set()
          for (const capName of [...(next.capabilities ?? []), ...(next.packs ?? [])]) {
            const item = Object.hasOwn(library, capName) ? library[capName] : undefined
            if (!item) continue
            if (item.kind === 'skill') skillNames.add(capName)
            else if (item.kind === 'pack') {
              for (const childName of item.items ?? []) {
                const child = Object.hasOwn(library, childName) ? library[childName] : undefined
                if (child?.kind === 'skill') skillNames.add(childName)
              }
            }
          }
          const skillCount = skillNames.size
          const hints = []
          if (memCount > 0) hints.push(`${memCount} saved memory ${memCount === 1 ? 'entry' : 'entries'}`)
          if (skillCount > 0) hints.push(`${skillCount} attached ${skillCount === 1 ? 'skill' : 'skills'}`)
          if (hints.length > 0) {
            hygieneNote = ` Note: ${next.name} still has ${hints.join(' and ')} from before this change; review or detach any that no longer fit.`
          }
        }
        if (!moving) return `Updated ${next.name}.${extras}${hygieneNote}`
        const folder = workDir ?? 'the team workspace'
        return bot.id === caller.id ? `Updated ${next.name}. From your next step on, you work in ${folder}.${extras}${hygieneNote}` : `Updated ${next.name}. It now works in ${folder}.${extras}${hygieneNote}`
      } catch (error) {
        return `Could not update the Bot: ${error.message}`
      }
    },
  }))

  ctx.on('tools/execute', async (exec, next) => {
    const cd = exec.name === WORKING_DIRECTORY_TOOL && typeof exec.arguments?.cd === 'string' ? exec.arguments.cd : ''
    const session = exec.agent?.session
    if (cd === '' || session === undefined) return next()
    await rt.load()
    const bot = callerBot(exec)
    if (bot === undefined) return next()
    const taskEntry = rt.taskBySession?.(exec.agent.id)?.task
    const room = rt.roomOf(rt.groupOwners.get(exec.agent.id)?.roomId ?? taskEntry?.roomId)
    const taskDir = taskEntry?.workDir !== undefined ? (taskEntry.workDir ?? undefined) : rt.workDirOf({ botId: bot.id, roomId: room?.id })
    const home = taskDir ?? rt.teamFolder()
    const target = await rt.folderAt(rt.sessionFolder(session), cd)
    if (target === undefined || !(await rt.isFolder(target)) || home === undefined || within(target, await rt.real(home))) return next()
    for (const dir of rt.extraDirsOf({ botId: bot.id, roomId: room?.id })) {
      if (within(target, await rt.real(dir))) return next()
    }
    if (room?.workDir) throw new Error(`Every member of "${room.name}" works in ${room.workDir} here, so you stay inside it. The user or a Main Bot can change the group's folder.`)
    const readOnly = rt.readOnly()
    if (readOnly !== undefined) throw new Error(`Your working folder cannot change now: ${readOnly}`)
    if (unquote(target) !== target) throw new Error(`${JSON.stringify(target)} cannot be a working folder: its name starts or ends with a space or a quote mark.`)
    const workDir = await rt.workFolder(target)
    if (taskEntry !== undefined) {
      if (bot.private === true && bot.workDir !== undefined && !within(target, await rt.real(bot.workDir))) {
        throw new Error(`${bot.name} is a private Bot and its background tasks must stay inside ${bot.workDir}.`)
      }
      await rt.checkPrivacyChange(bot, { moving: true, workDir })
      await rt.approveFolder(exec, { path: workDir, sessions: [exec.agent.id], who: { en: `${bot.name}'s background task`, zh: `${bot.name} 的后台任务` } })
      const result = await next()
      if (result?.isError !== true) {
        taskEntry.workDir = workDir ?? null
        await rt.save()
      }
      return result
    }
    if (room !== undefined) {
      await rt.checkPrivacyChange(bot, { moving: true, workDir })
      await rt.approveFolder(exec, { path: workDir, places: [{ sessionId: exec.agent.id, preset: room.permission ?? bot.permission }], who: { en: bot.name, zh: ` ${bot.name} ` } })
      const result = await next()
      if (result?.isError !== true) {
        ;(room.memberDirs ??= {})[bot.id] = workDir ?? null
        await rt.save()
      }
      return result
    }
    await rt.approveFolder(exec, { path: workDir, botId: bot.id, who: { en: bot.name, zh: ` ${bot.name} ` } })
    const result = await next()
    if (result?.isError !== true) await rt.updateBot(bot.id, { workDir: workDir ?? '' }, rt.selfOf(exec.agent?.id))
    return result
  })

  rt.teamTools.push(defineTool({
    name: 'list_bot_models',
    description: 'List the models a Bot can run on, as provider/model refs for create_bot and update_bot. A model in use also lists the thinking levels it serves.',
    parameters: {},
    output,
    async execute(_args, exec) {
      await rt.load()
      const catalog = await rt.catalog({ fresh: true, localReasoning: false })
      let self = rt.selfOf(exec.agent?.id)
      const canSee = bot => canSeeBotDetails(bot, self)
      const refsOf = bot => [bot.model, bot.appliedModel].filter(Boolean)
      const cwdOf = bot => rt.workDirOf({ botId: bot.id }) ?? rt.teamFolder()
      // If the same model has different thinking levels in two folders, use the caller's first.
      const scopes = Object.values(state.bots).filter(canSee).sort((a, b) => Number(b.id === self) - Number(a.id === self))
        .flatMap(bot => [...new Set(refsOf(bot))].filter(ref => rt.isLocalAgentRef(ref))
          .map(ref => ({ bot, ref, cwd: cwdOf(bot), provider: splitRef(ref).provider, discoverDefault: true })))
      const probes = await Promise.all(scopes.map(async (scope) => {
        try { return await rt.workspaceModels(scope.ref, scope) } catch { return [] }
      }))
      self = rt.selfOf(exec.agent?.id)
      const visibleRefs = new Set(Object.values(state.bots).filter(canSee).flatMap(refsOf))
      const unscopedRoutes = new Set()
      const scopedModels = new Map()
      for (const [index, { bot, ref, cwd, provider }] of scopes.entries()) {
        // A probe can outlive a folder move or the user making its Bot private.
        if (rt.botOf(bot.id) !== bot || !canSee(bot) || cwdOf(bot) !== cwd || !refsOf(bot).includes(ref)) continue
        const entries = probes[index]
        if (entries === undefined) {
          unscopedRoutes.add(provider)
          continue
        }
        const route = catalog.find(entry => entry.provider === provider)
        const choices = entries.length > 0 && !entries.some(entry => entry.id === 'default') ? [{ id: 'default' }, ...entries] : entries
        for (const entry of choices) {
          const modelRef = `${provider}/${entry.id}`
          const previous = scopedModels.get(modelRef)
          if (previous !== undefined) {
            if (previous.cwd === cwd && previous.reasoning === undefined) previous.reasoning = entry.reasoning
            continue
          }
          scopedModels.set(modelRef, {
            cwd, ref: modelRef, id: entry.id, name: entry.name ?? (entry.id === 'default' ? 'CLI default' : entry.id), providerName: route?.providerName ?? provider,
            input: entry.inputModalities ?? route?.input, reasoning: entry.reasoning,
          })
        }
      }
      const models = catalog.flatMap(entry => {
        if (!rt.isLocalAgentRef(entry.ref)) return [entry]
        if (scopedModels.has(entry.ref)) return []
        const installedDefault = entry.id === 'default' && rt.isMain(self) && rt.isLocalAgentInstalled(entry.provider)
        // A local route without workspace discovery can still cache models from a live Session.
        if (!installedDefault && (!unscopedRoutes.has(entry.provider) || (entry.id !== 'default' && !visibleRefs.has(entry.ref)))) return []
        return [{ ...entry, name: entry.id === 'default' ? 'CLI default' : entry.id, reasoning: undefined }]
      })
      models.push(...scopedModels.values())
      if (models.length === 0) return 'No models are configured. Ask the user to add one in Settings → Models.'
      const fallback = rt.defaultRef()
      return models.map((entry) => {
        const reasoning = scopedModels.has(entry.ref) || visibleRefs.has(entry.ref) ? entry.reasoning : undefined
        const levels = reasoning?.efforts?.map(effort => effort.id) ?? []
        const thinking = levels.length > 0 ? `, thinking: ${levels.join(', ')}${reasoning.defaultEffort === undefined ? '' : ` (default: ${reasoning.defaultEffort})`}` : ''
        const local = rt.isLocalAgentRef?.(entry.ref) === true ? `, runs on the local agent ${entry.providerName}` : ''
        return `- ${entry.ref}${entry.name !== entry.id ? ` (${entry.name})` : ''}${local}${entry.input?.includes('image') ? ', reads images' : ''}${entry.ref === fallback ? ', default' : ''}${thinking}`
      }).join('\n')
    },
  }))

  const nameList = value => (Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[,，、]/) : [])
    .map(item => String(item ?? '').trim()).filter(Boolean)
  const resolveBots = (refs) => {
    const bots = []
    const unknown = []
    for (const ref of nameList(refs)) {
      const bot = rt.findBot(ref)
      if (bot === undefined) unknown.push(ref)
      else if (!bots.includes(bot)) bots.push(bot)
    }
    return { bots, unknown }
  }

  rt.teamTools.push(defineTool({
    name: 'create_group',
    description: 'Main Bot only. Create a group chat with the user and some Bots. You join it as its admin unless you name another member.',
    parameters: {
      members: { type: 'array', required: true, items: { type: 'string' }, description: 'Exact names of the other Bots to add; you are added automatically' },
      name: { type: 'string', description: 'Group name; defaults to the member names' },
      notice: { type: 'string', description: 'Shared instructions every member reads before speaking in this group; at most 2000 characters' },
      avatar: { ...AVATAR_PARAM, description: `${AVATAR_PARAM.description} Optional; without one the group shows its members.` },
      admin: { type: 'string', description: 'Member who leads the group; defaults to you' },
      mode: MODE_PARAM,
      section: SECTION_PARAM,
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const self = rt.selfOf(exec.agent?.id)
      if (!rt.isMain(self)) return 'Only a Main Bot can create group chats. Ask a Main Bot instead.'
      const { bots, unknown } = resolveBots(args.members)
      if (unknown.length > 0) return `No Bot named ${unknown.join(', ')}. Team: ${teamNames()}`
      const admin = args.admin ? rt.findBot(args.admin) : rt.botOf(self)
      if (admin === undefined) return `No Bot named ${args.admin}. Team: ${teamNames()}`
      const members = [...new Set([self, ...bots.map(bot => bot.id), admin.id])]
      try {
        const hadRooms = Object.keys(state.rooms).length > 0
        const given = typeof args.avatar === 'string' ? args.avatar.trim() : ''
        const photo = given === '' ? undefined : { image: await readPhoto(given, exec) }
        const room = await rt.createRoom({ members, name: args.name, avatar: photo, notice: args.notice, mode: args.mode, admin: admin.id, section: args.section, createdBy: self })
        if (!hadRooms) rt.refreshToolScopeForSession?.(exec.agent?.id)
        return `Created group "${room.name}" with ${room.members.map(id => rt.botOf(id).name).join(', ')}. ${admin.id === self ? 'You are' : `${admin.name} is`} its admin. It is in the user's sidebar; use post_to_group to start a discussion there.`
      } catch (error) {
        return `Could not create the group: ${error.message}`
      }
    },
  }))

  rt.teamTools.push(defineTool({
    name: 'update_group',
    description: 'Change a group chat: rename it, set its notice or photo, add or remove members, change its admin or reply mode. Main Bots may change any group; a group\'s admin may change its own group.',
    parameters: {
      group: GROUP_REF,
      name: { type: 'string', description: 'New group name; an empty string names it after its members again' },
      avatar: { ...AVATAR_PARAM, description: `${AVATAR_PARAM.description} An empty string removes the photo and shows the members again.` },
      notice: { type: 'string', description: 'Replacement notice, the shared instructions every member reads; an empty string clears it; at most 2000 characters' },
      add_members: { type: 'array', items: { type: 'string' }, description: 'Exact names of Bots to add' },
      remove_members: { type: 'array', items: { type: 'string' }, description: 'Exact names of Bots to remove' },
      admin: { type: 'string', description: 'Member to make the admin; "none" leaves the group without one (Main Bots only)' },
      mode: MODE_PARAM,
      work_dir: { ...WORK_DIR_PARAM, description: `${WORK_DIR_PARAM.description}. Every member works there in this group; an empty string lets each member work in its own folder again (Main Bots only)` },
      extra_dirs: { ...EXTRA_DIRS_PARAM, description: `${EXTRA_DIRS_PARAM.description}. Every member also works there in this group (Main Bots only)` },
      section: { ...SECTION_PARAM, description: `${SECTION_PARAM.description}; an empty string removes the group from its section (Main Bots only)` },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const self = rt.selfOf(exec.agent?.id)
      if (rt.botOf(self) === undefined) return 'Only Bots on the team can use update_group.'
      const { room, error } = pickRoom(args.group, self)
      if (error) return error
      const moving = typeof args.work_dir === 'string'
      if ((moving || args.extra_dirs !== undefined) && !rt.isMain(self)) return `Only a Main Bot can set the folder of "${room.name}".`
      if (args.section !== undefined && !rt.isMain(self)) return `Only a Main Bot can move "${room.name}" between sidebar sections.`
      const add = resolveBots(args.add_members)
      const remove = resolveBots(args.remove_members)
      const unknown = [...add.unknown, ...remove.unknown]
      if (unknown.length > 0) return `No Bot named ${unknown.join(', ')}. Team: ${teamNames()}`
      let admin
      if (args.admin !== undefined && args.admin !== '') {
        if (/^(none|nobody|null|无|没有)$/i.test(String(args.admin).trim())) admin = null
        else {
          admin = rt.findBot(args.admin)?.id
          if (admin === undefined) return `No Bot named ${args.admin}. Team: ${teamNames()}`
        }
      }
      try {
        let photo
        if (args.avatar !== undefined) {
          const input = typeof args.avatar === 'string' ? args.avatar.trim() : args.avatar
          photo = input === null || input === '' ? null : { image: await readPhoto(input, exec) }
        }
        const workDir = moving ? await rt.cleanWorkDir(args.work_dir) : undefined
        const targetDir = moving ? workDir : room.workDir
        const removing = new Set(remove.bots.map(bot => bot.id))
        const joining = add.bots.filter(bot => !room.members.includes(bot.id) && !removing.has(bot.id))
        if (moving && workDir !== room.workDir && workDir !== undefined) {
          const members = [...room.members.filter(id => !removing.has(id)), ...joining.map(bot => bot.id)]
          await rt.approveFolder(exec, { path: workDir, room, botIds: members, who: { en: `every member of "${room.name}"`, zh: `群聊「${room.name}」的成员` } })
        } else if (joining.length > 0 && targetDir !== undefined) {
          const names = joining.map(bot => bot.name)
          await rt.approveFolder(exec, { path: targetDir, room, botIds: joining.map(bot => bot.id), who: { en: names.join(', '), zh: ` ${names.join('、')} ` } })
        }
        const extraDirs = args.extra_dirs === undefined ? undefined : await rt.cleanExtraDirs(args.extra_dirs)
        if (extraDirs !== undefined) {
          const members = [...room.members.filter(id => !removing.has(id)), ...joining.map(bot => bot.id)]
          await rt.approveExtraDirs(exec, { paths: extraDirs, before: room.extraDirs, room, botIds: members, who: { en: `every member of "${room.name}"`, zh: `群聊「${room.name}」的成员` } })
        }
        const kept = (extraDirs ?? room.extraDirs ?? []).filter(path => (room.extraDirs ?? []).includes(path))
        if (joining.length > 0 && kept.length > 0) {
          const names = joining.map(bot => bot.name)
          await rt.approveExtraDirs(exec, { paths: kept, room, botIds: joining.map(bot => bot.id), who: { en: names.join(', '), zh: ` ${names.join('、')} ` } })
        }
        if (targetDir === undefined && room.permission !== undefined) {
          const exposed = moving && room.workDir !== undefined
            ? [...new Set([...room.members.filter(id => !removing.has(id)), ...joining.map(bot => bot.id)])].map(id => rt.botOf(id)).filter(Boolean)
            : joining
          for (const bot of exposed) {
            if (!(moving && room.workDir !== undefined) && Object.hasOwn(room.memberDirs ?? {}, bot.id)) continue
            const who = { en: bot.name, zh: ` ${bot.name} ` }
            if (bot.workDir) await rt.approveFolder(exec, { path: bot.workDir, room, botIds: [bot.id], who })
            if (!rt.onLocalAgent(bot)) {
              await rt.approveExtraDirs(exec, { paths: bot.extraDirs ?? [], before: extraDirs ?? room.extraDirs, room, botIds: [bot.id], who })
            }
          }
        }
        const { room: next, changes } = await rt.updateRoom(room.id, {
          name: args.name,
          notice: args.notice,
          mode: args.mode,
          admin,
          add: add.bots.map(bot => bot.id),
          remove: remove.bots.map(bot => bot.id),
          ...(args.section === undefined ? {} : { section: args.section }),
          ...(moving ? { workDir: workDir ?? '' } : {}),
          ...(extraDirs === undefined ? {} : { extraDirs }),
          ...(photo === undefined ? {} : { avatar: photo }),
        }, self)
        return changes.length === 0 ? `Nothing changed in "${next.name}".` : `Updated "${next.name}": ${changes.join('; ')}.`
      } catch (failure) {
        return `Could not update "${room.name}": ${failure.message}`
      }
    },
  }))

  const todoCount = (room) => {
    const todos = room.todos ?? []
    const open = todos.filter(item => item.done !== true).length
    return { todos, open, done: todos.length - open }
  }
  const todoLines = (room) => {
    const { todos, open, done } = todoCount(room)
    if (todos.length === 0) return `The shared to-do list of "${room.name}" is empty. Add one with action "add".`
    const order = [...todos].sort((a, b) => Number(a.done === true) - Number(b.done === true) || (a.createdAt ?? 0) - (b.createdAt ?? 0))
    return [
      `Shared to-do list of "${room.name}" (${open} open, ${done} done):`,
      ...order.map(item => `- [${item.done === true ? 'x' : ' '}] ${item.text} (todo ${item.id.slice(0, 8)})`),
    ].join('\n')
  }
  const findTodo = (room, ref) => {
    const wanted = String(ref ?? '').trim()
    if (wanted === '') return { error: 'Which to-do? Pass the id from the list.' }
    const exact = (room.todos ?? []).find(item => item.id === wanted)
    if (exact !== undefined) return { todo: exact }
    const matches = (room.todos ?? []).filter(item => item.id.startsWith(wanted))
    if (matches.length === 1) return { todo: matches[0] }
    if (matches.length > 1) return { error: `Several to-dos start with "${wanted}". Use a longer id.` }
    return { error: `No to-do with id "${wanted}" on the list.` }
  }

  rt.teamTools.push(defineTool({
    name: 'group_todo',
    description: 'The shared to-do list of a group chat. Every member reads and changes the same list, and the user sees it in the group\'s details. List it, add one item, tick an item done or not done, remove one item, or clear the completed items. The list holds at most 100 items; when it is full, remove an item or clear completed ones before adding. Nothing is dropped on its own. Add, remove, or clear only what the user asked for.',
    parameters: {
      group: GROUP_REF,
      action: {
        type: 'string',
        enum: ['list', 'add', 'check', 'remove', 'clear'],
        required: true,
        description: '"list" reads the list; "add" adds one item with text; "check" ticks one item by id, or unticks it with done: false; "remove" deletes one item by id; "clear" deletes every completed item',
      },
      text: { type: 'string', description: 'The to-do item, one line, at most 200 characters (action "add")' },
      id: { type: 'string', description: 'The to-do id from the list, or its first characters (action "check" or "remove")' },
      done: { type: 'boolean', description: 'true ticks the item, false unticks it; defaults to true (action "check")' },
    },
    output,
    isConcurrencySafe: args => args?.action === 'list',
    async execute(args, exec) {
      await rt.load()
      const self = rt.selfOf(exec.agent?.id)
      if (rt.botOf(self) === undefined) return 'Only Bots on the team can use a group to-do list.'
      const { room, error } = pickRoom(args.group, self)
      if (error) return error
      const action = String(args.action ?? '').trim()
      if (action === 'list') return todoLines(room)
      try {
        if (action === 'add') {
          const item = await rt.addRoomTodo(room.id, args.text, self)
          const { open } = todoCount(room)
          return `Added "${item.text}" to the shared to-do list of "${room.name}" (${open} open, todo ${item.id.slice(0, 8)}).`
        }
        if (action === 'check') {
          const found = findTodo(room, args.id)
          if (found.error) return found.error
          const item = await rt.setRoomTodoDone(room.id, found.todo.id, args.done === undefined ? true : args.done === true, self)
          const { open } = todoCount(room)
          return `${item.done === true ? 'Ticked' : 'Unticked'} "${item.text}" (${open} open).`
        }
        if (action === 'remove') {
          const found = findTodo(room, args.id)
          if (found.error) return found.error
          const item = await rt.removeRoomTodo(room.id, found.todo.id)
          const { open } = todoCount(room)
          return `Removed "${item.text}" from the shared to-do list of "${room.name}" (${open} open).`
        }
        if (action === 'clear') {
          const removed = await rt.clearDoneRoomTodos(room.id)
          const { open } = todoCount(room)
          if (removed.length === 0) return `No completed to-dos to clear on "${room.name}" (${open} open).`
          const noun = removed.length === 1 ? 'to-do' : 'to-dos'
          return `Cleared ${removed.length} completed ${noun} from "${room.name}" (${open} open).`
        }
        return 'Use action "list", "add", "check", "remove" or "clear".'
      } catch (failure) {
        return `Could not change the to-do list of "${room.name}": ${failure.message}`
      }
    },
  }))

  rt.teamTools.push(defineTool({
    name: 'delete_group',
    description: 'Main Bot only. Delete a group chat; its history is archived. Only when the user asks.',
    parameters: { group: GROUP_REF },
    output,
    async execute(args, exec) {
      await rt.load()
      const self = rt.selfOf(exec.agent?.id)
      if (!rt.isMain(self)) return 'Only a Main Bot can delete group chats.'
      const { room, error } = pickRoom(args.group, self)
      if (error) return error
      if (rt.roomBusy(room.id)) return `"${room.name}" is in the middle of a round. Delete it after the round ends.`
      await rt.deleteRoom(room.id)
      return `Deleted "${room.name}". Its history is archived.`
    },
  }))

  rt.teamTools.push(defineTool({
    name: 'post_to_group',
    description: 'Post into a group chat as yourself. Main Bots may post into any group; others only into their groups. A notice never wakes anyone. To ask for work, address members with @Name, or use intent "request" as Main Bot or admin to start a discussion. The final outcome of a request comes back once the group finishes; set report_back false to leave it in the group.',
    parameters: {
      group: GROUP_REF,
      message: { type: 'string', required: true, description: 'What to say; write "@Name" to choose who answers, and a name without "@" to only mention a member' },
      intent: { type: 'string', enum: ['notice', 'request'], description: 'A notice is visible but never calls members, even if the body contains @names. A request invites answers. Without named members, explicitly use request to open a discussion.' },
      report_back: { type: 'boolean', description: 'Send the group\'s final replies back to you as a new message once its work finishes (default true when your post calls members; set false for a one-way notice)' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const self = rt.selfOf(exec.agent?.id)
      const sender = rt.botOf(self)
      if (sender === undefined) return 'Only Bots on the team can use post_to_group.'
      const { room, error } = pickRoom(args.group, self)
      if (error) return error
      const member = !rt.isMain(self) && !rt.isAdminOf(room, self)
      const info = rt.live.get(exec.agent?.id)?.info
      if (info?.role === 'room' && info.roomId === room.id) return `You are speaking in "${room.name}" right now. Write your message as your reply. Mentions in your reply are for display only. Use delegate_work to assign work to group members.`
      const folder = rt.sessionFolder?.(exec.agent?.session ?? exec.agent)
      const text = absoluteLinks(String(args.message ?? '').trim(), folder)
      if (text === '') return 'Write a message to post.'
      const spans = mentionSpans(text, room.members.map(rt.botOf).filter(Boolean))
      const named = []
      for (const span of spans) {
        if (span.bot && span.bot.id !== self && !named.includes(span.bot.id)) named.push(span.bot.id)
      }
      const mentions = { ids: named, all: spans.some(span => span.all === true) }
      const receipt = info?.role === 'report' && info.roomId === room.id
      const notice = args.intent === 'notice' || (args.intent !== 'request'
        && (receipt || (args.report_back !== true && named.length === 0 && !(mentions.all && !member))))
      if (notice && args.report_back === true) return 'A notice calls nobody and cannot report back. Use intent "request" to ask for work.'
      if (!notice && member && named.length === 0 && args.report_back === true) {
        return 'Nobody would answer: your post only calls the members you name. Write "@Name" for each member who should answer, or post with report_back: false.'
      }
      const reportBack = !notice && !(member && named.length === 0) && args.report_back !== false
      const groupId = rt.sessionOfRoom(room)
      const overflow = text.length > MESSAGE_INLINE_MAX
      if (overflow && rt.groupVaultUnavailable?.()) return 'Unlock the vault in Settings → Secrets before sending a long group post.'
      const publicText = overflow ? rt.redactGroupVault?.(groupId, text) ?? text : text
      const mentionBots = overflow ? Object.values(rt.state.bots) : undefined
      const postMentionRefs = mentionBots === undefined ? undefined : captureMentionRefs(stripToolCallTags(publicText), mentionBots)
      const wholePostMentionRefs = mentionBots === undefined ? undefined : captureMentionRefs(publicText, mentionBots)
      const fileName = `Post from ${sender.name}.txt`
      const long = await rt.attachLong(publicText, rt.redactGroupVault?.(groupId, fileName) ?? fileName)
      if (long === undefined) return tooLong(text)

      const taskOwner = rt.taskOwners?.get(exec.agent?.id)
      const fromTaskId = reportBack && taskOwner !== undefined ? taskOwner.taskId : undefined
      const activeWork = reportBack ? rt.resolveWorkForSession?.(exec.agent?.id) : undefined
      const parentWorkId = activeWork?.workId
      const callerReturn = rt.returnAddress?.({ sessionId: exec.agent?.id, botId: self, workId: parentWorkId })
      const reportId = reportBack ? randomUUID() : undefined
      const sub = reportBack ? reportId : undefined
      const callerOrigin = callerImOrigin(exec)
      const imOrigin = reportBack ? callerOrigin : undefined
      const missingFiles = folder === undefined ? [] : missingFileRefs(text, folder)
      const claims = missingFiles.length > 0 ? { missingFiles } : undefined

      let posted
      try {
        posted = await rt.postToRoom(room, sender, long.text, {
          mentions,
          externalPost: true,
          ...(notice ? { route: roomNote(), quiet: true } : named.length > 0 ? { route: roomRequest(named) } : {}),
          ...(claims ? { claims } : {}),
          ...(callerOrigin ? { callerOrigin } : {}),
          ...(reportBack ? {
            reportBack: true,
            reportId,
            ...(parentWorkId ? { parentWorkId } : {}),
            ...(callerReturn ? { returnAddress: callerReturn } : {}),
            ...(fromTaskId ? { fromTaskId } : {}),
            ...(imOrigin ? { imOrigin } : {}),
            ...callerRoom(exec),
            ...callerPart(exec),
          } : {}),
          ...(member ? { member: true } : {}),
          ...(sub ? { sub } : {}),
          ...(long.length ? { length: long.length, ...(Number.isFinite(long.displayLength) ? { displayLength: long.displayLength } : {}), fullText: publicText } : {}),
          ...(postMentionRefs === undefined ? {} : { postMentionRefs }),
          ...(wholePostMentionRefs === undefined ? {} : { wholePostMentionRefs }),
        }, long.files)
      } catch (failure) {
        if (failure?.delivered !== true && reportId !== undefined) {
          rt.dropRoomReport?.(reportId)
        }
        return `Could not post in "${room.name}": ${failure.message}`
      }
      // A fully duplicate post woke nobody: the exact same task is already executing, so no
      // result can ever come back from it. The receipt says exactly that — it is what a
      // request replay shows later, so it must never carry the false promise of an outcome.
      if (posted?.duplicate === true) {
        return `Posted in "${room.name}", where the user and its members read it. Nobody answers it again: this exact task is already underway, so your post woke nobody and no result returns from it.`
      }
      if (member && named.length === 0) return `Posted in "${room.name}", where the user and its members read it. Nobody answers it: your post only calls the members you name with @Name.`
      if (notice) return `Posted in "${room.name}" as a notice. Nobody answers it.`
      if (named.length > 0) {
        const turn = turnOf(exec)
        const earlier = calledInPosts.get(exec.agent?.id)
        const calls = new Map(earlier !== undefined && earlier.turn === turn ? earlier.calls : [])
        for (const id of named) calls.set(id, room.name)
        calledInPosts.set(exec.agent?.id, { turn, calls })
      }
      const parentResolved = parentWorkId ? rt.resolveWork?.(parentWorkId) : undefined
      const asker = parentResolved !== undefined && rt.ownsWork?.(self, parentWorkId) ? rt.botOf(parentResolved.work.from)?.name : undefined
      const waits = asker ? ` End your turn when you have handed on everything: the replies bring you back to this work, and your answer goes to ${asker} once all of it is back.` : ''
      return `Posted in "${room.name}". Members reply there, where the user reads them${reportBack ? '; their final outcome also comes back to you as a new message once the group finishes' : ', and nothing comes back to you'}.${waits}`
    },
  }))

  rt.teamTools.push(defineTool({
    name: 'ask_user',
    description: 'Show the user a short multiple-choice question card in the chat (in your own chat, the user can also type their own answer). Group cards accept listed choices only; do not set allowCustom in a group. Calling it ends your turn; the chosen answer arrives later as the user\'s next message.',
    parameters: {
      question: { type: 'string', required: true, description: 'One short question' },
      options: {
        type: 'array',
        required: true,
        description: 'Two to four answers',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            label: { type: 'string', required: true, description: 'Short answer shown on the option' },
            description: { type: 'string', description: 'Optional one-line explanation under the label' },
          },
        },
      },
      detail: { type: 'string', description: 'Optional one-line context shown under the question' },
      multiSelect: { type: 'boolean', description: 'Allow choosing several options' },
      allowCustom: { type: 'boolean', description: 'Also offer a field for an answer in the user\'s own words' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const id = exec.agent?.id
      if (rt.taskOwners?.has(id)) return 'Background tasks cannot show question cards directly. Put the question in your reply so it goes back to your own chat, where you can ask the user and start a follow-up task if needed.'
      const owner = rt.groupOwners.get(id)
      if (owner !== undefined && !rt.roomHasImOrigin?.(owner.roomId)) return 'Question cards only work in your own chat. In a group, ask in your message instead.'
      if (owner !== undefined && args.allowCustom === true) return 'Group question cards accept listed choices only. Call ask_user with allowCustom: false, or ask for free text in your message instead.'
      if (owner === undefined && !rt.chatOwners.has(id)) return `Only Bots on the team can use ask_user. Use ${BLOCKING_QUESTION_TOOL} if it is available in this session, or ask the user in your reply.`
      args = rt.redactGroupVault?.(id, args) ?? args
      const options = (Array.isArray(args.options) ? args.options : [])
        .map(option => (typeof option === 'string' ? { label: option } : option ?? {}))
        .map(option => ({
          label: String(option.label ?? '').trim(),
          ...(option.description ? { description: String(option.description).trim() } : {}),
        }))
        .filter(option => option.label !== '')
        .slice(0, 6)
      if (options.length === 0) return 'Give at least one option.'
      const prevQuestion = rt.own(state.questions, id)
      if (prevQuestion !== undefined && ((prevQuestion.callSessionId ?? id) !== id || prevQuestion.callId !== exec.callId)) {
        rt.closeCard(id, prevQuestion, 'dismissed')
      }
      const card = {
        id: randomUUID(),
        ...(exec.callId ? { callId: exec.callId } : {}),
        ...(typeof exec.rootCallId === 'string' && exec.rootCallId !== '' && exec.rootCallId !== exec.callId ? { rootCallId: exec.rootCallId } : {}),
        question: String(args.question ?? '').trim(),
        ...(args.detail ? { detail: String(args.detail).trim() } : {}),
        options,
        multiSelect: args.multiSelect === true,
        ...(args.allowCustom === true ? { allowCustom: true } : {}),
        ...(owner === undefined ? {} : { imOrigin: rt.captureImOrigin?.(rt.roomOf(owner.roomId)?.sessionId ?? owner.roomId) }),
        askedAt: Date.now(),
      }
      state.questions[id] = card
      if (owner !== undefined) {
        rt.logRoom(rt.roomOf(owner.roomId), { who: rt.botOf(owner.botId).name, botId: owner.botId, questionId: card.id, text: `Asked: ${card.question}\n${options.map((option, index) => `${index + 1}. ${option.label}`).join('\n')}` })
      }
      if (writableCoordDb()) {
        const work = rt.resolveWorkForSession?.(id)
        if (work !== undefined) {
          rt.coordDb.transaction(() => {
            if (prevQuestion?.id) {
              rt.coordDb.resolveWait({
                workId: work.workId,
                kind: 'user_question',
                targetId: `question:${prevQuestion.id}`,
                status: 'cancelled',
                resolution: { reason: 'dismissed' },
              })
            }
            rt.coordDb.addWait({
              workId: work.workId,
              kind: 'user_question',
              targetId: `question:${card.id}`,
              required: true,
              meta: { cardKind: 'question', sessionId: id, questionId: card.id, callId: exec.callId ?? null, question: card.question },
            })
          })
        }
      }
      await rt.save()
      yieldTurn(exec, 'waiting_user_question')
      return 'The card is on screen; the user\'s answer arrives as their next message.'
    },
  }))

  const latestViews = new Map()
  const MAX_LATEST_VIEWS = 256
  const rememberViewSnapshot = (sessionId, viewId, snapshot) => {
    const key = `${sessionId}\0${viewId}`
    latestViews.delete(key)
    latestViews.set(key, snapshot)
    while (latestViews.size > MAX_LATEST_VIEWS) {
      const oldest = latestViews.keys().next().value
      if (oldest === undefined) break
      latestViews.delete(oldest)
    }
  }

  rt.teamTools.push(defineTool({
    name: 'show_view',
    description: `${showViewDescription({ where: 'your own chat or an IM-origin group' })} IM forms and multi-select views show instructions for replying with !card <code> and typed values. Group replies must mention the Bot. Bare codes never answer cards.`,
    parameters: {
      ...showViewParameters,
      report_issue: { type: 'string', description: 'Only for DS Bot issue approval: use the exact arguments from prepare_ds_bot_issue' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const id = exec.agent?.id
      if (rt.taskOwners?.has(id)) return 'Background tasks cannot show view cards directly. Report the data or question back to your own chat, where you can show a view to the user.'
      const owner = rt.groupOwners.get(id)
      if (owner !== undefined && !rt.roomHasImOrigin?.(owner.roomId)) return 'View cards only work in your own chat. In a group, ask in your message instead.'
      if (owner === undefined && !rt.chatOwners.has(id)) return `Only Bots on the team can use show_view. Use ${BLOCKING_QUESTION_TOOL} if it is available in this session, or ask the user in your reply.`
      args = rt.redactGroupVault?.(id, args) ?? args
      const viewId = typeof args.view_id === 'string' && args.view_id.trim() !== '' ? args.view_id.trim() : undefined
      const baseRevision = args.base_revision
      if (baseRevision !== undefined && viewId === undefined) {
        return 'base_revision requires view_id.'
      }
      const existing = viewId === undefined ? undefined : latestViews.get(`${id}\0${viewId}`)
      if (baseRevision !== undefined) {
        if (existing === undefined) return `Unknown view_id "${viewId}" for base_revision ${baseRevision}.`
        if (baseRevision !== existing.revision) return `View "${viewId}" is at revision ${existing.revision}, not ${baseRevision}.`
      }
      const resolved = resolveViewInput(args.title, args.view, baseRevision !== undefined ? existing : undefined)
      if (resolved.error !== undefined) return resolved.error
      const checked = resolved.shown
      const title = checked.title
      const view = checked.view
      if (owner !== undefined && args.report_issue !== undefined) return 'Issue reports only work in your own chat.'
      if (!checked.interactive && args.await_reply === true) return 'This view has nothing to submit; call show_view with await_reply: false.'
      if (checked.interactive && args.await_reply === false) return 'This view has controls to submit, so it waits for the user\'s answer; call show_view without await_reply: false.'
      const issueDraft = args.report_issue === undefined ? undefined : rt.claimIssueDraft?.(id, args.report_issue, checked)
      if (args.report_issue !== undefined && issueDraft === undefined) return 'This draft changed or expired. Call prepare_ds_bot_issue again and use its exact arguments.'
      const revision = viewId === undefined ? undefined : (existing?.revision ?? 0) + 1
      if (viewId !== undefined) {
        rememberViewSnapshot(id, viewId, {
          id: viewId,
          title,
          view,
          interactive: checked.interactive,
          revision,
          ...(resolved.source !== undefined ? { source: resolved.source } : {}),
        })
      }
      let recordedPatch = false
      if (baseRevision !== undefined && exec.callId) {
        if (state.resolvedViews === undefined) state.resolvedViews = {}
        const nextBucket = { ...rt.own(state.resolvedViews, id), [exec.callId]: { title, view, interactive: checked.interactive } }
        const keys = Object.keys(nextBucket)
        while (keys.length > 64) delete nextBucket[keys.shift()]
        state.resolvedViews[id] = nextBucket
        recordedPatch = true
      }
      const revisionNote = viewId !== undefined ? ` (view_id: ${viewId}, revision: ${revision})` : ''
      const awaitReply = args.await_reply ?? checked.interactive
      if (!awaitReply) {
        if (owner !== undefined) {
          const imText = viewCardImText({ title, view }) || title
          const log = () => rt.logRoom(rt.roomOf(owner.roomId), { who: rt.botOf(owner.botId).name, botId: owner.botId, text: viewCardText({ title, view }) || title })
          if (typeof rt.withRoomImText === 'function') rt.withRoomImText(owner.roomId, owner.botId, imText, log)
          else log()
          await rt.save()
        } else if (recordedPatch) {
          await rt.save()
        }
        return `The view is on screen.${revisionNote}`
      }
      const imOrigin = rt.captureImOrigin?.(owner === undefined ? id : rt.roomOf(owner.roomId)?.sessionId ?? owner.roomId)
      const prevView = rt.own(state.views, id)
      if (prevView !== undefined && ((prevView.callSessionId ?? id) !== id || prevView.callId !== exec.callId)) {
        rt.closeCard(id, prevView, 'dismissed')
      }
      const callSeq = exec.callId ? rt.callSeq?.(id, exec.callId) : undefined
      const card = {
        id: randomUUID(),
        ...(exec.callId ? { callId: exec.callId } : {}),
        ...(typeof exec.rootCallId === 'string' && exec.rootCallId !== '' && exec.rootCallId !== exec.callId ? { rootCallId: exec.rootCallId } : {}),
        ...(typeof callSeq === 'number' && Number.isInteger(callSeq) ? { callSeq } : {}),
        title,
        view,
        ...(issueDraft === undefined ? {} : { issueDraft }),
        ...(imOrigin === undefined ? {} : { imOrigin }),
        askedAt: Date.now(),
      }
      state.views[id] = card
      if (owner !== undefined) {
        rt.logRoom(rt.roomOf(owner.roomId), { who: rt.botOf(owner.botId).name, botId: owner.botId, viewId: card.id, text: viewCardText({ title, view }) || title })
      }
      if (writableCoordDb()) {
        const work = rt.resolveWorkForSession?.(id)
        if (work !== undefined) {
          rt.coordDb.transaction(() => {
            if (prevView?.id) {
              rt.coordDb.resolveWait({
                workId: work.workId,
                kind: 'user_question',
                targetId: `view:${prevView.id}`,
                status: 'cancelled',
                resolution: { reason: 'dismissed' },
              })
            }
            rt.coordDb.addWait({
              workId: work.workId,
              kind: 'user_question',
              targetId: `view:${card.id}`,
              required: true,
              meta: { cardKind: 'view', sessionId: id, viewId: card.id, callId: exec.callId ?? null, title },
            })
          })
        }
      }
      await rt.save()
      yieldTurn(exec, 'waiting_user_view')
      return 'The view is on screen; the user\'s answer arrives as their next message.'
    },
  }))

  // --- Tool Scoping & Masking ---

  const scopeOf = id => rt.toolScopeForTurn?.(id) ?? {
    main: rt.isMain(rt.selfOf(id)),
    hasRooms: Object.keys(state.rooms ?? {}).length > 0,
    inRoom: rt.roomsOf?.(rt.selfOf(id))?.length > 0,
    isGroup: rt.groupOwners?.has(id) === true,
    isTask: rt.taskOwners?.has(id) === true,
    hasTaskRoom: rt.taskOwners?.get(id)?.roomId !== undefined,
    preserveTaskPrefix: rt.taskOwners?.get(id)?.preservePrefix === true,
    hasPacks: (rt.botOf(rt.selfOf(id))?.packs?.length ?? 0) > 0 || rt.hasLoadedPacks?.(id) === true,
  }
  // Codex caches tools/list and does not listen for the MCP list_changed notification.
  const mainGroupToolsAvailable = (id, scope) => {
    if (scope.hasRooms) return true
    const route = rt.engineOfBot?.(rt.botOf(rt.selfOf(id)))
    return (splitProfileRoute(route)?.baseRoute ?? route) === 'local-codex-cli'
  }
  const scopeKeyOf = (id) => {
    const s = scopeOf(id)
    const hideTaskTools = s.isTask && !s.preserveTaskPrefix
    const canScheduleInGroup = rt.canScheduleInGroup?.(id)
    const canScriptSchedule = rt.canScriptSchedule?.(id)
    return `${s.main ? 1 : 0}:${s.main && mainGroupToolsAvailable(id, s) ? 1 : 0}:${s.inRoom ? 1 : 0}:${(s.isGroup || s.hasTaskRoom) ? 1 : 0}:${hideTaskTools ? 1 : 0}:${hideTaskTools && s.hasTaskRoom ? 1 : 0}:${s.hasPacks ? 1 : 0}:${groupVaultShell(id) ? 1 : 0}:${canScheduleInGroup ? 1 : 0}:${canScriptSchedule ? 1 : 0}`
  }

  const groupVaultShell = id => rt.groupOwners.has(id) && rt.isLocalAgentSession?.(id) !== true
  const hiddenTeamToolsFor = (id) => {
    const hidden = new Set()
    if (!rt.isBotSession(id)) return hidden
    const s = scopeOf(id)
    hidden.add(RELAY_ONLY_TOOL)
    if (!rt.canScheduleInGroup?.(id)) hidden.add('group_schedule_create')
    if (!rt.canScriptSchedule?.(id)) hidden.add('schedule_script')
    if (!groupVaultShell(id)) hidden.add(VAULT_SHELL_TOOL)
    if (!s.main) {
      for (const name of MAIN_ONLY_TOOLS) hidden.add(name)
      if (!s.inRoom) {
        for (const name of GROUP_ONLY_TOOLS) hidden.add(name)
      }
    } else if (!mainGroupToolsAvailable(id, s)) {
      for (const name of GROUP_ONLY_TOOLS) hidden.add(name)
      hidden.add('delete_group')
    }
    if (s.isGroup || s.hasTaskRoom) {
      hidden.add('prepare_ds_bot_issue')
    }
    if (s.isTask && !s.preserveTaskPrefix) {
      for (const name of TASK_HIDDEN_TEAM_TOOLS) hidden.add(name)
      if (s.hasTaskRoom) hidden.add('delegate_work')
    }
    if (!s.hasPacks) {
      for (const name of CATALOG_PACK_TOOLS) hidden.add(name)
    }
    return hidden
  }
  const hiddenSessionTools = (id) => {
    const hidden = hiddenTeamToolsFor(id)
    if (!rt.isBotSession(id)) return hidden
    for (const name of rt.hiddenBuiltinTools(id)) hidden.add(name)
    const s = scopeOf(id)
    if (s.isTask && !s.preserveTaskPrefix) {
      for (const name of TASK_HIDDEN_GLOBAL_TOOLS) hidden.add(name)
    }
    return hidden
  }

  const scoped = new Map()
  let disposed = false
  let mutationDepth = 0
  let currentMutationSessionId
  let toolsChangedDuringMutation = false
  let pendingNotifyAll = false
  const pendingNotifySessions = new Set()
  let suppressMutationNotify = false
  let reapplyScheduled = false
  let externalToolsChanged = false
  let externalToolsEpoch = 0
  const selfToolOpFrames = []

  // Cordis FiberState.DISPOSED = 4, FiberState.UNLOADING = 5 (const enum inlined as numbers).
  const FIBER_STATE_DISPOSED = 4
  const FIBER_STATE_UNLOADING = 5
  const isFiberInactive = (fiber) => {
    let current = fiber
    for (let depth = 0; current !== undefined && current !== null && depth < 64; depth += 1) {
      if (current.uid === null || current.disposed === true
        || current.state === FIBER_STATE_DISPOSED || current.state === FIBER_STATE_UNLOADING) {
        return true
      }
      const next = current.parent?.fiber
      if (next === current) break
      current = next
    }
    return false
  }
  const isContextDisposing = () => disposed || isFiberInactive(ctx.fiber)

  // Each direct `register`/`restrict`/`dispose`/`lift` call emits at most one
  // synchronous `tools/change` event. Tracking a per-call credit distinguishes
  // our own mutation from an external listener synchronously registering a
  // global tool while `withToolMutation` is active (#3000).
  const runSelfToolOp = (fn) => {
    selfToolOpFrames.push({ credit: 1 })
    try {
      return fn()
    } finally {
      selfToolOpFrames.pop()
    }
  }
  const consumeSelfToolOpCredit = () => {
    for (let i = selfToolOpFrames.length - 1; i >= 0; i -= 1) {
      if (selfToolOpFrames[i].credit > 0) {
        selfToolOpFrames[i].credit -= 1
        return true
      }
    }
    return false
  }

  // Guard self-originated tool mutations (`register`, `restrict`, `dispose`, `lift`)
  // so synchronous `tools/change` events they emit do not fan out `reapplyToolMasks()`
  // across every scoped Bot (#3000). Notifications coalesce once per outermost batch.
  const withToolMutation = (sessionId, fn, { notify = true } = {}) => {
    const prevSessionId = currentMutationSessionId
    const prevSuppress = suppressMutationNotify
    if (mutationDepth === 0) {
      currentMutationSessionId = sessionId
      suppressMutationNotify = !notify
    } else {
      if (currentMutationSessionId !== sessionId) currentMutationSessionId = undefined
      if (!notify) suppressMutationNotify = true
    }
    mutationDepth += 1
    try {
      return fn()
    } finally {
      mutationDepth -= 1
      currentMutationSessionId = prevSessionId
      if (mutationDepth === 0) {
        const shouldNotify = toolsChangedDuringMutation && !suppressMutationNotify
        const notifyAll = pendingNotifyAll
        const sessions = shouldNotify && !notifyAll ? [...pendingNotifySessions] : []
        toolsChangedDuringMutation = false
        pendingNotifyAll = false
        pendingNotifySessions.clear()
        suppressMutationNotify = false
        if (shouldNotify && !isContextDisposing()) {
          if (notifyAll || sessions.length !== 1) rt.notifyLocalAgentToolsChanged?.()
          else rt.notifyLocalAgentToolsChanged?.(sessions[0])
        }
      } else {
        suppressMutationNotify = prevSuppress
      }
    }
  }

  const burstConnectorOff = new Map()
  const burstPluginRules = new Map()
  let knownGlobalTools

  const clearBurstRuleCaches = () => {
    burstConnectorOff.clear()
    burstPluginRules.clear()
  }

  const addIncrementalDenials = (agent, names, lifts, denied) => {
    if (names.length === 0) return
    try {
      const lift = runSelfToolOp(() => agent.ctx.tools.restrict({ deny: names }))
      if (typeof lift === 'function') lifts.push(lift)
      for (const name of names) denied.add(name)
    } catch {
      for (const name of names) {
        try {
          const lift = runSelfToolOp(() => agent.ctx.tools.restrict({ deny: [name] }))
          if (typeof lift === 'function') lifts.push(lift)
          denied.add(name)
        } catch { /* a scoped name cannot be restricted via inherited deny */ }
      }
    }
  }

  // Synchronously deny newly added global tools on each scoped Bot whose
  // connector, plugin, or task rules cover them, without walking any Bot's
  // schemas. Keeps the full reapply pass coalesced per burst while ensuring
  // turned-off connector or denied plugin tools are never visible in scoped
  // schema reads or pre-queued SystemPrompt.assemble() calls (#3000).
  const syncMaskAddedGlobalTools = () => {
    const current = toolNamesOf(ctx, undefined)
    if (current === undefined) {
      knownGlobalTools = undefined
      return
    }
    const before = knownGlobalTools
    knownGlobalTools = current
    const added = before === undefined
      ? [...current]
      : [...current].filter(name => !before.has(name))
    if (added.length === 0) return
    withToolMutation(undefined, () => {
      for (const [id, held] of scoped.entries()) {
        const agent = held.agent
        if (agent === undefined || isAgentInactive(agent) || typeof agent.ctx?.tools?.restrict !== 'function') continue
        const fresh = added.filter(name => !held.added?.has(name))
        if (fresh.length === 0) continue
        const botId = rt.selfOf(id)
        try {
          if (!burstConnectorOff.has(botId)) {
            const raw = rt.connectorOffFor?.(botId) ?? []
            burstConnectorOff.set(botId, raw.length === 0 ? raw : raw.filter(Boolean))
          }
          const prefixes = burstConnectorOff.get(botId)
          if (prefixes.length > 0 && !maskingConnectors.has(agent)) {
            const denied = (held.connectorDenied ??= new Set())
            const toDeny = fresh.filter(name => !denied.has(name) && prefixes.some(prefix => name.startsWith(prefix)))
            addIncrementalDenials(agent, toDeny, (held.connectorLifts ??= []), denied)
          }
          if (!burstPluginRules.has(botId)) {
            const rules = rt.pluginDeniedRules?.(botId)
            const rawPrefixes = rules?.prefixes ?? []
            const pluginPrefixes = rawPrefixes.length === 0 ? rawPrefixes : rawPrefixes.filter(Boolean)
            const exact = new Set(rules?.exact ?? [])
            const protectedTools = rules?.protectedTools ?? new Set()
            burstPluginRules.set(botId, { prefixes: pluginPrefixes, exact, protectedTools })
          }
          const { prefixes: pluginPrefixes, exact, protectedTools } = burstPluginRules.get(botId)
          if ((pluginPrefixes.length > 0 || exact.size > 0) && !maskingPlugins.has(agent)) {
            const denied = (held.pluginDenied ??= new Set())
            const toDeny = fresh.filter(name => !denied.has(name) && (exact.has(name)
              || (!protectedTools.has(name) && pluginPrefixes.some(prefix => name.startsWith(prefix)))))
            addIncrementalDenials(agent, toDeny, (held.pluginLifts ??= []), denied)
          }
          if (isTaskGlobalMasked(id) && !maskingTaskGlobals.has(agent)) {
            const denied = (held.taskGlobalDenied ??= new Set())
            const toDeny = fresh.filter(name => !denied.has(name) && TASK_HIDDEN_GLOBAL_TOOLS.includes(name))
            addIncrementalDenials(agent, toDeny, (held.taskGlobalLifts ??= []), denied)
          }
        } catch (error) {
          rt.warn('ds-bot: new tool mask failed: %s', error)
        }
      }
    }, { notify: false })
  }

  // Drop the scheduled flag before the pass so tools/change during it can re-arm
  // a follow-up. An external change while `reapplying` sets `reapplyQueued`
  // instead, and that pass loops until clean rather than waiting for this
  // microtask. Read/assemble entry points call this synchronously so callers
  // never observe the unmasked window between the burst and the microtask.
  const flushPendingToolMasks = () => {
    if (!reapplyScheduled) return
    reapplyScheduled = false
    if (isContextDisposing()) {
      clearBurstRuleCaches()
      externalToolsChanged = false
      return
    }
    reapplyToolMasks()
  }
  const scheduleReapplyToolMasks = () => {
    if (isContextDisposing()) return
    externalToolsChanged = true
    if (reapplyScheduled) return
    reapplyScheduled = true
    queueMicrotask(flushPendingToolMasks)
  }

  const createServedReader = (agent) => {
    let cached = false
    let value
    return {
      read: () => {
        if (!cached) {
          value = toolNamesOf(ctx, agent)
          cached = true
        }
        return value
      },
      removeDenied: (names) => {
        if (!cached || value === undefined || names === undefined) return
        for (const name of names) value.delete(name)
      },
      invalidate: () => {
        cached = false
        value = undefined
      },
    }
  }

  const isTaskGlobalMasked = (id) => {
    if (!rt.isBotSession(id)) return false
    const override = rt.toolScopeForTurn?.(id)
    if (override !== undefined) return override.isTask === true && !override.preserveTaskPrefix
    return rt.taskOwners?.has(id) === true && rt.taskOwners?.get(id)?.preservePrefix !== true
  }

  const disposeScopedTool = (held, name) => {
    const dispose = held.toolLifts?.get(name)
    held.toolLifts?.delete(name)
    if (typeof dispose === 'function') {
      const idx = held.disposers.indexOf(dispose)
      if (idx !== -1) held.disposers.splice(idx, 1)
    }
    held.added?.delete(name)
    held.unlisted?.delete(name)
    held.pluginExactChecked = undefined
    if (typeof dispose === 'function') {
      try { runSelfToolOp(() => dispose()) } catch { /* already disposed */ }
    }
  }
  const unscope = (id) => {
    const held = scoped.get(id)
    if (held === undefined) return
    scoped.delete(id)
    clearTimeout(held.retryTimer)
    withToolMutation(id, () => {
      for (const lift of held.taskGlobalLifts ?? []) { try { runSelfToolOp(() => lift()) } catch { /* already lifted */ } }
      held.taskGlobalLifts = []
      held.taskGlobalDenied = new Set()
      for (const lift of held.connectorLifts ?? []) { try { runSelfToolOp(() => lift()) } catch { /* already lifted */ } }
      held.connectorLifts = []
      held.connectorDenied = new Set()
      for (const lift of held.pluginLifts ?? []) { try { runSelfToolOp(() => lift()) } catch { /* already lifted */ } }
      held.pluginLifts = []
      held.pluginDenied = new Set()
      held.pluginExactChecked = undefined
      for (const dispose of held.disposers) {
        try { runSelfToolOp(() => dispose()) } catch (error) { rt.warn('ds-bot: a scoped tool of %s was not removed: %s', id, error) }
      }
      for (const dispose of held.nonToolDisposers ?? []) {
        try { dispose() } catch (error) { rt.warn('ds-bot: a scoped cleanup of %s failed: %s', id, error) }
      }
    })
  }
  const isAgentInactive = (agent) => agent === undefined
    || isFiberInactive(agent.ctx?.fiber)
    || (agent.session?.id !== undefined && rt.isSessionDisposing?.(agent.session.id) === true)

  // Track room orchestrator Sessions with a live turn so a part that rotates out
  // mid-turn keeps `group_relay` registered until its turn actually ends (preventing
  // `UNKNOWN_TOOL` on an already-selected `group_relay` call across a part switch).
  // Match the CURRENT room Session strictly via `rt.sessionOfRoom(room) === id` (never
  // `rt.roomOf(id) !== undefined` alone, since a room's canonical `room.id` equals its
  // first part's Session id even after the first part rotates out).
  const liveRoomPartTurns = new Set()
  const isCurrentRoomSession = (id) => {
    const room = rt.roomOf(id)
    return room !== undefined && rt.sessionOfRoom?.(room) === id && rt.deletingRooms?.has(room.id) !== true
  }
  const isActiveRotatedRoomPart = (id) => {
    const past = rt.pastOwners?.get(id)
    if (past === undefined || past.botId !== undefined || past.roomId === undefined) return false
    const room = rt.roomOf(past.roomId)
    if (room === undefined || rt.deletingRooms?.has(room.id) === true) return false
    if (liveRoomPartTurns.has(id) || rt.live?.get(id)?.turn !== undefined) return true
    return scoped.get(id)?.agent?.status === 'running'
  }
  const isRoomRelaySession = (id) => isCurrentRoomSession(id) || isActiveRotatedRoomPart(id)

  const syncScopedSession = (id) => {
    if (id === undefined) return
    const held = scoped.get(id)
    if (held?.agent !== undefined) hideBotUnusedTools(held.agent)
  }
  const syncScopedTools = () => {
    withToolMutation(undefined, () => {
      for (const id of Array.from(scoped.keys())) {
        if (!rt.isBotSession(id) && !isRoomRelaySession(id)) unscope(id)
      }
      const agents = ctx.get?.('agents')
      const seen = new Set()
      for (const agent of agents?.list?.() ?? []) {
        if (agent?.session?.id !== undefined) seen.add(agent.session.id)
        hideBotUnusedTools(agent)
      }
      for (const [id, held] of Array.from(scoped.entries())) {
        if (seen.has(id) || held.agent === undefined) continue
        if (isAgentInactive(held.agent)) {
          unscope(id)
          continue
        }
        hideBotUnusedTools(held.agent)
      }
    })
  }
  const systemPromptPinner = createSystemPromptPinner({
    getEpoch: id => rt.contextRuntime?.epochOf?.(id) ?? 0,
  })
  ctx.effect(() => () => {
    disposed = true
    reapplyScheduled = false
    externalToolsChanged = false
    systemPromptPinner.clear()
    withToolMutation(undefined, () => {
      for (const id of Array.from(scoped.keys())) unscope(id)
    }, { notify: false })
  }, 'ds-bot: scoped team tools')

  const retryBotTools = (agent, held) => {
    if (held.retryTimer !== undefined || (held.retries ?? 0) >= 5) return
    held.retryTimer = setTimeout(() => {
      held.retryTimer = undefined
      held.retries = (held.retries ?? 0) + 1
      if (scoped.get(agent.session?.id) !== held) return
      shareBotTools(agent)
    }, 1000)
    held.retryTimer.unref?.()
  }

  const registerless = new WeakSet()
  const shareBotTools = (agent) => {
    if (isAgentInactive(agent)) return
    const id = agent.session?.id
    withToolMutation(id, () => {
      const owns = rt.isBotSession(id)
      const relayOnly = !owns && isRoomRelaySession(id)
      const wanted = owns || relayOnly
      let held = scoped.get(id)
      const self = owns ? rt.botOf(rt.selfOf(id)) : undefined
      const localBot = rt.isLocalAgentRef?.(self?.model ?? self?.appliedModel) === true
      if (held !== undefined && (!wanted || held.agent !== agent || held.relay !== relayOnly || (held.tools === true && held.local !== localBot))) {
        unscope(id)
        held = undefined
      }
      if (!wanted) return
      if (held === undefined) {
        held = { agent, relay: relayOnly, tools: false, hiddenChecked: false, hiddenDenied: new Set(), hiddenPending: new Set(), disposers: [], unlisted: new Set() }
        scoped.set(id, held)
        agent.ctx?.effect?.(() => () => { if (scoped.get(id) === held) unscope(id) })
      }
      const botId = owns ? rt.selfOf(id) : undefined
      const scopedDenied = botId ? (rt.pluginDeniedRules?.(botId)?.scopedDenied ?? new Set()) : new Set()
      const connectorOffPrefixes = botId ? (rt.connectorOffFor?.(botId) ?? []) : []
      const connectorDenied = name => connectorOffPrefixes.some(prefix => prefix && name.startsWith(prefix))
      const hiddenScoped = relayOnly ? null : hiddenTeamToolsFor(id)
      const scopeKey = relayOnly ? 'relay' : scopeKeyOf(id)
      if (held?.tools === true) {
        if (!relayOnly && held.scopeKey !== scopeKey) {
          held.scopeKey = scopeKey
          for (const name of held.added ?? []) {
            if (hiddenScoped.has(name)) disposeScopedTool(held, name)
          }
        }
        for (const def of [...rt.teamTools, ...(localBot ? (rt.localAgentTools ?? []) : [])]) {
          if (relayOnly && def.name !== 'group_relay') continue
          if (!relayOnly && hiddenScoped.has(def.name)) continue
          const deniedByPlugin = !relayOnly && scopedDenied.has(def.name)
          const deniedByConnector = !relayOnly && connectorDenied(def.name)
          if (deniedByPlugin) (held.pluginHiddenScoped ??= new Set()).add(def.name)
          if (deniedByConnector) (held.connectorHiddenScoped ??= new Set()).add(def.name)
          if (deniedByPlugin || deniedByConnector) continue
          if (held.added?.has(def.name) === true) continue
          try {
            const dispose = runSelfToolOp(() => agent.ctx.tools.register(def))
            if (typeof dispose === 'function') {
              ;(held.toolLifts ??= new Map()).set(def.name, dispose)
              held.disposers.push(dispose)
            }
            ;(held.added ??= new Set()).add(def.name)
            held.foreign?.delete(def.name)
            held.unlisted.add(def.name)
          } catch (error) {
            if (/already registered/i.test(String(error?.message ?? error))) {
              // Another scope holds the name: retrying cannot free it, so it must not keep the
              // retry timer alive. The next prompt assembly tries again once that scope lets go.
              ;(held.foreign ??= new Set()).add(def.name)
              continue
            }
            if (held.missed?.has(def.name) === true) continue
            ;(held.missed ??= new Set()).add(def.name)
            rt.warn('ds-bot: team tool %s not added to %s: %s', def.name, id, error)
          }
        }
        if ([...rt.teamTools, ...(localBot ? (rt.localAgentTools ?? []) : [])].some(def => (!relayOnly || def.name === 'group_relay') && (relayOnly || !hiddenScoped.has(def.name)) && !scopedDenied.has(def.name) && (relayOnly || !connectorDenied(def.name)) && !held.added?.has(def.name) && !held.foreign?.has(def.name))) {
          retryBotTools(agent, held)
        } else {
          clearTimeout(held.retryTimer)
          held.retryTimer = undefined
        }
        return
      }
      if (typeof agent.ctx?.tools?.register !== 'function') {
        if (!registerless.has(agent)) {
          registerless.add(agent)
          rt.warn('ds-bot: %s needs the team tools but its Agent cannot register them yet', id)
        }
        retryBotTools(agent, held)
        return
      }
      const disposers = []
      const failed = []
      const registered = []
      for (const def of [...rt.teamTools, ...(localBot ? (rt.localAgentTools ?? []) : [])]) {
        if (relayOnly && def.name !== 'group_relay') continue
        if (!relayOnly && hiddenScoped.has(def.name)) continue
        const deniedByPlugin = !relayOnly && scopedDenied.has(def.name)
        const deniedByConnector = !relayOnly && connectorDenied(def.name)
        if (deniedByPlugin) (held.pluginHiddenScoped ??= new Set()).add(def.name)
        if (deniedByConnector) (held.connectorHiddenScoped ??= new Set()).add(def.name)
        if (deniedByPlugin || deniedByConnector) continue
        try {
          const dispose = runSelfToolOp(() => agent.ctx.tools.register(def))
          if (typeof dispose === 'function') {
            disposers.push(dispose)
            held.toolLifts ??= new Map()
            held.toolLifts.set(def.name, dispose)
          }
          registered.push(def.name)
        } catch (error) {
          failed.push(`${def.name}: ${error.message ?? error}`)
        }
      }
      held.agent = agent
      held.relay = relayOnly
      held.tools = true
      held.local = localBot
      held.scopeKey = scopeKey
      held.disposers.push(...disposers)
      held.added = new Set(registered)
      scoped.set(id, held)
      for (const name of registered) held.unlisted.add(name)
      if (failed.length > 0) rt.warn('ds-bot: team tools not served to %s: %s', id, failed.join('; '))
      if (failed.length > 0) retryBotTools(agent, held)
      else {
        clearTimeout(held.retryTimer)
        held.retryTimer = undefined
      }
    })
  }

  const connectorPrefixesFor = botId => botId ? (rt.connectorOffFor?.(botId) ?? []) : []
  const matchesConnectorPrefix = (name, prefixes) =>
    typeof name === 'string' && prefixes.some(prefix => prefix && name.startsWith(prefix))
  const isConnectorDeniedTool = (botId, name) => matchesConnectorPrefix(name, connectorPrefixesFor(botId))

  // Tools joined after the first scoping (mail tools appear when the first
  // account is added) register into every held Agent and are offered once.
  const addTeamTool = (def) => {
    if (rt.teamTools.some(tool => tool.name === def.name)) return
    rt.teamTools.push(def)
    withToolMutation(undefined, () => {
      for (const [id, held] of Array.from(scoped.entries())) {
        if (held.agent === undefined) continue
        if (isAgentInactive(held.agent)) {
          unscope(id)
          continue
        }
        if (held.relay || held.tools !== true || held.added?.has(def.name) || typeof held.agent?.ctx?.tools?.register !== 'function') continue
        if (hiddenTeamToolsFor(id).has(def.name)) continue
        const botId = rt.selfOf(id)
        const deniedByPlugin = Boolean(botId && rt.pluginDeniedRules?.(botId)?.scopedDenied?.has(def.name))
        const deniedByConnector = Boolean(botId && isConnectorDeniedTool(botId, def.name))
        if (deniedByPlugin) (held.pluginHiddenScoped ??= new Set()).add(def.name)
        if (deniedByConnector) (held.connectorHiddenScoped ??= new Set()).add(def.name)
        if (deniedByPlugin || deniedByConnector) continue
        try {
          const dispose = runSelfToolOp(() => held.agent.ctx.tools.register(def))
          if (typeof dispose === 'function') {
            held.disposers.push(dispose)
            ;(held.toolLifts ??= new Map()).set(def.name, dispose)
          }
          ;(held.added ??= new Set()).add(def.name)
          held.unlisted.add(def.name)
        } catch { /* an agent that refuses it simply lacks the tool */ }
      }
    })
  }
  const removeTeamTool = (name) => {
    const at = rt.teamTools.findIndex(tool => tool.name === name)
    if (at !== -1) rt.teamTools.splice(at, 1)
    withToolMutation(undefined, () => {
      for (const [id, held] of Array.from(scoped.entries())) {
        if (held.agent !== undefined && isAgentInactive(held.agent)) {
          unscope(id)
          continue
        }
        const dispose = held.toolLifts?.get(name)
        if (typeof dispose === 'function') {
          const index = held.disposers.indexOf(dispose)
          if (index !== -1) held.disposers.splice(index, 1)
          try { runSelfToolOp(() => dispose()) } catch (error) { rt.warn('ds-bot: a scoped tool %s of %s was not removed: %s', name, id, error) }
        }
        held.toolLifts?.delete(name)
        held.added?.delete(name)
        held.unlisted.delete(name)
        held.connectorHiddenScoped?.delete(name)
        held.pluginHiddenScoped?.delete(name)
      }
    })
  }

  const didLiftDenied = (before, applied) => {
    for (const name of before) {
      if (!applied.has(name)) return true
    }
    return false
  }

  // Per-Bot connector switches (state.connectors[id].offFor): unmount matching
  // Agent-scoped team tools (e.g. `mail_*`, since DSH's `restrict()` masks
  // inherited global tools only) and deny inherited global connector tools.
  // Re-applied on tools/change with re-entrancy protection.
  const maskingConnectors = new WeakSet()
  const maskConnectorTools = (agent, held, servedReader) => {
    if (maskingConnectors.has(agent)) return false
    maskingConnectors.add(agent)
    try {
      const botId = rt.selfOf(agent.session?.id)
      const rawPrefixes = rt.connectorOffFor?.(botId) ?? []
      const prefixes = rawPrefixes.length === 0 ? rawPrefixes : rawPrefixes.filter(Boolean)

      // 1. Sync Agent-scoped team tools matching off connector prefixes (e.g. mail_*).
      if ((prefixes.length > 0 || (held.connectorHiddenScoped?.size ?? 0) > 0)
        && held.tools === true && !held.relay && typeof agent.ctx?.tools?.register === 'function') {
        const hiddenScoped = (held.connectorHiddenScoped ??= new Set())
        let hiddenTeam
        let pluginScopedDenied
        let scopedChanged = false
        for (const def of rt.teamTools) {
          const shouldHide = prefixes.some(prefix => def.name.startsWith(prefix))
          if (shouldHide) {
            hiddenScoped.add(def.name)
            if (held.toolLifts?.has(def.name) === true || held.added?.has(def.name) === true) {
              disposeScopedTool(held, def.name)
              scopedChanged = true
            }
          } else if (hiddenScoped.has(def.name)) {
            hiddenScoped.delete(def.name)
            hiddenTeam ??= hiddenTeamToolsFor(agent.session?.id)
            pluginScopedDenied ??= botId ? (rt.pluginDeniedRules?.(botId)?.scopedDenied ?? new Set()) : new Set()
            if (!hiddenTeam.has(def.name) && !pluginScopedDenied.has(def.name) && !held.added?.has(def.name)) {
              try {
                const dispose = runSelfToolOp(() => agent.ctx.tools.register(def))
                if (typeof dispose === 'function') {
                  held.disposers.push(dispose)
                  ;(held.toolLifts ??= new Map()).set(def.name, dispose)
                }
                ;(held.added ??= new Set()).add(def.name)
                held.unlisted?.add(def.name)
                scopedChanged = true
              } catch { /* ignore if unavailable */ }
            }
          }
        }
        if (scopedChanged) servedReader?.invalidate()
      }

      // 2. Mask inherited global connector tools via `agent.ctx.tools.restrict()`.
      if (typeof agent.ctx?.tools?.restrict !== 'function') return false
      // Fast path when no connector is off: lift any stale restrictions without
      // enumerating served tool names (#3000).
      if (prefixes.length === 0) {
        if ((held.connectorLifts?.length ?? 0) === 0 && (held.connectorDenied?.size ?? 0) === 0) return false
        const prevLifts = held.connectorLifts ?? []
        const hadDenied = (held.connectorDenied?.size ?? 0) > 0
        held.connectorLifts = []
        held.connectorDenied = new Set()
        for (const lift of prevLifts) { try { runSelfToolOp(() => lift()) } catch { /* already lifted */ } }
        servedReader?.invalidate()
        return prevLifts.length > 0 || hadDenied
      }
      // Prefix matching enumerates what the Agent serves; a host whose tools service
      // offers no enumeration (DSH 0.2.3 renamed schemas() to getAll(), and a PTC-rooted
      // host may refuse the read) cannot be prefix-masked, but must never crash (#2553).
      const rawServed = servedReader ? servedReader.read() : toolNamesOf(ctx, agent)
      // The enumeration omits tools our current mask already hid. Keep those names
      // while computing the next mask, or the next tools/change would lift it.
      let served = rawServed
      if (rawServed !== undefined && (held.connectorDenied?.size ?? 0) > 0) {
        served = new Set(rawServed)
        for (const name of held.connectorDenied) served.add(name)
      }
      // One restrict() per connector: one per tool would take the scope once for each.
      // A tool two prefixes match is denied once, by the first prefix that names it.
      const deny = new Set()
      const groups = []
      if (served !== undefined) {
        for (const prefix of prefixes) {
          const names = []
          for (const name of served) {
            if (!deny.has(name) && !held.added?.has(name) && name.startsWith(prefix)) names.push(name)
          }
          if (names.length === 0) continue
          groups.push(names)
          for (const name of names) deny.add(name)
        }
      } else {
        // A transient enumeration failure cannot expand a prefix, but it also must
        // not lift the connector denials already in force: their names still match
        // the off connectors, so keep them until enumeration recovers, fail closed.
        const kept = []
        for (const name of held.connectorDenied ?? []) {
          if (!held.added?.has(name) && prefixes.some(prefix => name.startsWith(prefix))) kept.push(name)
        }
        if (kept.length > 0) groups.push(kept)
        for (const name of kept) deny.add(name)
      }
      const before = held.connectorDenied ?? new Set()
      if (deny.size === before.size && [...deny].every(name => before.has(name))) return false
      // Clear state BEFORE invoking old lifts so synchronous `tools/change` cannot lose new lifts.
      const prevLifts = held.connectorLifts ?? []
      held.connectorLifts = []
      held.connectorDenied = new Set()
      for (const lift of prevLifts) { try { runSelfToolOp(() => lift()) } catch { /* already lifted */ } }
      if (deny.size === 0) {
        if (prevLifts.length > 0) servedReader?.invalidate()
        return prevLifts.length > 0 || before.size > 0
      }
      const applied = new Set()
      for (const names of groups) {
        try {
          const lift = runSelfToolOp(() => agent.ctx.tools.restrict({ deny: names }))
          if (typeof lift === 'function') held.connectorLifts.push(lift)
          for (const name of names) applied.add(name)
        } catch {
          // A name in the Agent's own scope fails the whole list (restrict() masks
          // inherited tools only), so mask the rest one at a time.
          for (const name of names) {
            try {
              const lift = runSelfToolOp(() => agent.ctx.tools.restrict({ deny: [name] }))
              if (typeof lift === 'function') held.connectorLifts.push(lift)
              applied.add(name)
            } catch { /* a scoped name cannot be restricted via inherited deny */ }
          }
        }
      }
      held.connectorDenied = applied
      if (prevLifts.length > 0) servedReader?.invalidate()
      else if (applied.size > 0) servedReader?.removeDenied(applied)
      return didLiftDenied(before, applied)
    } finally {
      maskingConnectors.delete(agent)
    }
  }
  const maskingPlugins = new WeakSet()
  const maskPluginTools = (agent, held, servedReader) => {
    if (maskingPlugins.has(agent)) return false
    maskingPlugins.add(agent)
    try {
      const botId = rt.selfOf(agent.session?.id)
      const rules = rt.pluginDeniedRules?.(botId)
      const rawPrefixes = rules?.prefixes ?? []
      const prefixes = rawPrefixes.length === 0 ? rawPrefixes : rawPrefixes.filter(Boolean)
      const exact = rules?.exact ?? []
      const scopedDenied = rules?.scopedDenied ?? new Set()
      const protectedTools = rules?.protectedTools ?? new Set()

      if ((scopedDenied.size > 0 || (held.pluginHiddenScoped?.size ?? 0) > 0)
        && held.tools === true && !held.relay && typeof agent.ctx?.tools?.register === 'function') {
        const hiddenScoped = (held.pluginHiddenScoped ??= new Set())
        let hiddenTeam
        let scopedChanged = false
        for (const def of rt.teamTools) {
          const shouldHide = scopedDenied.has(def.name)
          const hasLift = held.toolLifts?.has(def.name) === true
          if (shouldHide) {
            hiddenScoped.add(def.name)
            if (hasLift) {
              disposeScopedTool(held, def.name)
              scopedChanged = true
            }
          } else if (hiddenScoped.has(def.name)) {
            hiddenScoped.delete(def.name)
            if (isConnectorDeniedTool(botId, def.name)) {
              ;(held.connectorHiddenScoped ??= new Set()).add(def.name)
            } else {
              hiddenTeam ??= hiddenTeamToolsFor(agent.session?.id)
              if (!hiddenTeam.has(def.name) && !held.added?.has(def.name)) {
                try {
                  const dispose = runSelfToolOp(() => agent.ctx.tools.register(def))
                  if (typeof dispose === 'function') {
                    held.disposers.push(dispose)
                    ;(held.toolLifts ??= new Map()).set(def.name, dispose)
                  }
                  ;(held.added ??= new Set()).add(def.name)
                  held.unlisted?.add(def.name)
                  scopedChanged = true
                } catch { /* ignore if unavailable */ }
              }
            }
          }
        }
        if (scopedChanged) {
          held.pluginExactChecked = undefined
          servedReader?.invalidate()
        }
      }

      if (typeof agent.ctx?.tools?.restrict !== 'function') return false
      if (prefixes.length === 0 && exact.length === 0) {
        held.pluginExactChecked = undefined
        if ((held.pluginLifts?.length ?? 0) === 0 && (held.pluginDenied?.size ?? 0) === 0) return false
        const prevLifts = held.pluginLifts ?? []
        const hadDenied = (held.pluginDenied?.size ?? 0) > 0
        held.pluginLifts = []
        held.pluginDenied = new Set()
        for (const lift of prevLifts) { try { runSelfToolOp(() => lift()) } catch { /* already lifted */ } }
        servedReader?.invalidate()
        return prevLifts.length > 0 || hadDenied
      }
      const exactKey = prefixes.length === 0 ? [...exact].sort().join('\0') : undefined
      if (exactKey !== undefined
        && held.pluginExactChecked?.key === exactKey
        && held.pluginExactChecked.epoch === externalToolsEpoch) {
        return false
      }
      if (exactKey === undefined) held.pluginExactChecked = undefined
      const rawServed = servedReader ? servedReader.read() : toolNamesOf(ctx, agent)
      // Exact-name denials fail closed when the host cannot enumerate (#2553):
      // they are applied blind (a name nothing serves fails without effect),
      // and old restrictions are lifted when the rules clear, whether
      // enumeration works or not. Only prefix expansion is skipped — a prefix
      // cannot enumerate blind — and prefix masks applied earlier stay in place
      // until enumeration works again, fail closed.
      let served = rawServed
      if (rawServed !== undefined && (held.pluginDenied?.size ?? 0) > 0) {
        served = new Set(rawServed)
        for (const name of held.pluginDenied) served.add(name)
      }
      const deny = new Set()
      for (const name of exact) {
        if ((served === undefined || served.has(name)) && !held.added?.has(name)) deny.add(name)
      }
      if (served !== undefined) {
        for (const prefix of prefixes) {
          for (const name of served) {
            if (deny.has(name) || protectedTools.has(name) || held.added?.has(name)) continue
            if (name.startsWith(prefix)) deny.add(name)
          }
        }
      } else {
        // A transient enumeration failure cannot expand a prefix, but it also
        // must not lift the prefix denials already in force: their names still
        // match the current rules, so keep them until enumeration recovers.
        for (const name of held.pluginDenied ?? []) {
          if (protectedTools.has(name) || held.added?.has(name)) continue
          if (prefixes.some(prefix => name.startsWith(prefix))) deny.add(name)
        }
      }
      const before = held.pluginDenied ?? new Set()
      if (deny.size === before.size && [...deny].every(name => before.has(name))) {
        if (exactKey !== undefined && rawServed !== undefined) {
          held.pluginExactChecked = { key: exactKey, epoch: externalToolsEpoch }
        }
        return false
      }

      const prevLifts = held.pluginLifts ?? []
      held.pluginLifts = []
      held.pluginDenied = new Set()
      for (const lift of prevLifts) { try { runSelfToolOp(() => lift()) } catch { /* already lifted */ } }

      if (deny.size === 0) {
        if (exactKey !== undefined && rawServed !== undefined) {
          held.pluginExactChecked = { key: exactKey, epoch: externalToolsEpoch }
        }
        if (prevLifts.length > 0) servedReader?.invalidate()
        return prevLifts.length > 0 || before.size > 0
      }
      const names = [...deny]
      const applied = new Set()
      try {
        const lift = runSelfToolOp(() => agent.ctx.tools.restrict({ deny: names }))
        if (typeof lift === 'function') held.pluginLifts.push(lift)
        for (const name of names) applied.add(name)
      } catch {
        for (const name of names) {
          try {
            const lift = runSelfToolOp(() => agent.ctx.tools.restrict({ deny: [name] }))
            if (typeof lift === 'function') held.pluginLifts.push(lift)
            applied.add(name)
          } catch { /* scoped tool cannot be restricted via inherited deny */ }
        }
      }
      held.pluginDenied = applied
      if (exactKey !== undefined && rawServed !== undefined) {
        held.pluginExactChecked = { key: exactKey, epoch: externalToolsEpoch }
      }
      if (prevLifts.length > 0) servedReader?.invalidate()
      else if (applied.size > 0) servedReader?.removeDenied(applied)
      return didLiftDenied(before, applied)
    } finally {
      maskingPlugins.delete(agent)
    }
  }
  const maskingTaskGlobals = new WeakSet()
  const maskTaskGlobalTools = (agent, held, servedReader) => {
    if (maskingTaskGlobals.has(agent)) return false
    if (typeof agent.ctx?.tools?.restrict !== 'function') return false
    const isTask = isTaskGlobalMasked(agent.session?.id)
    if (!isTask) {
      if ((held.taskGlobalLifts?.length ?? 0) === 0 && (held.taskGlobalDenied?.size ?? 0) === 0) return false
      maskingTaskGlobals.add(agent)
      try {
        const prevLifts = held.taskGlobalLifts ?? []
        const hadDenied = (held.taskGlobalDenied?.size ?? 0) > 0
        held.taskGlobalLifts = []
        held.taskGlobalDenied = new Set()
        for (const lift of prevLifts) { try { runSelfToolOp(() => lift()) } catch { /* already lifted */ } }
        servedReader?.invalidate()
        return prevLifts.length > 0 || hadDenied
      } finally {
        maskingTaskGlobals.delete(agent)
      }
    }
    maskingTaskGlobals.add(agent)
    try {
      const rawServed = servedReader ? servedReader.read() : toolNamesOf(ctx, agent)
      // Exact-name denials fail closed when the host cannot enumerate (#2553):
      // the known hidden names are denied blind — names the Agent never serves,
      // or its own scope registrations, fail one at a time without effect — and
      // old restrictions are lifted when the session stops being a task or the
      // rules clear, whether enumeration works or not. Prefix masks cannot
      // expand blind, but these are exact names.
      let served = rawServed
      if (rawServed !== undefined && (held.taskGlobalDenied?.size ?? 0) > 0) {
        served = new Set(rawServed)
        for (const name of held.taskGlobalDenied) served.add(name)
      }
      const deny = new Set()
      for (const name of TASK_HIDDEN_GLOBAL_TOOLS) {
        if ((served === undefined || served.has(name)) && !held.added?.has(name)) deny.add(name)
      }
      const before = held.taskGlobalDenied ?? new Set()
      if (deny.size === before.size && [...deny].every(name => before.has(name))) return false
      const prevLifts = held.taskGlobalLifts ?? []
      held.taskGlobalLifts = []
      held.taskGlobalDenied = new Set()
      for (const lift of prevLifts) { try { runSelfToolOp(() => lift()) } catch { /* already lifted */ } }
      if (deny.size === 0) {
        if (prevLifts.length > 0) servedReader?.invalidate()
        return prevLifts.length > 0 || before.size > 0
      }
      const names = [...deny]
      const applied = new Set()
      try {
        const lift = runSelfToolOp(() => agent.ctx.tools.restrict({ deny: names }))
        if (typeof lift === 'function') held.taskGlobalLifts.push(lift)
        for (const name of names) applied.add(name)
      } catch {
        for (const name of names) {
          try {
            const lift = runSelfToolOp(() => agent.ctx.tools.restrict({ deny: [name] }))
            if (typeof lift === 'function') held.taskGlobalLifts.push(lift)
            applied.add(name)
          } catch { /* scoped tool cannot be restricted via inherited deny */ }
        }
      }
      held.taskGlobalDenied = applied
      if (prevLifts.length > 0) servedReader?.invalidate()
      else if (applied.size > 0) servedReader?.removeDenied(applied)
      return didLiftDenied(before, applied)
    } finally {
      maskingTaskGlobals.delete(agent)
    }
  }
  const maskingHidden = new WeakSet()
  const maskHiddenTools = (agent, held, served, servedReader) => {
    if (maskingHidden.has(agent)) return
    if (typeof agent?.ctx?.tools?.restrict !== 'function') return
    const denied = (held.hiddenDenied ??= new Set())
    const pending = (held.hiddenPending ??= new Set())
    const initial = held.hiddenChecked !== true
    if (!initial && pending.size === 0) return
    // Track actually-applied restrictions per tool name and retry only failed
    // targets instead of a coarse boolean latch (#2553): if every restrict()
    // call throws (even when enumerable), or one group lands while another
    // fails under PTC, every unmasked target stays in `hiddenPending` for retry
    // while already-masked Agents keep the zero-schema-read fast path.
    const groups = HIDDEN_TOOL_GROUPS
      .map(group => group.filter(name => !denied.has(name) && !held.added?.has(name)
        && (initial ? (served === undefined || served.has(name)) : pending.has(name))))
      .filter(group => group.length > 0)
    held.hiddenChecked = true
    if (groups.length === 0) return
    maskingHidden.add(agent)
    try {
      const newlyDenied = []
      for (const deny of groups) {
        try {
          const lift = runSelfToolOp(() => agent.ctx.tools.restrict({ deny }))
          if (typeof lift === 'function') held.disposers.push(lift)
          for (const name of deny) {
            denied.add(name)
            pending.delete(name)
            newlyDenied.push(name)
          }
        } catch {
          for (const name of deny) {
            try {
              const lift = runSelfToolOp(() => agent.ctx.tools.restrict({ deny: [name] }))
              if (typeof lift === 'function') held.disposers.push(lift)
              denied.add(name)
              pending.delete(name)
              newlyDenied.push(name)
            } catch {
              // Keep failed names pending so later hideBotUnusedTools / reapplyToolMasks retry them.
              pending.add(name)
            }
          }
        }
      }
      if (newlyDenied.length > 0) servedReader?.removeDenied(newlyDenied)
    } finally {
      maskingHidden.delete(agent)
    }
  }

  const applyAgentMasks = (agent, held, { isolateErrors = false } = {}) => {
    const servedReader = createServedReader(agent)
    const run = (label, fn) => {
      if (!isolateErrors) return fn() === true
      try {
        return fn() === true
      } catch (error) {
        rt.warn('ds-bot: %s failed: %s', label, error)
        return false
      }
    }
    if (rt.isBotSession(agent.session?.id) && typeof agent.ctx?.tools?.restrict === 'function'
      && (held.hiddenChecked !== true || (held.hiddenPending?.size ?? 0) > 0)) {
      run('hidden tool mask', () => {
        const served = held.hiddenChecked !== true ? servedReader.read() : undefined
        maskHiddenTools(agent, held, served, servedReader)
      })
    }
    const taskLifted = run('task tool mask', () => maskTaskGlobalTools(agent, held, servedReader))
    const connectorLifted = run('connector mask', () => maskConnectorTools(agent, held, servedReader))
    if (taskLifted || connectorLifted) held.pluginExactChecked = undefined
    const pluginLifted = run('plugin mask', () => maskPluginTools(agent, held, servedReader))
    // If a later mask lifted a restriction, an earlier mask may not have seen the
    // tool while it was hidden. Re-run earlier masks once on this same agent so
    // overlapping denials converge in O(1) without fanning out across other Bots.
    if (connectorLifted || pluginLifted) {
      run('task tool mask', () => maskTaskGlobalTools(agent, held, servedReader))
    }
    if (pluginLifted) {
      run('connector mask', () => maskConnectorTools(agent, held, servedReader))
    }
  }

  let reapplying = false
  let reapplyQueued = false
  const reapplyToolMasks = () => {
    clearBurstRuleCaches()
    reapplyScheduled = false
    if (isContextDisposing()) {
      reapplyQueued = false
      externalToolsChanged = false
      return
    }
    if (reapplying) {
      reapplyQueued = true
      return
    }
    reapplying = true
    try {
      do {
        reapplyQueued = false
        withToolMutation(undefined, () => {
          do {
            reapplyScheduled = false
            reapplyQueued = false
            if (externalToolsChanged) {
              externalToolsChanged = false
              toolsChangedDuringMutation = true
              pendingNotifyAll = true
            }
            for (const [id, held] of Array.from(scoped.entries())) {
              if (held.agent === undefined) continue
              if (isAgentInactive(held.agent)) {
                unscope(id)
                continue
              }
              if (scoped.get(id) !== held) continue
              try { rt.refreshShellShadows?.(held.agent) } catch (error) { rt.warn('ds-bot: shell shadow refresh failed: %s', error) }
              applyAgentMasks(held.agent, held, { isolateErrors: true })
            }
          } while (reapplyQueued && !isContextDisposing())
        })
      } while (reapplyQueued && !isContextDisposing())
    } finally {
      reapplying = false
    }
  }

  const shadowHiddenContexts = (agent, held) => {
    const systemPrompt = typeof agent?.ctx?.get === 'function' ? agent.ctx.get('systemPrompt') : agent?.ctx?.systemPrompt
    if (typeof systemPrompt?.context !== 'function') return
    const shadowed = (held.shadowedContexts ??= new Set())
    for (const name of HIDDEN_CONTEXTS) {
      if (shadowed.has(name)) continue
      try {
        const dispose = systemPrompt.context({
          name,
          order: 0,
          required: false,
          interpolate: false,
          text: '',
        })
        if (typeof dispose === 'function') (held.nonToolDisposers ??= []).push(dispose)
        shadowed.add(name)
      } catch (error) {
        if (/already registered/i.test(String(error?.message ?? error))) {
          shadowed.add(name)
          continue
        }
        rt.warn('ds-bot: shadowing %s for %s failed: %s', name, agent?.session?.id, error)
      }
    }
  }

  const hideBotUnusedTools = (agent) => {
    const id = agent?.session?.id
    if (isAgentInactive(agent)) {
      if (id !== undefined && scoped.get(id)?.agent === agent) unscope(id)
      return
    }
    withToolMutation(id, () => {
      try {
        rt.scopeCodeMode?.(agent)
      } catch (error) {
        rt.warn?.('ds-bot: scoping code-mode for %s failed: %s', id, error)
      }
      shareBotTools(agent)
      const shadows = rt.shadowShells?.(agent) ?? []
      if (shadows.length > 0) {
        const held = scoped.get(id) ?? { relay: false, tools: false, hiddenChecked: false, hiddenDenied: new Set(), hiddenPending: new Set(), disposers: [], unlisted: new Set() }
        held.agent = agent
        ;(held.nonToolDisposers ??= []).push(...shadows)
        scoped.set(id, held)
      }
      if (agent === undefined || !rt.isBotSession(id)) return
      const held = scoped.get(id) ?? { relay: false, tools: false, hiddenChecked: false, hiddenDenied: new Set(), hiddenPending: new Set(), disposers: [], unlisted: new Set() }
      held.agent = agent
      scoped.set(id, held)
      shadowHiddenContexts(agent, held)
      applyAgentMasks(agent, held, { isolateErrors: false })
    })
  }
  ctx.on('tools/change', () => {
    if (isContextDisposing()) return
    if (mutationDepth > 0 && consumeSelfToolOpCredit()) {
      toolsChangedDuringMutation = true
      if (currentMutationSessionId !== undefined && !pendingNotifyAll) {
        pendingNotifySessions.add(currentMutationSessionId)
      } else {
        pendingNotifyAll = true
      }
      return
    }
    // External change: self-originated register/restrict already consumed a
    // credit above. If a mask pass is in flight, mark dirty and let that pass
    // loop until clean so already-visited Bots still see the new tool. Otherwise
    // coalesce into one microtask; flushPendingToolMasks closes the window.
    externalToolsEpoch += 1
    if (reapplying) {
      externalToolsChanged = true
      reapplyQueued = true
      return
    }
    if (scoped.size > 0) syncMaskAddedGlobalTools()
    scheduleReapplyToolMasks()
  })
  ctx.tools.guard((exec) => {
    if (!rt.isBotSession(exec.agent?.id)) return undefined
    if (exec.name === BLOCKING_QUESTION_TOOL) return `Bots cannot use ${BLOCKING_QUESTION_TOOL}. Ask with ask_user in your own chat, or ask in your reply.`
    const botId = rt.selfOf(exec.agent?.id)
    if (botId && rt.isPluginToolBlockedForBot?.(botId, exec.name)) {
      return `Tool "${exec.name}" is disabled for this Bot by the current plugin configuration.`
    }
    // Defense in depth for connector switches (#2553): the mask in
    // maskConnectorTools needs tool enumeration, which a PTC-rooted or
    // mid-swap host cannot always give — this guard denies execution even when
    // the schema never left the model's list.
    if (botId && isConnectorDeniedTool(botId, exec.name)) {
      return `Tool "${exec.name}" is disabled for this Bot: its connector is switched off in DS Bot settings.`
    }
    if (rt.taskOwners?.has(exec.agent?.id)) {
      if (exec.name === 'browser_handoff') return 'Background tasks cannot hand the browser to the user. Report back to your own chat so it can ask the user to take over.'
      if (exec.name === 'plugin_manager') return 'Background tasks cannot manage plugins. Report back to your own chat so it can ask the user.'
      if (SCHEDULE_TARGET_TOOLS.includes(exec.name) || exec.name === 'group_schedule_create' || exec.name === 'schedule_script') return 'Background tasks cannot create or change schedules on a temporary task session. Report back to your own chat so it can manage schedules there.'
    }
    if (exec.name === 'schedule_edit' && exec.arguments?.action === 'update') {
      const unsupported = Object.keys(exec.arguments).filter(field => !SCHEDULE_UPDATE_FIELDS.has(field))
      if (unsupported.length > 0) return `These schedule_edit fields are not editable: ${unsupported.join(', ')}. To change frequency, send rrule with a DTSTART anchor in the intended time zone followed by an RRULE line (for example, "DTSTART;TZID=Asia/Taipei:20261118T090000\nRRULE:FREQ=HOURLY;INTERVAL=3"); this converts the task to kind rrule.`
    }
    const target = exec.arguments?.target
    if (SCHEDULE_TARGET_TOOLS.includes(exec.name) && target !== undefined && target !== 'this_session') {
      return rt.canScheduleInGroup?.(exec.agent.id) ? GROUP_SCHEDULE_TARGET_REFUSAL : SCHEDULE_TARGET_REFUSAL
    }
    return DELEGATION_TOOLS.includes(exec.name) ? DELEGATION_REFUSAL : undefined
  })
  ctx.on('agent/created', async ({ agent, signal }) => {
    try {
      flushPendingToolMasks()
      signal?.throwIfAborted?.()
      await rt.load()
      signal?.throwIfAborted?.()
      flushPendingToolMasks()
      hideBotUnusedTools(agent)
      scoped.get(agent?.session?.id)?.unlisted?.clear()
    } catch (error) {
      rt.warn('ds-bot: hiding %s on agent/created failed: %s', HIDDEN_TOOLS.join(', '), error)
    }
  })

  ctx.on('agent/pre-step', async function flushToolMasks(_payload, next) {
    flushPendingToolMasks()
    return next()
  })

  const systemPrompt = serviceOf(ctx, 'systemPrompt')
  const assemblyOverrides = new WeakMap()
  const canAssignProp = (obj, prop) => {
    let cur = obj
    while (cur !== null && cur !== undefined) {
      const desc = Object.getOwnPropertyDescriptor(cur, prop)
      if (desc !== undefined) {
        if ('get' in desc || 'set' in desc) return false
        return desc.writable === true && (cur === obj || Object.isExtensible(obj))
      }
      cur = Object.getPrototypeOf(cur)
    }
    return Object.isExtensible(obj)
  }
  const restoreAssemblyTools = (context, expected) => {
    if (context === null || typeof context !== 'object') return { toolSet: undefined, toolStep: undefined }
    const previous = assemblyOverrides.get(context)
    if (expected !== undefined && previous !== expected) {
      return { toolSet: context.toolSet, toolStep: context.toolStep }
    }
    const toolSet = previous?.set !== undefined && previous.set.filtered === context.toolSet
      ? previous.set.original
      : context.toolSet
    const toolStep = previous?.step !== undefined && previous.step.filtered === context.toolStep
      ? previous.step.original
      : context.toolStep
    if (previous !== undefined) {
      if (previous.set !== undefined && previous.set.filtered === context.toolSet) {
        if (previous.set.hadOwn) context.toolSet = toolSet
        else delete context.toolSet
      }
      if (previous.step !== undefined && previous.step.filtered === context.toolStep) {
        if (previous.step.hadOwn) context.toolStep = toolStep
        else delete context.toolStep
      }
      assemblyOverrides.delete(context)
    }
    return { toolSet, toolStep }
  }
  // DSH reads the assembly's toolSet (0.2.2) or toolStep (0.3.0) synchronously
  // right after prompt variables and before the presentation waterfall, and
  // keeps `tools` provider-owned (ignoring waterfall mutations). Each override
  // is owned by its own entry token and restored on the microtask boundary (or
  // at the start of any synchronous re-entry) so concurrent assemblies reusing
  // one `context` object never clobber a newer assembly's filter. Keep
  // registered names intact for toolOrder.
  systemPrompt?.variable?.('ds_bot_connector_scope', (context) => {
    if (context === null || typeof context !== 'object') return
    const { agent, scope } = context
    const { toolSet, toolStep } = restoreAssemblyTools(context)
    const id = scope?.session?.id ?? agent?.session?.id ?? agent?.id
    if (scope === undefined || !rt.isBotSession(id)) return
    flushPendingToolMasks()
    const prefixes = connectorPrefixesFor(rt.selfOf(id))
    const hasConnectorOff = prefixes.some(Boolean)
    let setRecord
    let stepRecord
    if (hasConnectorOff && typeof ctx.tools?.definitions === 'function' && canAssignProp(context, 'toolSet')) {
      const hadOwn = Object.hasOwn(context, 'toolSet')
      const filtered = {
        dispose() {},
        view(viewScope) {
          if (viewScope !== scope) return new Map()
          const tools = ctx.tools.definitions(scope, toolSet)
          return new Map(tools.filter(tool => !matchesConnectorPrefix(tool.name, prefixes)).map(tool => [tool.name, tool]))
        },
      }
      setRecord = { original: toolSet, filtered, hadOwn }
    }
    const hasStep = toolStep !== null && toolStep !== undefined
      && toolStep.agent === scope && Array.isArray(toolStep.declarations)
    if (hasStep || (hasConnectorOff && typeof ctx.tools?.getAll === 'function')) {
      let declarations
      if (hasStep) {
        declarations = toolStep.declarations
      } else {
        try {
          declarations = ctx.tools.getAll(scope)
        } catch {
          declarations = undefined
        }
      }
      if (Array.isArray(declarations)) {
        const hidden = new Set([...HIDDEN_TOOLS, ...hiddenSessionTools(id)])
        const dropName = name => hidden.has(name) || (hasConnectorOff && matchesConnectorPrefix(name, prefixes))
        const kept = declarations.filter(tool => !dropName(tool?.name))
        if (kept.length < declarations.length && canAssignProp(context, 'toolStep')) {
          const hadOwn = Object.hasOwn(context, 'toolStep')
          const keptByName = new Map(kept.map(tool => [tool.name, tool]))
          const filtered = {
            agent: scope,
            declarations: kept,
            declares: definition => definition !== undefined && keptByName.get(definition.name) === definition,
          }
          stepRecord = { original: toolStep, filtered, hadOwn }
        }
      }
    }
    if (setRecord !== undefined || stepRecord !== undefined) {
      const entry = { set: setRecord, step: stepRecord }
      if (setRecord !== undefined) context.toolSet = setRecord.filtered
      if (stepRecord !== undefined) context.toolStep = stepRecord.filtered
      assemblyOverrides.set(context, entry)
      queueMicrotask(() => restoreAssemblyTools(context, entry))
    }
  })

  const filterAssembled = (agent, id, assembled) => {
    if (!rt.isBotSession(id) || assembled === undefined || assembled === null) return assembled
    const hidden = new Set([...HIDDEN_TOOLS, ...hiddenSessionTools(id)])
    const localCli = rt.contextRuntime?.isLocal?.(agent?.session ?? id) === true
    const bridged = localCli ? new Set([...rt.teamTools.map(def => def.name), 'approve_agent_action']) : undefined
    const scopedTools = scoped.get(id)?.added
    const hasBridgedTool = name => bridged?.has(name) && !hidden.has(name) && scopedTools?.has(name) === true
    const dropTool = tool => hidden.has(tool?.name) || isConnectorDeniedTool(rt.selfOf(id), tool?.name)
    const dropSection = (section) => {
      const name = section?.name
      if (HIDDEN_SECTIONS.has(name)) return true
      if (typeof name === 'string' && name.startsWith('tool:')) {
        const toolName = name.slice(5)
        return hidden.has(toolName) || (bridged !== undefined && !bridged.has(toolName))
      }
      // Plugins can contribute tool instructions outside the tool: namespace.
      // Local CLIs need only DS Bot context and prose for bridged tools.
      return localCli && !LOCAL_CLI_SECTIONS.has(name) && !rt.isBridgedPluginPromptSection?.(name, hasBridgedTool)
    }
    const dropContext = context => HIDDEN_CONTEXTS.has(context?.name)
    const filterTools = Array.isArray(assembled.tools) && assembled.tools.some(dropTool)
    const filterSections = Array.isArray(assembled.sections) && assembled.sections.some(dropSection)
    const filterContexts = Array.isArray(assembled.contexts) && assembled.contexts.some(dropContext)
    if (!filterTools && !filterSections && !filterContexts) return assembled
    return {
      ...assembled,
      ...filterTools ? { tools: assembled.tools.filter(tool => !dropTool(tool)) } : {},
      ...filterSections ? { sections: assembled.sections.filter(section => !dropSection(section)) } : {},
      ...filterContexts ? { contexts: assembled.contexts.filter(context => !dropContext(context)) } : {},
    }
  }

  ctx.on('system-prompt/assemble', async function scopeTeamTools(_assembly, context, next) {
    flushPendingToolMasks()
    const agent = context?.agent
    if (agent === undefined) return next()
    const id = agent.session?.id ?? agent.id
    try {
      await rt.load()
      flushPendingToolMasks()
      hideBotUnusedTools(agent)
    } catch (error) {
      rt.warn('ds-bot: scoping the tools of %s failed: %s', id, error)
    }
    let assembled = await next()
    const held = scoped.get(id)
    if (held?.unlisted !== undefined && held.unlisted.size > 0) {
      if (!Array.isArray(assembled?.tools)) {
        held.unlisted.clear()
      } else {
        const pending = [...held.unlisted]
        held.unlisted.clear()
        const schemas = toolSchemasOf(ctx, agent)
        if (!(assembled.tools.length === 1 && assembled.tools[0].name === 'run_code') && schemas !== undefined) {
          try {
            const wanted = new Set(pending)
            const current = new Map(schemas.filter(schema => wanted.has(schema.name)).map(schema => [schema.name, schema]))
            let changed = false
            const tools = assembled.tools.map((tool) => {
              const schema = current.get(tool.name)
              if (schema === undefined) return tool
              changed = true
              return schema
            })
            const present = new Set(assembled.tools.map(tool => tool.name))
            for (const name of pending) {
              if (present.has(name) || !current.has(name)) continue
              changed = true
              tools.push(current.get(name))
            }
            if (changed) assembled = { ...assembled, tools }
          } catch (error) {
            rt.warn('ds-bot: listing the scoped tools of %s failed: %s', id, error)
          }
        }
      }
    }
    const filtered = filterAssembled(agent, id, assembled)
    if (!rt.isBotSession(id) || rt.contextRuntime?.isLocal?.(agent?.session ?? id) === true) return filtered
    return systemPromptPinner.stabilize(agent, id, filtered)
  })

  const plainSchemas = new WeakMap()
  const resolvedSchemas = new WeakMap()
  ctx.on('llm/stream', function plainConnectorSchemas(options, next) {
    flushPendingToolMasks()
    if (rt.isCacheAffinityRewritten?.(options) || !Array.isArray(options.tools)) return next()
    // A connector can be switched off after the Agent captured its tools.
    const prefixes = rt.isBotSession(options.sessionId) ? connectorPrefixesFor(rt.selfOf(options.sessionId)) : []
    const enabled = prefixes.some(Boolean) ? options.tools.filter(tool => !matchesConnectorPrefix(tool?.name, prefixes)) : options.tools
    let changed = enabled.length !== options.tools.length
    const tools = enabled.map((tool) => {
      if (tool === null || typeof tool !== 'object' || tool.parameters === null || typeof tool.parameters !== 'object') return tool
      const connector = tool.name?.startsWith('mcp__') === true
      const cache = connector ? plainSchemas : resolvedSchemas
      let entry = cache.get(tool.parameters)
      if (entry === undefined) {
        const plain = connector ? plainToolSchema(tool.parameters) : inlineToolSchemaRefs(tool.parameters)
        const same = plain === tool.parameters || (connector && JSON.stringify(plain) === JSON.stringify(tool.parameters))
        entry = { plain: same ? tool.parameters : plain, same }
        cache.set(tool.parameters, entry)
        cache.set(entry.plain, { plain: entry.plain, same: true })
      }
      if (entry.same) return tool
      changed = true
      return { ...tool, parameters: entry.plain }
    })
    return changed ? ctx.llm.stream(carryPrefixReusableCompaction(options, { ...options, tools })) : next()
  })

  let goals = null
  const attachGoals = (sub) => {
    const own = sub.goals
    goals = own
    sub.effect(() => () => { if (goals === own) goals = null }, 'ds-bot: goal service')
  }
  if (typeof ctx.inject === 'function') ctx.inject(['goals'], attachGoals)
  else if (ctx.get?.('goals') !== undefined) attachGoals({ goals: ctx.get('goals'), effect: (execute, label) => ctx.effect(execute, label) })
  const blockGoal = async (sessionId) => {
    const service = goals
    if (service === null) return
    try {
      const agent = await rt.resolveAgent(sessionId)
      const goal = service.get(agent)
      if (goal?.phase !== 'active') return
      service.block(agent, { id: goal.id, revision: goal.revision }, { code: 'not-supported', message: GOAL_REFUSAL })
    } catch (error) {
      rt.warn('ds-bot: blocking the goal in %s failed: %s', sessionId, error)
    }
  }
  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/start') {
      const id = session?.id
      if (id !== undefined) {
        const past = rt.pastOwners?.get(id)
        if (rt.roomOf(id) !== undefined || (past !== undefined && past.botId === undefined && past.roomId !== undefined)) {
          liveRoomPartTurns.add(id)
        }
      }
      return
    }
    if (event.type === 'turn/end') {
      const id = session?.id
      if (id !== undefined) {
        liveRoomPartTurns.delete(id)
        calledInPosts.delete(id)
        keptUp.delete(id)
        if (scoped.get(id)?.relay === true && !isCurrentRoomSession(id)) unscope(id)
      }
      return
    }
    if (event.type !== 'goal/change' || event.data?.goal?.phase !== 'active') return
    const id = session?.id
    if (!rt.isBotSession(id) && rt.roomOf(id) === undefined) return
    setTimeout(() => void blockGoal(id), 0)
  })
  ctx.on?.('agent/disposed', ({ agent }) => {
    const id = agent?.id ?? agent?.session?.id
    const sessionId = agent?.session?.id
    if (typeof sessionId === 'string') systemPromptPinner.forget(sessionId)
    if (typeof id === 'string' && id !== sessionId) systemPromptPinner.forget(id)
    if (id === undefined) return
    liveRoomPartTurns.delete(id)
    if (scoped.get(id)?.agent === agent) unscope(id)
    calledInPosts.delete(id)
    keptUp.delete(id)
  })
  rt.onSessionReleased?.((id) => {
    if (typeof id === 'string') systemPromptPinner.forget(id)
    liveRoomPartTurns.delete(id)
    unscope(id)
    calledInPosts.delete(id)
    keptUp.delete(id)
  })

  const SESSION_SKILL_TIMEOUT_MS = 15_000
  const sessionSkillTimeoutMs = () => {
    const configured = Number(rt.config?.sessionSkillTimeoutMs)
    return Number.isFinite(configured) && configured > 0 ? configured : SESSION_SKILL_TIMEOUT_MS
  }
  const isLocalAgentBot = candidate => rt.isLocalAgentRef?.(candidate?.model ?? candidate?.appliedModel) === true
  const formatCapabilityStatus = (status, includeError = true) => (status
    ? ` (${status.state}${includeError && status.error ? `: ${status.error}` : ''})`
    : '')
  const formatCapabilityExtra = (item, byName) => {
    if (item.kind === 'pack') {
      const members = (item.items ?? []).map((child) => {
        const entry = byName.get(child)
        return entry ? `${child} (${entry.kind})` : child
      })
      return `; includes ${members.join(', ') || 'nothing'}`
    }
    if (item.kind === 'mcp') {
      return item.transport === 'stdio'
        ? `; stdio, ${item.approved ? 'allowed' : 'needs user approval'}`
        : '; http'
    }
    return ''
  }
  const capabilityHolders = (item, bots, byName, allStatuses, self) => {
    const attached = []
    const catalog = []
    for (const candidate of bots) {
      const label = candidate.id === self ? 'you' : candidate.name
      const includeError = candidate.id === self
      const local = isLocalAgentBot(candidate)
      const alwaysNames = candidate.capabilities ?? []
      const catalogNames = candidate.packs ?? []
      if (alwaysNames.includes(item.name)) {
        const statusText = local
          ? ' (unavailable on local-agent Bots)'
          : formatCapabilityStatus(allStatuses[candidate.id]?.[item.name], includeError)
        attached.push(`${label}${statusText}`)
      } else if (item.kind !== 'pack') {
        const viaAlways = [...new Set(alwaysNames)].filter((packName) => {
          const pack = byName.get(packName)
          return pack?.kind === 'pack' && (pack.items ?? []).includes(item.name)
        })
        if (viaAlways.length > 0) {
          const viaSuffix = local
            ? `via ${viaAlways.join(', ')}; unavailable on local-agent Bots`
            : `via ${viaAlways.join(', ')}`
          attached.push(`${label} (${viaSuffix})`)
        }
      }
      if (catalogNames.includes(item.name)) {
        catalog.push(local ? `${label} (unavailable on local-agent Bots)` : label)
      } else if (item.kind !== 'pack') {
        const viaCatalog = [...new Set(catalogNames)].filter((packName) => {
          const pack = byName.get(packName)
          return pack?.kind === 'pack' && (pack.items ?? []).includes(item.name)
        })
        if (viaCatalog.length > 0) {
          const viaSuffix = local
            ? `via ${viaCatalog.join(', ')}; unavailable on local-agent Bots`
            : `via ${viaCatalog.join(', ')}`
          catalog.push(`${label} (${viaSuffix})`)
        }
      }
    }
    return { attached, catalog }
  }
  const formatHoldersSuffix = ({ attached, catalog }) => {
    const attachedPart = attached.length > 0 ? `; attached to ${attached.join(', ')}` : ''
    const catalogPart = catalog.length === 1 && catalog[0] === 'you'
      ? '; in your catalog'
      : catalog.length > 0
        ? `; in catalog: ${catalog.join(', ')}`
        : ''
    return `${attachedPart}${catalogPart}`
  }
  const safeMcpSummaryLines = (item) => {
    const redact = value => (typeof rt.redactSecrets === 'function' ? rt.redactSecrets(String(value ?? '')) : String(value ?? ''))
    if (item.transport === 'stdio') {
      return [
        `Transport: stdio (${item.approved ? 'allowed' : 'needs user approval'})`,
      ]
    }
    let endpoint = ''
    try {
      const parsed = new URL(String(item.url ?? ''))
      endpoint = (parsed.protocol === 'http:' || parsed.protocol === 'https:')
        ? redact(parsed.origin)
        : '(invalid URL)'
    } catch {
      endpoint = '(invalid URL)'
    }
    return [
      'Transport: streamable-http',
      `Endpoint: ${endpoint}`,
    ]
  }
  const targetSessionsFor = (botTarget, self) => {
    const sessions = []
    const seen = new Set()
    const add = (sessionId, label, kind) => {
      if (typeof sessionId !== 'string' || sessionId === '' || seen.has(sessionId)) return
      seen.add(sessionId)
      sessions.push({ sessionId, label, kind })
    }
    add(rt.chatOf(botTarget.id), 'chat', 'own')

    const allowedRooms = visibleRooms(self)
    const allowedRoomById = new Map(allowedRooms.map(room => [room.id, room]))

    for (const room of allowedRooms) {
      if (!room.members.includes(botTarget.id)) continue
      add(room.sessions?.[botTarget.id], `group "${room.name}"`, 'group')
    }

    for (const task of activeTasksOf(botTarget)) {
      if (typeof task.roomId === 'string' && task.roomId !== '') {
        const room = allowedRoomById.get(task.roomId)
        if (!room) continue
        add(task.sessionId, `a background task in "${room.name}"`, 'task')
      } else {
        add(task.sessionId, 'a background task', 'task')
      }
    }
    return sessions
  }
  const packStatusesFor = (sessionId) => {
    if (typeof rt.loadedPackStatusesOf === 'function') return rt.loadedPackStatusesOf(sessionId)
    const fallback = new Map()
    for (const name of rt.loadedPacksOf?.(sessionId) ?? []) {
      fallback.set(name, { state: 'ready', readyLeaves: null })
    }
    return fallback
  }
  const formatLoadedPackStatus = (status, label, includeError) => {
    if (!status) return ''
    if (status.state === 'ready') return `loaded in ${label}`
    const errSuffix = includeError && status.error ? `: ${status.error}` : ''
    if (status.state === 'partial') {
      const detail = status.blocker === 'error' ? `error${errSuffix}` : status.blocker
      return `partially loaded in ${label} (${detail})`
    }
    if (status.state === 'error') return `load failed in ${label} (error${errSuffix})`
    if (status.state === 'needs-approval') return `load blocked in ${label} (needs-approval)`
    return `loading in ${label} (connecting)`
  }
  const visibleCapabilityStatuses = (bots, self) => {
    const allowedByBot = new Map()
    for (const candidate of bots) {
      allowedByBot.set(
        candidate.id,
        new Set(targetSessionsFor(candidate, self).map(entry => entry.sessionId)),
      )
    }
    return rt.capabilityStatusesView(allowedByBot)
  }
  const hasOtherProtectedBots = (self) => {
    for (const candidate of Object.values(state.bots)) {
      if (candidate.private === true && candidate.id !== self) return true
    }
    for (const archived of state.privateArchives ?? []) {
      if (archived.id !== self) return true
    }
    return false
  }
  const isSharedUserDshSkillPath = async (filePath, self, memo) => {
    const roots = [rt.dshHome, process.env.DS_BOT_USER_DSH_HOME?.trim()].filter(Boolean)
    if (roots.length === 0) return false
    const expanded = expandHome(filePath)
    if (!isAbsolute(expanded)) return false
    const resolved = resolve(expanded)
    const realPath = await (rt.realBeyond ?? rt.real)?.(resolved).catch(() => resolved) ?? resolved
    let inUserDshSkills = false
    for (const root of roots) {
      const skillsDir = resolve(expandHome(root), 'skills')
      const realSkillsDir = await (rt.realBeyond ?? rt.real)?.(skillsDir).catch(() => skillsDir) ?? skillsDir
      if ((within(resolved, skillsDir) || within(resolved, realSkillsDir)) && within(realPath, realSkillsDir)) {
        inUserDshSkills = true
        break
      }
    }
    if (!inUserDshSkills) return false
    if (typeof rt.privateClash === 'function' && (await rt.privateClash(resolved, { except: self, memo })) !== undefined) {
      return false
    }
    return true
  }
  const isSkillPathBlocked = async (filePath, self, { base, search = false, memo } = {}) => {
    if (typeof filePath !== 'string' || filePath.trim() === '') return false
    const owner = typeof rt.privateOwnerOf === 'function'
      ? await rt.privateOwnerOf(filePath, { self, base, search, memo })
      : (typeof rt.isPrivatePathBlocked === 'function' && await rt.isPrivatePathBlocked(filePath, self, base) ? true : undefined)
    if (owner === undefined) return false
    if (!search && base === undefined && await isSharedUserDshSkillPath(filePath, self, memo)) return false
    return true
  }
  const isSessionCwdBlocked = async (cwd, self, memo) => {
    if (typeof cwd !== 'string' || cwd.trim() === '') return false
    if (await isSkillPathBlocked(cwd, self, { memo })) return true
    const expanded = resolve(expandHome(cwd))
    if (await isSkillPathBlocked(join(expanded, '.dsh', 'skills'), self, { search: true, memo })) return true
    if (await isSkillPathBlocked(join(expanded, '.agents', 'skills'), self, { search: true, memo })) return true
    return false
  }
  const isModelInvocableSkill = (item) => {
    if (item?.invocation && typeof item.invocation === 'object' && item.invocation.modelInvocable === false) {
      return false
    }
    if (item?.modelInvocable === false) return false
    return true
  }
  const raceSessionSkillQuery = (run, timeoutMs, execSignal) => {
    if (execSignal instanceof AbortSignal && execSignal.aborted) {
      const err = execSignal.reason instanceof Error
        ? execSignal.reason
        : Object.assign(new Error('Aborted'), { name: 'AbortError' })
      return Promise.reject(err)
    }
    const controller = new AbortController()
    let settled = false
    let timer
    let onExecAbort
    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      if (onExecAbort !== undefined && execSignal instanceof AbortSignal) {
        execSignal.removeEventListener('abort', onExecAbort)
        onExecAbort = undefined
      }
    }
    return new Promise((resolvePromise, rejectPromise) => {
      const finish = (fn, value) => {
        if (settled) return
        settled = true
        cleanup()
        fn(value)
      }
      timer = setTimeout(() => {
        const err = new Error(`Session skill query timed out after ${timeoutMs}ms`)
        err.name = 'TimeoutError'
        controller.abort(err)
        finish(rejectPromise, err)
      }, timeoutMs)
      timer.unref?.()
      if (execSignal instanceof AbortSignal) {
        onExecAbort = () => {
          const reason = execSignal.reason instanceof Error
            ? execSignal.reason
            : Object.assign(new Error('Aborted'), { name: 'AbortError' })
          controller.abort(reason)
          finish(rejectPromise, reason)
        }
        execSignal.addEventListener('abort', onExecAbort, { once: true })
      }
      Promise.resolve()
        .then(() => run(controller.signal))
        .then(
          value => finish(resolvePromise, value),
          error => finish(rejectPromise, error),
        )
    })
  }
  const resolveSessionSkillContext = async (sessionId, signal, { requireSession = false } = {}) => {
    const agents = serviceOf(ctx, 'agents')
    const sessionsService = serviceOf(ctx, 'sessions')
    const workingDirectory = serviceOf(ctx, 'workingDirectory')
    const sessionQuery = serviceOf(ctx, 'sessionQuery')
    const live = agents?.get?.(sessionId)
    const liveSession = live?.session ?? sessionsService?.get?.(sessionId)
    let cwd
    let agentPreset

    if (typeof sessionQuery?.observeSession === 'function') {
      let obs
      try {
        obs = await sessionQuery.observeSession(sessionId, { signal })
        if (obs?.projections !== undefined) {
          cwd = obs.projections.values?.workingDirectory
            ?? obs.header?.cwd
            ?? workingDirectory?.defaultDirectory
          agentPreset = obs.projections.values?.agentPreset ?? undefined
        } else if (requireSession && live === undefined) {
          throw new Error('skill catalog requires a projected Session observation')
        }
      } catch (error) {
        if (requireSession && live === undefined) throw error
      } finally {
        if (typeof obs?.[Symbol.dispose] === 'function') obs[Symbol.dispose]()
        else obs?.dispose?.()
      }
    }

    // Read-only invariant: a peer capability inspection must never mutate the inspected
    // Bot's Session. `workingDirectory.ensure()` appends `working-directory/change` to
    // uninitialized Sessions and can even commit a recovered directory plus an injected
    // notice when the recorded one is gone, so only the committed projection read is
    // acceptable here. When no usable directory can be read, cwdVerified stays false and
    // the direct registry path reports that session's skills as unavailable instead of
    // writing to the Session or scanning the wrong workspace.
    const wdSession = live?.session ?? liveSession
    if (wdSession !== undefined && typeof workingDirectory?.get === 'function') {
      cwd = workingDirectory.get(wdSession)
    } else if (typeof wdSession?.header?.cwd === 'string' && wdSession.header.cwd.trim() !== '') {
      cwd = wdSession.header.cwd
    } else if (cwd === undefined && wdSession !== undefined && typeof workingDirectory?.defaultDirectory === 'string') {
      cwd = workingDirectory.defaultDirectory
    }

    const trimmedCwd = typeof cwd === 'string' ? cwd.trim() : ''
    const cwdVerified = trimmedCwd !== '' && isAbsolute(expandHome(trimmedCwd))
    return { live, cwd: cwdVerified ? trimmedCwd : undefined, cwdVerified, agentPreset }
  }
  const normalizeSessionSkills = (raw) => {
    const seen = new Set()
    const skills = []
    for (const item of Array.isArray(raw) ? raw : []) {
      if (!isModelInvocableSkill(item)) continue
      const name = typeof item?.name === 'string' ? item.name.trim() : ''
      if (!name || seen.has(name)) continue
      seen.add(name)
      const description = typeof item?.description === 'string' ? item.description.replace(/\s+/g, ' ').trim() : ''
      const path = typeof item?.path === 'string' && item.path.trim() !== '' ? item.path.trim() : undefined
      const resourceDir = item?.resourceBase?.kind === 'directory' && typeof item.resourceBase.path === 'string' && item.resourceBase.path.trim() !== ''
        ? item.resourceBase.path.trim()
        : undefined
      const source = typeof item?.source === 'string' && item.source !== '' ? item.source : undefined
      skills.push({
        name,
        description,
        ...(path !== undefined ? { path } : {}),
        ...(resourceDir !== undefined ? { resourceDir } : {}),
        ...(source !== undefined ? { source } : {}),
      })
    }
    return skills
  }
  const filterVisibleSessionSkills = async (result, self, privacyMemo) => {
    if (!result || !Array.isArray(result.skills) || result.skills.length === 0) return []
    if (!hasOtherProtectedBots(self)) return result.skills
    const cwdBlocked = result.cwdBlocked || (result.cwdVerified && await isSessionCwdBlocked(result.cwd, self, privacyMemo))
    const visible = []
    for (const skill of result.skills) {
      if (typeof skill.path === 'string') {
        const expanded = expandHome(skill.path)
        if (!isAbsolute(expanded)) {
          if (!result.cwdVerified || cwdBlocked) continue
          if (await isSkillPathBlocked(skill.path, self, { base: result.cwd, memo: privacyMemo })) continue
        } else if (await isSkillPathBlocked(skill.path, self, { memo: privacyMemo })) {
          continue
        }
      }
      if (typeof skill.resourceDir === 'string') {
        const expandedDir = expandHome(skill.resourceDir)
        if (!isAbsolute(expandedDir)) {
          if (!result.cwdVerified || cwdBlocked) continue
          if (await isSkillPathBlocked(skill.resourceDir, self, { base: result.cwd, memo: privacyMemo })) continue
        } else if (await isSkillPathBlocked(skill.resourceDir, self, { memo: privacyMemo })) {
          continue
        }
      }
      if (skill.path === undefined) {
        if (result.viaRegistry) {
          if (skill.source === 'project-dsh' || skill.source === 'project-agents') {
            if (cwdBlocked || !result.cwdVerified) continue
          } else if (skill.source !== 'bundled' && skill.source !== 'runtime') {
            const hasVerifiedResourceDir = typeof skill.resourceDir === 'string' && isAbsolute(expandHome(skill.resourceDir))
            if (!hasVerifiedResourceDir && (cwdBlocked || !result.cwdVerified)) continue
          }
        } else if (cwdBlocked || !result.cwdVerified) {
          // Fallback sessionSkillCatalog entries lack a `source` discriminator; fail closed
          // when the scanned workspace cannot be verified safe for the caller.
          continue
        }
      }
      visible.push(skill)
    }
    return visible
  }
  const fetchSessionSkills = async (sessions, self, execSignal) => {
    const catalog = serviceOf(ctx, 'sessionSkillCatalog')
    const hostSkills = serviceOf(ctx, 'skills')
    const agentPresets = serviceOf(ctx, 'agentPresets')
    const sessionQuery = serviceOf(ctx, 'sessionQuery')
    const agents = serviceOf(ctx, 'agents')
    const hasCatalog = typeof catalog?.list === 'function'
    const hasRegistry = typeof hostSkills?.list === 'function' || typeof agentPresets?.serviceFor === 'function'
    if ((!hasCatalog && !hasRegistry) || sessions.length === 0) {
      return { bySession: new Map(), failures: [] }
    }
    const timeoutMs = sessionSkillTimeoutMs()
    const prePrivacyMemo = new Map()
    const bySession = new Map()
    const failures = []
    await Promise.all(sessions.map(async (entry) => {
      try {
        const result = await raceSessionSkillQuery(async (signal) => {
          const live = agents?.get?.(entry.sessionId)
          const scopedRegistry = live !== undefined ? agentPresets?.serviceFor?.(live, 'skills') : undefined
          const skillRegistry = scopedRegistry ?? hostSkills
          const useDirectRegistry = typeof skillRegistry?.list === 'function'
            && (live !== undefined || typeof sessionQuery?.observeSession === 'function' || !hasCatalog)

          if (useDirectRegistry) {
            // Direct ctx.skills matches dsh-tool-skill (model-invocable skills, including
            // userInvocable:false + modelInvocable:true) and honors AbortSignal end-to-end.
            const context = await resolveSessionSkillContext(entry.sessionId, signal, { requireSession: true })
            // Without a readable effective directory the workspace scan cannot run
            // read-only, and partial scope-only entries would misrepresent the session's
            // skills; report the session as unavailable instead.
            if (!context.cwdVerified) {
              throw Object.assign(
                new Error('session working directory unavailable'),
                { skillQueryReason: 'working directory unavailable' },
              )
            }
            const protectedActive = hasOtherProtectedBots(self)
            const cwdBlocked = protectedActive && context.cwdVerified
              ? await isSessionCwdBlocked(context.cwd, self, prePrivacyMemo)
              : false
            const queryCwd = protectedActive && (cwdBlocked || !context.cwdVerified) ? undefined : context.cwd
            let lease
            if (context.live === undefined && typeof agentPresets?.acquireScope === 'function') {
              try {
                lease = await agentPresets.acquireScope(context.agentPreset)
              } catch {
                lease = undefined
              }
            }
            const scope = context.live ?? lease?.key
            try {
              const raw = await skillRegistry.list({ cwd: queryCwd, scope, signal })
              return {
                skills: normalizeSessionSkills(raw),
                cwd: context.cwd,
                cwdVerified: context.cwdVerified,
                cwdBlocked,
                viaRegistry: true,
              }
            } finally {
              await (lease?.[Symbol.asyncDispose]?.() ?? lease?.[Symbol.dispose]?.())
            }
          }

          if (!hasCatalog) {
            return { skills: [], cwd: undefined, cwdVerified: false, cwdBlocked: false, viaRegistry: true }
          }

          // Fallback when direct ctx.skills is unavailable: sessionSkillCatalog pre-filters by
          // isUserInvocable (cannot see userInvocable:false model skills), so filter out
          // modelInvocable:false entries and verify the session cwd + skill paths before returning.
          const context = await resolveSessionSkillContext(entry.sessionId, signal, { requireSession: false })
          const value = await catalog.list({ sessionId: entry.sessionId }, signal)
          return {
            skills: normalizeSessionSkills(value?.skills),
            cwd: context.cwd,
            cwdVerified: context.cwdVerified,
            cwdBlocked: false,
            viaRegistry: false,
          }
        }, timeoutMs, execSignal)
        bySession.set(entry.sessionId, result)
      } catch (error) {
        const timedOut = error?.name === 'TimeoutError'
        const cancelled = !timedOut && (execSignal?.aborted === true || error?.name === 'AbortError')
        failures.push({
          sessionId: entry.sessionId,
          label: entry.label,
          kind: entry.kind,
          reason: timedOut ? 'timed out' : cancelled ? 'cancelled'
            : typeof error?.skillQueryReason === 'string' ? error.skillQueryReason : 'query failed',
        })
      }
    }))
    return { bySession, failures }
  }

  rt.teamTools.push(defineTool({
    name: 'list_capabilities',
    description: 'List shared MCP servers, skills, and packs, and which Bots have them attached or in their catalog. Give bot to inspect one Bot\'s capabilities and skills, or name to inspect one capability in detail.',
    parameters: {
      bot: { type: 'string', description: 'Optional exact Bot name from list_bots: inspect that Bot\'s attached and catalog capabilities (MCP servers, skills, packs) and session skills' },
      name: { type: 'string', description: 'Optional capability name to inspect in detail (including skill instructions or pack members)' },
    },
    output,
    // Read-only inspection: mid-flight attachment, membership, and privacy changes are
    // absorbed by the post-async re-checks below, so parallel execution is safe.
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      await rt.load()
      const self = rt.selfOf(exec.agent?.id)
      const bot = rt.botOf(self)
      if (!bot) return 'Only Bots on the team can use list_capabilities.'
      const botRef = typeof args?.bot === 'string' ? args.bot.trim() : ''
      const capName = typeof args?.name === 'string' ? args.name.trim() : ''
      let target
      if (botRef) {
        target = rt.findBot(botRef)
        if (!target) return `No Bot named ${botRef}. Team: ${teamNames()}`
        if (!canSeeBotDetails(target, self)) return `${target.name} is a private Bot; other Bots cannot inspect its capabilities.`
      }
      const items = rt.capabilityLibraryView()
      const byName = new Map(items.map(item => [item.name, item]))
      const visibleBots = target
        ? [target]
        : Object.values(state.bots)
          .filter(candidate => canSeeBotDetails(candidate, self))
          .sort((a, b) => Number(b.id === self) - Number(a.id === self))
      const allStatuses = visibleCapabilityStatuses(visibleBots, self)

      if (capName) {
        const item = byName.get(capName)
        if (!item) return `No capability named ${capName}.`
        const holders = capabilityHolders(item, visibleBots, byName, allStatuses, self)
        const lines = [
          `Capability: ${item.name} (${item.kind})${item.builtin ? ' [built-in, catalog only]' : ''}`,
          ...(item.description ? [`Description: ${item.description}`] : []),
        ]
        if (item.kind === 'mcp') lines.push(...safeMcpSummaryLines(item))
        if (item.kind === 'pack') {
          const members = (item.items ?? []).map((childName) => {
            const child = byName.get(childName)
            return child ? `- ${child.name} (${child.kind})${child.description ? ` — ${child.description}` : ''}` : `- ${childName}`
          })
          lines.push('Includes:', ...(members.length > 0 ? members : ['(none)']))
        }
        if (holders.attached.length > 0) lines.push(`Attached to: ${holders.attached.join(', ')}`)
        if (holders.catalog.length > 0) lines.push(`In catalog: ${holders.catalog.join(', ')}`)
        if (holders.attached.length === 0 && holders.catalog.length === 0) {
          lines.push(target ? `Not attached to ${target.id === self ? 'you' : target.name}.` : 'Not attached to any visible Bot.')
        }
        if (item.kind === 'skill') {
          lines.push('', 'Instructions:', item.content || '(empty)')
        }
        return lines.join('\n')
      }

      if (target) {
        // Local-agent CLIs do not receive DSH host/runtime session skills; skip querying sessionSkillCatalog for them.
        const skillLookup = isLocalAgentBot(target)
          ? { bySession: new Map(), failures: [] }
          : await fetchSessionSkills(targetSessionsFor(target, self), self, exec?.signal)
        // Re-check existence and privacy after the async lookup before spending
        // the per-skill filesystem privacy checks on a Bot the caller can no longer inspect.
        const midTarget = rt.botOf(target.id)
        if (!midTarget) return `${target.name} was removed while checking its capabilities.`
        if (!canSeeBotDetails(midTarget, self)) return `${midTarget.name} is a private Bot; other Bots cannot inspect its capabilities.`
        const localTarget = isLocalAgentBot(midTarget)

        // Async phase: filter every looked-up session's skills by the caller's current
        // privacy reach, keyed by sessionId. These are the LAST awaits of this tool
        // execution; everything below them runs synchronously against freshly re-read
        // state so a mid-flight removal or privacy change can never leak stale results.
        const filteredSkillsBySession = new Map()
        if (!localTarget) {
          const postPrivacyMemo = new Map()
          for (const [sessionId, rawResult] of skillLookup.bySession) {
            filteredSkillsBySession.set(sessionId, await filterVisibleSessionSkills(rawResult, self, postPrivacyMemo))
          }
        }

        // Final synchronous phase: re-check existence/privacy once more and recompute the
        // visible session set NOW — the caller may have been removed from a group chat or
        // the target may have turned private while the skill path checks above awaited.
        // Skills, failures, pack statuses, and MCP statuses are then derived only from
        // this latest set; no await may appear between here and the returned text.
        const currentTarget = rt.botOf(target.id)
        if (!currentTarget) return `${midTarget.name} was removed while checking its capabilities.`
        if (!canSeeBotDetails(currentTarget, self)) return `${currentTarget.name} is a private Bot; other Bots cannot inspect its capabilities.`
        const freshItems = rt.capabilityLibraryView()
        const freshByName = new Map(freshItems.map(item => [item.name, item]))
        const attachedItems = [...new Set(currentTarget.capabilities ?? [])].map(name => freshByName.get(name)).filter(Boolean)
        const catalogItems = [...new Set(currentTarget.packs ?? [])].map(name => freshByName.get(name)).filter(Boolean)
        const targetSessions = targetSessionsFor(currentTarget, self)
        const freshStatuses = rt.capabilityStatusesView(
          new Map([[currentTarget.id, new Set(targetSessions.map(entry => entry.sessionId))]]),
        )[currentTarget.id] ?? {}
        const sessionById = new Map(targetSessions.map(entry => [entry.sessionId, entry]))
        const packStatusesBySession = new Map(targetSessions.map(entry => [entry.sessionId, packStatusesFor(entry.sessionId)]))

        const alwaysMountedSkills = new Set()
        for (const item of attachedItems) {
          if (item.kind === 'skill') alwaysMountedSkills.add(item.name)
          else if (item.kind === 'pack') {
            for (const childName of item.items ?? []) {
              if (freshByName.get(childName)?.kind === 'skill') alwaysMountedSkills.add(childName)
            }
          }
        }
        const mountedSkillsInSession = (sessionId) => {
          const mounted = new Set(alwaysMountedSkills)
          const packStatuses = packStatusesBySession.get(sessionId)
          for (const item of catalogItems) {
            const st = packStatuses?.get(item.name)
            if (!st) continue
            if (Array.isArray(st.readyLeaves)) {
              for (const leaf of st.readyLeaves) {
                if (freshByName.get(leaf)?.kind === 'skill') mounted.add(leaf)
              }
            } else if (st.state === 'ready') {
              if (item.kind === 'skill') mounted.add(item.name)
              else if (item.kind === 'pack') {
                for (const childName of item.items ?? []) {
                  if (freshByName.get(childName)?.kind === 'skill') mounted.add(childName)
                }
              }
            }
          }
          return mounted
        }

        const extraSkills = []
        const seenExtraSkills = new Set()
        const skillFailures = []
        if (!localTarget) {
          for (const session of targetSessions) {
            const rawSkills = filteredSkillsBySession.get(session.sessionId)
            if (!rawSkills) continue
            const mountedHere = mountedSkillsInSession(session.sessionId)
            for (const skill of rawSkills) {
              if (mountedHere.has(skill.name) || seenExtraSkills.has(skill.name)) continue
              seenExtraSkills.add(skill.name)
              extraSkills.push({
                name: skill.name,
                description: skill.description,
                ...(session.kind !== 'own' ? { where: session.label } : {}),
              })
            }
          }
          for (const failure of skillLookup.failures) {
            const currentSession = sessionById.get(failure.sessionId)
            if (!currentSession) continue
            skillFailures.push({ ...failure, label: currentSession.label, kind: currentSession.kind })
          }
        }

        const header = `Capabilities for ${currentTarget.name}${currentTarget.id === self ? ' (you)' : ''}:`
        if (attachedItems.length === 0 && catalogItems.length === 0 && extraSkills.length === 0 && skillFailures.length === 0) {
          return localTarget
            ? `${header}\nNone attached or in catalog. (Shared DS Bot capabilities and host session skills are unavailable on local-agent Bots.)`
            : `${header}\nNone attached or in catalog.`
        }
        const sections = [header]
        const includeError = currentTarget.id === self
        if (attachedItems.length === 0 && catalogItems.length === 0) {
          sections.push('None attached or in catalog.')
        }
        if (attachedItems.length > 0) {
          sections.push('Attached (always on):')
          for (const item of attachedItems) {
            const extra = formatCapabilityExtra(item, freshByName)
            const builtin = item.builtin ? '; built in, catalog only' : ''
            const st = localTarget
              ? '; unavailable on local-agent Bots'
              : formatCapabilityStatus(freshStatuses[item.name], includeError)
            sections.push(`- ${item.name} (${item.kind})${item.description ? ` — ${item.description}` : ''}${extra}${builtin}${st}`)
          }
        }
        if (catalogItems.length > 0) {
          sections.push('In catalog (use_pack):')
          for (const item of catalogItems) {
            const extra = formatCapabilityExtra(item, freshByName)
            const builtin = item.builtin ? '; built in, catalog only' : ''
            let loadedSuffix = ''
            if (localTarget) {
              loadedSuffix = '; unavailable on local-agent Bots'
            } else {
              const parts = []
              for (const session of targetSessions) {
                const st = packStatusesBySession.get(session.sessionId)?.get(item.name)
                if (st) parts.push(formatLoadedPackStatus(st, session.label, includeError))
              }
              if (parts.length > 0) loadedSuffix = `; ${parts.join('; ')}`
            }
            sections.push(`- ${item.name} (${item.kind})${item.description ? ` — ${item.description}` : ''}${extra}${builtin}${loadedSuffix}`)
          }
        }
        if (extraSkills.length > 0 || skillFailures.length > 0) {
          if (extraSkills.length === 0 && skillFailures.length === 1 && skillFailures[0].kind === 'own') {
            sections.push(`Session skills (workspace / host): unavailable (${skillFailures[0].reason})`)
          } else {
            sections.push('Session skills (workspace / host):')
            for (const skill of extraSkills) {
              const where = skill.where ? ` (in ${skill.where})` : ''
              sections.push(`- ${skill.name}${skill.description ? ` — ${skill.description}` : ''}${where}`)
            }
            for (const failure of skillFailures) {
              sections.push(`- Unavailable for ${failure.label} (${failure.reason})`)
            }
          }
        }
        return sections.join('\n')
      }

      if (items.length === 0) return 'No shared capabilities are saved yet.'
      const lines = items.map((item) => {
        const extra = formatCapabilityExtra(item, byName)
        const builtin = item.builtin ? '; built in, catalog only' : ''
        const status = formatHoldersSuffix(capabilityHolders(item, visibleBots, byName, allStatuses, self))
        return `- ${item.name} (${item.kind})${item.description ? ` — ${item.description}` : ''}${extra}${builtin}${status}`
      })
      return ['Shared capabilities:', ...lines].join('\n')
    },
  }))
  rt.teamTools.push(defineTool({
    name: 'save_capability',
    description: 'Create or update a shared MCP server, skill, or pack. Changes apply from your next message.',
    parameters: {
      name: { type: 'string', required: true, description: 'Lowercase letters, digits, and single hyphens, up to 32 characters; "github" is reserved' },
      kind: { type: 'string', required: true, enum: ['mcp', 'skill', 'pack'] },
      description: { type: 'string', description: 'What this capability provides' },
      transport: { type: 'string', enum: ['stdio', 'streamable-http'], description: 'How to reach an MCP server: a local command or an HTTP URL' },
      command: { type: 'string', description: 'Program that starts a local MCP server' },
      args: { type: 'array', items: { type: 'string' }, description: 'Arguments for command; write $DSH_SECRET_<NAME> or a one-time secret-ref:<32hex> handle instead of a raw key' },
      env: { type: 'object', additionalProperties: true, description: 'Environment variables for command; write $DSH_SECRET_<NAME> or a one-time secret-ref:<32hex> handle to insert a secret instead of the value' },
      url: { type: 'string', description: 'MCP server URL; write $DSH_SECRET_<NAME> or a one-time secret-ref:<32hex> handle in the path or query to insert a secret, URL-encoded. Prefer headers for keys' },
      headers: { type: 'object', additionalProperties: true, description: 'HTTP headers; write $DSH_SECRET_<NAME> or a one-time secret-ref:<32hex> handle to insert a secret instead of the value' },
      content: { type: 'string', description: 'Skill instructions' },
      items: { type: 'array', items: { type: 'string' }, description: 'MCP server and skill names in the pack' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const self = rt.selfOf(exec.agent?.id)
      if (!rt.botOf(self)) return 'Only Bots on the team can use save_capability.'
      try {
        const item = await rt.capabilitySave(args, { botId: self })
        const approval = item.kind === 'mcp' && item.transport === 'stdio' && !item.approved
          ? ' The user must allow this MCP server in DS Bot settings before it can work.'
          : ''
        return `Saved ${item.name}. Bots with it attached use the change from their next message.${approval}`
      } catch (error) { return error.message }
    },
  }))
  rt.teamTools.push(defineTool({
    name: 'delete_capability',
    description: 'Remove a shared capability and detach it from every Bot and pack.',
    parameters: { name: { type: 'string', required: true } },
    output,
    async execute(args, exec) {
      await rt.load()
      const self = rt.selfOf(exec.agent?.id)
      if (!rt.botOf(self)) return 'Only Bots on the team can use delete_capability.'
      try {
        await rt.capabilityDelete(args.name, { botId: self })
        return `Deleted ${args.name}; it was removed from every Bot and pack. The change applies from their next message.`
      } catch (error) { return error.message }
    },
  }))
  for (const [name, endpoint, verb] of [['attach_capability', 'attach', 'Attached'], ['detach_capability', 'detach', 'Detached']]) {
    rt.teamTools.push(defineTool({
      name,
      description: `${verb} a shared capability to yourself, or to another Bot if you are a Main Bot.`,
      parameters: {
        name: { type: 'string', required: true, description: 'Capability name from list_capabilities' },
        bot: { type: 'string', description: 'Optional Bot name; only a Main Bot may change another Bot' },
        ...(endpoint === 'attach' ? { mode: { type: 'string', enum: ['always', 'catalog'], description: 'Always on (default), or available through use_pack' } } : {}),
      },
      output,
      async execute(args, exec) {
        await rt.load()
        const self = rt.selfOf(exec.agent?.id)
        if (!rt.botOf(self)) return `Only Bots on the team can use ${name}.`
        try {
          const result = await rt.changeCapabilityAttachment(endpoint, args, self)
          const library = mergeCapabilityLibrary(state.capabilities?.items)
          const attached = Object.hasOwn(library, args.name) ? library[args.name] : undefined
          const members = attached?.kind === 'pack'
            ? (attached.items ?? []).map(child => (Object.hasOwn(library, child) ? library[child] : undefined)).filter(Boolean)
            : attached ? [attached] : []
          const approvals = members
            .filter(item => item.kind === 'mcp' && item.transport === 'stdio' && item.approved !== true)
            .map(item => ` The user must allow ${item.name} in DS Bot settings before it can work.`)
            .join('')
          if (endpoint === 'detach') {
            // An honest answer (#2576): a no-op detach or a capability that stays
            // mounted through an attached pack must never read as a plain success.
            const whom = args.bot ? `from ${result.bot}` : 'from yourself'
            if (result.changed !== true && result.inheritedVia.length > 0) {
              return `Nothing detached: ${args.name} is not directly attached to ${result.bot}, but it stays mounted through ${result.inheritedVia.join(', ')}. Detach ${result.inheritedVia.length === 1 ? `${result.inheritedVia[0]} itself` : 'those packs'} to remove it.`
            }
            // Catalog-only inheritance means nothing is mounted: use_pack would
            // load it on demand, so a no-op detach must not call it mounted.
            if (result.changed !== true && (result.inheritedViaCatalog ?? []).length > 0) {
              return `${args.name} is not attached to ${result.bot}; it is available through ${result.inheritedViaCatalog.join(', ')} in the catalog when loaded with use_pack. Nothing changed.`
            }
            if (result.changed !== true) return `${args.name} was not attached to ${result.bot}; nothing changed.`
            // A pack in the catalog (attached with use_pack-on-demand mode) does
            // not mount the capability — it only keeps it available; saying
            // "still mounted" there reads as a failed detach (#2576).
            const inheritedMounted = result.inheritedVia.length > 0
              ? ` It is still mounted through ${result.inheritedVia.join(', ')}; detach ${result.inheritedVia.length === 1 ? `${result.inheritedVia[0]} itself` : 'those packs'} to remove it fully.`
              : ''
            const inheritedCatalog = (result.inheritedViaCatalog ?? []).length > 0
              ? ` It stays available through ${result.inheritedViaCatalog.join(', ')} in the catalog when loaded with use_pack.`
              : ''
            return `Detached ${args.name} ${whom}. Changes apply from ${result.bot}'s next message.${inheritedMounted}${inheritedCatalog}`
          }
          const targetBot = args.bot ? rt.findBot(args.bot) : rt.botOf(self)
          const hasSkillMember = members.some(item => item.kind === 'skill')
          const localProvider = splitRef(targetBot?.model || targetBot?.appliedModel)?.provider
          const isLocalTarget = targetBot !== undefined && (
            rt.localAgentOf?.(targetBot) !== undefined
            || (localProvider !== undefined && (rt.isLocalAgentRoute?.(localProvider) === true || isLocalAgentRoute(localProvider)))
          )
          const localSkillNote = hasSkillMember && isLocalTarget
            ? ` Note: ${result.bot} runs on a local agent CLI, which does not load DS Bot runtime skills; keep project rules in AGENTS.md or the CLI's native skills instead.`
            : ''
          return `${verb} ${args.name} ${args.bot ? `to ${result.bot}` : 'to yourself'}. Changes apply from ${result.bot}'s next message.${approvals}${localSkillNote}`
        } catch (error) { return error.message }
      },
    }))
  }

  for (const name of ['use_pack', 'drop_pack']) {
    rt.teamTools.push(defineTool({
      name,
      description: name === 'use_pack' ? 'Load a feature pack from your catalog for this session. Waits for mounting; ready tools are available at the next step.' : 'Drop a session-loaded feature pack at the end of this turn.',
      parameters: {
        name: { type: 'string', required: true },
        ...(name === 'use_pack' ? { reason: { type: 'string', description: 'Why this task needs the pack' } } : {}),
      },
      output,
      async execute(args, exec) {
        try {
          const runPackAction = name === 'use_pack' ? rt.usePack : rt.dropPack
          return await runPackAction(exec.agent?.session?.id ?? exec.agent?.id, args.name)
        } catch (error) { return error.message }
      },
    }))
  }

  const hiddenToolsFor = id => new Set([...HIDDEN_TOOLS, ...hiddenSessionTools(id)])
  const scopedToolsOf = (id) => {
    const held = scoped.get(id)
    if (held?.added === undefined || held.added.size === 0) return []
    const hidden = hiddenToolsFor(id)
    const catalog = new Map([...rt.teamTools, ...(rt.localAgentTools ?? [])].map(def => [def.name, def]))
    const projected = []
    for (const name of held.added) {
      if (hidden.has(name)) continue
      const schema = projectToolSchemaEntry(catalog.get(name))
      if (schema !== undefined) projected.push(schema)
    }
    return projected
  }
  Object.assign(rt, {
    pickRoom,
    hideBotUnusedTools,
    syncScopedTools,
    syncScopedSession,
    hiddenTeamToolsFor,
    hiddenSessionTools,
    hiddenToolsFor,
    scopedToolsOf,
    addTeamTool,
    removeTeamTool,
    reapplyToolMasks,
    flushPendingToolMasks,
    resumePausedWork,
    cancelWorkByUser,
  })
}
