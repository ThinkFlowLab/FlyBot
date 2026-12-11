function source(initial) {
  let value = initial
  const listeners = new Set()
  return {
    getSnapshot: () => value,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    set(next) {
      if (Object.is(next, value)) return
      value = next
      for (const listener of listeners) listener()
    },
  }
}

export function createClassicSessionData(sessionId) {
  const stats = source(null)
  const cursor = source(null)
  return {
    stats,
    cursor,
    setCursor: cursor.set,
    onStats(event) {
      if (event === null) {
        stats.set(null)
        return
      }
      if (event?.sessionId !== sessionId || !Number.isSafeInteger(event.asOfSeq) || !event.values) return
      const { kind, asOfSeq, values } = event
      const previous = stats.getSnapshot()
      if (kind === 'snapshot') stats.set({ asOfSeq, values })
      if (kind === 'delta' && previous && asOfSeq > previous.asOfSeq) {
        stats.set({ asOfSeq, values: { ...previous.values, ...values } })
      }
    },
  }
}

export function canViewSubagent(row) {
  return Boolean(row?.transcriptAvailable && !row.external && !row.reason)
}

export function subagentPath(rows, id) {
  const byId = new Map(rows.map(row => [row.id, row]))
  let row = byId.get(id)
  const path = []
  const seen = new Set()
  while (canViewSubagent(row) && !seen.has(row.id)) {
    seen.add(row.id)
    path.unshift({
      sessionId: row.id,
      parentSessionId: row.parentId,
      mode: row.mode,
      label: row.title || row.agentName || row.id,
    })
    row = byId.get(row.parentId)
  }
  return path
}
