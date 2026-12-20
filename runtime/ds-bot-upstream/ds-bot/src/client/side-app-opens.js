// Opens the host registered for this window: an `open_canvas` / `open_reader` call that
// just finished in a conversation the user is looking at. Each open is claimed once
// (`side-app-opened`), so a second window or a later poll never repeats it. An open for
// a conversation the window is not showing is left alone: it stays a card in that chat.
import { useEffect, useRef, useState } from 'react'
import { call } from './api.js'
import { parseDescriptor } from './side-apps.js'

// The opens worth claiming now: the window is in front, and each belongs to the
// conversation in the main view (or the open panel's subject).
export function opensToClaim({ opens, current, hidden, claimed }) {
  if (hidden || current === null || opens === null || typeof opens !== 'object') return []
  const entry = opens[current]
  if (entry === undefined || typeof entry.openId !== 'string' || claimed.has(entry.openId)) return []
  const descriptor = parseDescriptor({ v: 1, ...entry })
  return descriptor === undefined ? [] : [{ openId: entry.openId, descriptor, sessionId: current }]
}

/**
 * Whether a claimed open may still open the panel: the window is in front and the
 * conversation it belongs to is still the one in the main view. The claim is a round trip,
 * and the user may have moved on while it was out; the open then stays a chat card.
 */
export const stillInFront = ({ sessionId, current, hidden }) => hidden !== true && current === sessionId

// Window-scoped claimant identity: stays stable across remounts so an idempotent retry
// after a dropped claim response is still recognized by the host.
const WINDOW_CLAIMANT = `w-${Math.random().toString(36).slice(2)}-${Date.now().toString(36)}`

export function SideAppOpens({ useRoster, useSessions, actions }) {
  const opens = useRoster(state => state.sideAppOpens ?? null)
  const current = useSessions(list => Object.values(list.byId).find(session => (session?.retainedBy?.mainView ?? 0) > 0)?.id ?? null)
  const [visibleTick, setVisibleTick] = useState(0)
  const claimed = useRef(new Set())
  const retryTimers = useRef(new Map())
  const mounted = useRef(true)
  const front = useRef(current)
  front.current = current
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      for (const timer of retryTimers.current.values()) clearTimeout(timer)
      retryTimers.current.clear()
    }
  }, [])
  useEffect(() => {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined
    const onVis = () => { if (!document.hidden) setVisibleTick(n => n + 1) }
    document.addEventListener('visibilitychange', onVis)
    return () => document.removeEventListener('visibilitychange', onVis)
  }, [])
  useEffect(() => {
    const hidden = typeof document !== 'undefined' && document.hidden === true
    const attemptClaim = (open, attempt) => {
      // The host marks the open claimed by this window's claimant id so a retry after a
      // dropped response is idempotent while other windows still see consumed: false.
      void call('side-app-opened', { openId: open.openId, claimant: WINDOW_CLAIMANT }).then(
        (answer) => {
          if (!mounted.current) return
          if (answer?.consumed !== true) return
          if (!stillInFront({ sessionId: open.sessionId, current: front.current, hidden: typeof document !== 'undefined' && document.hidden === true })) return
          void Promise.resolve(actions.openSideApp(open.sessionId, open.descriptor, { auto: true })).catch((openError) => {
            actions.reportError?.(openError, 'side-app-open')
          })
        },
        (claimError) => {
          if (!mounted.current) return
          actions.reportError?.(claimError, 'side-app-open')
          if (attempt >= 3) return
          const timer = setTimeout(() => {
            retryTimers.current.delete(open.openId)
            if (!mounted.current) return
            if (!stillInFront({ sessionId: open.sessionId, current: front.current, hidden: typeof document !== 'undefined' && document.hidden === true })) {
              claimed.current.delete(open.openId)
              return
            }
            attemptClaim(open, attempt + 1)
          }, attempt * 1000)
          retryTimers.current.set(open.openId, timer)
        },
      )
    }
    for (const open of opensToClaim({ opens, current, hidden, claimed: claimed.current })) {
      claimed.current.add(open.openId)
      attemptClaim(open, 1)
    }
  }, [opens, current, visibleTick])
  return null
}
