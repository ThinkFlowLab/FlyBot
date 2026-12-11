// Headless notification watcher & prefs store split out of notifications.js so cold start
// never imports bot-settings.js (and Settings/Appearance/Model modules) just for `Switch`.
import { useEffect, useRef, useState } from 'react'
import { localeKey } from './i18n.js'
import { NOTIFY_KEY, badgeOf, noticeText, notificationRows, notifyKind, readNotifyPrefs, writeNotifyPrefs } from './notify.js'
import { botRecentOrderKey, cachedTrayBotIcon, ensureTrayBotIcon, selectTrayBots, trayIconKey, trayLabels, workSummaryKey } from './tray-status.js'

const EMPTY_OBJ = Object.freeze({})
const useEmptyObj = () => EMPTY_OBJ
const useEmptyStr = () => ''
const useZero = () => 0

const bridge = () => (typeof window === 'undefined' ? undefined : window.dsBotApp)
const shellNotify = notice => Promise.resolve(bridge()?.notify?.(notice)).catch(() => {})
const readSystemDark = () => (typeof window !== 'undefined' && typeof window.matchMedia === 'function'
  ? window.matchMedia('(prefers-color-scheme: dark)').matches
  : false)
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

export function NotificationWatcher({ useSessions, useSessionStatus, useRoster, useWork, useBotCompletions, useRegistry, actions }) {
  const roster = useRoster(value => value)
  const statuses = useSessionStatus(map => map)
  const completions = (useBotCompletions ?? useEmptyObj)(value => value)
  const registryRev = (useRegistry ?? useZero)(value => value)
  const viewing = useSessions(list => Object.values(list.byId).find(session => (session?.retainedBy?.mainView ?? 0) > 0)?.id ?? null)
  const recentOrderKey = useSessions(list => botRecentOrderKey(roster, list?.byId))
  const workKey = (useWork ?? useEmptyStr)(workSummaryKey)
  const [systemDark, setSystemDark] = useState(readSystemDark)
  const langToken = localeKey()
  const previous = useRef(new Map())
  const seeded = useRef(false)
  const lastBadge = useRef(null)
  const lastTrayKey = useRef(null)
  const actionsRef = useRef(actions)
  actionsRef.current = actions

  useEffect(() => {
    const shell = bridge()
    const offSession = shell?.onOpenSession?.((sessionId) => {
      actionsRef.current?.closeSettings?.()
      actionsRef.current?.closeMemory?.()
      actionsRef.current?.openSession?.(sessionId)
    })
    const offSettings = shell?.onOpenSettings?.(() => { actionsRef.current?.openSettings?.('overview') })
    return () => {
      if (typeof offSession === 'function') offSession()
      if (typeof offSettings === 'function') offSettings()
    }
  }, [])

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    const onChange = (event) => { setSystemDark(Boolean(event?.matches ?? media.matches)) }
    if (typeof media.addEventListener === 'function') {
      media.addEventListener('change', onChange)
      return () => { media.removeEventListener('change', onChange) }
    }
    return undefined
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

  useEffect(() => {
    const shell = bridge()
    if (typeof shell?.setTrayBots !== 'function') return undefined
    const recencyRank = new Map()
    if (recentOrderKey !== '') {
      const ids = recentOrderKey.split(',')
      for (let i = 0; i < ids.length; i += 1) recencyRank.set(ids[i], i)
    }
    const [workingPart = '', waitingPart = ''] = workKey.split('|')
    const work = workingPart === '' && waitingPart === ''
      ? undefined
      : {
          bots: workingPart === '' ? undefined : Object.fromEntries(workingPart.split(',').map(id => [id, true])),
          approvals: waitingPart === '' ? undefined : waitingPart.split(',').map(botId => ({ botId })),
        }
    const selected = selectTrayBots({
      roster, statuses, completions, work, recencyRank,
    })
    const labels = trayLabels()
    const labelsSig = `${labels.recentBots}\0${labels.working}\0${labels.waiting}\0${labels.unread}\0${labels.open}\0${labels.reloadTeam}\0${labels.settings}\0${labels.quit}\0${labels.stopAll}`
    const iconKeys = selected.map(entry => trayIconKey(entry.look, { dark: systemDark }))
    const send = (icons) => {
      const sigParts = [labelsSig]
      const bots = selected.map((entry, index) => {
        const icon = icons[index]
        sigParts.push(`${entry.id}\0${entry.name}\0${entry.role}\0${entry.state}\0${icon ? iconKeys[index] : ''}`)
        return icon
          ? { id: entry.id, name: entry.name, role: entry.role, state: entry.state, icon }
          : { id: entry.id, name: entry.name, role: entry.role, state: entry.state }
      })
      const key = sigParts.join('\n')
      if (key === lastTrayKey.current) return
      lastTrayKey.current = key
      shell.setTrayBots({ bots, labels })
    }

    const immediate = selected.map(entry => cachedTrayBotIcon(entry.look, { dark: systemDark }))
    send(immediate)
    if (immediate.every(icon => icon !== undefined)) return undefined

    let cancelled = false
    void Promise.all(selected.map((entry, index) => (
      immediate[index] !== undefined
        ? Promise.resolve(immediate[index])
        : ensureTrayBotIcon(entry.look, { dark: systemDark })
    ))).then((resolved) => {
      if (!cancelled) send(resolved)
    })
    return () => { cancelled = true }
  }, [roster, statuses, completions, recentOrderKey, workKey, systemDark, langToken, registryRev])

  return null
}

/** Whether this conversation is muted, for the context menu's label. */
export function isMuted(id) {
  return current.muted[id] === true
}
export function toggleMuted(id) {
  return changeNotify({ mute: { id, on: !isMuted(id) } })
}
