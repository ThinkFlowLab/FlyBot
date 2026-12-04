// Headless notification watcher & prefs store split out of notifications.js so cold start
// never imports bot-settings.js (and Settings/Appearance/Model modules) just for `Switch`.
import { useEffect, useRef, useState } from 'react'
import { NOTIFY_KEY, badgeOf, noticeText, notificationRows, notifyKind, readNotifyPrefs, writeNotifyPrefs } from './notify.js'

const bridge = () => (typeof window === 'undefined' ? undefined : window.dsBotApp)
const shellNotify = notice => Promise.resolve(bridge()?.notify?.(notice)).catch(() => {})
const prefsNow = () => readNotifyPrefs(typeof localStorage === 'undefined' ? null : localStorage.getItem(NOTIFY_KEY))
const savePrefs = (next) => {
  try { localStorage.setItem(NOTIFY_KEY, JSON.stringify(next)) } catch { /* storage unavailable */ }
  return next
}

const listeners = new Set()
let current = prefsNow()
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('storage', (event) => {
    if (event.key !== null && event.key !== NOTIFY_KEY) return
    current = prefsNow()
    for (const run of listeners) run()
  })
}

export function useNotifyPrefs() {
  const [, bump] = useState(0)
  useEffect(() => {
    const run = () => bump(value => value + 1)
    listeners.add(run)
    return () => { listeners.delete(run) }
  }, [])
  return current
}

export function changeNotify(change) {
  current = savePrefs(writeNotifyPrefs(current, change))
  for (const run of listeners) run()
  return current
}

export function NotificationWatcher({ useSessions, useSessionStatus, useRoster, actions }) {
  const roster = useRoster(value => value)
  const statuses = useSessionStatus(map => map)
  const viewing = useSessions(list => Object.values(list.byId).find(session => (session?.retainedBy?.mainView ?? 0) > 0)?.id ?? null)
  const previous = useRef(new Map())
  const seeded = useRef(false)
  const lastBadge = useRef(null)
  useEffect(() => {
    const shell = bridge()
    const off = shell?.onOpenSession?.((sessionId) => { actions.openSession?.(sessionId) })
    return () => { if (typeof off === 'function') off() }
  }, [])
  useEffect(() => {
    const prefs = current
    const open = document.hasFocus?.() !== false && document.visibilityState !== 'hidden'
    const rows = notificationRows({ statuses, roster })
    const next = new Map()
    for (const row of rows) {
      const { id, sessionId, name, group, status: after } = row
      const before = previous.current.get(id) ?? (seeded.current ? {} : undefined)
      next.set(id, after)
      const kind = notifyKind({
        before, after,
        viewing: viewing === sessionId,
        focused: open,
        enabled: prefs.enabled,
        muted: prefs.muted[id] === true,
        group,
      })
      if (kind === undefined) continue
      void shellNotify({ sessionId: id, ...noticeText({ title: name, kind }) })
    }
    if (roster.ready !== false) seeded.current = true
    previous.current = next
    const badge = badgeOf(rows)
    if (badge !== lastBadge.current) {
      lastBadge.current = badge
      bridge()?.setBadge?.(badge)
    }
  }, [statuses, viewing, roster])
  return null
}

/** Whether this conversation is muted, for the context menu's label. */
export function isMuted(id) {
  return current.muted[id] === true
}
export function toggleMuted(id) {
  return changeNotify({ mute: { id, on: !isMuted(id) } })
}
