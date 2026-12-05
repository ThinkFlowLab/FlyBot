// The DSH Agent: a team's one plain dsh entry, listed beside the Bots but not one of
// them. Its Sessions are ordinary root Sessions in the DS Bot workspace, so they get
// the whole dsh conversation surface and none of the team tools.
import { randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import { AGENT_NAME, AGENT_SESSION_TITLE_MAX } from './constants.js'

export function install(rt) {
  const { ctx, state } = rt

  /** @type {Map<string, string>} Session id -> DSH Agent record id. */
  const sessionIndex = new Map()
  // store.js calls this from indexSessions after every adopt and save.
  rt.indexAgents = () => {
    sessionIndex.clear()
    for (const agent of Object.values(state.agents)) {
      for (const sessionId of agent.sessions ?? []) sessionIndex.set(sessionId, agent.id)
    }
  }
  // The DSH Agent a Session belongs to; Bot and group Sessions get undefined.
  const agentOf = sessionId => state.agents[sessionIndex.get(sessionId)]
  // A DSH Agent by id, for the windows that page its Sessions.
  const agentById = agentId => rt.own(state.agents, agentId)

  const writeCheck = () => {
    const readOnly = rt.readOnly()
    if (readOnly !== undefined) throw new Error(readOnly)
  }
  const record = (agentId) => {
    const agent = rt.own(state.agents, agentId)
    if (agent === undefined) throw new Error('Unknown DSH Agent')
    return agent
  }

  async function createAgentSession(agentId, workspaceId, agentPreset, workDir) {
    writeCheck()
    const agent = record(agentId)
    // A known workspace id or explicit working directory wins; anything else gets the team's own.
    let target
    if (typeof workDir === 'string') {
      const cleaned = workDir.trim() === '' ? undefined : await rt.cleanWorkDir(workDir)
      if (cleaned !== undefined) {
        const ws = await ctx.workspaceRegistry.resolveByPath(cleaned)
          ?? await ctx.workspaceRegistry.create(cleaned, basename(cleaned) || 'DS Bot')
        target = ws.id
      } else {
        target = await rt.ensureWorkspace()
      }
    } else {
      target = typeof workspaceId === 'string' && ctx.workspaceRegistry.get(workspaceId)
        ? workspaceId
        : await rt.ensureWorkspace()
    }
    const preset = typeof agentPreset === 'string' && agentPreset.trim() !== '' && agentPreset.trim().length <= 128
      ? agentPreset.trim()
      : undefined
    const { sessionId } = await (rt.createManagedSession ?? ctx.sessionController.create.bind(ctx.sessionController))({
      workspaceId: target,
      ...(preset ? { agentPreset: preset } : {}),
    })
    agent.sessions.push(sessionId)
    await rt.save()
    return sessionId
  }

  async function forkAgentSession(sessionId, { atSeq } = {}) {
    writeCheck()
    const agent = agentOf(sessionId)
    if (agent === undefined) throw new Error('Session does not belong to the DSH Agent')
    const doFork = rt.forkManagedSession ?? (typeof ctx.sessionController?.fork === 'function' ? req => ctx.sessionController.fork(req) : undefined)
    if (doFork === undefined) throw new Error('Session fork is not available on this host')
    const req = {
      sessionId,
      ...(Number.isSafeInteger(atSeq) && atSeq >= 0 ? { atSeq } : {}),
    }
    const res = await doFork(req)
    const forkedId = typeof res === 'string' ? res : res?.sessionId
    if (typeof forkedId !== 'string' || forkedId === '') {
      throw new Error('Failed to fork session')
    }
    if (!agent.sessions.includes(forkedId)) agent.sessions.push(forkedId)
    await rt.save()
    return { sessionId: forkedId, agentId: agent.id }
  }

  // A root Session the user opened from a DSH Agent page (the hero's workspace
  // picker or a fork) is adopted into the same Agent: it keeps dsh's surface and
  // the team tools stay hidden.
  async function adoptAgentSession(agentId, sessionId) {
    writeCheck()
    const agent = record(agentId)
    if (agent.sessions.includes(sessionId)) return sessionId
    if (rt.readSessionHeader !== undefined && (ctx.get?.('sessionPersistence') !== undefined || ctx.get?.('sessionQuery') !== undefined)) {
      const header = await rt.readSessionHeader(sessionId)
      if (header?.id !== sessionId || header?.cwd === undefined) {
        throw Object.assign(new Error(`session "${sessionId}" not found`), { code: 'session/not-found' })
      }
      if (header.origin === 'subagent') {
        throw Object.assign(new Error(`session "${sessionId}" is a subagent session; use subagent delivery`), { code: 'session/subagent-owned' })
      }
    } else {
      await rt.resolveAgent(sessionId)
    }
    const owned = rt.selfOf(sessionId) !== undefined || rt.botOf(sessionId) !== undefined
      || rt.roomOf(sessionId) !== undefined || agentOf(sessionId) !== undefined
    if (owned) throw new Error('Session already belongs to the team')
    agent.sessions.push(sessionId)
    await rt.save()
    return sessionId
  }

  async function addAgent(agentPreset) {
    writeCheck()
    if (Object.keys(state.agents).length > 0) throw new Error('The team already has a DSH Agent')
    const agent = { id: randomUUID(), name: AGENT_NAME, sessions: [], createdAt: Date.now() }
    state.agents[agent.id] = agent
    try {
      await createAgentSession(agent.id, undefined, agentPreset)
    } catch (error) {
      // The first Session may already be created and saved: archive it and
      // persist the rollback, or the Agent returns on restart with its team
      // tools never denied.
      const createdSessions = [...agent.sessions]
      delete state.agents[agent.id]
      for (const sessionId of createdSessions) await ctx.workspaceRegistry.archiveSession(sessionId).catch(() => {})
      await rt.save().catch(() => {})
      throw error
    }
    return agent
  }

  // A Session another plugin deleted outright is already gone: archiving it either
  // wrote it before (resolving without a write) or cannot find it at all. Only that
  // definite miss for this exact Session may drop the reference; an active Session, a
  // storage fault, or a miss naming another Session stays a failure, so the reference
  // and its tool restriction stay retryable.
  const alreadyGone = (error, sessionId) => error?.name === 'WorkspaceUnknownSessionError'
    && error?.sessionId === sessionId

  async function archiveAgentSession(agentId, sessionId) {
    writeCheck()
    const agent = record(agentId)
    if (!agent.sessions.includes(sessionId)) throw new Error('Session does not belong to the DSH Agent')
    // Archive first: the Session leaves the Agent only once it is actually gone,
    // so a failed archive stays retryable and keeps its tool restriction.
    try {
      await ctx.workspaceRegistry.archiveSession(sessionId)
    } catch (error) {
      if (!alreadyGone(error, sessionId)) throw error
    }
    agent.sessions = agent.sessions.filter(id => id !== sessionId)
    await rt.save()
    rt.releaseSession?.(sessionId, { reason: 'agent-archived' })
  }

  // A permanent delete by another plugin leaves a reference whose Session can never
  // be opened or archived again. The session manager reports a completed physical
  // delete on its own event (not a dsh teardown signal: a plain close or unload is
  // not a deletion), and this window drops the reference so the sidebar loses it
  // too. Without such a plugin the listener never runs; an older dangling reference
  // is still cleared by the archive action above.
  ctx.on('session-manager/session-deleted', async ({ sessionId } = {}) => {
    if (typeof sessionId !== 'string' || sessionId === '') return
    await rt.load()
    const agent = Object.values(state.agents).find(item => item.sessions?.includes(sessionId))
    if (agent === undefined) return
    writeCheck()
    const position = agent.sessions.indexOf(sessionId)
    agent.sessions = agent.sessions.filter(id => id !== sessionId)
    try {
      // The deletion already happened elsewhere, so the reference must not come
      // back after a restart: this write has to land.
      await rt.save({ required: true })
    } catch (error) {
      // The write did not land: keep the reference so the archive action or a
      // later attempt can still clear it, rather than forgetting it in this window.
      // The failed save had already re-indexed the state without this Session, so
      // rebuild the Agent index after putting the reference back: until the next
      // save or adopt, rt.agentOf must still see an owned Agent Session, or every
      // window treats it as a Session no Agent owns.
      if (state.agents[agent.id] === agent && !agent.sessions.includes(sessionId)) {
        agent.sessions.splice(Math.min(position, agent.sessions.length), 0, sessionId)
      }
      rt.indexAgents()
      throw error
    }
  })

  async function renameAgentSession(agentId, sessionId, title) {
    writeCheck()
    const agent = record(agentId)
    if (!agent.sessions.includes(sessionId)) throw new Error('Session does not belong to the DSH Agent')
    const clean = String(title ?? '').trim()
    if (clean === '') throw new Error('A session needs a title')
    await (rt.withSessionLease ?? ((_id, fn) => fn()))(sessionId, async () => {
      const agent_ = await rt.resolveAgent(sessionId)
      await ctx.sessionTitle.rename(agent_.session, clean.slice(0, AGENT_SESSION_TITLE_MAX))
    })
  }

  async function removeAgent(agentId) {
    writeCheck()
    const agent = record(agentId)
    const sessions = [...agent.sessions]
    const kept = []
    let failure
    for (const sessionId of sessions) {
      try {
        await ctx.workspaceRegistry.archiveSession(sessionId)
      } catch (error) {
        // A Session deleted outside dsh is already gone; it must not keep the
        // whole Agent alive forever.
        if (alreadyGone(error, sessionId)) continue
        failure ??= error
        kept.push(sessionId)
      }
    }
    // What could not be archived stays with the Agent, so it keeps its tool
    // restriction and the removal can be retried from the same place.
    const archivedIds = sessions.filter(id => !kept.includes(id))
    if (kept.length > 0) {
      agent.sessions = kept
      await rt.save()
      for (const sessionId of archivedIds) rt.releaseSession?.(sessionId, { reason: 'agent-archived' })
      throw failure
    }
    delete state.agents[agentId]
    await rt.save()
    for (const sessionId of archivedIds) rt.releaseSession?.(sessionId, { reason: 'agent-removed' })
  }

  Object.assign(rt, { agentOf, agentById, addAgent, createAgentSession, adoptAgentSession, archiveAgentSession, renameAgentSession, forkAgentSession, removeAgent })
}
