// Roster: creating, changing, and deleting Bots and group chats, the Main Bot role, and
// the first Main Bot of a new team.
import { foregroundAddress, isMissingSessionError, openSessions, ownChatSessions, retiredTaskSessionIds } from './threads.js'
import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { agentAvatar } from '../shared/agent-routes.js'
import { cleanAvatarImage } from './avatar.js'
import { ROOM_MAX_MEMBERS, ROOM_MODES, ROOM_NAME_MAX, ROOM_NOTICE_MAX, ROOM_TODO_MAX, ROOM_TODO_TEXT_MAX, ROLE_MAX, SECTION_COLORS, SECTION_NAME_MAX } from './constants.js'
import { currentColor, isColor, normalize, unquote } from './text.js'
import { comparePinOrder, reorderIdList } from '../shared/conversation-order.js'
import { nameProblem } from '../shared/mentions.js'

const BROWSER_GRANT_KINDS = new Set(['post', 'upload', 'download', 'delete', '*'])
export const API_ACTOR = Symbol('external API')
const API_ROOM_FIELDS = new Set(['name', 'notice', 'mode', 'members', 'add', 'remove', 'avatar'])
const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?))*$/
const TERMINAL_COORD_STATUSES = new Set(['done', 'failed', 'stopped'])

const OWN_RULES = 'Where your instructions say otherwise, follow them.'
const writeIn = language => `Write in ${language ?? 'the user\'s language if known; otherwise Chinese'}.`
// The first Main Bot's greeting when the user wrote before it had a model that works.
const AFTER_USER = 'You were just set up as the user\'s Main Bot. The user wrote to you before your model could answer; their message above has no answer yet. Answer it now, and say in one short sentence that you run their Bot team.'

function cleanRoomAvatar(input) {
  if (input === undefined || input === null) return input
  return { image: cleanAvatarImage(input.image) }
}

function cleanBrowserGrants(input) {
  if (input === null) return null
  if (!Array.isArray(input) || input.length > 50) throw new Error('Browser grants must be an array of at most 50 entries')
  const grants = []
  const seen = new Set()
  for (const entry of input) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error('Each browser grant must have a site and kinds')
    }
    const until = entry.until
    if (until !== undefined) {
      if (typeof until !== 'number' || !Number.isFinite(until)) {
        throw new Error('Browser grant until must be a future epoch-millisecond timestamp')
      }
      if (until <= Date.now()) continue
    }
    const site = typeof entry.site === 'string' ? entry.site.trim().toLowerCase() : ''
    if (site !== '*' && !HOSTNAME.test(site)) throw new Error('Browser grant site must be * or a hostname')
    if (!Array.isArray(entry.kinds) || entry.kinds.length === 0
      || entry.kinds.some(kind => typeof kind !== 'string' || !BROWSER_GRANT_KINDS.has(kind))) {
      throw new Error('Browser grant kinds must be a non-empty subset of post, upload, download, delete, *')
    }
    const kinds = [...new Set(entry.kinds)].sort()
    const key = `${site}\0${kinds.join('\0')}\0${until ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    grants.push({ site, kinds, ...(until !== undefined ? { until } : {}) })
  }
  return grants
}

export function install(rt) {
  const { ctx, defaults, state } = rt

  let bootstrapping = null

  // Atomically stops all active coordination-db works/calls/waits for a deleted Bot,
  // deleted group, or removed group member, notifies/wakes upstream callers, and aborts
  // any live DSH execution BEFORE sessions are archived.
  async function stopCoordWorks({ botId, botIds, roomId, reason, by, deletingBotId } = {}) {
    const db = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    if (!db || db.readonly || db.isClosed?.()) return { stoppedWorkIds: [], wokenWorkIds: [] }
    const targetBots = botIds !== undefined ? new Set(botIds) : (botId !== undefined ? new Set([botId]) : undefined)
    const stoppedWorkIds = new Set()
    const wokenWorkIds = new Set()
    const settledEvents = []
    try {
      db.transaction(() => {
        const candidateIds = new Set()
        if (targetBots !== undefined && roomId !== undefined) {
          for (const memberId of targetBots) {
            for (const work of db.listWorks({ botId: memberId, roomId, activeOnly: true, limit: 1000 })) {
              candidateIds.add(work.workId)
            }
          }
          for (const call of db.listCalls({ status: 'open', limit: 1000 })) {
            if (call.roomId !== roomId) continue
            if (targetBots.has(call.calleeBotId)) candidateIds.add(call.childWorkId)
            if (targetBots.has(call.callerBotId)) {
              const parent = db.getWork(call.parentWorkId)
              if (parent && parent.roomId === roomId) candidateIds.add(parent.workId)
            }
          }
        } else if (targetBots !== undefined) {
          for (const memberId of targetBots) {
            for (const work of db.listWorks({ botId: memberId, activeOnly: true, limit: 1000 })) {
              candidateIds.add(work.workId)
            }
          }
          for (const call of db.listCalls({ status: 'open', limit: 1000 })) {
            if (targetBots.has(call.calleeBotId)) candidateIds.add(call.childWorkId)
            if (targetBots.has(call.callerBotId)) {
              candidateIds.add(call.parentWorkId)
              candidateIds.add(call.childWorkId)
            }
          }
        } else if (roomId !== undefined) {
          for (const work of db.listWorks({ roomId, activeOnly: true, limit: 1000 })) {
            candidateIds.add(work.workId)
          }
          for (const call of db.listCalls({ status: 'open', limit: 1000 })) {
            if (call.roomId === roomId) candidateIds.add(call.childWorkId)
          }
        }

        for (const workId of candidateIds) {
          const current = db.getWork(workId)
          if (!current || TERMINAL_COORD_STATUSES.has(current.status)) continue
          const senderName = rt.botOf?.(current.botId)?.name ?? 'The other Bot'
          const tag = current.workRef ? ` #${current.workRef}` : ''
          const summaryText = reason || `${senderName} was stopped.`
          const { executionSnapshots, ...res } = db.stopWork(workId, {
            reason: summaryText,
            by,
            cascadeChildren: true,
            captureExecution: true,
            ...(deletingBotId !== undefined ? { deletingBotId } : {}),
            summary: summaryText,
            resultMeta: {
              role: 'reply',
              replyTo: current.workId,
              ...(current.workRef ? { workRef: current.workRef } : {}),
              senderName,
              renderedText: `[Work${tag} stopped · ${senderName}]\n${summaryText}`,
              source: {
                replyTo: current.workId,
                ...(current.workRef ? { workRef: current.workRef } : {}),
                senderName,
              },
            },
          })
          if (res.settled) {
            stoppedWorkIds.add(workId)
            settledEvents.push({ res, executionSnapshots })
            for (const childId of res.stoppedChildren ?? []) stoppedWorkIds.add(childId)
            for (const parentId of res.wokenParents ?? []) wokenWorkIds.add(parentId)
            for (const askerId of res.wokenAskers ?? []) wokenWorkIds.add(askerId)
          }
        }
      })
    } catch (error) {
      rt.warn?.('ds-bot: stopping coordination works failed: %s', error?.message ?? error)
      return { stoppedWorkIds: [], wokenWorkIds: [] }
    }

    for (const { res } of settledEvents) {
      rt.emitWorkSettled?.({ outcome: 'stopped', ...res })
    }

    if (typeof rt.abortWorkExecution === 'function') {
      await Promise.allSettled(settledEvents.map(({ executionSnapshots }) =>
        rt.abortWorkExecution({ executionSnapshots }, { reason, by })))
    }
    if (wokenWorkIds.size > 0) {
      void Promise.resolve(rt.kickScheduler?.()).catch(() => {})
    }
    return { stoppedWorkIds: [...stoppedWorkIds], wokenWorkIds: [...wokenWorkIds] }
  }

  // The team folder is DS Bot's own: deleted, it is made again before a Session needs it.
  async function keepTeamFolder() {
    const team = rt.teamFolder()
    if (team !== undefined) await mkdir(team, { recursive: true }).catch(error => rt.warn('ds-bot: team folder %s not made again: %s', team, error))
    return team
  }

  async function ensureWorkspace() {
    if (state.workspaceId && ctx.workspaceRegistry.get(state.workspaceId)) {
      await keepTeamFolder()
      return state.workspaceId
    }
    const path = rt.defaultTeamFolder()
    await mkdir(path, { recursive: true })
    const workspace = await ctx.workspaceRegistry.resolveByPath(path) ?? await ctx.workspaceRegistry.create(path, 'DS Bot')
    state.workspaceId = workspace.id
    await rt.save()
    return workspace.id
  }

  // Agent presets: the roster the running DSH serves, as the Bot settings list it. A
  // Bot's own pick is checked against it; a Bot without one keeps DS Bot's standard
  // default, and no usable standard leaves the choice to DSH.
  const cleanPreset = (value) => {
    if (value === undefined) return undefined
    if (value === null) return null
    if (typeof value !== 'string') throw new Error('An agent preset must be named by its id')
    const id = value.trim()
    return id === '' ? null : id
  }
  const standardPreset = { id: 'standard', name: 'Standard' }
  async function agentPresetRows({ fit = false } = {}) {
    const presets = ctx.get?.('agentPresets')
    if (presets === undefined) return []
    const rows = (await presets.list())
      .filter(row => typeof row?.id === 'string' && row.id !== '')
      .map(row => ({
        id: row.id,
        ...(typeof row.name === 'string' && row.name !== '' ? { name: row.name } : {}),
        ...(typeof row.description === 'string' && row.description !== '' ? { description: row.description } : {}),
        ...(row.broken === undefined ? {} : { broken: String(row.broken) }),
      }))
    return fit ? fitPresetRows(rows, presetFits) : rows
  }
  function fitPresetRows(rows, check) {
    return Promise.all(rows.map(async (row) => {
      if (row.broken !== undefined) return row
      const checked = await check(row.id)
      return checked.fits ? row : { ...row, broken: checked.reason }
    }))
  }
  // A preset DS Bot can run keeps the Bot's own prompt. A composition whose persona is
  // complete replaces every global section — the Bot's identity, its instructions and
  // the Main Bot rules included — so DS Bot does not offer it. The check goes through
  // the public registry and prompt services and reads no declaration; a DSH without
  // them cannot answer, and that baseline is left as it was.
  const BOT_IDENTITY_SECTION = 'bot-identity'
  async function presetFits(id) {
    const presets = ctx.get?.('agentPresets')
    const prompt = ctx.get?.('systemPrompt')
    if (typeof presets?.acquireScope !== 'function' || typeof prompt?.assemble !== 'function') return { fits: true, unverified: true }
    let lease
    try {
      lease = await presets.acquireScope(id)
      const assembly = await prompt.assemble({ scope: lease.key })
      return (assembly?.sections ?? []).some(section => section?.name === BOT_IDENTITY_SECTION)
        ? { fits: true }
        : { fits: false, reason: 'DS Bot needs the Bot\'s own prompt, which this preset replaces' }
    } catch (error) {
      // The probe exists but failed: the preset cannot be verified, so it is refused
      // rather than offered and possibly replacing the Bot's own prompt.
      rt.warn('ds-bot: the agent preset "%s" could not be checked for a Bot: %s', id, error?.message ?? error)
      return { fits: false, reason: 'DS Bot could not verify that it keeps the Bot\'s own prompt' }
    } finally {
      try {
        await lease?.[Symbol.asyncDispose]?.()
      } catch (error) {
        rt.warn('ds-bot: the agent preset scope of "%s" was not released: %s', id, error?.message ?? error)
      }
    }
  }
  async function presetUsability(id, rows, check = presetFits) {
    const row = rows.find(entry => entry.id === id)
    if (row === undefined) return {
      id, usable: false, missing: true,
      reason: 'it is not available in this DeepSeek Harness',
      problem: `The agent preset "${id}" is not available in this DeepSeek Harness. Pick another preset in the Bot's settings.`,
    }
    if (row.broken !== undefined) return {
      id, usable: false, broken: true,
      reason: row.broken,
      problem: `The agent preset "${id}" cannot run: ${row.broken}. Pick another preset in the Bot's settings.`,
    }
    const fit = await check(id)
    return fit.fits
      ? { id, usable: true, unverified: fit.unverified === true }
      : {
        id, usable: false,
        reason: fit.reason,
        problem: `The agent preset "${id}" cannot be used for a Bot: ${fit.reason}. Pick another preset in the Bot's settings.`,
      }
  }

  // The built-in PTC composition is the one Bot Sessions avoid when a native-tool
  // preset is available. Current registries can prove it from the public composition
  // inventory; older ones cannot, so the shipped id shape is the conservative fallback.
  async function ptcPresetIds(rows) {
    const presets = ctx.get?.('agentPresets')
    if (typeof presets?.compositionInventory === 'function') {
      try {
        const inventory = await presets.compositionInventory()
        return new Set((Array.isArray(inventory) ? inventory : [])
          .filter(entry => (entry?.rows ?? []).some(row => row?.enabled !== false
            && (row?.moduleName === '@deepseek-ai/dsh-tool-registry-ptc'
              || row?.moduleName === '@deepseek-ai/dsh-tool-executor-ptc'
              || row?.entryId === 'tool-registry-ptc'
              || row?.entryId === 'tool-executor-ptc')))
          .map(entry => entry.id))
      } catch {
        // The id-shape fallback below still keeps the deterministic order.
      }
    }
    return new Set(rows.map(row => row.id).filter(id => /(?:^|[-_])ptc(?:[-_]|$)/i.test(id)))
  }

  async function resolveDefaultPreset(rows, check) {
    const usabilityChecks = new Map()
    const checkUsable = (id) => {
      if (!usabilityChecks.has(id)) usabilityChecks.set(id, presetUsability(id, rows, check))
      return usabilityChecks.get(id)
    }

    const standard = await checkUsable(standardPreset.id)
    if (standard.usable === true) return { effective: { id: standard.id, usable: true } }
    const fallbackReason = standard.missing === true
      ? 'Standard is not available in this DeepSeek Harness'
      : standard.reason

    const defaultId = ctx.get?.('agentPresets')?.defaultId
    const registryDefault = typeof defaultId === 'string' && defaultId !== '' ? await checkUsable(defaultId) : undefined
    if (registryDefault?.usable === true && registryDefault.unverified !== true) {
      return { effective: { id: registryDefault.id, usable: true }, fallbackReason }
    }

    if (typeof defaultId !== 'string' || defaultId === '') return { fallbackReason }

    // A missing or broken default cannot be left to DSH: it would resolve the same
    // bad id again. In that failure mode a registered row is better than nothing even
    // when an old DSH cannot run the compatibility probe.
    const unverifiedCanFallback = registryDefault?.missing === true || registryDefault?.broken === true
    const usable = []
    for (const row of rows) {
      const candidate = await checkUsable(row.id)
      if (candidate.usable === true && (candidate.unverified !== true || unverifiedCanFallback)) usable.push(candidate)
    }
    if (usable.length > 0) {
      const ptc = await ptcPresetIds(rows)
      const fallback = usable.find(candidate => !ptc.has(candidate.id)) ?? usable[0]
      return { effective: { id: fallback.id, usable: true }, fallbackReason }
    }
    if (registryDefault !== undefined && registryDefault.missing !== true && registryDefault.broken !== true && registryDefault.unverified !== true) {
      return {
        effective: {
          ...registryDefault,
          problem: `The default agent preset "${registryDefault.id}" cannot be used for a Bot: ${registryDefault.reason}. Choose a preset for the Bot in its settings.`,
        },
        fallbackReason,
      }
    }
    return { fallbackReason }
  }

  async function agentPresetCatalog() {
    const rows = await agentPresetRows()
    const probes = new Map()
    const check = (id) => {
      if (!probes.has(id)) probes.set(id, presetFits(id))
      return probes.get(id)
    }
    const [presets, { effective, fallbackReason }] = await Promise.all([
      fitPresetRows(rows, check),
      resolveDefaultPreset(rows, check),
    ])
    return {
      presets,
      dsBotDefault: {
        ...standardPreset,
        effective: effective === undefined ? null : {
          ...effective,
          name: rows.find(row => row.id === effective.id)?.name ?? (effective.id === standardPreset.id ? standardPreset.name : effective.id),
        },
        ...(fallbackReason === undefined ? {} : { fallbackReason }),
      },
    }
  }

  const PRESET_FALLBACK_WARNING_LIMIT = 200
  const warnedPresetFallbacks = new Map()
  function notePresetFallback(configured, fallback) {
    if (configured === undefined) return
    const targetId = fallback ?? 'dsh-default'
    if (warnedPresetFallbacks.get(configured.id) === targetId) return
    warnedPresetFallbacks.delete(configured.id)
    warnedPresetFallbacks.set(configured.id, targetId)
    if (warnedPresetFallbacks.size > PRESET_FALLBACK_WARNING_LIMIT) {
      warnedPresetFallbacks.delete(warnedPresetFallbacks.keys().next().value)
    }
    const target = fallback === undefined ? 'leave the choice to DeepSeek Harness' : `use "${fallback}" instead`
    rt.warn('ds-bot: the configured agent preset "%s" cannot run a Bot here (%s); new Sessions %s. Pick another preset in the Bot\'s settings.', configured.id, configured.reason, target)
  }

  // What a Bot's Sessions run, resolved once for every path: its own pick when that
  // still exists and fits, the standard default when DSH serves it, the registry's own
  // default, then the first usable composition (preferring one outside PTC). A stale
  // saved pick never names a missing preset again: without any usable row the choice is
  // left to DSH instead. `usable: false` is kept for strict user picks, not for this
  // fail-safe resolution.
  async function effectivePreset(wanted) {
    const rows = await agentPresetRows()
    const probes = new Map()
    const check = (id) => {
      if (!probes.has(id)) probes.set(id, presetFits(id))
      return probes.get(id)
    }
    const configured = typeof wanted === 'string' && wanted !== '' ? await presetUsability(wanted, rows, check) : undefined
    if (configured?.usable === true) {
      warnedPresetFallbacks.delete(configured.id)
      return { id: configured.id, usable: true }
    }

    const { effective } = await resolveDefaultPreset(rows, check)
    if (effective?.usable === true) {
      notePresetFallback(configured, effective.id)
      return effective
    }
    if (effective !== undefined) return effective
    notePresetFallback(configured, undefined)
    return undefined
  }

  // A pick must be in the roster, usable, and keep the Bot's own prompt: one that is
  // gone, broken or incompatible is a visible error when the user chooses it, never a
  // silent fall back. The fail-safe fallback above is only for a pick already saved.
  async function checkedPreset(id) {
    const effective = await presetUsability(id, await agentPresetRows())
    if (!effective.usable) {
      throw new Error(effective.problem)
    }
    return effective.id
  }
  // The preset the user chose for new Bots (`prefs.defaultBotPreset`), for a create that
  // names none. It is saved, not picked now, so one that has since gone or broken is
  // skipped with a warning and the Bot starts on DS Bot's own default instead.
  async function newBotPreset(id = state.prefs?.defaultBotPreset) {
    if (typeof id !== 'string' || id === '') return undefined
    const effective = await presetUsability(id, await agentPresetRows())
    if (effective.usable) return effective.id
    rt.warn('ds-bot: the default agent preset for new Bots "%s" cannot be used (%s); the new Bot starts on DS Bot\'s default. Pick another one in DS Bot settings.', id, effective.reason)
    return undefined
  }
  // What a new Session of a Bot runs. Under the PTC preset (DSH Desktop's default) a
  // model may call only run_code, which turns down the group_relay call that a group
  // chat's Session is given; so the standard default is named explicitly when DSH
  // serves it. A Session keeps the preset it is made with.
  async function sessionPreset(wanted) {
    const effective = await effectivePreset(wanted)
    if (effective === undefined) return {}
    if (!effective.usable) throw new Error(effective.problem)
    return { agentPreset: effective.id }
  }
  // What a Bot's live parts are expected to run. An explicit pick resolves strictly
  // here, without the fail-safe fallback that creation, cold resume and fork use: a
  // saved pick that later goes missing or breaks must never be replaced for the
  // conversations already running it — only the user's own choice (a new pick, or a
  // clear that follows the same default creation does) moves a part on. `usable` is
  // false when the pick is gone, broken, or incompatible, so a part is never made on it.
  async function botPresetOf(bot) {
    if (rt.isLocalAgentRef?.(bot?.model ?? bot?.appliedModel) === true) return undefined
    const wanted = typeof bot?.agentPreset === 'string' && bot.agentPreset !== '' ? bot.agentPreset : undefined
    const resolved = wanted !== undefined
      ? await presetUsability(wanted, await agentPresetRows())
      : await effectivePreset(undefined)
    if (resolved?.usable === true && bot?.id !== undefined) clearPresetWarnings(bot.id)
    return resolved === undefined ? undefined : { id: resolved.id, usable: resolved.usable }
  }

  // The fail-safe preset a dormant team Session may resume or fork with when the
  // preset recorded in its log no longer composes. The owning Bot's current rule
  // decides the target; the room relay and ownerless earlier parts use the default
  // rule. Non-team Sessions keep DSH's strict resolution.
  async function resolveOwnedPreset(sessionId, presetId, { reason } = {}) {
    if (!rt.isTeamSession?.(sessionId)) return undefined
    const botId = rt.selfOf?.(sessionId)
    const bot = botId === undefined ? undefined : rt.botOf(botId)
    // A local agent CLI keeps the Bot's saved DSH preset for when it switches back to a
    // model, but never applies it: the Session carrying the CLI is composed with the
    // default, exactly as `createSession` passes no configured pick for one.
    const local = rt.isLocalAgentRef?.(bot?.model ?? bot?.appliedModel) === true
    const wanted = !local && bot !== undefined && typeof bot.agentPreset === 'string' && bot.agentPreset !== '' ? bot.agentPreset : undefined
    const effective = await effectivePreset(wanted)
    if (effective?.usable !== true || effective.id === presetId) return undefined
    const defaultId = ctx.get?.('agentPresets')?.defaultId
    const configuredId = typeof presetId === 'string' && presetId !== ''
      ? presetId
      : (typeof defaultId === 'string' && defaultId !== '' ? defaultId : undefined)
    if (configuredId !== undefined && configuredId !== wanted) {
      notePresetFallback({ id: configuredId, reason: reason ?? 'it is not available in this DeepSeek Harness' }, effective.id)
    }
    return effective.id
  }
  // A pick that cannot make a part is reported once, in the log and through DSH's
  // Session error channel, so the user learns why the Bot keeps its old preset.
  const warnedPresets = new Set()
  function clearPresetWarnings(botId, presetId) {
    if (presetId !== undefined) {
      warnedPresets.delete(`${botId}\0${presetId}`)
      return
    }
    const prefix = `${botId}\0`
    for (const key of warnedPresets) {
      if (key.startsWith(prefix)) warnedPresets.delete(key)
    }
  }
  function presetProblem(bot, id) {
    const key = `${bot.id}\0${id}`
    if (warnedPresets.has(key)) return
    warnedPresets.add(key)
    const why = `The agent preset "${id}" of ${bot.name} cannot run a Bot in this DeepSeek Harness, so it keeps the preset its running conversations were made with. Pick another preset in the Bot's settings.`
    rt.warn('ds-bot: %s', why)
    ctx.emit?.('api-session/error', rt.chatOf(bot.id), why)
  }

  // `dir` is a working folder outside the team workspace. Such a Session is made by cwd
  // alone, so it joins no DSH workspace and the user's own project lists stay as they are —
  // unless the folder is already registered as a workspace, which it then joins (#710).
  // `bot` is the Bot the Session speaks for; its own preset applies. A group's own relay
  // Session names no Bot and keeps the standard default.
  async function createSession(title, { dir, bot, agentPreset } = {}) {
    // A Bot's tools run here too; while another dsh holds the team, a new Session would
    // belong to no saved Bot.
    const readOnly = rt.readOnly()
    if (readOnly !== undefined) throw new Error(readOnly)
    // Checked before anything is made, so a pick that is gone or broken leaves no
    // workspace, folder, or Session behind.
    const local = rt.isLocalAgentRef?.(bot?.model ?? bot?.appliedModel) === true
    const preset = await sessionPreset(local ? undefined : agentPreset !== undefined ? agentPreset : bot?.agentPreset)
    const usable = dir !== undefined && await rt.isFolder(dir)
    if (dir !== undefined && !usable) rt.warn('ds-bot: the working folder %s is gone; %s starts in the team workspace', dir, title)
    const known = usable ? await ctx.workspaceRegistry.resolveByPath(dir) : undefined
    const place = known !== undefined ? { workspaceId: known.id } : usable ? { cwd: dir } : { workspaceId: await ensureWorkspace() }
    const { sessionId } = await (rt.createManagedSession ?? ctx.sessionController.create.bind(ctx.sessionController))({ ...place, ...preset })
    try {
      await (rt.withSessionLease ?? ((_id, fn) => fn()))(sessionId, async () => {
        const agent = await rt.resolveAgent(sessionId)
        await ctx.sessionTitle.rename(agent.session, title)
      })
    } catch (error) {
      // The Session is already on disk, but this create never returns its id, so the
      // callers' failure cleanup (buildBot/buildRoom archive when the build fails after
      // the id is known) cannot see it. Archive it here instead of leaving an orphan:
      // a session directory with nothing but a header that no Bot, room, or sidebar
      // entry ever knows about (#1095).
      await ctx.workspaceRegistry.archiveSession(sessionId, { stopActivity: true })
        .catch(archiveError => rt.warn('ds-bot: archiving the half-made Session for %s failed: %s', title, archiveError))
      throw error
    }
    return sessionId
  }

  function cleanAvatar(input, { previousImage, engine } = {}) {
    if (input === null || typeof input !== 'object') return undefined
    const avatar = {}
    if (typeof input.shape === 'string' && /^[a-z][\w-]{0,31}$/.test(input.shape)) avatar.shape = input.shape
    if (input.image != null) {
      // Existing photos may predate raster validation. Keeping the same image isn't an upload.
      const unchanged = typeof input.image === 'string' && input.image === previousImage
      // Compare with the client's fixed badge, not a caller-supplied SVG template.
      const badge = engine !== undefined && typeof input.image === 'string' && input.image.startsWith('data:image/svg+xml;base64,')
        && input.image === agentAvatar(engine)?.image
      avatar.image = unchanged || badge ? input.image : cleanAvatarImage(input.image)
    }
    return Object.keys(avatar).length > 0 ? avatar : undefined
  }

  // A new Bot or group is written only after its Session is made, several awaits after
  // its name was checked. The name is held from the check until the create ends, so a
  // create or rename that runs meanwhile cannot take it too.
  const held = { bot: new Set(), room: new Set() }
  // deleteBot waits for the Bot's memory archive and running turns before removing it
  // from state.bots; while it is on its way out, no group or Bot change treats it as
  // alive, and a second deleteBot does not start.
  const deleting = new Set()
  // Rooms on their way out of state.rooms. While a room is here, store.js's
  // restoreCurrent() must not un-archive its Sessions: deleteRoom archives them BEFORE
  // the room record leaves the state, and a concurrent save() — which re-indexes the
  // still-present room — would otherwise resurrect them mid-deletion. The post-delete
  // re-archive pass below finishes the job once restoreCurrent() can no longer fire.
  const deletingRooms = new Set()
  const botDeleteHooks = []
  const botUpdateHooks = []
  const roomDeleteHooks = []
  const notifyBotUpdate = async (bot, prev) => {
    await Promise.allSettled([...botUpdateHooks].map(entry => (
      Promise.resolve()
        .then(() => entry.hook({ bot, prev }))
        .catch(error => rt.warn('ds-bot: onBotUpdate hook failed for %s: %s', bot?.name ?? bot?.id, error?.message ?? error))
    )))
  }
  const liveBot = id => (deleting.has(id) ? undefined : rt.botOf(id))
  const isHeld = (kind, name) => held[kind].has(normalize(name))
  async function holdName(kind, name, work) {
    const key = normalize(name)
    if (key === '') return work()
    held[kind].add(key)
    try {
      return await work()
    } finally {
      held[kind].delete(key)
    }
  }
  const botNameTaken = name => rt.findBot(name) !== undefined || isHeld('bot', name)

  const freshName = (base) => {
    const stem = base.slice(0, 34)
    if (!botNameTaken(stem)) return stem
    let index = 2
    while (botNameTaken(`${stem} ${index}`)) index += 1
    return `${stem} ${index}`
  }

  function cleanSectionName(text, selfId) {
    const next = unquote(text).replace(/\s+/g, ' ').slice(0, SECTION_NAME_MAX)
    if (next === '') throw new Error('Enter a section name')
    if ((state.sections ?? []).some(sec => sec.id !== selfId && normalize(sec.name) === normalize(next))) {
      throw new Error(`Another section is already called "${next}"`)
    }
    return next
  }

  function freshSectionName(base = 'New section') {
    const stem = unquote(base).replace(/\s+/g, ' ').slice(0, SECTION_NAME_MAX - 4) || 'New section'
    const taken = name => (state.sections ?? []).some(sec => normalize(sec.name) === normalize(name))
    if (!taken(stem)) return stem
    let index = 2
    while (taken(`${stem} ${index}`)) index += 1
    return `${stem} ${index}`
  }

  // Resolves a section by id (`sectionId`) or by name/id (`section`, creating one when
  // a new name is given); `null` or an empty string clears the entry's section.
  function resolveSectionInput({ section, sectionId }, { allowCreate = true } = {}) {
    if (section === undefined && sectionId === undefined) return undefined
    const raw = section !== undefined ? section : sectionId
    if (raw === null || raw === '' || /^(none|null|无|未分组)$/i.test(String(raw).trim())) return null
    const list = (state.sections ??= [])
    const byId = list.find(sec => sec.id === raw)
    if (byId !== undefined) return byId.id
    if (section === undefined) throw new Error('Unknown section')
    const byName = list.find(sec => normalize(sec.name) === normalize(raw))
    if (byName !== undefined) return byName.id
    const clean = cleanSectionName(raw)
    if (!allowCreate) return clean
    const created = { id: `sec-${randomUUID().slice(0, 8)}`, name: clean }
    list.push(created)
    return created.id
  }

  // `pickModel` leaves the model to the user: the chat opens on a model card, and the
  // greeting waits until a model is chosen. So does a Bot made when no model it can
  // run on is served.
  async function createBot(options, actorId) {
    if (actorId === API_ACTOR) options = { ...options, createdBy: 'api:external', main: false }
    const cleanName = String(options.name ?? '').trim().slice(0, 40)
    const problem = nameProblem(cleanName)
    if (problem !== undefined) throw new Error(problem)
    if (botNameTaken(cleanName)) throw new Error(`A Bot named ${cleanName} already exists`)
    return holdName('bot', cleanName, () => buildBot(cleanName, options))
  }

  async function buildBot(cleanName, { role = '', instructions = '', color, brief = '', createdBy, main = false, avatar, model, effort, workDir, agentPreset, extraDirs, copyOf, pickModel = false, section, sectionId, fallbackModels }) {
    // A chosen preset is checked before the Session is made, so an unknown or broken
    // one leaves no half-made Bot behind. A create that names none (not even the
    // default, null) takes the user's preset for new Bots.
    const inherited = agentPreset === undefined
    let presetId = inherited ? await newBotPreset() : cleanPreset(agentPreset) ?? undefined
    async function cleanFolders() {
      const dir = workDir === undefined || workDir === null ? undefined : await rt.cleanWorkDir(workDir)
      const extras = extraDirs === undefined ? [] : await rt.cleanExtraDirs(extraDirs)
      return { dir, extras }
    }
    const { dir, extras } = await cleanFolders()
    const preparePrivacy = () => rt.checkPrivacyChange({ name: cleanName }, { flag: false, moving: true, workDir: dir, extraDirs: extras, defer: true })
    ;(await preparePrivacy())()
    async function prepareFolderRecheck() {
      const checked = await cleanFolders()
      if (checked.dir !== dir || checked.extras.length !== extras.length || extras.some((path, i) => path !== checked.extras[i])) {
        throw new Error(`The working folders for ${cleanName} changed while creating the Bot. Try again.`)
      }
      return preparePrivacy()
    }
    if (!main && (section !== undefined || sectionId !== undefined)) resolveSectionInput({ section, sectionId }, { allowCreate: false })

    let id
    try {
      if (!model && fallbackModels !== undefined) {
        const served = new Set((await rt.catalog()).filter(entry => entry.needsKey !== true && rt.isLocalAgentRef?.(entry.ref) !== true).map(entry => entry.ref))
        model = fallbackModels.find(ref => ref && served.has(ref))
      }
      const modelScope = { cwd: dir, prepareListingCheck: prepareFolderRecheck }
      // The model is fixed at creation, so a later change of the DSH default leaves it alone.
      const modelRef = model ? await rt.resolveModel(model, modelScope) : pickModel ? undefined : await rt.defaultBotModel()
      const cleanAvatarValue = cleanAvatar(avatar, { engine: model ? rt.localAgentBadge?.(modelRef) : undefined })
      // A thinking level needs a model to resolve against; with none it would be dropped
      // silently, so the create fails before a Session is made.
      if (effort && modelRef === undefined) throw new Error('Pick a model before choosing a thinking level')
      // An explicit level wins; an explicit Default (null) picks the model's own
      // level; an untouched pick inherits the profile default's level.
      const effortId = modelRef === undefined ? undefined
        : effort === null || effort === '' ? undefined
        : (await rt.resolveEffort(modelRef, effort, modelScope)) ?? await rt.defaultEffort(modelRef, modelScope)
      // The preset for new Bots can break while the create runs: it is skipped then too.
      if (inherited && presetId !== undefined && rt.isLocalAgentRef?.(modelRef) !== true) presetId = await newBotPreset(presetId)
      const sessionPresetId = presetId !== undefined && !inherited && rt.isLocalAgentRef?.(modelRef) !== true
        ? await checkedPreset(presetId)
        : presetId
      id = await createSession(cleanName, { dir, bot: { model: modelRef }, agentPreset: sessionPresetId })
      ;(await prepareFolderRecheck())()
      // The record enters the state only after the folder recheck: every privacy
      // census during the build must not count a Bot that does not exist yet, and a
      // creation that fails on the way cleans up instead of half-registering.
      const resolvedSecId = !main ? resolveSectionInput({ section, sectionId }) : undefined
      state.bots[id] = {
        id,
        name: cleanName,
        role: String(role).trim().slice(0, ROLE_MAX),
        // A color is only stored when the user picks one; otherwise the id picks it.
        ...(isColor(currentColor(color)) ? { color: currentColor(color) } : {}),
        ...(cleanAvatarValue ? { avatar: cleanAvatarValue } : {}),
        ...(presetId !== undefined ? { agentPreset: presetId } : {}),
        ...(modelRef ? { model: modelRef } : {}),
        ...(effortId ? { effort: effortId } : {}),
        ...(dir ? { workDir: dir } : {}),
        ...(extras.length > 0 ? { extraDirs: extras } : {}),
        ...(resolvedSecId ? { sectionId: resolvedSecId } : {}),
        instructions: String(instructions).trim(),
        createdAt: Date.now(),
        createdBy: createdBy ?? null,
        capabilities: [],
        packs: [],
      }
      if (main) state.mainBotIds.push(id)
      const creator = createdBy === 'api:external' ? { name: 'The external API' } : rt.botOf(createdBy)
      const original = rt.botOf(copyOf)
      const language = rt.uiLanguage?.()
      // The kickoff arrives as a user message, so it outranks the Bot's instructions
      // unless it gives way to them, and it names no tool those instructions may rule out.
      const kickoff = main
        ? `You were just set up as the user's Main Bot. Greet the user in one or two short messages: say you will run their Bot team and that they can come to you for anything that needs a decision. Then ask in one short question what they want the team to help with first. ${writeIn(language)}`
        : original
          ? `The user just made you as a copy of ${original.name}: same job, fresh memory. Greet the user in one short message, then ask in one short question what this copy should focus on.`
          : creator
            ? `${creator.name} just created you for the user.${brief ? ` Why you exist: ${brief}` : ''}\nGreet the user in one short message, then ask in one short question where to start. Keep it brief.`
            : brief
              ? `The user just created you and sent this first message:\n\n${brief}\n\nIntroduce yourself in one short line, then help with it.`
              : 'The user just created you. Greet the user in one short message, then ask in one short question what you should focus on.'
      const opener = `${kickoff}\n${OWN_RULES}`
      const text = !main && language ? `${opener}\nWrite in ${language}.` : opener
      const bot = state.bots[id]
      const greeting = { text, from: createdBy ?? null, ...(main ? { main: true } : {}) }
      // The Bot is saved by now; a failure here must not archive it in the catch below.
      const scopeTools = () => (rt.resolveLiveAgent !== undefined
        ? rt.resolveLiveAgent(id).then(agent => { if (agent !== undefined) rt.hideBotUnusedTools?.(agent) })
        : rt.resolveAgent(id))
        .catch(error => rt.warn('ds-bot: scoped tools for %s not applied: %s', cleanName, error))
      if (modelRef === undefined) {
        bot.kickoff = greeting
        await rt.save()
        // The Session was resolved before the Bot existed, so its scoped tools land now.
        await scopeTools()
        return bot
      }
      await rt.save()
      await scopeTools()
      // The greeting runs on the Bot's own model, once its provider is registered.
      // Reading the model catalog can throw: the greeting then goes out on the model
      // the Bot has, as a released greeting does. Nothing awaits this chain, so an
      // uncaught rejection here would end the host.
      void rt.waitForModel(bot)
        .then(
          () => rt.applyModel(bot).catch(error => rt.warn('ds-bot: model for %s not applied: %s', cleanName, error)),
          error => rt.warn('ds-bot: model for %s not ready, greeting on its current model: %s', cleanName, error),
        )
        .then(() => sendKickoff(bot, greeting))
        .catch(error => rt.warn('ds-bot: greeting for %s not sent: %s', cleanName, error))
      return bot
    } catch (error) {
      if (id === undefined) {
        // Model errors can include the probed folder's catalog.
        ;(await prepareFolderRecheck())()
        throw error
      }
      // The Bot's Session was already made: archive it instead of leaving an orphan.
      delete state.bots[id]
      state.mainBotIds = state.mainBotIds.filter(other => other !== id)
      rt.chatOwners.delete(id)
      // A save that another change queued meanwhile still carries this Bot; a later
      // one writes the team without it.
      void rt.save().catch(() => {})
      await ctx.workspaceRegistry.archiveSession(id)
        .catch(archiveError => rt.warn('ds-bot: archiving the Session for %s failed: %s', cleanName, archiveError))
      throw error
    }
  }

  // Greetings sent, by Bot: one whose turn a key, a sign-in or a balance stops is held
  // again (turns.js), to go out once the user has fixed that.
  const sentKickoffs = new Map()
  function sendKickoff(bot, greeting) {
    // A greeting waiting for its model may still be waiting when the host goes away.
    if (rt.hostClosing?.() === true) return
    if (bot.sessionMissing === rt.chatOf(bot.id)) {
      sentKickoffs.set(bot.id, greeting)
      holdKickoffAgain(bot.id)
      return
    }
    sentKickoffs.set(bot.id, greeting)
    const text = greeting.afterUser ? `${AFTER_USER} ${writeIn(rt.uiLanguage?.())}\n${OWN_RULES}` : greeting.text
    void rt.deliver({ fromId: greeting.from ?? undefined, ...(greeting.from === 'api:external' ? { fromName: 'External API' } : {}), toId: bot.id, text, role: 'kickoff' })
      .catch((error) => {
        if (isMissingSessionError(error)) {
          const missingId = rt.chatOf(bot.id)
          if (missingId !== undefined && bot.sessionMissing !== missingId) bot.sessionMissing = missingId
          holdKickoffAgain(bot.id)
        }
        rt.warn('ds-bot: kickoff failed: %s', error)
      })
  }

  // A held greeting goes out once its Bot has a model, on that model once its provider
  // is registered. False while the Bot has none or its current Session is missing.
  const releasing = new Set()
  async function releaseKickoff(bot) {
    const greeting = bot.kickoff
    if (greeting === undefined || !bot.model) return false
    if (bot.sessionMissing === rt.chatOf(bot.id)) return false
    delete bot.kickoff
    releasing.add(bot.id)
    await rt.save().catch((error) => { releasing.delete(bot.id); throw error })
    const send = () => { releasing.delete(bot.id); sendKickoff(bot, greeting) }
    void rt.waitForModel(bot).then(send, send)
    return true
  }

  // A greeting on its way to a Bot: released and waiting for its model, or sent to its
  // chat and not yet taken up by a turn there (resume.js notes what no turn took up).
  const greetingOut = botId => releasing.has(botId)
    || (rt.unreadOf?.(rt.chatOf(botId)) ?? []).some(args => args.role === 'kickoff')

  function holdKickoffAgain(botId) {
    const bot = rt.botOf(botId)
    const greeting = sentKickoffs.get(botId)
    sentKickoffs.delete(botId)
    if (bot === undefined || greeting === undefined || bot.kickoff !== undefined) return
    // "You are the Main Bot" must not go out after a demotion.
    if (greeting.main && !rt.isMain(botId)) return
    bot.kickoff = greeting
    void rt.save().catch(() => {})
  }

  function clearSentKickoff(botId) {
    sentKickoffs.delete(botId)
  }

  // The user wrote in a Bot's own chat, so a held greeting would only interrupt. The
  // first Main Bot's stays while that Bot has no model it can run on, and a Bot that a
  // key, a sign-in or a balance blocks has none: once it has one, it answers the message
  // first, unless a turn answered it meanwhile (userAnswered). Read from the catalog as
  // last listed, so it is marked before that turn can end.
  function userWrote(botId) {
    const bot = rt.botOf(botId)
    const greeting = bot?.kickoff
    if (greeting === undefined || greeting.afterUser) return
    if (greeting.main && (bot.blocked != null || !rt.isUsable(bot.model))) greeting.afterUser = true
    else delete bot.kickoff
    void rt.save().catch(() => {})
  }

  // A turn that answered the user in a Bot's own chat leaves nothing for a greeting held
  // for that message to answer.
  function userAnswered(botId) {
    sentKickoffs.delete(botId)
    const bot = rt.botOf(botId)
    if (bot?.kickoff?.afterUser !== true) return
    delete bot.kickoff
    void rt.save().catch(() => {})
  }

  async function duplicateBot(id) {
    const bot = liveBot(id)
    if (bot === undefined) throw new Error('Unknown Bot')
    if (bot.private === true) throw new Error(`${bot.name} is private, so it cannot be copied`)
    const served = (await rt.catalog()).some(entry => entry.ref === bot.model)
    const model = served ? bot.model : undefined
    // A folder that went away since leaves the copy in the team workspace.
    const workDir = bot.workDir !== undefined && await rt.isFolder(bot.workDir) ? bot.workDir : undefined
    const extraDirs = (await Promise.all((bot.extraDirs ?? []).map(async dir => (await rt.isFolder(dir) ? dir : undefined)))).filter(Boolean)
    let avatar
    try {
      avatar = cleanAvatar(bot.avatar, { engine: rt.localAgentBadge?.(model) })
    } catch {
      // A legacy photo can stay on its original Bot but can't be added to a new one.
      avatar = { shape: bot.avatar?.shape }
    }
    // No await from here to createBot's check, so two copies at once get different names.
    return createBot({
      name: freshName(`${bot.name} copy`),
      role: bot.role,
      instructions: bot.instructions,
      color: bot.color,
      avatar,
      model,
      // A copy of a Bot on the model's own default stays on it (null marks the
      // explicit Default pick); else the create would inherit the profile level.
      effort: served ? (bot.effort ?? null) : undefined,
      // A preset that is gone or broken since fails the copy with a visible error,
      // rather than starting the copy on some other composition. A copy of a Bot on
      // the default stays on it, not on the preset for new Bots.
      agentPreset: bot.agentPreset ?? null,
      workDir,
      extraDirs,
      sectionId: bot.sectionId,
      copyOf: bot.id,
    })
  }

  async function updateBot(id, patch, actorId, fromSessionId, assertApiAccess) {
    const bot = liveBot(id)
    if (bot === undefined) throw new Error('Unknown Bot')
    const checkAccess = () => {
      if (actorId === API_ACTOR) assertApiAccess()
      else rt.checkBotSettingsAccess?.(bot, actorId)
    }
    if (patch.permission !== undefined && actorId !== undefined) throw new Error('Only the user can change approval and sandbox settings')
    if (patch.autoApprove !== undefined) throw new Error('Choose the review permission mode instead of autoApprove')
    if (patch.browserGrants !== undefined && actorId !== undefined) {
      throw new Error(`Only the user can set what ${bot.name} may do in the browser`)
    }
    if (patch.private !== undefined && actorId !== undefined) {
      throw new Error(`Only the user can make ${bot.name} private or open`)
    }
    // The preset belongs to the user alone: no Bot may choose it for itself or another
    // one through update_bot.
    if (patch.agentPreset !== undefined && actorId !== undefined) {
      throw new Error(`Only the user can choose the agent preset of ${bot.name}`)
    }
    if (patch.codeMode !== undefined && actorId !== undefined) {
      throw new Error(`Only the user can change code mode for ${bot.name}`)
    }
    const codeModePick = patch.codeMode === undefined ? undefined
      : patch.codeMode === null || patch.codeMode === '' ? null
      : ['off', 'hybrid', 'script', 'code-only'].includes(patch.codeMode) ? patch.codeMode
      : (() => { throw new Error('Choose codeMode "off", "hybrid", "script", or "code-only"') })()
    checkAccess()
    // Checked first, so a pick that is gone or broken leaves everything else unchanged.
    const presetPick = cleanPreset(patch.agentPreset)
    const presetBefore = bot.agentPreset
    if ((patch.section !== undefined || patch.sectionId !== undefined) && actorId !== undefined && !rt.isMain(actorId)) {
      throw new Error(`Only the user or a Main Bot can move ${bot.name} between sidebar sections`)
    }
    if (patch.section !== undefined || patch.sectionId !== undefined) {
      resolveSectionInput({ section: patch.section, sectionId: patch.sectionId }, { allowCreate: false })
    }
    const browserGrants = patch.browserGrants === undefined ? undefined : cleanBrowserGrants(patch.browserGrants)
    // Checked first, so a folder, model or level that does not pass leaves the rest
    // unchanged too.
    const moving = patch.workDir !== undefined
    const workDir = moving ? await rt.cleanWorkDir(patch.workDir ?? '') : undefined
    const extraDirs = patch.extraDirs === undefined ? undefined : await rt.cleanExtraDirs(patch.extraDirs ?? [])
    const flag = patch.private === undefined ? undefined : patch.private === true
    const checkPrivacy = defer => rt.checkPrivacyChange(bot, { flag, moving, workDir, extraDirs, defer })
    await checkPrivacy()
    async function prepareLookupAccess() {
      const verifyPrivacy = moving ? await checkPrivacy(true) : undefined
      return () => {
        verifyPrivacy?.()
        checkAccess()
      }
    }
    async function checkLookup(lookup) {
      try {
        return await lookup()
      } catch (error) {
        // A failed probe can include models or levels the folder now keeps private.
        ;(await prepareLookupAccess())()
        throw error
      }
    }
    const folderScope = { cwd: moving ? workDir ?? rt.teamFolder?.() : bot.workDir }
    const modelScope = moving ? folderScope
      : await rt.sessionModelScope?.(rt.chatOf(id), folderScope, patch.model || bot.model || bot.appliedModel) ?? folderScope
    const lookupScope = { ...modelScope, prepareListingCheck: prepareLookupAccess }
    const modelRef = patch.model === undefined ? undefined
      : patch.model === null || patch.model === '' ? null
      : await checkLookup(() => rt.resolveModel(patch.model, lookupScope))
    // What a Bot runs on changes only from its settings, after the user confirmed: every
    // conversation of the Bot starts a new part for it. A Bot without a model runs on the
    // one it last ran on, and one that never ran runs on DS Bot's models.
    const engineBefore = rt.engineOf === undefined ? undefined : rt.engineOfBot(bot) ?? 'model'
    if (modelRef === null && engineBefore !== undefined && engineBefore !== 'model') throw new Error(`${bot.name} runs on a local agent and keeps a model of it`)
    const engineChanged = !!modelRef && engineBefore !== undefined && rt.engineOf(modelRef) !== engineBefore
    if (engineChanged && actorId !== undefined) throw new Error(`Only the user can change what ${bot.name} runs on, in the Bot's settings`)
    if (engineChanged && patch.changeEngine !== true) throw new Error(`Changing what ${bot.name} runs on needs a confirmation in the Bot's settings`)
    const avatar = cleanAvatar(patch.avatar, {
      previousImage: bot.avatar?.image,
      engine: engineChanged ? rt.localAgentBadge?.(modelRef) : undefined,
    })
    // A new level resolves against the model the Bot will run on: the new one, the
    // model it keeps, or — the model cleared — the one it last ran on.
    const effortRef = modelRef === undefined ? bot.model ?? bot.appliedModel : modelRef ?? bot.appliedModel
    const presetId = presetPick === undefined || presetPick === null || rt.isLocalAgentRef?.(effortRef) === true
      ? presetPick : await checkedPreset(presetPick)
    let effortId
    if (patch.effort !== undefined) {
      if (patch.effort === null || patch.effort === '') effortId = null
      else {
        if (effortRef === undefined) throw new Error('Pick a model before choosing a thinking level')
        effortId = await checkLookup(() => rt.resolveEffort(effortRef, patch.effort, lookupScope))
      }
    }
    const nextName = patch.name === undefined ? undefined : String(patch.name).trim().slice(0, 40)
    function checkName() {
      if (nextName === undefined) return
      const clash = rt.findBot(nextName)
      const pending = isHeld('bot', nextName) && normalize(nextName) !== normalize(bot.name)
      if (nextName === '' || (clash && clash.id !== id) || pending) throw new Error(`Name ${nextName} is not available`)
      // A name saved before the rule stays usable until it changes.
      const problem = nextName === bot.name ? undefined : nameProblem(nextName)
      if (problem !== undefined) throw new Error(problem)
    }
    checkName()
    let renamedSession
    let permission
    let permissionRestarts
    try {
      if (nextName !== undefined) {
        const agent = await rt.resolveAgent(rt.chatOf(id))
        await ctx.sessionTitle.rename(agent.session, nextName)
        renamedSession = agent.session
      }
      permission = patch.permission === undefined ? undefined : await rt.prepareBotPermission(bot, patch.permission)
      do {
        if (permission !== undefined) await permission.refresh()
        const verifyPrivacy = moving || extraDirs !== undefined || flag !== undefined ? await checkPrivacy(true) : undefined
        if (liveBot(id) !== bot) throw new Error('Unknown Bot')
        checkAccess()
        checkName()
        if ((patch.section !== undefined || patch.sectionId !== undefined) && id !== state.mainBotIds[0]) {
          resolveSectionInput({ section: patch.section, sectionId: patch.sectionId }, { allowCreate: false })
        }
        verifyPrivacy?.()
        permissionRestarts = permission?.apply()
      } while (permission !== undefined && permissionRestarts === undefined)
    } catch (error) {
      if (renamedSession !== undefined && liveBot(id)) {
        try {
          await ctx.sessionTitle.rename(renamedSession, bot.name)
        } catch (restoreError) {
          rt.warn('ds-bot: title for %s not restored: %s', bot.name, restoreError)
        }
      }
      throw error
    } finally {
      permission?.dispose()
    }
    const nameBefore = bot.name
    const workDirBefore = bot.workDir
    const roleBefore = bot.role
    const instructionsBefore = bot.instructions
    if (nextName !== undefined) {
      if (nextName !== bot.name) bot.mentionNames = [...(bot.mentionNames ?? []), { name: bot.name, until: Date.now() }]
      bot.name = nextName
    }
    if (patch.role !== undefined) bot.role = String(patch.role).trim().slice(0, ROLE_MAX)
    if (patch.instructions !== undefined) bot.instructions = String(patch.instructions).trim()
    let modelChanged = false
    if (patch.color !== undefined) {
      if (patch.color === null) delete bot.color
      else if (isColor(currentColor(patch.color))) bot.color = currentColor(patch.color)
    }
    if (patch.avatar !== undefined) {
      if (avatar) bot.avatar = avatar
      else delete bot.avatar
    }
    if (patch.model !== undefined) {
      // A failure that blocked the Bot was its old model's (turns.js).
      if ((modelRef ?? undefined) !== bot.model) delete bot.blocked
      if (modelRef === null) delete bot.model
      else bot.model = modelRef
      modelChanged = true
    }
    if (patch.effort !== undefined) {
      if (effortId === null) delete bot.effort
      else bot.effort = effortId
      modelChanged = true
      // A thinking level the user just picked by hand owns the route again: the durable
      // refusal record that suppressed `off` for it retires, and the level — even the
      // very `off` it once refused — earns one fresh attempt. A later genuine refusal
      // re-records itself on the next failure (#4057).
      if (effortRef !== undefined) rt.noteUserEffortEdit?.(effortRef)
    }
    if (browserGrants !== undefined) {
      if (browserGrants === null) delete bot.browserGrants
      else bot.browserGrants = browserGrants
    }
    if (flag === true) bot.private = true
    else if (flag === false) delete bot.private
    if (presetId !== undefined) {
      if (presetId === null) {
        delete bot.agentPreset
        // The default is now the user's own choice, not an old team's silence: a switch
        // that fails is retried on the next turn instead of leaving the old preset.
        bot.agentPresetDefault = true
        if (presetBefore !== undefined) bot.agentPresetDefaultPending = [...new Set([
          ...ownChatSessions(bot),
          ...rt.groupSessionsOf(bot.id),
        ].filter(Boolean))]
      } else {
        bot.agentPreset = presetId
        delete bot.agentPresetDefault
        delete bot.agentPresetDefaultPending
      }
    }
    if (patch.section !== undefined || patch.sectionId !== undefined) {
      const prevSec = bot.sectionId ?? null
      const nextSecId = id === state.mainBotIds[0] ? null : resolveSectionInput({ section: patch.section, sectionId: patch.sectionId })
      const nextSec = nextSecId ?? null
      if (nextSec === null) delete bot.sectionId
      else bot.sectionId = nextSec
      if (prevSec !== nextSec && bot.pinned === true) placePinnedInSection(bot, nextSec)
    }
    const moved = moving && workDir !== bot.workDir
    if (moving) {
      if (workDir === undefined) delete bot.workDir
      else bot.workDir = workDir
    }
    // A Session keeps its folder, so new extra folders hold from the Bot's next step on.
    if (extraDirs !== undefined) {
      if (extraDirs.length === 0) delete bot.extraDirs
      else bot.extraDirs = extraDirs
    }
    if (codeModePick !== undefined) {
      if (codeModePick === null) delete bot.codeMode
      else bot.codeMode = codeModePick
    }
    const renamedRooms = nextName === undefined ? [] : [...updateMemberNames(Object.values(state.rooms).filter(room => room.members.includes(id)))]
    await rt.save()
    if (permissionRestarts !== undefined) await permissionRestarts
    if (bot.name !== nameBefore || bot.role !== roleBefore || bot.instructions !== instructionsBefore || bot.workDir !== workDirBefore) {
      await notifyBotUpdate(bot, { name: nameBefore, role: roleBefore, instructions: instructionsBefore, workDir: workDirBefore, hidden: bot.hidden === true })
    }
    for (const room of renamedRooms) await retitleRoom(room)
    // The system prompt reads the live profile every turn, but a Session with
    // several rounds behind it follows the old kickoff's pull until a message
    // lands; notify the Bot's chat so the next turn honors the new profile.
    const notes = []
    if (bot.role !== roleBefore) notes.push(`Your role is now "${bot.role || '(none)'}"`)
    if (bot.instructions !== instructionsBefore) notes.push(`Your instructions now read:\n${bot.instructions || '(none)'}`)
    // A held greeting already reads the new profile when the model is picked.
    // A Bot editing itself in its own chat sees the change in the tool result.
    // An edit from a group Session still leaves a note in the own chat.
    const selfEditInChat = actorId === bot.id && fromSessionId === rt.chatOf(bot.id)
    if (notes.length > 0 && bot.kickoff === undefined && !selfEditInChat) {
      void rt.deliver({ toId: bot.id, text: notes.join('\n'), role: 'update', wake: false, logicalAddress: foregroundAddress(bot.id) })
        .catch(error => rt.warn('ds-bot: profile update for %s not delivered: %s', bot.name, error?.message ?? error))
    }
    // A workspace-only model belongs on the new part, not on a Session that
    // cannot run it in its old workspace.
    if (modelChanged) await rt.applyModel(bot, { force: true, modelScope, movingFolder: moved })
    if (engineChanged) void rt.followEngine(bot.id)
    if (moved) void rt.followFolder({ botId: bot.id })
    // A new model lifted what blocked the Bot; a new thinking level alone fixes nothing.
    // releaseKickoff itself leaves when the Bot still lacks a model or holds no greeting.
    if (modelChanged && bot.blocked == null) await releaseKickoff(bot)
    // A Session keeps the preset it was made with, so a new pick moves the Bot's own
    // chat and each of its group Sessions on to a fresh part at their next idle moment;
    // the earlier parts stay readable and input that arrives meanwhile moves along.
    if (presetId !== undefined && presetId !== (presetBefore ?? null)) {
      clearPresetWarnings(bot.id)
      void rt.applyBotPreset?.(bot)
        .catch(error => rt.warn('ds-bot: %s does not move on to a part on its new agent preset: %s', bot.name, error))
    }
    return bot
  }

  // Serialize all sidebar layout mutations (flags, sections, section-order, pin-order)
  // so concurrent requests never interleave read/compute/save and revert a sibling write
  // or resurrect a deleted section.
  let sidebarLock = Promise.resolve()
  const withSidebarLock = (fn) => {
    const run = sidebarLock.then(fn, fn)
    sidebarLock = run.catch(() => {})
    return run
  }

  const liveRoom = (id) => {
    const room = rt.roomOf(id)
    return room !== undefined && !deletingRooms.has(room.id) ? room : undefined
  }

  const allSidebarEntries = () => [
    ...Object.values(state.bots),
    ...Object.values(state.rooms).filter(room => !deletingRooms.has(room.id)),
    ...Object.values(state.agents),
  ]

  // Sections stay occupied by every stored entry that still references them, whether or
  // not the sidebar shows it: hidden and private entries count, and a room record counts
  // until deletion finishes because the archive can still fail and leave it live.
  const sectionEntryCounts = () => {
    const counts = new Map()
    const add = (entry) => {
      if (entry?.sectionId === undefined || entry.id === state.mainBotIds[0]) return
      counts.set(entry.sectionId, (counts.get(entry.sectionId) ?? 0) + 1)
    }
    for (const entry of Object.values(state.bots)) add(entry)
    for (const entry of Object.values(state.rooms)) add(entry)
    for (const entry of Object.values(state.agents)) add(entry)
    return counts
  }

  function placePinnedInSection(entry, targetSec, { at = 'top' } = {}) {
    if (entry.pinned !== true || entry.id === state.mainBotIds[0]) {
      delete entry.pinOrder
      return
    }
    const peerOrders = allSidebarEntries()
      .filter(other => other.id !== entry.id && other.id !== state.mainBotIds[0] && other.pinned === true && (other.sectionId ?? null) === targetSec && typeof other.pinOrder === 'number' && Number.isFinite(other.pinOrder))
      .map(other => other.pinOrder)
    if (peerOrders.length === 0) {
      delete entry.pinOrder
    } else {
      entry.pinOrder = at === 'bottom' ? Math.max(...peerOrders) + 1 : Math.min(...peerOrders) - 1
    }
  }

  const setFlags = (id, flags) => withSidebarLock(async () => {
    const { pinned, hidden, sectionId } = flags
    const entry = rt.botOf(id) ?? liveRoom(id) ?? rt.own(state.agents, id)
    if (entry === undefined) throw new Error('Unknown conversation')
    let nextSec
    if (sectionId !== undefined) {
      if (sectionId === null || sectionId === '' || id === state.mainBotIds[0]) nextSec = null
      else if (typeof sectionId === 'string' && (state.sections ?? []).some(sec => sec.id === sectionId)) nextSec = sectionId
      else throw new Error('Unknown section')
    }
    const wasHidden = entry.hidden === true
    const wasPinned = entry.pinned === true
    const prevSec = entry.sectionId ?? null
    if (typeof pinned === 'boolean') entry.pinned = pinned
    if (typeof hidden === 'boolean') entry.hidden = hidden
    if (nextSec !== undefined) {
      if (nextSec === null) delete entry.sectionId
      else entry.sectionId = nextSec
    }
    const currentSec = entry.sectionId ?? null
    if (entry.pinned !== true) {
      delete entry.pinOrder
    } else if (!wasPinned || currentSec !== prevSec) {
      placePinnedInSection(entry, currentSec)
    }
    await rt.save()
    if (typeof hidden === 'boolean' && entry === rt.botOf(id) && wasHidden !== (entry.hidden === true)) {
      notifyBotUpdate(entry, { name: entry.name, role: entry.role, instructions: entry.instructions, workDir: entry.workDir, hidden: wasHidden })
    }
    return entry
  })

  const saveSection = (options = {}) => withSidebarLock(async () => {
    const { id, name, collapsed, color, items, add, remove } = options
    if (color !== undefined && color !== null && color !== '' && !SECTION_COLORS.includes(color)) {
      throw new Error('Unknown section color')
    }
    const list = (state.sections ??= [])
    let sec
    if (id !== undefined && id !== null && id !== '') {
      sec = list.find(entry => entry.id === id)
      if (sec === undefined) throw new Error('Unknown section')
      if (name !== undefined) sec.name = cleanSectionName(name, sec.id)
      if (typeof collapsed === 'boolean') {
        if (collapsed) sec.collapsed = true
        else delete sec.collapsed
      }
      if (color !== undefined) {
        if (color === null || color === '') delete sec.color
        else sec.color = color
      }
    } else {
      const clean = name !== undefined && String(name).trim() !== '' ? cleanSectionName(name) : freshSectionName()
      sec = {
        id: `sec-${randomUUID().slice(0, 8)}`,
        name: clean,
        ...(collapsed === true ? { collapsed: true } : {}),
        ...(SECTION_COLORS.includes(color) ? { color } : {}),
      }
      list.push(sec)
    }
    const entryOf = entryId => (entryId === state.mainBotIds[0] ? undefined : rt.botOf(entryId) ?? liveRoom(entryId) ?? rt.own(state.agents, entryId))
    const moveEntry = (entry, nextSec) => {
      const prevSec = entry.sectionId ?? null
      if (prevSec === nextSec) return
      if (nextSec === null) delete entry.sectionId
      else entry.sectionId = nextSec
      if (entry.pinned === true) placePinnedInSection(entry, nextSec)
    }
    if (Array.isArray(items)) {
      const keep = new Set(items)
      for (const entry of allSidebarEntries()) {
        if (entry.sectionId === sec.id && !keep.has(entry.id)) moveEntry(entry, null)
      }
      for (const itemId of keep) {
        const entry = entryOf(itemId)
        if (entry !== undefined) moveEntry(entry, sec.id)
      }
    }
    for (const itemId of add ?? []) {
      const entry = entryOf(itemId)
      if (entry !== undefined) moveEntry(entry, sec.id)
    }
    for (const itemId of remove ?? []) {
      const entry = entryOf(itemId)
      if (entry !== undefined && entry.sectionId === sec.id) moveEntry(entry, null)
    }
    await rt.save()
    return sec
  })

  const orderSectionList = (list, ids) => {
    const byId = new Map(list.map(sec => [sec.id, sec]))
    const next = []
    for (const id of ids) {
      const sec = byId.get(id)
      if (sec !== undefined) {
        next.push(sec)
        byId.delete(id)
      }
    }
    for (const sec of byId.values()) next.push(sec)
    return next
  }

  const reorderSections = ids => withSidebarLock(async () => {
    if (!Array.isArray(ids)) throw new Error('Section order must be an array of section ids')
    await rt.save({
      required: true,
      stage: () => {
        const prev = (state.sections ??= [])
        state.sections = orderSectionList(prev, ids)
        return () => { state.sections = prev }
      },
      commit: () => {
        state.sections = orderSectionList(state.sections ?? [], ids)
      },
    })
    return state.sections
  })

  const reorderPinned = input => withSidebarLock(async () => {
    const req = Array.isArray(input) ? { ids: input } : (input && typeof input === 'object' ? input : null)
    if (!req) throw new Error('Pinned order request must specify moveId/targetId/position or ids')
    const isMove = req.moveId !== undefined || req.targetId !== undefined || req.position !== undefined
    if (isMove) {
      if (typeof req.moveId !== 'string' || req.moveId === '' || typeof req.targetId !== 'string' || req.targetId === '') {
        throw new Error('Pinned move requires moveId and targetId')
      }
      if (req.position !== 'before' && req.position !== 'after') {
        throw new Error('Pinned move position must be "before" or "after"')
      }
    } else if (!Array.isArray(req.ids)) {
      throw new Error('Pinned order must specify moveId/targetId/position or an ids array')
    }
    let expectedSec
    if (req.sectionId !== undefined) {
      if (req.sectionId === null || req.sectionId === '') expectedSec = null
      else if (typeof req.sectionId === 'string' && (state.sections ?? []).some(sec => sec.id === req.sectionId)) expectedSec = req.sectionId
      else throw new Error('Unknown section')
    }
    const entryOf = id => (typeof id === 'string' && id !== '' && id !== state.mainBotIds[0]
      ? (rt.botOf(id) ?? liveRoom(id) ?? rt.own(state.agents, id))
      : undefined)
    const baseIndex = Array.isArray(req.baseOrder)
      ? new Map(req.baseOrder.filter(id => typeof id === 'string').map((id, index) => [id, index]))
      : null
    const compareBaseOrder = (aId, bId) => {
      if (!baseIndex) return 0
      const aHas = baseIndex.has(aId)
      const bHas = baseIndex.has(bId)
      if (aHas && bHas) return baseIndex.get(aId) - baseIndex.get(bId)
      if (aHas) return -1
      if (bHas) return 1
      return 0
    }
    const pinnedIn = secId => allSidebarEntries()
      .filter(entry => entry.id !== state.mainBotIds[0] && entry.pinned === true && (entry.sectionId ?? null) === secId)
      .sort((a, b) => comparePinOrder(a.pinOrder, b.pinOrder) || compareBaseOrder(a.id, b.id) || (b.createdAt ?? 0) - (a.createdAt ?? 0))

    // Recompute against live state inside stage and commit so concurrent updateBot/updateRoom
    // section moves never have their new sectionId or pinOrder overwritten with stale values.
    const computePlan = (expectedMoverSec) => {
      let targetSec
      let ordered
      let movingEntry = null
      if (isMove) {
        const mover = entryOf(req.moveId)
        const anchor = entryOf(req.targetId)
        if (mover === undefined || mover.pinned !== true || anchor === undefined || anchor.pinned !== true) return null
        if (expectedMoverSec !== undefined && (mover.sectionId ?? null) !== expectedMoverSec) return null
        targetSec = anchor.sectionId ?? null
        if (expectedSec !== undefined && targetSec !== expectedSec) return null
        const live = pinnedIn(targetSec)
        const nextIds = reorderIdList(live.map(entry => entry.id), mover.id, anchor.id, req.position)
        if (!nextIds) return { ordered: live, targetSec, movingEntry: null, noop: true }
        const byId = new Map(live.map(entry => [entry.id, entry]))
        byId.set(mover.id, mover)
        ordered = nextIds.map(id => byId.get(id)).filter(Boolean)
        movingEntry = mover
      } else {
        targetSec = expectedSec ?? null
        const live = pinnedIn(targetSec)
        const byId = new Map(live.map(entry => [entry.id, entry]))
        const seen = new Set()
        ordered = []
        for (const id of req.ids) {
          if (typeof id !== 'string' || seen.has(id)) continue
          const entry = byId.get(id)
          if (entry === undefined) continue
          seen.add(id)
          ordered.push(entry)
        }
        for (const entry of live) {
          if (!seen.has(entry.id)) ordered.push(entry)
        }
      }
      return { ordered, targetSec, movingEntry, noop: false }
    }

    const initial = computePlan()
    if (!initial) return []
    if (initial.noop) return initial.ordered
    const stagedMoverSec = initial.movingEntry ? (initial.movingEntry.sectionId ?? null) : undefined

    const applyPlan = (plan) => {
      if (!plan || plan.noop) return () => {}
      const snapshots = plan.ordered.map((entry, index) => ({
        entry,
        moveSection: entry === plan.movingEntry,
        prevSectionId: entry.sectionId,
        prevPinOrder: entry.pinOrder,
        nextSectionId: plan.targetSec === null ? undefined : plan.targetSec,
        nextPinOrder: index,
      }))
      for (const step of snapshots) {
        if (step.moveSection) {
          if (step.nextSectionId === undefined) delete step.entry.sectionId
          else step.entry.sectionId = step.nextSectionId
        }
        step.entry.pinOrder = step.nextPinOrder
      }
      return () => {
        for (const step of snapshots) {
          if (step.moveSection) {
            if (step.prevSectionId === undefined) delete step.entry.sectionId
            else step.entry.sectionId = step.prevSectionId
          }
          if (step.prevPinOrder === undefined) delete step.entry.pinOrder
          else step.entry.pinOrder = step.prevPinOrder
        }
      }
    }

    let finalOrdered = initial.ordered
    await rt.save({
      required: true,
      stage: () => applyPlan(computePlan(stagedMoverSec)),
      commit: () => {
        const livePlan = computePlan(stagedMoverSec)
        if (livePlan) {
          applyPlan(livePlan)
          finalOrdered = livePlan.ordered
        } else {
          finalOrdered = []
        }
      },
    })
    return finalOrdered
  })

  const deleteSection = id => withSidebarLock(async () => {
    const list = (state.sections ??= [])
    if (!list.some(sec => sec.id === id)) throw new Error('Unknown section')
    state.sections = list.filter(sec => sec.id !== id)
    const existingUngrouped = allSidebarEntries()
      .filter(entry => entry.id !== state.mainBotIds[0] && entry.pinned === true && !entry.sectionId)
      .sort((a, b) => comparePinOrder(a.pinOrder, b.pinOrder) || (b.createdAt ?? 0) - (a.createdAt ?? 0))
    const movedPinned = []
    for (const entry of allSidebarEntries()) {
      if (entry.sectionId === id) {
        delete entry.sectionId
        if (entry.pinned === true) movedPinned.push(entry)
      }
    }
    movedPinned.sort((a, b) => comparePinOrder(a.pinOrder, b.pinOrder) || (b.createdAt ?? 0) - (a.createdAt ?? 0))
    const hasManualOrder = [...existingUngrouped, ...movedPinned]
      .some(entry => typeof entry.pinOrder === 'number' && Number.isFinite(entry.pinOrder))
    if (hasManualOrder) {
      const merged = [...existingUngrouped, ...movedPinned]
      merged.forEach((entry, index) => { entry.pinOrder = index })
    }
    await rt.save()
  })

  const deleteEmptySection = (id, options = {}) => withSidebarLock(async () => {
    // An explicitly passed actorId, even undefined from an unmapped session, must be
    // authorized. Only omitting the key marks an internal host caller.
    const assertAuthorized = () => {
      if (Object.hasOwn(options, 'actorId') && !rt.isMain(options.actorId)) {
        const error = new Error('Only a Main Bot can delete sidebar sections.')
        error.code = 'SECTION_FORBIDDEN'
        throw error
      }
    }
    assertAuthorized()
    const initial = (state.sections ?? []).find(sec => sec.id === id)
    if (initial === undefined) {
      const error = new Error('Unknown section id. Call list_bots again for the current sidebar sections.')
      error.code = 'SECTION_UNKNOWN'
      throw error
    }
    const notEmpty = () => {
      const count = sectionEntryCounts().get(id) ?? 0
      const error = new Error('Section is not empty')
      error.code = 'SECTION_NOT_EMPTY'
      error.count = count
      return error
    }
    if ((sectionEntryCounts().get(id) ?? 0) !== 0) throw notEmpty()
    const targetName = initial.name
    // Authorization is re-checked at every transaction step: Main Bot status can be
    // revoked while the write waits in the save queue, and a stale grant must not
    // carry the delete through. It also stays ahead of the state checks so an
    // unauthorized caller never learns whether an id exists or how full it is.
    const ensureStillEmpty = () => {
      assertAuthorized()
      const current = (state.sections ?? []).find(sec => sec.id === id)
      if (current === undefined) {
        const error = new Error('Unknown section id. Call list_bots again for the current sidebar sections.')
        error.code = 'SECTION_UNKNOWN'
        throw error
      }
      if ((sectionEntryCounts().get(id) ?? 0) !== 0) throw notEmpty()
    }
    let applied = false
    let committed = false
    let undo
    const revert = () => {
      if (!applied) return
      applied = false
      const rollback = undo
      undo = undefined
      rollback?.()
    }
    const applyNow = () => {
      if (applied) return
      applied = true
      const prev = state.sections ?? []
      state.sections = prev.filter(sec => sec.id !== id)
      undo = () => { state.sections = prev }
    }
    const stage = () => {
      ensureStillEmpty()
      applyNow()
      return revert
    }
    const commit = () => {
      committed = true
      applyNow()
    }
    try {
      await rt.save({
        required: true,
        syncRename: true,
        stage,
        beforeCommit: ensureStillEmpty,
        commit,
      })
    } catch (error) {
      if (!committed) revert()
      throw error
    }
    if (!committed) {
      revert()
      throw Object.assign(new Error('The sidebar section save did not run its transaction commit'), { code: 'SECTION_NO_COMMIT' })
    }
    return { id, name: targetName }
  })

  // ---------------------------------------------------------------------------
  // Group chat settings. The user and every Main Bot may change any group; a group's
  // admin may change its own group but not delete it. Only a member can be admin.

  const roomBusy = id => [...rt.roomProgress.values()].some(round => round.roomId === id)
  const autoRoomName = members => ['You', ...members.map(id => rt.botOf(id)?.name).filter(Boolean)].join(', ')
  // A notice past the limit is refused rather than silently cut (#710).
  const cleanNotice = (text) => {
    const notice = String(text ?? '').trim()
    if (notice.length > ROOM_NOTICE_MAX) throw new Error(`A group's notice can hold at most ${ROOM_NOTICE_MAX} characters; this one has ${notice.length}`)
    return notice
  }

  function cleanRoomName(text, selfId) {
    const next = unquote(text).replace(/\s+/g, ' ').slice(0, ROOM_NAME_MAX)
    if (next !== '' && (rt.findRooms(next).some(room => room.id !== selfId) || isHeld('room', next))) throw new Error(`Another group chat is already called "${next}"`)
    return next
  }

  async function retitleRoom(room) {
    try {
      const agent = await rt.resolveAgent(rt.sessionOfRoom(room))
      await ctx.sessionTitle.rename(agent.session, room.name)
    } catch (error) {
      rt.warn('ds-bot: group title for %s not updated: %s', room.name, error)
    }
  }

  // Groups without a chosen name are named after their members, so they follow renames.
  function* updateMemberNames(rooms) {
    for (const room of rooms) {
      if (room.named) continue
      const next = autoRoomName(room.members)
      if (next === room.name) continue
      room.name = next
      yield room
    }
  }

  async function followMemberNames(rooms) {
    for (const room of updateMemberNames(rooms)) await retitleRoom(room)
  }

  function checkMembers(members) {
    if (members.length < 2) throw new Error('A group chat needs at least two Bots')
    if (members.length > ROOM_MAX_MEMBERS) throw new Error(`A group chat holds at most ${ROOM_MAX_MEMBERS} Bots`)
    rt.checkNoPrivate(members)
  }

  // A Main Bot leads the groups it makes; a group the user makes is led by a Main Bot
  // member when it has one.
  const defaultAdmin = (members, createdBy) => (members.includes(createdBy) ? createdBy : members.find(rt.isMain) ?? null)

  async function createRoom({ members: memberIds = [], name: roomName, avatar, notice, mode, admin, createdBy, section, sectionId } = {}) {
    const members = [...new Set(memberIds)].filter(id => liveBot(id))
    checkMembers(members)
    const custom = cleanRoomName(roomName ?? '')
    const adminId = admin !== undefined ? admin : defaultAdmin(members, createdBy)
    if (adminId !== null && !members.includes(adminId)) throw new Error('The admin must be a member of the group')
    if (mode !== undefined && !ROOM_MODES.includes(mode)) throw new Error(`Reply mode must be one of ${ROOM_MODES.join(', ')}`)
    if (section !== undefined || sectionId !== undefined) resolveSectionInput({ section, sectionId }, { allowCreate: false })
    const photo = cleanRoomAvatar(avatar)
    return holdName('room', custom, () => buildRoom({ members, custom, avatar: photo, notice, mode, adminId, createdBy, section, sectionId }))
  }

  async function buildRoom({ members, custom, avatar, notice, mode, adminId, createdBy, section, sectionId }) {
    const title = custom || autoRoomName(members)
    // The group's own Session only relays; like a member's it moves to a fresh part
    // in the group's folder once the group has one (parts.js).
    const id = await createSession(title)
    try {
      // A member deleted while the Session was made stays out, and the group is checked
      // again as it is written.
      const live = members.filter(member => liveBot(member))
      checkMembers(live)
      const lead = adminId === null || live.includes(adminId) ? adminId : defaultAdmin(live, createdBy)
      const name = custom || autoRoomName(live)
      const resolvedSecId = resolveSectionInput({ section, sectionId })
      const room = {
        id,
        name,
        ...(custom ? { named: true } : {}),
        ...(avatar ? { avatar } : {}),
        ...(resolvedSecId ? { sectionId: resolvedSecId } : {}),
        members: live,
        admin: lead,
        mode: mode ?? 'admin',
        notice: cleanNotice(notice),
        createdAt: Date.now(),
        createdBy: createdBy ?? null,
      }
      state.rooms[id] = room
      await rt.save()
      // A new Session starts on DSH's default, which may be a model no longer served.
      await rt.selectRoomSession(id)
      // The Session was resolved before the group owned it, so its relay tool lands now.
      const roomAgent = await (rt.resolveLiveAgent ?? rt.resolveAgent)(id)
      if (roomAgent !== undefined) rt.hideBotUnusedTools?.(roomAgent)
      if (name !== title) await retitleRoom(room)
      return room
    } catch (error) {
      // The group's Session was already made: archive it instead of leaving an orphan.
      delete state.rooms[id]
      void rt.save().catch(() => {})
      await ctx.workspaceRegistry.archiveSession(id)
        .catch(archiveError => rt.warn('ds-bot: archiving the Session for %s failed: %s', title, archiveError))
      throw error
    }
  }

  // What a change would write to the group as it is now, or why it cannot be made. It
  // reads only the team, so updateRoom runs it to fail fast and again after its last
  // await: another change or a deleted Bot may have come in meanwhile, and `add` and
  // `remove` apply to the members the group has then.
  function planRoomChange(room, patch, actorId) {
    const byApi = actorId === API_ACTOR
    if (byApi && Object.keys(patch).some(field => !API_ROOM_FIELDS.has(field))) throw new Error('The API can only change safe group settings')
    const byMain = actorId === undefined || rt.isMain(actorId)
    const byAdmin = !byMain && rt.isAdminOf(room, actorId)
    if (!byMain && !byAdmin && !byApi) throw new Error(`Only the user, a Main Bot, or the admin of "${room.name}" can change it`)
    let members = Array.isArray(patch.members) ? [...new Set(patch.members)] : [...room.members]
    for (const member of patch.add ?? []) if (!members.includes(member)) members.push(member)
    members = members.filter(member => !(patch.remove ?? []).includes(member) && liveBot(member))
    // A group left with one Bot by a deletion can still change its other settings.
    const current = room.members.filter(member => liveBot(member))
    if (members.length !== current.length || members.some(member => !current.includes(member))) checkMembers(members)
    let admin = room.admin ?? null
    if (patch.admin !== undefined) {
      admin = patch.admin || null
      if (admin === null && byAdmin) throw new Error('Hand the admin role to another member instead of leaving the group without one')
      if (admin !== null && !members.includes(admin)) throw new Error(`${rt.botOf(admin)?.name ?? 'That Bot'} must be a member to be the admin`)
    }
    if (admin !== null && !members.includes(admin)) {
      if (byAdmin && admin === actorId) throw new Error('Hand the admin role to another member before leaving the group')
      admin = null
    }
    if (patch.mode !== undefined && !ROOM_MODES.includes(patch.mode)) throw new Error(`Reply mode must be one of ${ROOM_MODES.join(', ')}`)
    const notice = patch.notice === undefined ? undefined : cleanNotice(patch.notice)
    if ((patch.workDir !== undefined || patch.extraDirs !== undefined) && byAdmin) throw new Error(`Only the user or a Main Bot can set the folder of "${room.name}"`)
    if ((patch.section !== undefined || patch.sectionId !== undefined) && byAdmin) {
      throw new Error(`Only the user or a Main Bot can move "${room.name}" between sidebar sections`)
    }
    if (patch.section !== undefined || patch.sectionId !== undefined) {
      resolveSectionInput({ section: patch.section, sectionId: patch.sectionId }, { allowCreate: false })
    }
    // A Bot's own permissions are the user's to set, so a group's are too.
    if (patch.permission !== undefined && actorId !== undefined) throw new Error(`Only the user can set the permissions of "${room.name}"`)
    if (patch.autoApprove !== undefined) throw new Error('Choose the review permission mode instead of autoApprove')
    const permission = patch.permission === undefined ? undefined : rt.cleanRoomPermission(patch.permission)
    // The second run is the last check before the change is written, so no other change
    // can take the name in between.
    const name = patch.name === undefined ? undefined : cleanRoomName(patch.name, room.id)
    return { members, admin, name, notice, permission }
  }

  // `actorId` is the Bot asking, or undefined for the user. Returns what changed, in words.
  async function updateRoom(id, patch, actorId) {
    const asked = liveRoom(id)
    if (asked === undefined) throw new Error('Unknown group chat')
    planRoomChange(asked, patch, actorId)
    const avatar = cleanRoomAvatar(patch.avatar)
    const moving = patch.workDir !== undefined
    const workDir = moving ? await rt.cleanWorkDir(patch.workDir ?? '') : undefined
    const extraDirs = patch.extraDirs === undefined ? undefined : await rt.cleanExtraDirs(patch.extraDirs ?? [])
    const paths = [...(workDir === undefined ? [] : [workDir]), ...(extraDirs ?? [])]
    const checkFolders = paths.length > 0 ? await rt.prepareRoomFolderCheck(paths) : undefined
    const room = liveRoom(id)
    if (room === undefined) throw new Error('Unknown group chat')
    const { members, admin, name, notice, permission } = planRoomChange(room, patch, actorId)
    // The privacy check and the room write must run in the same turn.
    checkFolders?.()

    const changes = []
    const names = ids => ids.map(member => liveBot(member)?.name).filter(Boolean).join(', ')
    const added = members.filter(member => !room.members.includes(member))
    const removed = room.members.filter(member => !members.includes(member))
    if (added.length > 0) changes.push(`added ${names(added)}`)
    // A deleted Bot still listed goes without a word.
    if (names(removed) !== '') changes.push(`removed ${names(removed)}`)
    // Atomically stop coordination works/calls/waits for removed members and notify upstream
    // BEFORE dropping their group sessions.
    const coordStopPromise = removed.length > 0
      ? stopCoordWorks({
          botIds: removed,
          roomId: room.id,
          reason: 'Member was removed from the group',
          by: typeof actorId === 'string' ? actorId : 'user',
        })
      : undefined
    // A member who leaves and comes back starts from a fresh look at the log.
    const noteCleanups = []
    for (const member of removed) {
      const bot = rt.botOf(member)
      if (bot?.blocked?.roomId === room.id) delete bot.blocked
      if (room.seen) delete room.seen[member]
      rt.forgetSessionChanges?.(room.sessions?.[member])
      for (const segment of room.segments?.[member] ?? []) rt.forgetSessionChanges?.(segment.sessionId)
      noteCleanups.push(rt.dropGroupSession(room, member))
      rt.cancelMemberTasks?.(room, member, 'Member was removed from the group')
      rt.goalMemberRemoved?.(room, member)
    }
    const prevAdmin = room.admin ?? null
    room.members = members
    if (admin !== prevAdmin) changes.push(admin ? `made ${rt.botOf(admin).name} the admin` : 'removed the admin')
    room.admin = admin
    if (prevAdmin !== null && admin === null) rt.goalAdminCleared?.(room, 'no admin is assigned')
    if (patch.mode !== undefined && patch.mode !== room.mode) {
      room.mode = patch.mode
      changes.push(patch.mode === 'admin' ? 'plain messages now go to the admin first' : 'every member now replies in turn')
    }
    if (notice !== undefined && notice !== (room.notice ?? '')) {
      room.notice = notice
      changes.push(notice ? 'updated the notice' : 'cleared the notice')
    }
    if (avatar !== undefined && avatar?.image !== room.avatar?.image) {
      if (avatar === null) delete room.avatar
      else room.avatar = avatar
      changes.push(avatar === null ? 'removed the avatar' : 'updated the avatar')
    }
    // Members' group conversations move on to the folder at their next turn there;
    // the group's own Session moves the same way, now when it is idle.
    if (moving && workDir !== room.workDir) {
      delete room.folderNotice
      if (workDir === undefined) delete room.workDir
      else room.workDir = workDir
      // A member's own pick for this group gives way to the group's folder, and a
      // cleared one does not bring it back.
      delete room.memberDirs
      changes.push(workDir ? `every member now works in ${workDir} here` : 'every member works in its own folder again')
      void rt.followFolder({ roomId: room.id })
    }
    if (extraDirs !== undefined && extraDirs.join('\n') !== (room.extraDirs ?? []).join('\n')) {
      if (extraDirs.length === 0) delete room.extraDirs
      else room.extraDirs = extraDirs
      changes.push(extraDirs.length > 0 ? `every member also works in ${extraDirs.join(', ')} here` : 'removed the extra folders')
    }
    const before = room.name
    if (name !== undefined) {
      if (name !== '') {
        room.named = true
        room.name = name
      } else {
        delete room.named
      }
    }
    if (!room.named) room.name = autoRoomName(room.members)
    const title = room.name !== before ? room.name : undefined
    let sectionChange
    if (patch.section !== undefined || patch.sectionId !== undefined) {
      const nextSecId = resolveSectionInput({ section: patch.section, sectionId: patch.sectionId })
      if ((nextSecId ?? undefined) !== room.sectionId) {
        if (nextSecId === null || nextSecId === undefined) {
          delete room.sectionId
          sectionChange = 'removed it from its sidebar section'
        } else {
          room.sectionId = nextSecId
          const secName = (state.sections ?? []).find(sec => sec.id === nextSecId)?.name ?? nextSecId
          sectionChange = `moved it to section "${secName}"`
        }
        if (room.pinned === true) placePinnedInSection(room, room.sectionId ?? null)
      }
    }
    // The preset is written before its first await; the members' Sessions follow it.
    const settingPermission = permission === undefined ? undefined : rt.setRoomPermission(room, permission)
    const [changedPermission] = await Promise.all([settingPermission, rt.save()])
    if (changedPermission) {
      changes.push(permission ? `every member now works with the ${permission} permissions here` : 'every member uses its own permissions again')
    }
    if (title !== undefined) {
      changes.push(`renamed it "${title}"`)
      await retitleRoom(room)
    }
    if (sectionChange !== undefined) changes.push(sectionChange)
    if (coordStopPromise !== undefined) await coordStopPromise.catch(() => {})
    if (noteCleanups.length > 0) await Promise.allSettled(noteCleanups)
    for (const member of removed) {
      await rt.stopMemberRoomTasks?.(room.id, member, 'removed from group')
        .catch(error => rt.warn('ds-bot: stopping group tasks for removed member %s in %s failed: %s', member, room.name, error))
      await rt.reconcileStoppedRoomTask?.(room.id, member)
        .catch(error => rt.warn('ds-bot: reconciling group batch for removed member %s in %s failed: %s', member, room.name, error))
    }
    if (added.length > 0 || removed.length > 0) await rt.selectRoomSession?.(rt.sessionOfRoom(room), room)
    return { room, changes }
  }

  async function deleteRoom(id) {
    const room = rt.roomOf(id)
    if (room === undefined) throw new Error('Unknown group chat')
    if (deletingRooms.has(room.id)) throw new Error('Unknown group chat')
    deletingRooms.add(room.id)
    try {
      rt.syncScopedTools?.()
      return await deleteRoomInner(room)
    } finally {
      deletingRooms.delete(room.id)
      if (rt.roomOf(room.id) !== undefined) rt.syncScopedTools?.()
    }
  }

  // Tracks Session ids discovered for a room across failed/retried `deleteRoom` attempts
  // (e.g. a historical member segment removed from `room.segments` by a concurrent
  // `deleteBot` while the first `deleteRoom` failed on an archive EIO). Cleared only
  // once `deleteRoom` durably commits and finishes archiving every Session.
  const pendingDeleteRoomSessions = new Map()
  const rememberDeleteRoomSessions = (roomId, sids) => {
    let remembered = pendingDeleteRoomSessions.get(roomId)
    if (remembered === undefined) {
      remembered = new Set()
      pendingDeleteRoomSessions.set(roomId, remembered)
    }
    for (const sid of sids) {
      if (typeof sid === 'string' && sid !== '') remembered.add(sid)
    }
    return remembered
  }

  async function deleteRoomInner(room) {
    // Fence the deletion with the current team write lease up front: a read-only host
    // or one that lost the state lock must fail before archiving any Session or
    // touching durable state.
    let writeLease
    if (rt.hasLoaded?.() === true && typeof rt.teamWriteLease === 'function' && typeof rt.assertTeamWriteLease === 'function') {
      writeLease = rt.teamWriteLease()
      rt.assertTeamWriteLease(writeLease)
    }
    // Snapshot every Session the room currently names synchronously BEFORE the first
    // `await`, and persist it in `pendingDeleteRoomSessions` across retries: a concurrent
    // `deleteBot` can run `dropGroupSession(room, botId)` while `forgetRoomReports`
    // awaits and strip `room.segments[botId]`; if the first `deleteRoom` then hits an
    // archive EIO, the retry still knows about and archives every historical segment.
    const collectCurrentRoomSessionIds = () => [
      rt.sessionOfRoom(room),
      ...(room.parts ?? []).map(segment => segment?.sessionId),
      ...Object.values(room.sessions ?? {}),
      ...Object.values(room.segments ?? {}).flat().map(segment => segment?.sessionId),
      ...(Array.isArray(room.pendingArchiveSessions) ? room.pendingArchiveSessions : []),
    ].filter(sessionId => typeof sessionId === 'string' && sessionId !== '')
    const rememberedSids = rememberDeleteRoomSessions(room.id, collectCurrentRoomSessionIds())
    const collectRoomSessionIds = () => {
      for (const sid of collectCurrentRoomSessionIds()) rememberedSids.add(sid)
      return new Set(rememberedSids)
    }
    // Settle pending roomReports with their rich deletion notice BEFORE sweeping remaining
    // coordination works so `forgetRoomReports` still finds every open report.
    await rt.forgetRoomReports?.(room).catch(error => rt.warn('ds-bot: settling reports of deleted group %s failed: %s', room.name, error))
    // Atomically stop all coordination works/calls/waits tied to this group and notify upstream.
    await stopCoordWorks({ roomId: room.id, reason: `Group "${room.name}" was deleted before it finished.`, by: 'roster:deleteRoom' })
    await rt.stopRoomTasks?.(room.id, 'group deleted')
      .catch(error => rt.warn('ds-bot: stopping tasks of deleted group %s failed: %s', room.name, error))
    // Archive every Session of the group BEFORE anything is deleted from the state,
    // looping to a fixed point: a concurrent part switch or segment move publishes new
    // Sessions onto the room record while an archive awaits, and a snapshot taken once
    // would commit the deletion without ever archiving them. Archiving with
    // stopActivity drops the armed scheduled tasks a part move can leave on an old
    // Session; doing it only after the room record is gone (or worse, swallowing its
    // failure) orphans those tasks forever: they keep firing into a group nothing can
    // delete anymore, because a retried deleteRoom would report the group unknown. A
    // Session already gone from DSH resolves as archived (the delete stays idempotent);
    // every other failure rejects the deletion here, while the room record is still
    // whole — and its memory still live — so the caller can retry safely. The loop
    // converges: every pass either archives at least one new Session or ends it.
    const archiveIds = new Set()
    const sessionStateMaps = () => [
      state.switching,
      state.questions,
      state.views,
      state.resolvedViews,
      state.closedCards,
      state.closedCardSeqs,
      state.exchangeTurns,
    ].filter(Boolean)
    let committedSids = new Set()
    const removeRoomFromState = (sids = committedSids) => {
      // The canonical id keys the room everywhere: `roomOf` also resolves the group's
      // current Session id, so the raw argument can be a Session id whose `delete` and
      // ledger drop would silently miss the room.
      delete state.rooms[room.id]
      for (const bot of Object.values(state.bots)) {
        if (bot.blocked?.roomId === room.id) delete bot.blocked
      }
      for (const map of sessionStateMaps()) {
        for (const sid of sids) delete map[sid]
      }
    }
    const stageDelete = (currentSids) => {
      committedSids = currentSids
      const savedRoom = Object.hasOwn(state.rooms, room.id) ? state.rooms[room.id] : undefined
      const savedBlocks = Object.values(state.bots).filter(bot => bot.blocked?.roomId === room.id).map(bot => [bot, bot.blocked])
      const savedEntries = []
      for (const map of sessionStateMaps()) {
        for (const sid of committedSids) {
          if (Object.hasOwn(map, sid)) savedEntries.push([map, sid, map[sid]])
        }
      }
      const savedRequests = []
      const now = Date.now()
      for (const requests of Object.values(state.secretRequests ?? {})) {
        if (!Array.isArray(requests)) continue
        for (const request of requests) {
          if (request?.roomId !== room.id || !committedSids.has(request.sessionId)
            || (request.status !== 'pending' && request.answerPending !== true)) continue
          savedRequests.push([
            request,
            request.status,
            request.settledAt,
            Object.hasOwn(request, 'answerPending'),
            request.answerPending,
          ])
          request.status = 'canceled'
          request.settledAt = now
          delete request.answerPending
        }
      }
      removeRoomFromState(committedSids)
      return () => {
        if (savedRoom !== undefined) state.rooms[room.id] = savedRoom
        for (const [bot, blocked] of savedBlocks) {
          if (bot.blocked === undefined) bot.blocked = blocked
        }
        for (const [map, sid, value] of savedEntries) map[sid] = value
        for (const [request, status, settledAt, hadAnswerPending, answerPending] of savedRequests) {
          request.status = status
          if (settledAt === undefined) delete request.settledAt
          else request.settledAt = settledAt
          if (hadAnswerPending) request.answerPending = answerPending
          else delete request.answerPending
        }
      }
    }
    const retryStageError = Object.assign(new Error('New room session appeared before deletion commit'), { retryStage: true })
    let committed = false
    // Combined fixed-point archive + transactional state commit loop:
    // 1. Archive every Session currently named by `room` (rejecting on any archive I/O
    //    error while the room is still intact in memory and on disk).
    // 2. Enter `store.js`'s serialized `writing` queue under `lease: writeLease`. Right
    //    inside `stage` — synchronously at the head of `writing`, AFTER any earlier
    //    queued part-switch commit and BEFORE any disk write — re-verify that every
    //    Session on `room` is already in `archiveIds`. If a concurrent part switch
    //    published a fresh Session while we awaited `writing`, abort the write before
    //    touching disk and loop back to archive the new Session first.
    for (;;) {
      let archiveFailure
      for (;;) {
        const pending = [...collectRoomSessionIds()].filter(sessionId => !archiveIds.has(sessionId))
        if (pending.length === 0) break
        for (const sid of pending) {
          if (writeLease !== undefined) rt.assertTeamWriteLease(writeLease)
          archiveIds.add(sid)
          try {
            await ctx.workspaceRegistry.archiveSession(sid, { stopActivity: true })
          } catch (error) {
            if (error?.name === 'WorkspaceUnknownSessionError') continue
            archiveFailure ??= error
          }
        }
      }
      if (archiveFailure !== undefined) throw archiveFailure
      if (writeLease !== undefined) rt.assertTeamWriteLease(writeLease)
      committedSids = collectRoomSessionIds()
      try {
        const assertNoUnarchivedRoomSessions = () => {
          const currentSids = collectRoomSessionIds()
          for (const sid of currentSids) {
            if (!archiveIds.has(sid)) throw retryStageError
          }
          return currentSids
        }
        await rt.save({
          required: true,
          lease: writeLease,
          beforeCommit: assertNoUnarchivedRoomSessions,
          stage: () => stageDelete(assertNoUnarchivedRoomSessions()),
          commit: () => {
            committed = true
            removeRoomFromState(committedSids)
          },
        })
        break
      } catch (error) {
        if (error === retryStageError) continue
        throw error
      }
    }
    if (!committed) removeRoomFromState(committedSids)

    // The room removal is now durable on disk and committed in memory. Capture what
    // `archiveGroupMemory` needs before `dropGroupSession` empties `room.sessions` and
    // `room.segments`, then tear down runtime state and archive live group memory.
    const allSessionIds = new Set([...committedSids, ...collectRoomSessionIds()])
    const roomForMemory = {
      ...room,
      parts: [...(room.parts ?? [])],
      sessions: { ...room.sessions },
      segments: Object.fromEntries(Object.entries(room.segments ?? {}).map(([botId, segments]) => [botId, [...(segments ?? [])]])),
    }
    const memberSegments = Object.values(room.segments ?? {}).flat().map(segment => segment?.sessionId).filter(Boolean)
    const partIds = (room.parts ?? []).map(segment => segment?.sessionId).filter(Boolean)
    const roomSessions = new Set([rt.sessionOfRoom(room), ...partIds].filter(Boolean))
    const noteCleanups = []
    for (const botId of new Set([...Object.keys(room.sessions ?? {}), ...Object.keys(room.segments ?? {})])) {
      rt.forgetSessionChanges?.(room.sessions?.[botId])
      for (const segment of room.segments?.[botId] ?? []) rt.forgetSessionChanges?.(segment.sessionId)
      noteCleanups.push(rt.dropGroupSession(room, botId))
    }
    if (partIds.length > 0) noteCleanups.push(rt.deleteSegmentNotes?.(partIds))
    const releaseRetains = [...roomSessions].map(sid => rt.retainLocalAgentSession?.(sid))
    try {
      for (const sid of roomSessions) {
        rt.forgetSessionParts?.(sid, { keepLocalAgentBinding: true })
        rt.forgetSessionTurn?.(sid)
        rt.forgetHeldSteps?.(sid)
        rt.forgetSessionModel?.(sid)
      }
      rt.roomInbox.delete(room.id)
      rt.dropGroupLines(room.id)
      for (const entry of [...roomDeleteHooks]) noteCleanups.push(Promise.resolve().then(() => entry.hook(room.id)))
      await Promise.allSettled(noteCleanups)
      await rt.purgeRemovedRoomTombstones?.().catch(error => rt.warn('ds-bot: could not purge room vault history: %s', error?.code ?? error?.name))
      await rt.archiveGroupMemory(roomForMemory)
      // Drain any `restoreCurrent()` batch that was already in flight before
      // `deleteRoom()` marked the room deleting, so an already-dispatched
      // `unarchiveSession` on a serial registry finishes BEFORE our final re-archive.
      await rt.waitForRestore?.()
      // While the pre-delete archives above awaited, a concurrent save() may have run
      // restoreCurrent() and un-archived one of these Sessions — the room record was
      // still in the state, so it looked current. With the record gone and any prior
      // restore batch drained, this idempotent pass finishes what the race undid.
      for (const sid of allSessionIds) {
        await ctx.workspaceRegistry.archiveSession(sid, { stopActivity: true }).catch((error) => {
          if (error?.name !== 'WorkspaceUnknownSessionError') {
            rt.warn('ds-bot: group chat %s Session %s not re-archived: %s', room.name, sid, error)
          }
        })
      }
      for (const sid of new Set([...roomSessions, ...memberSegments])) {
        rt.releaseSession?.(sid, { reason: 'room-deleted' })
      }
      pendingDeleteRoomSessions.delete(room.id)
    } finally {
      for (const release of releaseRetains) release?.()
    }
  }

  // The shared to-do list of a group lives on the room, so every member reads the same
  // list and deleting the group deletes it with the rest of the room.
  async function addRoomTodo(id, text, by) {
    const room = liveRoom(id)
    if (room === undefined) throw new Error('Unknown group chat')
    const clean = String(text ?? '').replace(/\s+/g, ' ').trim()
    if (clean === '') throw new Error('Write the to-do first.')
    if (clean.length > ROOM_TODO_TEXT_MAX) throw new Error(`Keep a to-do under ${ROOM_TODO_TEXT_MAX} characters.`)
    const todos = room.todos ??= []
    if (todos.length >= ROOM_TODO_MAX) throw new Error(`The shared to-do list is full (${ROOM_TODO_MAX}). Remove one or clear the completed items.`)
    const item = { id: randomUUID(), text: clean, done: false, createdAt: Date.now(), ...(by ? { createdBy: by } : {}) }
    todos.push(item)
    await rt.save()
    return item
  }

  // Without `done` the item flips; ticking twice is not an error, so two members can
  // act on the same row without a race.
  async function setRoomTodoDone(id, todoId, done, by) {
    const room = liveRoom(id)
    if (room === undefined) throw new Error('Unknown group chat')
    const item = (room.todos ?? []).find(entry => entry.id === todoId)
    if (item === undefined) throw new Error('That to-do is no longer on the list.')
    const next = done === undefined ? item.done !== true : done === true
    if (item.done !== next) {
      item.done = next
      if (next) {
        item.doneAt = Date.now()
        if (by) item.doneBy = by
      } else {
        delete item.doneAt
        delete item.doneBy
      }
      await rt.save()
    }
    return item
  }

  async function removeRoomTodo(id, todoId) {
    const room = liveRoom(id)
    if (room === undefined) throw new Error('Unknown group chat')
    const todos = room.todos ?? []
    const index = todos.findIndex(entry => entry.id === todoId)
    if (index === -1) throw new Error('That to-do is no longer on the list.')
    const [item] = todos.splice(index, 1)
    await rt.save()
    return item
  }

  // Open rows stay. A full list is unblocked by dropping the completed ones, or by
  // removing a single row, and nothing is discarded on its own.
  async function clearDoneRoomTodos(id) {
    const room = liveRoom(id)
    if (room === undefined) throw new Error('Unknown group chat')
    const todos = room.todos ?? []
    const removed = []
    let index = 0
    while (index < todos.length) {
      if (todos[index].done === true) removed.push(todos.splice(index, 1)[0])
      else index += 1
    }
    if (removed.length > 0) await rt.save()
    return removed
  }

  // The first Main Bot is the sidebar tile. `replace` gives a Main Bot's place to
  // another Bot in one step, so the team never has none; `primary` moves a Bot to the
  // front and keeps the others.
  async function setMain(id, main, { primary = false, replace } = {}) {
    const bot = liveBot(id)
    if (bot === undefined) throw new Error('Unknown Bot')
    if (main && bot.private === true) throw new Error(`${bot.name} is private, so it cannot be a Main Bot`)
    const others = state.mainBotIds.filter(other => other !== id)
    let next
    if (!main) {
      if (!rt.isMain(id)) return
      if (others.length === 0) throw new Error('The team needs at least one Main Bot')
      next = others
    } else if (replace !== undefined && replace !== id) {
      const at = others.indexOf(replace)
      if (at === -1) throw new Error('Only a Main Bot can be replaced')
      next = others.with(at, id)
    } else if (primary) {
      next = [id, ...others]
    } else {
      next = rt.isMain(id) ? state.mainBotIds : [...others, id]
    }
    // The sidebar shows every Main Bot, so a hidden Bot would vanish again once demoted.
    if (main) delete bot.hidden
    // A held setup greeting says "you are the Main Bot"; it must not go out after demotion.
    for (const other of state.mainBotIds.filter(other => !next.includes(other))) {
      if (rt.botOf(other)?.kickoff?.main) delete rt.botOf(other).kickoff
    }
    state.mainBotIds = next
    if (next[0] && state.bots[next[0]]) {
      delete state.bots[next[0]].sectionId
      delete state.bots[next[0]].pinOrder
    }
    await rt.save()
  }

  async function deleteBot(id) {
    const bot = liveBot(id)
    if (bot === undefined) throw new Error('Unknown Bot')
    if (rt.isMain(id)) throw new Error('A Main Bot cannot be deleted; remove its Main Bot role first')
    deleting.add(id)
    try {
      sentKickoffs.delete(id)
      clearPresetWarnings(id)
      for (const entry of [...botDeleteHooks]) await entry.hook(id)
      // Atomically stop all coordination works/calls/waits for this Bot and notify upstream
      // BEFORE releasing turns, dropping state, or archiving Sessions.
      // #3975-R3/P1-1: pass the deleted Bot's id down the whole cascade so the zombie
      // re-anchor in `settleWork` skips exactly THIS Bot's works (its foreground would
      // belong to a dead roster entry) while cascade-stopped children of other, living
      // bots still re-anchor their reports normally.
      await stopCoordWorks({ botId: id, reason: `${bot.name} was deleted from the team before it could finish.`, by: 'roster:deleteBot', deletingBotId: id })
      rt.forgetBotTasks?.(bot)
      rt.forgetBotPermissions?.(id)
      // Before the Bot and its group Sessions leave the state, which the archive reads.
      const archived = rt.archiveBotMemory(id)
      const current = rt.chatOf(id)
      // Questions and exchange turns are kept per Session, so every part of the chat is cleared.
      const parts = new Set([id, current, ...(bot.segments ?? []).map(segment => segment.sessionId), ...openSessions(bot)])
      // `archiving` stands until the archive's path is known: the memory may already be
      // there, and no region of its own closes it yet.
      const closedArchive = bot.private === true ? {
        id: bot.id,
        name: bot.name,
        ...(bot.workDir === undefined ? {} : { workDir: bot.workDir }),
        sessionIds: [...parts, ...rt.groupSessionsOf(id), ...retiredTaskSessionIds(bot)],
        archiving: true,
      } : undefined
      await rt.releaseBot(id, [...parts, ...rt.groupSessionsOf(id)])
      const releaseRetains = bot.private === true
        ? []
        : [...parts].map(part => rt.retainLocalAgentSession?.(part))
      try {
        if (closedArchive !== undefined) state.privateArchives = [...(state.privateArchives ?? []).filter(entry => entry.id !== id), closedArchive]
        delete state.bots[id]
        rt.forgetBotRequests?.(id)
        rt.dropBotLedgers?.(id)
        const noteCleanups = [rt.deleteSegmentNotes?.([...parts])]
        // The shared capability list is the user's and keeps its items; only a
        // still-unapproved local MCP this Bot alone asked for leaves with it.
        const orphanCleanup = rt.dropOrphanCapabilities?.(bot)
        if (orphanCleanup !== undefined) noteCleanups.push(orphanCleanup)
        for (const part of parts) {
          delete state.questions[part]
          if (state.views !== undefined) delete state.views[part]
          if (state.resolvedViews !== undefined) delete state.resolvedViews[part]
          if (state.closedCards !== undefined) delete state.closedCards[part]
          if (state.closedCardSeqs !== undefined) delete state.closedCardSeqs[part]
          delete state.exchangeTurns[part]
          delete state.switching[part]
          rt.forgetSessionChanges?.(part)
          rt.forgetSessionParts?.(part, { keepLocalAgentBinding: bot.private !== true })
          rt.forgetSessionTurn?.(part)
          rt.forgetHeldSteps?.(part)
          rt.forgetSessionModel?.(part)
        }
        const touched = []
        for (const room of Object.values(state.rooms)) {
          const rememberIfDeleting = () => {
            if (!deletingRooms.has(room.id)) return
            const droppedSids = [
              room.sessions?.[id],
              ...(room.segments?.[id] ?? []).map(segment => segment?.sessionId),
            ].filter(sessionId => typeof sessionId === 'string' && sessionId !== '')
            if (droppedSids.length === 0) return
            rememberDeleteRoomSessions(room.id, droppedSids)
            // Persist alongside `deleteBot`'s state.json commit so even a host restart
            // before `deleteRoom` retries still archives every stripped member segment.
            room.pendingArchiveSessions = [...new Set([
              ...(Array.isArray(room.pendingArchiveSessions) ? room.pendingArchiveSessions : []),
              ...droppedSids,
            ])]
          }
          if (!room.members.includes(id)) {
            if (room.sessions?.[id] !== undefined || room.segments?.[id] !== undefined) {
              rememberIfDeleting()
              noteCleanups.push(rt.dropGroupSession(room, id))
            }
            continue
          }
          const wasAdmin = room.admin === id
          room.members = room.members.filter(member => member !== id)
          if (wasAdmin) {
            room.admin = null
            rt.goalAdminCleared?.(room, 'the admin was deleted')
          }
          rt.goalMemberRemoved?.(room, id)
          rt.cancelMemberTasks?.(room, id, 'Bot was deleted')
          rt.forgetSessionChanges?.(room.sessions?.[id])
          for (const segment of room.segments?.[id] ?? []) rt.forgetSessionChanges?.(segment.sessionId)
          rememberIfDeleting()
          noteCleanups.push(rt.dropGroupSession(room, id))
          touched.push(room)
        }
        await Promise.allSettled(noteCleanups)
        await rt.forgetBotRoomReports?.(id, touched)
          .catch(error => rt.warn('ds-bot: cleaning group reports for deleted Bot %s failed: %s', bot.name, error))
        await followMemberNames(touched)
        await rt.forgetBotSecrets(id)
        const archivePath = await archived
        if (closedArchive !== undefined) {
          // No path means nothing was moved: a memory that stayed in place is a region already.
          if (archivePath !== undefined) closedArchive.archivePath = archivePath
          delete closedArchive.archiving
        }
        const failed = await saveForDelete()
        for (const room of touched) await rt.selectRoomSession?.(rt.sessionOfRoom(room), room)
        // Same as deleteRoom: stopActivity removes the Session's armed scheduled tasks.
        // Past parts are archived too: a part move can leave tasks on the old Session,
        // which otherwise stays armed and invisible. Already-archived ids are a no-op.
        for (const part of parts) {
          await ctx.workspaceRegistry.archiveSession(part, { stopActivity: true })
            .catch(error => rt.warn('ds-bot: Bot %s not archived: %s', bot.name, error))
          rt.releaseSession?.(part, { reason: 'bot-deleted' })
        }
        if (failed !== undefined) throw failed
      } finally {
        for (const release of releaseRetains) release?.()
      }
    } finally {
      deleting.delete(id)
    }
  }

  // A deletion whose save fails stays in memory, and the next save writes it, so its
  // Sessions are stopped anyway: left armed, their scheduled tasks would keep running
  // with nothing in the team to show or delete them. Only a host that lost the team
  // to another dsh keeps them, since the other host's copy still has them.
  async function saveForDelete() {
    try {
      await rt.save({ required: true })
      return undefined
    } catch (error) {
      if (error?.code === 'ELOCKLOST' || rt.readOnly() !== undefined) throw error
      return error
    }
  }

  async function bootstrap() {
    await rt.load()
    void rt.syncModels()
    if (state.mainBotIds.some(id => rt.botOf(id))) return
    // Brand-new installs with no persisted team record the current version silently
    // so first-run onboarding is not interrupted by an upgrade release-notes dialog.
    if (!rt.hasExistingTeamData?.() && state.lastSeenVersion === undefined) {
      const current = rt.currentReleaseVersion?.()
      if (current) state.lastSeenVersion = current
    }
    // Only the team's first Main Bot is stored as the DeepSeek whale; other Bots get a
    // look from their id, and a Bot made Main Bot later keeps its own.
    bootstrapping ??= createBot({ name: defaults.mainName, role: defaults.mainRole, main: true, color: 'deepseek', avatar: { shape: 'whale' }, pickModel: true })
      .finally(() => { bootstrapping = null })
    await bootstrapping
  }

  Object.assign(rt, {
    agentPresetCatalog,
    checkedPreset,
    // Reverse install order (side before BTW) matches the old delete wrappers.
    onBotDelete: (hook) => {
      const entry = { hook }
      botDeleteHooks.unshift(entry)
      let active = true
      return () => {
        if (!active) return
        active = false
        const idx = botDeleteHooks.indexOf(entry)
        if (idx >= 0) botDeleteHooks.splice(idx, 1)
      }
    },
    onBotUpdate: (hook) => {
      const entry = { hook }
      botUpdateHooks.push(entry)
      let active = true
      return () => {
        if (!active) return
        active = false
        const idx = botUpdateHooks.indexOf(entry)
        if (idx >= 0) botUpdateHooks.splice(idx, 1)
      }
    },
    onRoomDelete: (hook) => {
      const entry = { hook }
      roomDeleteHooks.unshift(entry)
      let active = true
      return () => {
        if (!active) return
        active = false
        const idx = roomDeleteHooks.indexOf(entry)
        if (idx >= 0) roomDeleteHooks.splice(idx, 1)
      }
    },
    ensureWorkspace, keepTeamFolder, createSession, createBot, duplicateBot, updateBot, setFlags,
    agentPresetRows, agentPresetFits: presetFits, botPresetOf, resolveOwnedPreset, presetProblem,
    saveSection, reorderSections, reorderPinned, deleteSection, deleteEmptySection, sectionEntryCounts,
    roomBusy, autoRoomName, retitleRoom, createRoom, updateRoom, deleteRoom, deletingBots: deleting, deletingRooms,
    addRoomTodo, setRoomTodoDone, removeRoomTodo, clearDoneRoomTodos,
    setMain, deleteBot, bootstrap, releaseKickoff, greetingOut, holdKickoffAgain, clearSentKickoff, userWrote, userAnswered,
  })
}
