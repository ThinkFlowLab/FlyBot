import { call } from '../../../../ds-bot/src/client/api.js'
import { hostText, language, t } from '../../../../ds-bot/src/client/i18n.js'
import { CheckIcon, CopyIcon, PersonIcon } from '../../../../ds-bot/src/client/icons.js'
import { ESCAPE_PRIORITY, useEscape } from '../../../../ds-bot/src/client/overlay-hooks.js'
import { SettingRow as EngineRow, SettingSection as EngineSection } from '../../../../ds-bot/src/client/ui/controls.js'
import { Dialog } from '../../../../ds-bot/src/client/ui/dialog.js'
import { authorizeUrlWithTheme, getDesktopAccountState, publishDesktopAccountState, subscribeDesktopAccountState } from '../deepseek-account.js'
import { writeClipboard } from '../primitives.js'
import { createElement as h, useCallback, useEffect, useRef, useState } from 'react'
import { ReadOnlyBanner, StatusAlert } from './form.js'
import { safeExternalUrl } from './schema.js'

function mergeAccountState(prev, next) {
  if (!next) return next
  if (
    next.view?.status === 'credential-stored'
    && prev?.view?.status === 'credential-stored'
    && next.profile == null
    && next.balance == null
  ) {
    return { ...next, profile: prev.profile ?? null, balance: prev.balance ?? null }
  }
  return next
}

let accountCache = null

subscribeDesktopAccountState((reply, meta) => {
  if (meta?.source === 'settings') return
  accountCache = mergeAccountState(accountCache, reply)
})

function parseExactDecimal(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  const match = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/.exec(trimmed)
  if (!match) return null
  const neg = match[1] === '-'
  const rawInt = match[2] ?? ''
  const rawFrac = match[3] ?? match[4] ?? ''
  const exp = match[5] !== undefined ? Number(match[5]) : 0
  if (!Number.isSafeInteger(exp) || Math.abs(exp) > 10000) return null
  const digits = rawInt + rawFrac
  if (!/[1-9]/.test(digits)) return { neg: false, intPart: '0', fracPart: '' }
  const pointPos = rawInt.length + exp
  let intPart
  let fracPart
  if (pointPos <= 0) {
    intPart = '0'
    fracPart = '0'.repeat(-pointPos) + digits
  } else if (pointPos >= digits.length) {
    intPart = digits + '0'.repeat(pointPos - digits.length)
    fracPart = ''
  } else {
    intPart = digits.slice(0, pointPos)
    fracPart = digits.slice(pointPos)
  }
  intPart = intPart.replace(/^0+(?=\d)/, '') || '0'
  return { neg, intPart, fracPart }
}

function addDigitCommas(intStr) {
  return intStr.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

export function isPositiveDecimal(amount) {
  const parsed = parseExactDecimal(amount)
  if (!parsed || parsed.neg) return false
  return /[1-9]/.test(parsed.intPart) || /[1-9]/.test(parsed.fracPart)
}

export function formatAccountBalance(amount, symbol) {
  const parsed = parseExactDecimal(amount)
  if (!parsed) return null
  const isZero = !/[1-9]/.test(parsed.intPart) && !/[1-9]/.test(parsed.fracPart)
  if (isZero) return `${symbol}0.00`
  const frac2 = parsed.fracPart.padEnd(2, '0')
  const firstTwo = frac2.slice(0, 2)
  const rest = frac2.slice(2)
  const centsFloor = BigInt(parsed.intPart) * 100n + BigInt(firstTwo)
  if (parsed.neg) {
    if (centsFloor === 0n) return `-${symbol}0.01`
    const roundUp = rest.length > 0 && rest[0] >= '5'
    const rounded = roundUp ? centsFloor + 1n : centsFloor
    const intOut = (rounded / 100n).toString()
    const fracOut = (rounded % 100n).toString().padStart(2, '0')
    return `-${symbol}${addDigitCommas(intOut)}.${fracOut}`
  }
  if (centsFloor === 0n) return `<${symbol}0.01`
  const intOut = (centsFloor / 100n).toString()
  const fracOut = (centsFloor % 100n).toString().padStart(2, '0')
  return `${symbol}${addDigitCommas(intOut)}.${fracOut}`
}

function formatWallets(wallets) {
  if (!Array.isArray(wallets) || wallets.length === 0) return null
  const parts = wallets
    .filter(item => item && typeof item.balance === 'string')
    .map(item => formatAccountBalance(item.balance, item.currency === 'CNY' ? '¥' : '$'))
    .filter(Boolean)
  return parts.length > 0 ? parts.join(' · ') : null
}

function safeHttpsUrl(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'https:' ? parsed.href : null
  } catch {
    return null
  }
}

function derivePlatformUrl(usageUrl, pathname) {
  const safe = safeExternalUrl(usageUrl)
  if (!safe) return null
  try {
    return new URL(pathname, safe).href
  } catch {
    return null
  }
}

export function AccountSettingsPage({ readOnly = false, openModels }) {
  const [data, setData] = useState(() => accountCache ?? getDesktopAccountState())
  const [loading, setLoading] = useState(() => !(accountCache ?? getDesktopAccountState()))
  const [refreshing, setRefreshing] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [copyState, setCopyState] = useState('')
  const [avatarFailedUrl, setAvatarFailedUrl] = useState('')
  const [signOutPrompt, setSignOutPrompt] = useState(null)
  const copyTimer = useRef(0)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      clearTimeout(copyTimer.current)
    }
  }, [])

  const load = useCallback(async ({ manual = false } = {}) => {
    if (!accountCache) setLoading(true)
    if (manual) setRefreshing(true)
    setError('')
    try {
      const next = await call('engine-account-state', {
        locale: language(),
        timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
      })
      accountCache = next
      publishDesktopAccountState(next, { source: 'settings' })
      if (mounted.current) setData(next)
    } catch (failure) {
      if (mounted.current) setError(hostText(failure?.message ?? String(failure)))
    } finally {
      if (mounted.current) {
        setLoading(false)
        setRefreshing(false)
      }
    }
  }, [])

  useEffect(() => { void load() }, [load])

  useEffect(() => subscribeDesktopAccountState((reply, meta) => {
    if (meta?.source === 'settings') return
    accountCache = mergeAccountState(accountCache, reply)
    if (mounted.current) {
      setData(prev => mergeAccountState(prev, reply))
      setLoading(false)
    }
    if (reply?.view?.status === 'credential-stored' && reply.profile == null && reply.balance == null) {
      void load()
    }
  }), [load])

  const signedIn = data?.view?.status === 'credential-stored'
  const attempt = data?.view?.attempt ?? null
  const attemptPhase = attempt?.phase
  const signingIn = attemptPhase === 'initializing' || attemptPhase === 'waiting-browser' || attemptPhase === 'exchanging' || attemptPhase === 'committing'
  const committing = attemptPhase === 'committing'

  useEffect(() => {
    if (!signedIn) setSignOutPrompt(null)
  }, [signedIn])

  useEffect(() => { setCopyState('') }, [attempt?.id, attempt?.authorizeUrl])

  useEffect(() => {
    if (!signingIn) return undefined
    const timer = setInterval(() => { void load() }, 2500)
    return () => clearInterval(timer)
  }, [signingIn, load])

  useEscape(() => setSignOutPrompt(null), Boolean(signOutPrompt), { priority: ESCAPE_PRIORITY.INLINE_ACTION })

  const startSignIn = async () => {
    if (busy || readOnly) return
    setBusy(true)
    setError('')
    try {
      const loopback = typeof window !== 'undefined' && /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(window.location.origin)
        ? window.location.origin
        : undefined
      const result = await call('engine-account-signin', {
        ...(loopback ? { callbackOrigin: loopback } : {}),
        loginSource: 'desktop',
        locale: language(),
        timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
      })
      const authorizeUrl = authorizeUrlWithTheme(result?.view?.attempt?.authorizeUrl)
      if (authorizeUrl && typeof window !== 'undefined') window.open?.(authorizeUrl, '_blank', 'noopener,noreferrer')
      await load()
    } catch (failure) {
      if (mounted.current) setError(hostText(failure?.message ?? String(failure)))
    } finally {
      if (mounted.current) setBusy(false)
    }
  }

  const cancelSignIn = async () => {
    const attemptId = attempt?.id
    if (busy || readOnly || committing || !attemptId) return
    setBusy(true)
    setError('')
    try {
      await call('engine-account-cancel', { attemptId })
      await load()
    } catch (failure) {
      if (mounted.current) setError(hostText(failure?.message ?? String(failure)))
    } finally {
      if (mounted.current) setBusy(false)
    }
  }

  const requestSignOut = async () => {
    if (busy || readOnly) return
    setBusy(true)
    setError('')
    try {
      const res = await call('engine-account-running-tasks')
      if (!mounted.current) return
      const mode = res?.running ? 'running' : (res?.unknown ? 'unknown' : 'idle')
      setSignOutPrompt({ mode })
    } catch {
      if (mounted.current) setSignOutPrompt({ mode: 'unknown' })
    } finally {
      if (mounted.current) setBusy(false)
    }
  }

  const confirmSignOut = async () => {
    if (busy || readOnly) return
    setBusy(true)
    setError('')
    try {
      await call('engine-account-signout', {
        locale: language(),
        timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
      })
      if (mounted.current) setSignOutPrompt(null)
      await load()
    } catch (failure) {
      if (mounted.current) setError(hostText(failure?.message ?? String(failure)))
    } finally {
      if (mounted.current) setBusy(false)
    }
  }

  const themedAuthorizeUrl = authorizeUrlWithTheme(attempt?.authorizeUrl)

  const copySignInLink = async () => {
    if (!themedAuthorizeUrl) return
    const ok = await writeClipboard(themedAuthorizeUrl)
    if (!mounted.current) return
    setCopyState(ok ? 'copied' : 'failed')
    clearTimeout(copyTimer.current)
    copyTimer.current = setTimeout(() => {
      if (mounted.current) setCopyState('')
    }, 2000)
  }

  if (loading && !data) {
    return h('div', { className: 'dsb-engine-loading', role: 'status' }, t('Loading…'))
  }
  if (data && data.available === false) {
    return h('div', { className: 'dsb-engine-empty' }, t('Account management is not available on this host.'))
  }

  const profile = data?.profile?.status === 'ready' ? data.profile.value : null
  const balanceReady = data?.balance?.status === 'ready'
  const balanceText = balanceReady ? formatWallets(data.balance.value) : null
  const positiveBonusWallets = balanceReady
    ? (data.balance.bonusWallets ?? []).filter(wallet => wallet && isPositiveDecimal(wallet.balance))
    : []
  const bonusText = positiveBonusWallets.length > 0 ? formatWallets(positiveBonusWallets) : null
  const showBonusRow = !balanceReady || positiveBonusWallets.length > 0
  const usageUrl = safeExternalUrl(data?.view?.links?.usageUrl)
  const topUpUrl = safeExternalUrl(data?.view?.links?.topUpUrl)
  const accountInfoUrl = derivePlatformUrl(usageUrl, '/')
  const apiKeysUrl = derivePlatformUrl(usageUrl, '/api_keys')
  const avatarUrl = safeHttpsUrl(profile?.avatarUrl)
  const showAvatarImg = Boolean(avatarUrl && avatarUrl !== avatarFailedUrl)

  const attemptStatusText = attemptPhase === 'initializing'
    ? t('Starting sign in…')
    : attemptPhase === 'waiting-browser'
      ? t('Continue in your browser')
      : (attemptPhase === 'exchanging' || attemptPhase === 'committing')
        ? t('Completing sign in…')
        : undefined
  const attemptErrorText = !error
    ? (attemptPhase === 'expired'
      ? t('Sign in expired. Try again.')
      : attemptPhase === 'failed'
        ? (attempt?.errorCode === 'no-response'
          ? t('Something went wrong. Please check your network connection and try again.')
          : (attempt?.error ? hostText(String(attempt.error)) : t('Could not sign in')))
        : '')
    : ''
  const copyLabel = copyState === 'copied'
    ? t('Link copied')
    : copyState === 'failed'
      ? t('Copy failed')
      : t('Copy sign-in link')

  const signOutWarning = signOutPrompt?.mode === 'running'
    ? t('Some Bots are still working. Signing out will stop them.')
    : signOutPrompt?.mode === 'unknown'
      ? t('Signing out may stop running work.')
      : t('Sign out of your DeepSeek account?')

  const balanceUnavailableNode = usageUrl
    ? h('a', { className: 'bt-soft bt-soft-sm dsb-engine-link', href: usageUrl, target: '_blank', rel: 'noopener noreferrer', 'data-balance-platform-link': '' }, t('View on Platform'))
    : h('span', { className: 'bt-set-hint' }, t('View on Platform'))

  const identityTitle = signedIn
    ? (profile?.name || t('Signed in to DeepSeek'))
    : t('Not signed in')
  const identityHint = signedIn
    ? (profile?.contact || (data?.profile === undefined || data?.profile === null ? t('Loading…') : t('Account details are not available yet.')))
    : attemptStatusText

  return h('div', { className: 'dsb-engine-page', 'data-engine-section': 'account' },
    h(ReadOnlyBanner, { readOnly }),
    h(StatusAlert, { error: error || attemptErrorText }),
    h(EngineSection, {
      title: t('DeepSeek'),
      action: signedIn ? h('button', {
        type: 'button',
        className: 'bt-soft bt-soft-sm',
        disabled: refreshing || busy,
        onClick: () => { void load({ manual: true }) },
      }, refreshing ? t('Loading…') : t('Refresh')) : null,
    },
    h('div', { className: 'bt-set-row dsb-acct-identity' },
      h('div', { className: 'dsb-acct-who' },
        signedIn ? h('span', { className: 'dsb-acct-avatar', 'aria-hidden': true },
          showAvatarImg
            ? h('img', { src: avatarUrl, alt: '', onError: () => setAvatarFailedUrl(avatarUrl) })
            : h(PersonIcon)) : null,
        h('div', { className: 'bt-set-copy' },
          h('span', null, identityTitle),
          identityHint ? h('span', { className: 'bt-set-hint', role: signingIn ? 'status' : undefined }, identityHint) : null)),
      h('div', { className: 'bt-set-control' },
        signedIn
          ? h('div', { className: 'dsb-engine-inline' },
            accountInfoUrl ? h('a', { className: 'bt-soft bt-soft-sm dsb-engine-link', href: accountInfoUrl, target: '_blank', rel: 'noopener noreferrer', 'data-account-info-link': '' }, t('More account information')) : null,
            h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy || readOnly, onClick: () => { void requestSignOut() } }, t('Sign out')))
          : signingIn
            ? h('div', { className: 'dsb-engine-inline' },
              themedAuthorizeUrl ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-with-icon', 'data-copy-signin-link': '', onClick: () => { void copySignInLink() } }, copyState === 'copied' ? h(CheckIcon) : h(CopyIcon), copyLabel) : null,
              themedAuthorizeUrl ? h('a', { className: 'bt-soft bt-soft-sm dsb-engine-link', href: themedAuthorizeUrl, target: '_blank', rel: 'noopener noreferrer' }, t('Open sign-in')) : null,
              h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy || readOnly || committing, onClick: () => { void cancelSignIn() } }, t('Cancel')))
            : h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: busy || readOnly, onClick: () => { void startSignIn() } }, t('Sign in')))),
    signedIn && signOutPrompt
      ? h(Dialog, {
        variant: 'inline',
        role: 'alertdialog',
        label: t('Sign out'),
        className: 'dsb-acct-confirm',
      },
        h('span', { className: 'dsb-acct-confirm-msg' }, signOutWarning),
        h('div', { className: 'dsb-engine-inline' },
          h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: () => setSignOutPrompt(null) }, t('Cancel')),
          h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-danger', 'data-confirm-signout': '', disabled: busy || readOnly, onClick: () => { void confirmSignOut() } }, t('Confirm sign out'))))
      : null,
    signedIn ? h(EngineRow, { label: t('Topped-up balance') },
      balanceText
        ? h('span', { className: 'dsb-engine-val', 'data-account-balance': '' }, balanceText)
        : (data?.balance === undefined || data?.balance === null
          ? h('span', { className: 'bt-set-hint' }, t('Loading…'))
          : balanceUnavailableNode)) : null,
    signedIn && showBonusRow ? h(EngineRow, { label: t('Granted balance') },
      bonusText
        ? h('span', { className: 'dsb-engine-val', 'data-account-bonus': '' }, bonusText)
        : (data?.balance === undefined || data?.balance === null
          ? h('span', { className: 'bt-set-hint' }, t('Loading…'))
          : balanceUnavailableNode)) : null),
    signedIn && (usageUrl || topUpUrl || apiKeysUrl || typeof openModels === 'function') ? h(EngineSection, { title: t('Billing') },
      usageUrl ? h(EngineRow, { label: t('Usage details') },
        h('a', { className: 'bt-soft bt-soft-sm dsb-engine-link', href: usageUrl, target: '_blank', rel: 'noopener noreferrer' }, t('Open'))) : null,
      topUpUrl ? h(EngineRow, { label: t('Top up') },
        h('a', { className: 'bt-send bt-soft-sm dsb-engine-link', href: topUpUrl, target: '_blank', rel: 'noopener noreferrer' }, t('Top up'))) : null,
      (apiKeysUrl || typeof openModels === 'function') ? h(EngineRow, { label: t('Manage API keys') },
        h('div', { className: 'dsb-engine-inline' },
          apiKeysUrl ? h('a', { className: 'bt-soft bt-soft-sm dsb-engine-link', href: apiKeysUrl, target: '_blank', rel: 'noopener noreferrer', 'data-platform-api-keys': '' }, t('Platform API keys')) : null,
          typeof openModels === 'function' ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', 'data-open-local-providers': '', onClick: openModels }, t('Local providers')) : null)) : null) : null)
}
