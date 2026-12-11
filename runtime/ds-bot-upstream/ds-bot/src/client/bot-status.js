// What a Bot is doing or waiting on, as short lines the sidebar row and the details
// drawer both read, and the one minute clock their durations tick on.
import { useSyncExternalStore } from 'react'
import { workPhrase } from './cells.js'
import { waitLineOf, waitsOf } from './inbox-summary.js'
import { t } from './i18n.js'

const MINUTE = 60_000
const listeners = new Set()
let now = Date.now()
let timer = null

// One timer for every row, so a long roster does not run one interval per row.
const subscribe = (listener) => {
  listeners.add(listener)
  if (timer === null) {
    now = Date.now()
    timer = setInterval(() => {
      now = Date.now()
      for (const fn of listeners) fn()
    }, MINUTE)
  }
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0 && timer !== null) {
      clearInterval(timer)
      timer = null
    }
  }
}
const nowSnapshot = () => now

/** The time now, updated once a minute on a clock all subscribers share. */
export function useMinuteNow() {
  return useSyncExternalStore(subscribe, nowSnapshot, nowSnapshot)
}

// Under a minute says nothing, so a wait that just began reads the same as before.
/** How long since `at`, as "4m" or "1h 5m"; '' without a time or under a minute. */
export const minutesLabel = (at, now) => {
  if (!Number.isFinite(at) || !Number.isFinite(now)) return ''
  const minutes = Math.floor((now - at) / MINUTE)
  if (minutes < 1) return ''
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return hours === 0 ? `${minutes}m` : rest === 0 ? `${hours}h` : `${hours}h ${rest}m`
}

/** Names joined the way the row reads them: "A and B". */
export const joinNames = names => [...new Set(names.filter(Boolean))].join(t(' and '))

const timeOf = at => (Number.isFinite(at) ? { at } : {})
const waitName = (roster, wait) => (wait.to !== undefined ? roster.byId?.[wait.to]?.name : roster.roomsById?.[wait.room]?.name) ?? wait.name

/** The combined line for a Bot's hand-off waits, or ''. */
export const waitText = (names) => {
  const joined = joinNames(names)
  return joined === '' ? '' : t('Waiting for {names} to hand back', { names: joined })
}

/** The line for work in a group: "Group · what it does…", with how many more groups. */
export const awayText = (roster, entry, more = 0) => `${roster.roomsById?.[entry.roomId]?.name ?? t('a group chat')} · ${workPhrase(entry)}…${more > 0 ? ` +${more}` : ''}`

/**
 * What stands out about a Bot right now, most pressing first: an approval it waits on,
 * work it does in a group, the Bots and groups it waits to hand back, and the Bots that
 * work is for. `work` holds the Bot's `rooms` entries (each with its `roomId`) and its
 * `waiting` entry; `running` is whether its own chat runs a turn.
 */
export function statusFacts(bot, work, roster, { running = false } = {}) {
  const facts = []
  const asks = waitsOf(roster, { botId: bot.id })
  const ask = asks.blocking ?? (asks.deferred?.group === 'decide' ? asks.deferred : undefined)
  if (ask !== undefined) facts.push({ kind: 'approval', text: waitLineOf(ask), ...timeOf(ask.at) })
  const groups = running ? [] : work?.rooms ?? []
  for (const entry of groups) facts.push({ kind: 'away', text: awayText(roster, entry), roomId: entry.roomId, ...timeOf(entry.since) })
  const waiting = work?.waiting
  if (!running && groups.length === 0) {
    for (const wait of waiting?.waits ?? []) {
      const name = waitName(roster, wait)
      if (!name) continue
      facts.push({ kind: 'wait', text: waitText([name]), name, ...(wait.to !== undefined ? { botId: wait.to } : { roomId: wait.room }), ...timeOf(wait.at) })
    }
  }
  const forNames = joinNames((waiting?.for ?? []).map(id => roster.byId?.[id]?.name))
  if (forNames !== '') facts.push({ kind: 'for', text: t('For {names}', { names: forNames }) })
  return facts
}
