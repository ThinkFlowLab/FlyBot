import { createSource, deepEqual } from '../../../ds-bot/src/client/sources.js'
import { currentPart } from '../../../ds-bot/src/client/text.js'

function projectSnapshot(sources, project, equal = deepEqual) {
  let previous
  let snapshot
  const getSnapshot = () => {
    const values = sources.map(source => source.getSnapshot())
    if (!previous || values.some((value, i) => value !== previous[i])) {
      const next = project(...values)
      if (!previous || !equal(snapshot, next)) snapshot = next
      previous = values
    }
    return snapshot
  }
  return {
    getSnapshot,
    subscribe(listener) {
      let last = getSnapshot()
      const stops = sources.map(source => source.subscribe(() => {
        const next = getSnapshot()
        if (next === last) return
        last = next
        listener()
      }))
      return () => { for (const stop of stops) stop() }
    },
  }
}

function readOnlyMapView(map) {
  const view = new Proxy(map, {
    get(target, key, receiver) {
      switch (key) {
        case 'set': case 'delete': case 'clear': return undefined
        case 'size': return target.size
        case 'forEach': return (listener, thisArg) => target.forEach((value, id) => listener.call(thisArg, value, id, view))
        case 'get': case 'has': case 'keys': case 'values': case 'entries': case Symbol.iterator:
          return target[key].bind(target)
        default: return Reflect.get(target, key, receiver)
      }
    },
  })
  return Object.freeze(view)
}

function readOnlyStatus(statuses) {
  const map = new Map(Array.from(statuses, ([id, entry]) => [id, Object.freeze({ running: Boolean(entry?.running) })]))
  return readOnlyMapView(map)
}

function readOnlyPendingInteractions(statuses) {
  const map = new Map()
  for (const [id, entry] of statuses) {
    if (entry?.pendingInteraction !== undefined && entry.pendingInteraction !== null) {
      map.set(id, entry.pendingInteraction)
    }
  }
  return readOnlyMapView(map)
}

const arrayOf = value => Array.isArray(value) ? value : []
const workspaceRefreshDelay = 250
const emptyWorkspaces = Object.freeze({
  items: Object.freeze([]),
  archivedSessionIds: Object.freeze([]),
  pinnedSessionIds: Object.freeze([]),
  phase: 'pending',
  state: 'idle',
  error: null,
})

function sessionIds(catalog, team, selected) {
  return [...new Set([
    ...catalog.ids,
    ...(team.bots ?? []).flatMap(bot => [
      currentPart(bot),
      ...(bot.parts ?? []),
      ...(bot.tasks ?? []).flatMap(task => [task.sessionId, ...(task.parts ?? [])]),
    ]),
    ...(team.rooms ?? []).flatMap(room => [currentPart(room), ...(room.ownParts ?? [])]),
    ...(team.agents ?? []).flatMap(agent => agent.sessions ?? []),
    selected,
  ].filter(Boolean))]
}

export function createDshSessionServices({ shown, sessions, status, roster, fetchImpl = globalThis.fetch, loadTeamWorkspace }) {
  const workspaceSource = createSource(emptyWorkspaces)
  const teamWorkspace = createSource(undefined)
  let subscribers = 0
  let inFlight
  let dirty = false
  let refreshTimer
  let stopObservingIds
  let unmapped = new Set()

  function observeUnmappedIds(refresh) {
    const catalog = workspaceSource.getSnapshot()
    if (catalog.phase !== 'ready') return
    const mapped = new Set(catalog.items.flatMap(item => item.sessionIds))
    const next = new Set(sessionIds(sessions.getSnapshot(), roster.getSnapshot(), shown.getSnapshot()).filter(id => !mapped.has(id)))
    const hasNewIds = Array.from(next).some(id => !unmapped.has(id))
    unmapped = next
    if (!refresh || !hasNewIds || refreshTimer !== undefined) return
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined
      void refreshWorkspaces()
    }, workspaceRefreshDelay)
  }

  async function fetchWorkspaces() {
    try {
      const response = await fetchImpl('api/ui-plugins/workspaces', { cache: 'no-store' })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const catalog = await response.json()
      const next = Object.freeze({
        items: Object.freeze(arrayOf(catalog?.items).filter(item => item && typeof item.path === 'string')
          .map(item => Object.freeze({ ...item, sessionIds: Object.freeze(arrayOf(item.sessionIds)) }))),
        archivedSessionIds: Object.freeze(arrayOf(catalog?.archivedSessionIds)),
        pinnedSessionIds: Object.freeze(arrayOf(catalog?.pinnedSessionIds)),
        phase: 'ready',
        state: 'idle',
        error: null,
      })
      if (!deepEqual(workspaceSource.getSnapshot(), next)) workspaceSource.set(next)
      observeUnmappedIds(false)
      const team = roster.getSnapshot()
      if (loadTeamWorkspace && team.ready && !teamWorkspace.getSnapshot()
        && !next.items.some(item => item.workspaceId === team.workspaceId)) {
        const path = await loadTeamWorkspace().catch(() => undefined)
        if (typeof path === 'string' && path) teamWorkspace.set(path)
      }
    } catch {
      const previous = workspaceSource.getSnapshot()
      if (previous.state !== 'error') {
        const error = Object.freeze({ code: 'workspace/unavailable', message: 'Workspace list unavailable' })
        workspaceSource.set(Object.freeze({ ...previous, state: 'error', error }))
      }
    }
  }

  function refreshWorkspaces() {
    if (!subscribers) return
    clearTimeout(refreshTimer)
    refreshTimer = undefined
    if (inFlight) {
      dirty = true
      return inFlight
    }
    inFlight = Promise.resolve().then(async () => {
      try {
        do {
          dirty = false
          await fetchWorkspaces()
        } while (dirty && subscribers)
      } finally {
        inFlight = undefined
      }
    })
    return inFlight
  }
  const workspaceList = {
    getSnapshot: workspaceSource.getSnapshot,
    subscribe(listener) {
      subscribers += 1
      let stop = workspaceSource.subscribe(() => listener())
      if (subscribers === 1) {
        const onIdsChanged = () => observeUnmappedIds(true)
        const stops = [shown, sessions, roster].map(source => source.subscribe(onIdsChanged))
        stopObservingIds = () => { for (const stop of stops) stop() }
        void refreshWorkspaces()
      }
      return () => {
        if (!stop) return
        stop()
        stop = undefined
        subscribers -= 1
        if (subscribers === 0) {
          stopObservingIds()
          clearTimeout(refreshTimer)
          refreshTimer = undefined
        }
      }
    },
  }
  const list = projectSnapshot([sessions, status, roster, shown, workspaceList, teamWorkspace], (catalog, statuses, team, selected, workspaces, fallbackPath) => {
    const workspaceBySession = new Map()
    for (const workspace of workspaces.items) {
      for (const id of workspace.sessionIds) workspaceBySession.set(id, workspace)
    }
    const defaultPath = workspaces.items.find(item => item.workspaceId === team.workspaceId)?.path ?? fallbackPath
    const ids = sessionIds(catalog, team, selected)
    const byId = Object.fromEntries(ids.map(id => {
      const row = Object.hasOwn(catalog.byId, id) ? catalog.byId[id] : {}
      const chat = Object.hasOwn(team.byId, id) ? team.byId[id]
        : Object.hasOwn(team.roomsById, id) ? team.roomsById[id] : undefined
      const workspace = workspaceBySession.get(id)
      const cwd = workspace?.path ?? row.cwd ?? (chat && (chat.workDir || defaultPath))
      const { mainView: _mainView, ...retainedBy } = row.retainedBy ?? {}
      if (id === selected) retainedBy.mainView = 1
      return [id, Object.freeze({
        id, cwd,
        workspaceId: workspace?.workspaceId ?? row.workspaceId,
        title: row.title,
        displayTitle: row.displayTitle || row.title || chat?.name || id,
        blank: row.blank === true,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt ?? 0,
        running: statuses.get(id)?.running ?? row.running ?? false,
        replyCount: row.replyCount,
        retainedBy: Object.freeze(retainedBy),
      })]
    }))
    return Object.freeze({ ids: Object.freeze(ids), byId: Object.freeze(byId), phase: team.ready ? 'ready' : 'pending', projectionsBySession: Object.freeze({}) })
  })
  const current = projectSnapshot([shown], id => ({
    key: id ?? undefined,
    hooks: {},
    keyedHooks: {},
    props: { sessionId: id ?? undefined },
  }))
  const sessionStatus = projectSnapshot([status], readOnlyStatus, (a, b) => deepEqual([...a], [...b]))
  const pendingInteractions = projectSnapshot([status], readOnlyPendingInteractions, (a, b) => deepEqual([...a], [...b]))

  return {
    uiSession: { adapter: { current }, sessionStatus, pendingInteractions },
    sessions: { list },
    workspaces: { list: workspaceList },
    refreshWorkspaces,
  }
}
