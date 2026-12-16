import { createElement as h, useEffect, useRef, useState } from 'react'
import { GitHubMark } from './connector-marks.js'
import { hostText, t } from './i18n.js'

const PROVIDER_LABELS = {
  google: 'Google',
  github: 'GitHub',
  zhihu: 'Zhihu',
}

const FALLBACK_PROVIDERS = [
  { id: 'google', label: 'Google' },
  { id: 'github', label: 'GitHub' },
  { id: 'zhihu', label: 'Zhihu' },
]

function isRemoteBrowser() {
  if (typeof window === 'undefined' || !window.location) return false
  const { protocol, hostname } = window.location
  if ((protocol !== 'http:' && protocol !== 'https:') || !hostname) return false
  const lower = hostname.toLowerCase()
  return lower !== '127.0.0.1' && lower !== 'localhost' && lower !== '[::1]' && lower !== '::1'
}

function GoogleIcon() {
  return h('svg', { width: 15, height: 15, viewBox: '0 0 16 16', fill: 'currentColor', 'aria-hidden': true },
    h('path', { d: 'M15.545 6.558a9.42 9.42 0 0 1 .139 1.626c0 2.434-.87 4.492-2.384 5.885h.002C11.978 15.292 10.158 16 8 16A8 8 0 1 1 8 0a7.689 7.689 0 0 1 5.352 2.082l-2.284 2.284A4.347 4.347 0 0 0 8 3.166c-2.087 0-3.86 1.408-4.492 3.304a4.792 4.792 0 0 0 0 3.063h.003c.635 1.893 2.405 3.301 4.492 3.301 1.078 0 2.004-.276 2.722-.764h-.003a3.702 3.702 0 0 0 1.599-2.431H8v-3.08h7.545z' }))
}

function ZhihuIcon() {
  return h('svg', { width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    h('path', { d: 'M3.5 2.5 2.4 6M2.8 4.6h4.4M2 8.2h5.4M5 4.6c-.1 3.6-1 6.3-3 8.5M5.2 9.3l2.2 2.4M9.2 4.2h4.4v7.6H9.2z' }))
}

function ProviderIcon({ id }) {
  if (id === 'github') return h('span', { className: 'bt-cloud-icon' }, h(GitHubMark))
  if (id === 'google') return h('span', { className: 'bt-cloud-icon' }, h(GoogleIcon))
  if (id === 'zhihu') return h('span', { className: 'bt-cloud-icon' }, h(ZhihuIcon))
  return null
}

function initialOf(user) {
  const raw = String(user?.displayName || user?.email || 'D').trim()
  return (raw[0] || 'D').toUpperCase()
}

function providerLabel(id, fallback) {
  return t(PROVIDER_LABELS[id] ?? fallback ?? id)
}

export function CloudAccountPage({ roster, actions, Section, Row }) {
  const readOnly = Boolean(roster?.readOnly)
  const initial = roster?.cloudAuth ?? null
  const [status, setStatus] = useState(initial)
  const [statusReady, setStatusReady] = useState(() => (
    (Array.isArray(initial?.providers) && initial?.providersReachable !== false)
    || typeof actions?.cloudAuthStatus !== 'function'
  ))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [copied, setCopied] = useState(false)
  const [copiedCode, setCopiedCode] = useState(false)
  const [showManual, setShowManual] = useState(() => Boolean(initial?.pending?.manualCallback))
  const [callbackUrl, setCallbackUrl] = useState('')
  const copyTimer = useRef(null)
  const copyCodeTimer = useRef(null)
  const live = useRef(false)

  useEffect(() => {
    if (!roster?.cloudAuth) return
    setStatus(prev => ({
      ...roster.cloudAuth,
      providers: roster.cloudAuth.providers ?? prev?.providers ?? null,
    }))
    if (Array.isArray(roster.cloudAuth.providers) && roster.cloudAuth.providersReachable !== false) {
      setStatusReady(true)
    }
  }, [roster?.cloudAuth])

  useEffect(() => {
    live.current = true
    if (typeof actions?.cloudAuthStatus !== 'function') {
      setStatusReady(true)
      return () => {
        live.current = false
        clearTimeout(copyTimer.current)
        clearTimeout(copyCodeTimer.current)
      }
    }
    void actions.cloudAuthStatus().then((next) => {
      if (!live.current) return
      if (next) setStatus(next)
      setStatusReady(true)
    }, () => {
      if (live.current) setStatusReady(true)
    })
    return () => {
      live.current = false
      clearTimeout(copyTimer.current)
      clearTimeout(copyCodeTimer.current)
    }
  }, [actions])

  const signedIn = Boolean(status?.signedIn && status?.user)
  const pending = status?.pending ?? null
  const pendingKey = pending ? `${pending.startedAt ?? ''}:${pending.authorizeUrl ?? ''}` : ''
  const pendingManual = Boolean(pending?.manualCallback)

  useEffect(() => {
    setCallbackUrl('')
    setShowManual(pendingManual)
    setCopiedCode(false)
    setError('')
  }, [pendingKey, pendingManual, signedIn])

  useEffect(() => {
    if (!pendingKey) return undefined
    let cancelled = false
    const timer = setInterval(() => {
      void actions.cloudAuthStatus?.().then((next) => {
        if (!cancelled && live.current && next) setStatus(next)
      }, () => {})
    }, 1500)
    return () => { cancelled = true; clearInterval(timer) }
  }, [pendingKey, actions])

  const start = async (providerId) => {
    if (readOnly || busy) return
    setBusy(true)
    setError('')
    try {
      const remote = isRemoteBrowser()
      const next = remote
        ? await actions.cloudAuthStart(providerId, { remote: true })
        : await actions.cloudAuthStart(providerId)
      if (live.current && next) setStatus(next)
      if (typeof next?.authorizeUrl === 'string' && next.authorizeUrl !== '') {
        window.open(next.authorizeUrl, '_blank', 'noopener,noreferrer')
      }
    } catch (failure) {
      if (live.current) setError(hostText(failure?.message ?? String(failure)))
    } finally {
      if (live.current) setBusy(false)
    }
  }

  const completeManual = async () => {
    const trimmed = callbackUrl.trim()
    if (readOnly || busy || !trimmed || typeof actions?.cloudAuthComplete !== 'function') return
    setBusy(true)
    setError('')
    try {
      const next = await actions.cloudAuthComplete(trimmed)
      if (live.current && next) setStatus(next)
    } catch (failure) {
      if (live.current) setError(hostText(failure?.message ?? String(failure)))
    } finally {
      if (live.current) setBusy(false)
    }
  }

  const cancel = async () => {
    if (readOnly || busy) return
    setBusy(true)
    setError('')
    try {
      const next = await actions.cloudAuthCancel()
      if (live.current && next) setStatus(next)
    } catch (failure) {
      if (live.current) setError(hostText(failure?.message ?? String(failure)))
    } finally {
      if (live.current) setBusy(false)
    }
  }

  const signOut = async () => {
    if (readOnly || busy) return
    setBusy(true)
    setError('')
    try {
      const next = await actions.cloudAuthSignOut()
      if (live.current && next) setStatus(next)
    } catch (failure) {
      if (live.current) setError(hostText(failure?.message ?? String(failure)))
    } finally {
      if (live.current) setBusy(false)
    }
  }

  const copyUrl = (url) => {
    const task = navigator.clipboard?.writeText(url)
    if (!task) { setError(t('Clipboard is not available')); return }
    void task.then(() => {
      if (!live.current) return
      setCopied(true)
      clearTimeout(copyTimer.current)
      copyTimer.current = setTimeout(() => { if (live.current) setCopied(false) }, 2000)
    }, () => { if (live.current) setError(t('Clipboard is not available')) })
  }

  const copyCode = (code) => {
    const task = navigator.clipboard?.writeText(code)
    if (!task) { setError(t('Clipboard is not available')); return }
    void task.then(() => {
      if (!live.current) return
      setCopiedCode(true)
      clearTimeout(copyCodeTimer.current)
      copyCodeTimer.current = setTimeout(() => { if (live.current) setCopiedCode(false) }, 2000)
    }, () => { if (live.current) setError(t('Clipboard is not available')) })
  }

  const user = status?.user ?? null
  const hasServerProviders = Array.isArray(status?.providers) && status?.providersReachable !== false
  const loadingProviders = !statusReady && !hasServerProviders
  const providers = hasServerProviders ? status.providers : FALLBACK_PROVIDERS
  const displayError = error || (status?.error ? hostText(status.error) : '')
  const isDevicePending = pending?.mode === 'device'
  const canManualCallback = Boolean(
    pending
    && !isDevicePending
    && typeof actions?.cloudAuthComplete === 'function',
  )

  return h('div', { className: 'bt-cloud-account' },
    h(Section, { title: t('DS Bot'), settingId: 'cloud-sign-in' },
      signedIn
        ? h('div', { className: 'bt-set-row bt-cloud-profile' },
          h('div', { className: 'bt-cloud-identity' },
            user.avatarUrl
              ? h('img', { className: 'bt-cloud-avatar', src: user.avatarUrl, alt: '', referrerPolicy: 'no-referrer' })
              : h('span', { className: 'bt-cloud-avatar bt-cloud-avatar-fallback', 'aria-hidden': true }, initialOf(user)),
            h('div', { className: 'bt-cloud-meta' },
              h('div', { className: 'bt-cloud-name' }, user.displayName || user.email || t('Signed in')),
              h('div', { className: 'bt-cloud-sub' },
                user.email ? h('span', { className: 'bt-set-hint' }, user.email) : null,
                ...(Array.isArray(user.providers) ? user.providers.map(id => h('span', { key: id, className: 'bt-tag' }, providerLabel(id))) : [])))),
          h('button', {
            type: 'button',
            className: 'bt-soft bt-soft-sm',
            disabled: busy || readOnly,
            onClick: signOut,
          }, t('Sign out')))
        : pending
          ? [
            h(Row, {
              key: 'pending-row',
              label: t('Signing in with {provider}', { provider: providerLabel(pending.provider) }),
              hint: isDevicePending && pending.userCode
                ? h('span', { className: 'bt-cloud-code-hint' },
                  t('Enter this code in your browser'),
                  h('code', { className: 'bt-cloud-code' }, pending.userCode),
                  h('button', {
                    type: 'button',
                    className: 'bt-connector-link',
                    onClick: () => copyCode(pending.userCode),
                  }, copiedCode ? t('Copied') : t('Copy')))
                : t('Complete sign-in in your browser'),
            },
            h('div', { className: 'bt-cloud-actions' },
              h('a', {
                className: 'bt-send bt-soft-sm',
                href: pending.authorizeUrl,
                target: '_blank',
                rel: 'noopener noreferrer',
              }, t('Open browser')),
              h('button', {
                type: 'button',
                className: 'bt-soft bt-soft-sm',
                onClick: () => copyUrl(pending.authorizeUrl),
              }, copied ? t('Copied') : t('Copy link')),
              h('button', {
                type: 'button',
                className: 'bt-soft bt-soft-sm',
                disabled: busy || readOnly,
                onClick: cancel,
              }, t('Cancel')))),
            canManualCallback
              ? (showManual
                ? h('form', {
                  key: 'manual-form',
                  className: 'bt-cloud-manual',
                  onSubmit: (e) => { e.preventDefault(); void completeManual() },
                },
                h('input', {
                  type: 'text',
                  className: 'bt-input bt-cloud-manual-input',
                  'aria-label': t('Paste the address you land on'),
                  placeholder: t('Paste the address you land on'),
                  value: callbackUrl,
                  spellCheck: false,
                  autoComplete: 'off',
                  disabled: busy || readOnly,
                  onChange: e => setCallbackUrl(e.target.value),
                }),
                h('button', {
                  type: 'submit',
                  className: 'bt-soft bt-soft-sm',
                  disabled: busy || readOnly || callbackUrl.trim() === '',
                }, t('Finish sign-in')))
                : h('div', { key: 'manual-toggle', className: 'bt-cloud-manual-toggle' },
                  h('button', {
                    type: 'button',
                    className: 'bt-connector-link',
                    disabled: busy || readOnly,
                    onClick: () => setShowManual(true),
                  }, t('Did not come back here?'))))
              : null,
          ]
          : h(Row, {
            label: t('Sign in'),
            hint: status?.sessionExpired ? t('Session expired. Sign in again.') : undefined,
            className: status?.sessionExpired ? 'bt-phone-warn' : '',
          },
          h('div', { className: 'bt-cloud-actions' },
            loadingProviders
              ? h('span', { className: 'bt-set-hint bt-cloud-loading', 'aria-live': 'polite' }, t('Loading…'))
              : providers.map(entry => h('button', {
                key: entry.id,
                type: 'button',
                className: 'bt-soft bt-soft-sm bt-cloud-provider-btn',
                disabled: busy || readOnly,
                onClick: () => start(entry.id),
              }, h(ProviderIcon, { id: entry.id }), h('span', null, providerLabel(entry.id, entry.label)))))),
      displayError ? h('div', { className: 'bt-cloud-error', role: 'alert' }, displayError) : null))
}
