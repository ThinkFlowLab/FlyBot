// DeepSeek account sign-in bridge for the desktop window's own interface.
// Uses only the host's public `engine-account-*` endpoints and exposes the exact
// `signInEntry` / `canSignIn` / `accountT` contract shared views (`AccountLauncher`,
// `FailureCell`, `ModelChoiceDock`, `DeepSeekSignIn`) expect.
import { language, t } from '../../../ds-bot/src/client/i18n.js'
import { createSource } from '../../../ds-bot/src/client/sources.js'
import { DesktopDeepSeekSignInModal } from './deepseek-account-modal.js'

const SAFE_EXTERNAL_URL = /^https?:\/\//i
const safeExternalUrl = value => (typeof value === 'string' && SAFE_EXTERNAL_URL.test(value.trim()) ? value.trim() : null)

export function currentColorScheme() {
  return typeof document !== 'undefined' && document.body?.hasAttribute?.('data-ds-dark-theme') === true ? 'dark' : 'light'
}

export function authorizeUrlWithTheme(authorizeUrl, colorScheme = currentColorScheme()) {
  const safe = safeExternalUrl(authorizeUrl)
  if (!safe) return null
  try {
    const url = new URL(safe)
    url.searchParams.set('theme', colorScheme === 'dark' ? 'dark' : 'light')
    return url.href
  } catch {
    return safe
  }
}

const ACCOUNT_COPY = {
  signOut: () => t('Sign out'),
  signOutDescription: () => t('Sign out of your DeepSeek account?'),
  signOutRunningDescription: () => t('Some Bots are still working. Signing out will stop them.'),
  signOutUnknownDescription: () => t('Signing out may stop running work.'),
}

function accountPayload() {
  return {
    locale: language(),
    timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
  }
}

function loopbackOrigin() {
  if (typeof window === 'undefined' || typeof window.location?.origin !== 'string') return undefined
  return /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(window.location.origin)
    ? window.location.origin
    : undefined
}

const ACCOUNT_BUS_KEY = Symbol.for('ds-bot.desktopAccountBus')
const accountBus = globalThis[ACCOUNT_BUS_KEY] ?? (globalThis[ACCOUNT_BUS_KEY] = { state: null, listeners: new Set() })

export function getDesktopAccountState() {
  return accountBus.state
}

/**
 * Subscribes to bidirectional desktop DeepSeek account state updates across
 * the sidebar `AccountLauncher`, `DesktopDeepSeekSignInModal`, and Settings → Account.
 */
export function subscribeDesktopAccountState(listener) {
  if (typeof listener !== 'function') return () => {}
  accountBus.listeners.add(listener)
  return () => { accountBus.listeners.delete(listener) }
}

/**
 * Broadcasts a freshly fetched `engine-account-state` payload across all desktop surfaces.
 */
export function publishDesktopAccountState(reply, meta = {}) {
  if (!reply || typeof reply !== 'object') return
  accountBus.state = reply
  for (const listener of accountBus.listeners) {
    try { listener(reply, meta) } catch {}
  }
}

export function createDesktopAccountBridge({ call, after, work, refreshModels }) {
  const bridgeId = Symbol('desktop-account-bridge')
  const account = createSource({ available: null, view: null })
  const theme = createSource({ dark: typeof document !== 'undefined' && document.body?.hasAttribute?.('data-ds-dark-theme') === true })
  let inflight = null
  let detailsInflight = null

  const fetchDetails = () => {
    if (detailsInflight) return detailsInflight
    detailsInflight = Promise.resolve(call('engine-account-state', { details: true, ...accountPayload() }))
      .then((detailed) => applyReply(detailed, { broadcast: true, skipDetailsFetch: true }))
      .catch(() => account.getSnapshot())
      .finally(() => { detailsInflight = null })
    return detailsInflight
  }

  const applyReply = (reply, { broadcast = true, skipDetailsFetch = false } = {}) => {
    if (!reply || typeof reply !== 'object') return account.getSnapshot()
    const next = {
      available: reply.available !== false,
      view: reply.view ?? null,
    }
    const prev = account.getSnapshot()
    const changed = prev.available !== next.available || JSON.stringify(prev.view) !== JSON.stringify(next.view)
    const becameSignedIn = prev.view?.status !== 'credential-stored' && next.view?.status === 'credential-stored'
    if (changed) account.set(next)
    if (broadcast && (changed || accountBus.state === null)) {
      publishDesktopAccountState(reply, { source: bridgeId })
    }
    if (becameSignedIn) {
      void Promise.resolve(refreshModels?.()).catch(() => {})
      if (!skipDetailsFetch && !next.view?.profile && !next.view?.balance) {
        void fetchDetails()
      }
    }
    return next
  }

  const subscribeExternal = () => subscribeDesktopAccountState((reply, meta) => {
    if (meta?.source === bridgeId) return
    applyReply(reply, { broadcast: false })
  })

  const refresh = () => {
    if (inflight) return inflight
    inflight = Promise.resolve(call('engine-account-state', { details: false, ...accountPayload() }))
      .then(applyReply)
      .catch(() => account.getSnapshot())
      .finally(() => { inflight = null })
    return inflight
  }

  const startSignIn = async () => {
    const origin = loopbackOrigin()
    const reply = await call('engine-account-signin', {
      ...(origin ? { callbackOrigin: origin } : {}),
      loginSource: 'desktop',
      ...accountPayload(),
    })
    applyReply(reply)
    return reply
  }

  const cancelSignIn = async (attemptId) => {
    const reply = await call('engine-account-cancel', { attemptId })
    applyReply(reply)
    return reply
  }

  const signOut = async () => {
    const reply = await after(call('engine-account-signout', accountPayload()))
    applyReply(reply)
    void Promise.resolve(refreshModels?.()).catch(() => {})
    return reply
  }

  const hasRunningAccountTasks = async () => {
    const snap = work?.getSnapshot?.() ?? {}
    if (Object.keys(snap.bots ?? {}).length > 0) return true
    if (Object.keys(snap.rooms ?? {}).length > 0) return true
    if (Object.keys(snap.agents ?? {}).length > 0) return true
    if (Object.keys(snap.turns ?? {}).length > 0) return true
    return false
  }

  // Keep one stable entry reference so `useMemo(() => entry.inject(), [entry])` in shared
  // views (`AccountLauncher`, `FailureCell`) never re-subscribes on unrelated re-renders.
  const ops = {
    hooks: { account, theme },
    refresh,
    startSignIn,
    cancelSignIn,
    signOut,
    hasRunningAccountTasks,
  }
  const entry = {
    component: DesktopDeepSeekSignInModal,
    inject: () => ops,
  }

  const accountT = () => key => (typeof ACCOUNT_COPY[key] === 'function' ? ACCOUNT_COPY[key]() : key)

  return {
    account,
    refresh,
    signInEntry: () => (account.getSnapshot().available === false ? null : entry),
    canSignIn: () => account.getSnapshot().available !== false,
    accountT,
    subscribeExternal,
  }
}
