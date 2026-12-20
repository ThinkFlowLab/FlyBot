// Extra folders: a Bot, or every member of a group, works in more folders than the one
// its Session was made in. DSH fences workspace-write to that one folder and names extra
// writable folders only for the whole deployment, so when a file tool asks to escalate a
// change that lands in the Session's folder or one of its extra folders, DS Bot answers
// the approval itself. The paths of a shell command cannot be read reliably, so a shell
// command still asks the user.
import { homedir } from 'node:os'
import { dirname } from 'node:path'
import { within } from './folders.js'
import { toolSchemasByName, toolSchemasOf } from './tools.js'
import { unquote } from './text.js'
import { fileTargetsOf as targetsOf, patchParserAvailable } from './native-targets.js'

export const MAX_EXTRA_DIRS = 8

// The reason dsh-sandbox gives an escalation, up to the model's justification.
export const ESCALATION = 'escalate sandbox to danger-full-access:'

export function install(rt) {
  const { ctx } = rt

  // A group with a folder of its own holds every member to the group's folders; in one
  // without, a member keeps its own extra folders and adds the group's.
  const extraDirsOf = ({ botId, roomId } = {}) => {
    const room = rt.roomOf(roomId)
    const own = room?.workDir !== undefined ? [] : rt.botOf(botId)?.extraDirs ?? []
    return [...new Set([...own, ...(room?.extraDirs ?? [])])]
  }
  // A Bot on a local agent CLI manages its own file permissions through the CLI rather
  // than DSH's sandbox escalation, so DS Bot's auto-approval and "Always allow" grants
  // apply only to model-backed Sessions, while extra folders still reach the CLI prompt,
  // Claude's `--add-dir`, and the workspace right panel.
  const onLocalAgent = bot => !['model', undefined].includes(rt.engineOfBot?.(bot))
  // A group's own Session only relays and has none.
  const extraDirsOfSession = (sessionId) => {
    const botId = sessionId === undefined ? undefined : rt.selfOf(sessionId)
    if (botId === undefined) return []
    return extraDirsOf({ botId, roomId: rt.groupOwners.get(sessionId)?.roomId ?? rt.taskOwners?.get(sessionId)?.roomId })
  }
  // The Bot and group a Session works for now. An archived segment or a part being
  // switched has no live owner: its group may no longer be in the live indexes, so its
  // folders could resolve to the Bot's own chat folders instead of the group's.
  const liveOwnerOf = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return undefined
    if (rt.pastOwners?.has(sessionId) === true) return undefined
    if (rt.state?.switching && Object.hasOwn(rt.state.switching, sessionId)) return undefined
    const group = rt.groupOwners?.get(sessionId)
    const botId = rt.chatOwners?.get(sessionId) ?? group?.botId
    if (botId === undefined) return undefined
    return { botId, roomId: group?.roomId ?? rt.taskOwners?.get(sessionId)?.roomId }
  }
  const sameOwner = (a, b) => a !== undefined && b !== undefined && a.botId === b.botId && a.roomId === b.roomId

  // Saved as real paths, in the order given, without repeats. The team workspace may be one.
  async function cleanExtraDirs(input) {
    const items = Array.isArray(input) ? input : typeof input === 'string' ? input.split(/\r?\n/) : []
    const paths = []
    for (const item of items) {
      const text = unquote(String(item ?? ''))
      if (text === '') continue
      const team = rt.teamFolder()
      const path = await rt.cleanWorkDir(text) ?? (team === undefined ? undefined : await rt.real(team))
      if (path !== undefined && !paths.includes(path)) paths.push(path)
    }
    if (paths.length > MAX_EXTRA_DIRS) throw new Error(`A Bot or a group can have at most ${MAX_EXTRA_DIRS} extra folders`)
    return paths
  }

  // A Bot that adds folders asks for each new one, as it does for a working folder.
  async function approveExtraDirs(exec, { paths, before = [], who, ...places }) {
    for (const path of paths) {
      if (!before.includes(path)) await rt.approveFolder(exec, { path, ...places, who })
    }
  }

  // The file tool calls that ask for an escalation, while they run, by Session and call.
  const escalating = new Map()
  const callKey = (sessionId, callId) => `${sessionId}\n${callId}`
  ctx.on('tools/execute', async (exec, next) => {
    const sessionId = exec.agent?.session?.id ?? exec.agent?.id
    if (exec.arguments?.sandbox_permissions === undefined || exec.callId === undefined || sessionId === undefined) return next()
    const targets = targetsOf(exec.name, exec.arguments)
    if (targets.length === 0) return next()
    const key = callKey(sessionId, exec.callId)
    escalating.set(key, { targets, session: exec.agent.session })
    try {
      return await next()
    } finally {
      escalating.delete(key)
    }
  })

  // Whether every path the call changes lies in the Session's own folder or in one of its
  // extra folders. Only a Session that may write its own folder writes the others too.
  async function covered(call, sessionId) {
    const owner = liveOwnerOf(sessionId)
    if (owner === undefined || onLocalAgent(rt.botOf(owner.botId))) return false
    const extras = extraDirsOf(owner)
    const policy = ctx.get?.('sandboxPolicy')?.resolve?.({ session: call.session })
    const base = rt.sessionFolder(call.session)
    const fs = ctx.get?.('fs')
    if (extras.length === 0 || policy?.mode !== 'workspace-write' || base === undefined) return false
    if (typeof fs?.resolve !== 'function' || typeof fs.processPath !== 'function' || typeof fs.processPathFromHostPath !== 'function') return false
    const workspaceRoot = policy.workspaceRoot ?? call.session?.header?.cwd
    const dirs = [workspaceRoot, ...extras].filter(Boolean)
    const roots = (await Promise.all(dirs.map(async dir => (await rt.isFolder(dir) ? rt.real(dir) : undefined)))).filter(Boolean)
    for (const target of call.targets) {
      // Resolve as the file tool does, including ~ and physical symlink/.. traversal.
      const path = fs.processPath(await fs.resolve(target, { cwd: base }))
      if (fs.processPathFromHostPath(path) !== path || !roots.some(root => within(path, root)) || await rt.guarded(path)) return false
    }
    // The checks above wait on the disk: the segment may have rotated, the folders or the
    // Bot's engine changed, or the Session turned read-only or moved while they ran.
    const latest = liveOwnerOf(sessionId)
    if (!sameOwner(owner, latest) || onLocalAgent(rt.botOf(latest.botId))) return false
    if (JSON.stringify(extraDirsOf(latest)) !== JSON.stringify(extras)) return false
    const latestPolicy = ctx.get?.('sandboxPolicy')?.resolve?.({ session: call.session })
    if (latestPolicy?.mode !== 'workspace-write') return false
    return (latestPolicy.workspaceRoot ?? call.session?.header?.cwd) === workspaceRoot && rt.sessionFolder(call.session) === base
  }

  // Ahead of approvals.js, which would show the user a card for it.
  ctx.on('approval/request', async (request, next) => {
    const sessionId = request.agent?.session?.id ?? request.agent?.id
    const call = request.callId === undefined ? undefined : escalating.get(callKey(sessionId, request.callId))
    if (call === undefined || !String(request.reason ?? '').startsWith(ESCALATION)) return next()
    await rt.load()
    if (liveOwnerOf(sessionId) === undefined) return next()
    return (await covered(call, sessionId)) ? 'allowed-once' : next()
  }, { prepend: true })

  const hasWorkingDirectoryTool = (agent) => {
    if (agent === undefined) return true
    const listed = toolSchemasOf(ctx, agent)
    if (listed !== undefined) return listed.some(schema => schema.name === 'working_directory')
    const probed = toolSchemasByName(ctx, agent, ['working_directory'])
    if (probed !== undefined) return probed.length > 0
    return true
  }

  const sectionFor = (sessionId, agent) => {
    const extras = extraDirsOfSession(sessionId)
    if (extras.length === 0) return ''
    const bot = sessionId === undefined ? undefined : rt.botOf(rt.selfOf(sessionId))
    if (bot !== undefined && onLocalAgent(bot)) {
      const cap = rt.localAgentCapability?.(bot)
      const note = cap?.engineKind === 'claude'
        ? 'Use full paths for files there. These folders are also passed to your CLI workspace via --add-dir.'
        : 'Use full paths for files there. Your local agent CLI applies its own file permissions when working in these folders.'
      return [
        '## Your extra folders',
        `Besides your working folder, you also work in ${extras.length === 1 ? 'this folder' : 'these folders'}:`,
        ...extras.map(dir => `- ${dir}`),
        note,
      ].join('\n')
    }
    const fileTools = patchParserAvailable ? 'write, edit or apply_patch' : 'write or edit'
    const workingDirHint = hasWorkingDirectoryTool(agent) ? ' working_directory can take this conversation into one of these folders.' : ''
    return [
      '## Your extra folders',
      `Besides your working folder, you also work in ${extras.length === 1 ? 'this folder' : 'these folders'}:`,
      ...extras.map(dir => `- ${dir}`),
      `Use full paths for files there. When the sandbox denies a ${fileTools} there, retry that exact call once with sandbox_permissions "danger-full-access" and a justification: DS Bot approves it for these folders without asking the user. A shell command that changes files there asks the user, so change those files with the file tools.${workingDirHint}`,
      ...(patchParserAvailable ? [] : ['This DSH version has no public patch parser, so apply_patch escalations still ask the user.']),
    ].join('\n')
  }

  ctx.effect(() => ctx.systemPrompt.section({
    name: 'bot-extra-folders',
    order: 10315,
    interpolate: false,
    text: context => sectionFor(context?.agent?.id, context?.agent),
  }), 'ds-bot: extra folders section')

  const normCase = path => (process.platform === 'win32' ? path.toLowerCase() : path)
  const containsPath = (inner, outer) => within(normCase(inner), normCase(outer))

  // Permanent "Always allow" grants must never target a filesystem root (e.g. /, C:\, D:\),
  // the user's home directory, or any ancestor above homedir() (e.g. /Users, /home, C:\Users),
  // even when DSH_HOME is isolated outside $HOME.
  async function isRootOrHome(realDir) {
    if (typeof realDir !== 'string' || realDir === '' || dirname(realDir) === realDir) return true
    const home = await rt.real(homedir())
    if (containsPath(home, realDir)) return true
    return false
  }

  // Resolves the minimal existing parent directories named by the request that would need to be
  // added to extraDirs so future calls of this file tool on the same target(s) proceed without
  // re-asking. Never walks upward past a non-existent directory, and rejects roots, homedir and
  // its ancestors, guarded data folders, private clashes, stale saved entries, private Bots,
  // local agents, and > MAX_EXTRA_DIRS.
  async function resolvableExtraDirs({ session, botId, roomId, name, args }) {
    const bot = rt.botOf(botId)
    if (bot === undefined || bot.private === true || onLocalAgent(bot)) return []
    const room = rt.roomOf(roomId)
    if (roomId !== undefined && room === undefined) return []
    const targets = targetsOf(name, args)
    if (targets.length === 0) return []
    const policy = ctx.get?.('sandboxPolicy')?.resolve?.({ session })
    const base = rt.sessionFolder(session)
    const fs = ctx.get?.('fs')
    if (policy?.mode !== 'workspace-write' || base === undefined) return []
    if (typeof fs?.resolve !== 'function' || typeof fs.processPath !== 'function' || typeof fs.processPathFromHostPath !== 'function') return []
    const holderIsRoom = room?.workDir !== undefined
    const clashOpts = holderIsRoom ? {} : { except: botId }
    const holder = holderIsRoom ? room : bot
    const baseList = Array.isArray(holder.extraDirs) ? holder.extraDirs : []
    for (const dir of baseList) {
      if (!(await rt.isFolder(dir))) return []
    }
    const currentExtras = extraDirsOf({ botId, roomId })
    const existingDirs = [policy.workspaceRoot ?? session?.header?.cwd, ...currentExtras].filter(Boolean)
    const roots = (await Promise.all(existingDirs.map(async dir => (await rt.isFolder(dir) ? rt.real(dir) : undefined)))).filter(Boolean)
    const needed = []
    for (const target of targets) {
      const resolved = fs.processPath(await fs.resolve(target, { cwd: base }))
      if (fs.processPathFromHostPath(resolved) !== resolved || await rt.guarded(resolved)) return []
      if (roots.some(root => within(resolved, root))) continue
      const parentDir = dirname(resolved)
      if (parentDir === resolved || !(await rt.isFolder(parentDir))) return []
      const realDir = await rt.real(parentDir)
      if (await isRootOrHome(realDir) || await rt.guarded(realDir)) return []
      if (await rt.privateClash?.(realDir, clashOpts)) return []
      if (!needed.includes(realDir)) needed.push(realDir)
    }
    if (needed.length === 0) return []
    const combined = [...new Set([...baseList, ...needed])]
    if (combined.length > MAX_EXTRA_DIRS) return []
    return needed
  }

  const refused = () => Object.assign(new Error('Always allow is not available for this request'), { code: 'bot/refused' })

  // What an "Always allow" offer was worked out against: a writable sandbox, its workspace
  // root, the Session's folder, and a model-backed engine. A grant made after any of them
  // changed would save a folder for a Session that may no longer write there.
  const grantContextOf = (session, botId) => {
    const bot = rt.botOf(botId)
    if (bot === undefined || onLocalAgent(bot)) return undefined
    const policy = ctx.get?.('sandboxPolicy')?.resolve?.({ session })
    if (policy?.mode !== 'workspace-write') return undefined
    const cwd = session?.header?.cwd
    const base = rt.sessionFolder(session)
    if (base === undefined) return undefined
    return { mode: policy.mode, workspaceRoot: policy.workspaceRoot ?? cwd, cwd, base, engine: rt.engineOfBot?.(bot) }
  }
  const sameGrantContext = (expected, session, botId) => {
    if (expected === undefined) return true
    const latest = grantContextOf(session, botId)
    return latest !== undefined && latest.mode === expected.mode && latest.workspaceRoot === expected.workspaceRoot
      && latest.cwd === expected.cwd && latest.base === expected.base && latest.engine === expected.engine
  }

  const isSessionActiveForGrant = ({ sessionId, botId, roomId, taskId }) => {
    if (sessionId === undefined) return true
    if (typeof sessionId !== 'string' || sessionId === '') return false
    if (rt.pastOwners?.has(sessionId) === true) return false
    if (rt.state?.switching && Object.hasOwn(rt.state.switching, sessionId)) return false
    if (taskId !== undefined) {
      const liveTask = rt.taskOwners?.get(sessionId)
      if (!liveTask || liveTask.taskId !== taskId || liveTask.botId !== botId) return false
      if (roomId !== undefined) {
        const task = rt.taskBySession?.(sessionId)?.task
        const liveRoomId = liveTask.roomId ?? task?.roomId
        if (liveRoomId !== roomId) return false
      }
      return true
    }
    if (roomId !== undefined) {
      const liveGroup = rt.groupOwners?.get(sessionId)
      if (!liveGroup || liveGroup.roomId !== roomId || liveGroup.botId !== botId) return false
      const room = rt.roomOf(roomId)
      if (room?.sessions !== undefined && room.sessions[botId] !== undefined && room.sessions[botId] !== sessionId) {
        return false
      }
      return true
    }
    if (rt.groupOwners?.has(sessionId) === true || rt.taskOwners?.has(sessionId) === true) return false
    if (rt.chatOwners?.get(sessionId) !== botId) return false
    const currentChat = rt.chatOf?.(botId)
    if (currentChat !== undefined && currentChat !== sessionId) return false
    return true
  }

  // Phase 1 of "Always allow": validates bot/room eligibility, active session ownership,
  // scope match (preventing TOCTOU if `room.workDir` was toggled or the segment rotated while
  // the approval was open), incoming & existing folders, MAX_EXTRA_DIRS, root/home/ancestor
  // guards, and privacy clashes without mutating `holder.extraDirs` or saving state. Call
  // `verifySync()` + `commit()` only after settling.
  async function prepareGrantExtraDirs({ botId, roomId, dirs, scope, sessionId, taskId, session, context } = {}) {
    await rt.load()
    if (!isSessionActiveForGrant({ sessionId, botId, roomId, taskId })) throw refused()
    if (!sameGrantContext(context, session, botId)) throw refused()
    const bot = rt.botOf(botId)
    if (bot === undefined || bot.private === true || onLocalAgent(bot)) throw refused()
    const room = rt.roomOf(roomId)
    if (roomId !== undefined && room === undefined) throw refused()
    const holderIsRoom = room?.workDir !== undefined
    if (scope !== undefined && holderIsRoom !== (scope === 'group')) throw refused()
    const holder = holderIsRoom ? room : bot
    const clashOpts = holderIsRoom ? {} : { except: botId }
    const incoming = Array.isArray(dirs) ? dirs : []
    if (incoming.length === 0) throw refused()
    for (const raw of incoming) {
      if (!(await rt.isFolder(raw))) throw refused()
      const realDir = await rt.real(raw)
      if (await isRootOrHome(realDir) || await rt.guarded(realDir)) throw refused()
      if (await rt.privateClash?.(realDir, clashOpts)) throw refused()
    }
    const current = Array.isArray(holder.extraDirs) ? [...holder.extraDirs] : []
    const cleaned = await cleanExtraDirs([...current, ...incoming])
    for (const dir of cleaned) {
      if (await rt.privateClash?.(dir, clashOpts)) throw refused()
    }
    const snapshot = JSON.stringify(current)
    const verifySync = () => {
      if (!isSessionActiveForGrant({ sessionId, botId, roomId, taskId })) return false
      if (!sameGrantContext(context, session, botId)) return false
      const latestBot = rt.botOf(botId)
      if (latestBot === undefined || latestBot.private === true || onLocalAgent(latestBot)) return false
      const latestRoom = rt.roomOf(roomId)
      if (roomId !== undefined && latestRoom === undefined) return false
      const latestIsRoom = latestRoom?.workDir !== undefined
      if (latestIsRoom !== holderIsRoom) return false
      const latestHolder = latestIsRoom ? latestRoom : latestBot
      if (latestHolder !== holder) return false
      const latestCurrent = Array.isArray(latestHolder.extraDirs) ? latestHolder.extraDirs : []
      return JSON.stringify(latestCurrent) === snapshot
    }
    const commit = async () => {
      const prev = holder.extraDirs
      holder.extraDirs = cleaned
      try {
        await rt.save()
      } catch (error) {
        if (holder.extraDirs === cleaned) holder.extraDirs = prev
        throw error
      }
      return cleaned
    }
    return { cleaned, verifySync, commit }
  }

  // Persists extra directories granted via "Always allow" onto the owning room (when the room
  // pins its own working folder) or Bot, enforcing the exact same root/home, folder, and privacy guards.
  async function grantExtraDirs(options) {
    const prepared = await prepareGrantExtraDirs(options)
    return prepared.commit()
  }

  Object.assign(rt, { extraDirsOf, extraDirsOfSession, cleanExtraDirs, approveExtraDirs, onLocalAgent, resolvableExtraDirs, grantContextOf, sameGrantContext, prepareGrantExtraDirs, grantExtraDirs })
}
