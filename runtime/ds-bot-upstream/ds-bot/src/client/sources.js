// -------------------------------------------------------------------------
// Small observable sources and roster indexing primitives (kept dependency-free
// so mobile/ and lightweight consumers can import directly without browser helpers).

export function createSource(initial) {
  let value = initial
  const listeners = new Set()
  let notifyScheduled = false
  let notifyGen = 0
  const flushNotify = (gen) => {
    if (gen !== notifyGen) return
    notifyScheduled = false
    for (const listener of Array.from(listeners)) listener()
  }
  return {
    getSnapshot: () => value,
    subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    set(next) {
      const resolved = typeof next === 'function' ? next(value) : next
      if (resolved === value) return
      value = resolved
      notifyScheduled = false
      notifyGen += 1
      for (const listener of Array.from(listeners)) listener()
    },
    // Synchronously updates the snapshot while coalescing listener broadcasts within the
    // same microtask (eliminates O(N^2)/O(N^3) selector storms when hundreds of mounted
    // cells report turn metadata in one React commit).
    setBatched(next) {
      const resolved = typeof next === 'function' ? next(value) : next
      if (resolved === value) return
      value = resolved
      if (listeners.size === 0 || notifyScheduled) return
      notifyScheduled = true
      const gen = notifyGen
      queueMicrotask(() => flushNotify(gen))
    },
  }
}

export const EMPTY_ROSTER = { revision: -1, mainBotId: null, mainBotIds: [], bots: [], rooms: [], agents: [], sections: [], exchangeTurns: {}, questions: {}, views: {}, btwCards: {}, sideChats: {}, learning: {}, secrets: [], capabilities: [], capabilityStatuses: {}, phone: null, secretRequests: {}, connectorRequests: {}, mailRequests: {}, models: [], defaultModel: null, modelsKey: null, prefs: {}, byId: {}, roomsById: {}, agentsById: {}, agentOf: {}, ready: false }
// Any Main Bot holds the Main Bot powers; `mainBotId`, the first one, is the sidebar tile.
export const isMainOf = (roster, id) => id !== undefined && (roster.mainBotIds ?? []).includes(id)
export const sectionCollapsed = (section, sectionFolds) => sectionFolds?.[section.id] ?? section.collapsed

// Fast structural equality (avoids throwaway JSON.stringify allocations on hot paths).
export function deepEqual(a, b) {
  if (Object.is(a, b)) return true
  if (typeof a !== 'object' || a === null || typeof b !== 'object' || b === null) return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqual(a[i], b[i])) return false
    }
    return true
  }
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  for (let i = 0; i < keysA.length; i += 1) {
    const key = keysA[i]
    if (!Object.hasOwn(b, key) || !deepEqual(a[key], b[key])) return false
  }
  return true
}

function shareField(nextVal, prevVal) {
  if (prevVal === undefined) return nextVal
  return deepEqual(nextVal, prevVal) ? prevVal : nextVal
}

function shareByIdList(nextList, prevList, prevById) {
  if (!Array.isArray(nextList)) return []
  if (!Array.isArray(prevList) || !prevById) return nextList
  let allSame = nextList.length === prevList.length
  const out = new Array(nextList.length)
  for (let i = 0; i < nextList.length; i += 1) {
    const item = nextList[i]
    const prev = item?.id !== undefined ? prevById[item.id] : undefined
    const kept = prev !== undefined && deepEqual(item, prev) ? prev : item
    out[i] = kept
    if (allSame && kept !== prevList[i]) allSame = false
  }
  return allSame ? prevList : out
}

const SHARED_ROSTER_FIELDS = [
  'mainBotIds', 'sections', 'prefs', 'models', 'exchangeTurns', 'questions', 'views',
  'btwCards', 'sideChats', 'learning', 'learningSettled', 'secrets', 'secretStore',
  'connectors', 'capabilities', 'capabilityStatuses', 'phone', 'api', 'secretRequests',
  'connectorRequests', 'mailRequests', 'imStatus', 'imVia', 'apiVia', 'memoryReviews',
  'plugins', 'inbox', 'botTails', 'releaseNotes', 'closedCards', 'resolvedViews', 'imageLimits',
]

// A Bot's chat is a chain of Sessions ("parts"): the Bot id is its first part's id
// and `sessionId` its current one. Every part id finds the Bot; Session state
// (running, unread, turns) is read from the current part, team state from the Bot id.
// When `prev` is supplied, structurally identical collections and entities keep their
// prior object identities so narrow React selectors skip redundant re-renders.
export function indexRoster(value, prev = null) {
  const bots = shareByIdList(value.bots ?? [], prev?.bots, prev?.byId)
  const botsUnchanged = prev !== null && bots === prev.bots && prev.byId !== undefined
  let byId
  if (botsUnchanged) {
    byId = prev.byId
  } else {
    byId = {}
    for (const bot of bots) {
      // Background tasks map back to their Bot so when a busy foreground moves to
      // background, the main view automatically follows the Bot's new foreground sessionId.
      const tasks = (bot.tasks ?? []).flatMap(task => [task.sessionId, ...(task.parts ?? [])])
      for (const id of [...(bot.parts ?? []), ...tasks, bot.sessionId ?? bot.id, bot.id]) byId[id] = bot
    }
  }

  const rooms = shareByIdList(value.rooms ?? [], prev?.rooms, prev?.roomsById)
  const roomsUnchanged = prev !== null && rooms === prev.rooms && prev.roomsById !== undefined
  let roomsById
  if (roomsUnchanged) {
    roomsById = prev.roomsById
  } else {
    roomsById = {}
    // A group's own Session is a chain of parts like a Bot's chat: `room.id` is its
    // first part's id and `sessionId` its current one; every part id finds the room.
    for (const room of rooms) {
      for (const id of [room.id, room.sessionId, ...(room.ownParts ?? [])]) roomsById[id] = room
    }
  }

  const agents = shareByIdList(value.agents ?? [], prev?.agents, prev?.agentsById)
  const agentsUnchanged = prev !== null && agents === prev.agents && prev.agentsById !== undefined && prev.agentOf !== undefined
  let agentsById
  let agentOf
  if (agentsUnchanged) {
    agentsById = prev.agentsById
    agentOf = prev.agentOf
  } else {
    // The DSH Agent is not a Bot: it indexes by its own id and by each Session it owns.
    agentsById = {}
    agentOf = {}
    for (const agent of agents) {
      agentsById[agent.id] = agent
      for (const sessionId of agent.sessions ?? []) agentOf[sessionId] = agent.id
    }
  }

  const merged = {
    ...value,
    bots,
    rooms,
    agents,
    sections: value.sections ?? [],
    byId,
    roomsById,
    agentsById,
    agentOf,
    ready: true,
  }
  if (prev !== null) {
    for (const key of SHARED_ROSTER_FIELDS) {
      if (key in merged) merged[key] = shareField(merged[key], prev[key])
    }
  }
  return merged
}

// Whether a main-view Session id belongs to the team's DSH Agent: the conversation
// group then stays withdrawn while the shell keeps the sidebar. Before the roster
// arrives, the ids cached from the last pull answer.
export function isAgentSession(roster, cache, sessionId) {
  if (sessionId === undefined || sessionId === null || sessionId === '') return false
  if (roster.ready) return roster.agentOf[sessionId] !== undefined
  return cache.has(sessionId)
}

// A request can reuse a call id; question and secret ids belong to separate kinds.
export const heldCardKey = (kind, requestId) => JSON.stringify([kind, requestId])

// Per Session, how many mounted cells draw or hold each card; 0 drops the entry.
export function countCards(state, sessionId, callIds, delta) {
  const own = { ...state[sessionId] }
  for (const callId of callIds) {
    const count = (own[callId] ?? 0) + delta
    if (count > 0) own[callId] = count
    else delete own[callId]
  }
  return { ...state, [sessionId]: own }
}
