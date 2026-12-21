// Desktop-only lazy proxy for `app/ui/src/classic-adapter.js` so Classic Agent CRUD
// and session-control RPC orchestration stay out of the Bot-mode cold-start bundle.
import { chatOfSession } from '../../../../ds-bot/src/client/draft-keep.js'
import { activityTime } from '../../../../ds-bot/src/shared/conversation-order.js'
import { createChunkLoader } from '../retryable-lazy.js'

const loadClassicAdapterChunk = createChunkLoader(
  () => import('../classic-adapter.js'),
  /\/classic-adapter(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

let cachedModule = null
let inflightModule = null
let loadAttempt = 0

function loadClassicAdapterModule() {
  if (cachedModule !== null) return Promise.resolve(cachedModule)
  if (inflightModule === null) {
    const attempt = loadAttempt
    inflightModule = loadClassicAdapterChunk(attempt)
      .catch(() => loadClassicAdapterChunk(attempt + 1))
      .then((mod) => {
        cachedModule = mod
        return mod
      })
      .catch((err) => {
        loadAttempt = attempt + 2
        throw err
      })
      .finally(() => {
        inflightModule = null
      })
  }
  return inflightModule
}

const AGENT_METHODS = [
  'addAgent',
  'openAgent',
  'newAgentSession',
  'archiveAgentSession',
  'renameAgentSession',
  'forkSession',
  'removeAgent',
]

const EXTRA_METHODS = [
  'stopAgent',
  'stopSubagent',
  'setClassicWorkDir',
  'createClassicSession',
  'startPresetCreator',
  'refreshClassicSessions',
  'sessionControls',
  'selectSessionModel',
  'setSessionPermission',
  'sessionCommands',
  'runSessionCommand',
  'sessionSkills',
  'sessionFiles',
  'recordSessionFeedback',
  'answerUserQuestion',
  'dismissUserQuestion',
  'holdUserQuestion',
  'updateSessionQueue',
  'steerSessionQueue',
  'sendSessionQueue',
]

export function createClassicAdapter(options) {
  const { store, sessionStore, nav } = options
  const { roster, ui, surface } = store
  const { sessions, shown } = sessionStore

  let lastTeamSession = null
  let lastAgentSession = null
  let real = null
  let initPromise = null
  let navEpoch = 0

  const readNavSeq = () => (
    typeof nav?.navSeq === 'function'
      ? nav.navSeq()
      : (typeof nav?.actions?.navSeq === 'function' ? nav.actions.navSeq() : null)
  )

  // The chat a shown Session belongs to (a Bot, a room, or a plain Session). The roster
  // moves a Bot to a fresh segment on its own, which changes the shown Session id but is
  // not a navigation, so staleness is judged on this stable owner plus the nav sequence.
  const shownChat = (snap, id) => (id === null || id === undefined ? null : (chatOfSession(snap, id)?.id ?? id))

  const beginPendingNav = () => {
    const bumped = typeof nav?.bumpNavSeq === 'function' ? nav.bumpNavSeq() : undefined
    const navSeq = typeof bumped === 'number' ? bumped : readNavSeq()
    const epoch = ++navEpoch
    const surfaceMode = surface?.getSnapshot?.()?.mode
    const chatAtRequest = shownChat(roster.getSnapshot(), shown?.getSnapshot?.())
    const inboxOpen = ui?.getSnapshot?.()?.inbox === true
    return () => {
      if (epoch !== navEpoch) return false
      const currentNavSeq = readNavSeq()
      if (navSeq !== null && currentNavSeq !== null && currentNavSeq !== navSeq) return false
      if (surface && surface.getSnapshot?.()?.mode !== surfaceMode) return false
      if (shown && chatAtRequest !== null && shownChat(roster.getSnapshot(), shown.getSnapshot?.()) !== chatAtRequest) return false
      if (!inboxOpen && ui?.getSnapshot?.()?.inbox === true) return false
      return true
    }
  }

  const ensureReal = () => {
    if (real !== null) return Promise.resolve(real)
    if (initPromise === null) {
      initPromise = loadClassicAdapterModule()
        .then((mod) => {
          const next = mod.createClassicAdapter(options)
          if (lastTeamSession !== null) next.noteTeamSession(lastTeamSession)
          if (lastAgentSession !== null) next.noteAgentSession(lastAgentSession)
          real = next
          return next
        })
        .catch((err) => {
          initPromise = null
          throw err
        })
    }
    return initPromise
  }

  const isAgentSession = id => Boolean(id && roster.getSnapshot().agentOf?.[id] !== undefined)

  const latestAgentSession = (agentId) => {
    if (real !== null) return real.latestAgentSession(agentId)
    const agent = roster.getSnapshot().agentsById?.[agentId]
    const ids = agent?.sessions ?? []
    if (ids.length === 0) return undefined
    const list = sessions.getSnapshot().byId
    return [...ids].sort((a, b) => {
      const diff = activityTime(list[b]?.updatedAt) - activityTime(list[a]?.updatedAt)
      return diff || ids.indexOf(b) - ids.indexOf(a)
    })[0]
  }

  const noteShown = (id, snap) => {
    if (snap.agentOf?.[id] !== undefined) lastAgentSession = id
    else if (snap.byId?.[id] !== undefined || snap.roomsById?.[id] !== undefined) lastTeamSession = id
    real?.noteShown(id, snap)
  }

  const noteTeamSession = (id) => {
    navEpoch += 1
    lastTeamSession = id
    real?.noteTeamSession(id)
  }

  const noteAgentSession = (id) => {
    navEpoch += 1
    lastAgentSession = id
    real?.noteAgentSession(id)
  }

  const getLastTeamSession = () => (real !== null ? real.lastTeamSession() : lastTeamSession)

  const onHydrated = (indexed) => {
    if (real !== null) {
      real.onHydrated(indexed)
      return
    }
    if ((indexed.agents ?? []).some(agent => (agent.sessions?.length ?? 0) > 0)) {
      void ensureReal().then(inst => inst.onHydrated(indexed)).catch(() => {})
    }
  }

  const initialLandingSession = (indexed, remembered = null) => {
    if (real !== null) return real.initialLandingSession(indexed, remembered)
    if (remembered && indexed.agentOf?.[remembered] !== undefined) return remembered
    const firstAgent = (indexed.agents ?? [])[0]
    return firstAgent ? (latestAgentSession(firstAgent.id) ?? firstAgent.sessions?.[0]) : undefined
  }

  const openAgentSession = (sessionId) => {
    if (!sessionId) return
    if (real !== null) {
      navEpoch += 1
      lastAgentSession = sessionId
      real.openAgentSession(sessionId)
      return
    }
    const isCurrent = beginPendingNav()
    void ensureReal().then((inst) => {
      if (!isCurrent()) return
      lastAgentSession = sessionId
      inst.openAgentSession(sessionId)
    }).catch(() => {})
  }

  const setSurface = (mode) => {
    if (real !== null) {
      navEpoch += 1
      return real.setSurface(mode)
    }
    const isCurrent = beginPendingNav()
    return ensureReal().then((inst) => {
      if (!isCurrent()) return undefined
      return inst.setSurface(mode)
    })
  }

  const refreshClassicSessions = () => (real !== null
    ? real.refreshClassicSessions()
    : ensureReal().then(inst => inst.refreshClassicSessions()))

  const agent = {}
  for (const name of AGENT_METHODS) {
    if (name === 'openAgent') {
      agent[name] = (...args) => {
        if (real !== null) {
          navEpoch += 1
          return real.agent[name](...args)
        }
        const isCurrent = beginPendingNav()
        return ensureReal().then((inst) => {
          if (!isCurrent()) return undefined
          return inst.agent[name](...args)
        })
      }
      continue
    }
    agent[name] = (...args) => (real !== null
      ? real.agent[name](...args)
      : ensureReal().then(inst => inst.agent[name](...args)))
  }

  const extraActions = {}
  for (const name of EXTRA_METHODS) {
    if (name === 'startPresetCreator') {
      extraActions[name] = (...args) => {
        if (real !== null) {
          navEpoch += 1
          return real.extraActions[name](...args)
        }
        const isCurrent = beginPendingNav()
        return ensureReal().then((inst) => {
          if (!isCurrent()) return undefined
          return inst.extraActions[name](...args)
        })
      }
      continue
    }
    extraActions[name] = (...args) => (real !== null
      ? real.extraActions[name](...args)
      : ensureReal().then(inst => inst.extraActions[name](...args)))
  }

  return {
    isAgentSession,
    latestAgentSession,
    noteShown,
    noteTeamSession,
    noteAgentSession,
    lastTeamSession: getLastTeamSession,
    onHydrated,
    initialLandingSession,
    refreshClassicSessions,
    setSurface,
    openAgentSession,
    agent,
    extraActions,
    actions: {
      isAgentSession,
      setSurface,
      openAgentSession,
      ...agent,
      ...extraActions,
    },
  }
}
