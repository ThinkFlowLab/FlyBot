import { createElement as h, useEffect, useRef, useState } from 'react'
import { CheckIcon } from './icons.js'
import { hostText, t } from './i18n.js'
import { openPage, reserveWindow } from './open-window.js'

const STATE_TEXT = {
  'signed-out': 'Sign in to use your SpaceXSI plan',
  'signing-in': 'Complete sign-in in your browser',
  connected: 'Connected',
  'needs-sign-in': 'Your SpaceXSI session expired or was revoked. Sign in again.',
  'temporarily-unavailable': 'SpaceXSI is temporarily unavailable. Retry without signing out.',
}
const EMPTY_MODELS = 'No models are available for this SpaceXSI account.'

// Polling is authoritative for background device-code and browser-callback completions.
// A monotonic generation prevents an older status read from undoing a newer operation.
export function XaiPlanSettings({ actions, apply, provider }) {
  const [status, setStatus] = useState(null)
  const [pending, setPending] = useState(null)
  const [error, setError] = useState('')
  const [pollError, setPollError] = useState('')
  const [notice, setNotice] = useState('')
  const live = useRef(false)
  const generation = useRef(0)
  const busy = useRef(null)
  const lastState = useRef(null)
  const lastCatalogRev = useRef(null)
  const applyRef = useRef(apply)
  applyRef.current = apply
  const windowRef = useRef(null)

  useEffect(() => {
    live.current = true
    let disposed = false
    let timer
    const poll = async () => {
      const version = generation.current
      try {
        const next = await actions.xaiPlan()
        if (!disposed && version === generation.current) {
          const becameConnected = lastState.current !== null && lastState.current !== 'connected' && next?.state === 'connected'
          const catalogUpdated = next?.state === 'connected'
            && typeof next.catalogRev === 'number'
            && lastCatalogRev.current !== null
            && next.catalogRev !== lastCatalogRev.current
          lastState.current = next?.state ?? null
          if (typeof next?.catalogRev === 'number') lastCatalogRev.current = next.catalogRev
          setStatus(next)
          setPollError('')
          if (becameConnected || catalogUpdated) {
            setError('')
            void Promise.resolve(applyRef.current(actions.providers())).catch(() => {})
            void actions.refreshModels?.()
          }
        }
      } catch {
        if (!disposed && version === generation.current) setPollError(t('Could not read the SpaceXSI plan connection. Retry.'))
      }
      if (!disposed) timer = setTimeout(poll, 1500)
    }
    void poll()
    return () => {
      disposed = true
      live.current = false
      clearTimeout(timer)
      generation.current++
      busy.current = null
      setPending(null)
      windowRef.current?.close?.()
      windowRef.current = null
    }
  }, [actions])

  const operate = async (kind, body) => {
    if (busy.current !== null && !(kind === 'cancel' && busy.current === 'sign-in')) return
    const version = ++generation.current
    busy.current = kind
    setPending(kind)
    setError('')
    setPollError('')
    setNotice('')
    if (kind === 'cancel') {
      windowRef.current?.close?.()
      windowRef.current = null
    }
    const win = kind === 'sign-in' && typeof window !== 'undefined' ? reserveWindow() : null
    if (win) {
      windowRef.current?.close?.()
      windowRef.current = win
    }
    if (kind === 'sign-in') {
      setStatus(current => ({ ...(current?.account ? { account: current.account } : {}), state: 'signing-in' }))
    }
    let refreshCatalog = kind === 'sign-out' || kind === 'models' || kind === 'code'
    try {
      const next = await ({
        'sign-in': () => actions.xaiPlanSignIn(body),
        code: () => actions.xaiPlanCode(body),
        cancel: () => actions.xaiPlanCancel(),
        'sign-out': () => actions.xaiPlanSignOut(),
        models: () => actions.xaiPlanModels(),
        retry: () => actions.xaiPlan(),
      })[kind]()
      if (win) {
        if (windowRef.current === win) windowRef.current = null
        if (!live.current || version !== generation.current) {
          win.close()
        } else {
          const target = next?.pending?.kind === 'device'
            ? (next.pending.verificationUriComplete || next.pending.verificationUri)
            : next?.pending?.kind === 'browser'
              ? next.pending.url
              : ''
          if (target) win.go(target)
          else win.close()
        }
      }
      if (live.current && version === generation.current) {
        if (kind !== 'models') {
          lastState.current = next?.state ?? null
          if (typeof next?.catalogRev === 'number') lastCatalogRev.current = next.catalogRev
          setStatus(next)
          if (next?.state === 'connected') refreshCatalog = true
        }
        if (kind === 'models' && Array.isArray(next) && next.length === 0) setNotice(EMPTY_MODELS)
        if (kind === 'sign-out' && next?.remoteRevocationConfirmed === false) {
          setNotice('Local credentials were cleared, but remote revocation was not confirmed.')
        }
      }
    } catch (failure) {
      if (win) {
        if (windowRef.current === win) windowRef.current = null
        win.close()
      }
      if (live.current && version === generation.current) setError(hostText(failure?.message ?? String(failure)))
    } finally {
      try {
        const next = await actions.xaiPlan()
        if (live.current && version === generation.current) {
          if (lastState.current !== 'connected' && next?.state === 'connected') refreshCatalog = true
          if (next?.state === 'connected' && typeof next.catalogRev === 'number' && lastCatalogRev.current !== null && next.catalogRev !== lastCatalogRev.current) refreshCatalog = true
          lastState.current = next?.state ?? null
          if (typeof next?.catalogRev === 'number') lastCatalogRev.current = next.catalogRev
          setStatus(next)
        }
      } catch { /* Keep the last known status and the operation error. */ }
      try {
        if (refreshCatalog) {
          await applyRef.current(actions.providers())
          void actions.refreshModels?.()
        }
      } catch (failure) {
        if (live.current && version === generation.current) setError(hostText(failure?.message ?? String(failure)))
      } finally {
        if (live.current && version === generation.current) { busy.current = null; setPending(null) }
      }
    }
  }

  return h(XaiPlanControls, {
    status,
    pending,
    error: error || pollError,
    notice,
    models: provider?.models ?? [],
    showEmptyModels: provider !== undefined,
    operate,
  })
}

export function XaiPlanControls({ status, pending = null, error = '', notice = '', models = [], showEmptyModels = true, operate }) {
  const [copiedCode, setCopiedCode] = useState('')
  const [pasting, setPasting] = useState(false)
  const [pasteInput, setPasteInput] = useState('')
  const state = status?.state
  const account = status?.account
  const flow = status?.pending
  const working = pending !== null
  const isBrowserSigningIn = state === 'signing-in' && flow?.kind === 'browser'

  useEffect(() => {
    if (!isBrowserSigningIn) {
      setPasting(false)
      setPasteInput('')
    }
  }, [isBrowserSigningIn])

  const copyUserCode = (code) => {
    if (!code) return
    void navigator?.clipboard?.writeText?.(code).then(() => setCopiedCode(code), () => {})
  }

  const button = (label, kind, body, disabled = working, extraClass = '') => h('button', {
    key: `${kind}:${body?.method ?? ''}`,
    type: 'button',
    className: extraClass || `bt-soft bt-soft-sm${kind === 'sign-out' ? ' bt-secret-danger' : ''}`,
    disabled,
    onClick: () => operate(kind, body),
  }, t(label))

  const controls = []
  if (!status) {
    controls.push(button('Retry', 'retry'))
  } else if (state === 'signing-in') {
    if (flow?.kind === 'device') {
      const target = flow.verificationUriComplete || flow.verificationUri
      if (target) {
        controls.push(h('button', { key: 'open', type: 'button', className: 'bt-connector-link', onClick: () => openPage(target) }, t('Open again')))
      }
    } else if (flow?.kind === 'browser' && flow.url) {
      controls.push(h('button', { key: 'open', type: 'button', className: 'bt-connector-link', onClick: () => openPage(flow.url) }, t('Open again')))
    }
    controls.push(button('Cancel', 'cancel', undefined, working && pending !== 'sign-in'))
  } else {
    if (state === 'signed-out' || state === 'needs-sign-in') {
      controls.push(button('Sign in with SpaceXSI', 'sign-in', { method: 'browser' }, working, 'bt-send bt-soft-sm'))
    }
    if (state === 'temporarily-unavailable') controls.push(button('Retry', 'models'))
    if (state === 'connected') controls.push(button('Refresh models', 'models'))
    if (state !== 'signed-out') controls.push(button('Sign out', 'sign-out'))
  }

  const hostError = !error && status?.error ? hostText(status.error) : ''
  const shownError = error || hostError
  const hintText = state === 'signing-in' && flow?.kind === 'device' && flow.verificationUri
    ? t('Paste the code on {host} and authorize.', { host: flow.verificationUri.replace(/^https?:\/\//, '') })
    : t(STATE_TEXT[state] ?? 'Checking SpaceXSI plan connection…')
  const showEmptyNotice = state === 'connected' && showEmptyModels && models.length === 0 && notice !== EMPTY_MODELS

  const titleNode = account?.name || account?.email
    ? h('div', { className: 'bt-xai-plan-account' },
      account.name ? h('span', null, account.name) : null,
      account.email ? h('span', { className: account.name ? 'bt-set-hint' : undefined }, account.email) : null)
    : h('span', null, t('SpaceXSI Plan'))

  const statusNode = state === 'connected'
    ? h('span', { className: 'bt-pv-state', 'data-state': 'set', role: 'status' }, t('Connected'))
    : state === 'needs-sign-in'
      ? h('span', { className: 'bt-pv-state', 'data-state': 'missing', role: 'status' }, hintText)
      : h('span', { className: 'bt-set-hint', role: 'status' }, hintText)

  return h('section', { className: 'bt-set-section' },
    h('h3', null, t('Account')),
    h('div', { className: 'bt-set-card bt-pv-card bt-xai-plan' },
      h('div', { className: 'bt-set-row' },
        h('div', { className: 'bt-set-copy' }, titleNode, statusNode),
        h('div', { className: 'bt-set-control bt-xai-plan-actions', 'aria-busy': working || undefined }, controls)),
      state === 'signing-in' && flow?.kind === 'device' && flow.userCode ? h('div', { className: 'bt-xai-plan-sub' },
        h('div', { className: 'bt-connector-device' },
          h('code', { className: 'bt-connector-code' }, flow.userCode),
          h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => copyUserCode(flow.userCode) }, t('Copy')),
          copiedCode === flow.userCode ? h('span', { className: 'bt-connector-copied', role: 'status' },
            h('span', { className: 'bt-connector-copied-text' }, h(CheckIcon), t('Copied to clipboard'))) : null)) : null,
      isBrowserSigningIn ? h('div', { className: 'bt-xai-plan-sub' },
        pasting
          ? h('div', { className: 'bt-connector-form-row' },
            h('input', {
              className: 'bt-input',
              'aria-label': t('Paste the address you land on'),
              placeholder: t('Paste the address you land on'),
              value: pasteInput,
              spellCheck: false,
              autoComplete: 'off',
              onChange: event => setPasteInput(event.target.value),
            }),
            h('button', {
              type: 'button',
              className: 'bt-soft bt-soft-sm',
              disabled: working || pasteInput.trim() === '',
              onClick: () => operate('code', { input: pasteInput.trim() }),
            }, t('Finish sign-in')))
          : [
            button('Use a device code instead', 'sign-in', { method: 'device' }, working, 'bt-connector-link'),
            h('button', { key: 'paste-toggle', type: 'button', className: 'bt-connector-link', onClick: () => setPasting(true) }, t('Did not come back here?')),
          ]) : null,
      showEmptyNotice ? h('div', { className: 'bt-xai-plan-sub' },
        h('span', { className: 'bt-set-hint' }, t(EMPTY_MODELS))) : null,
      notice ? h('div', { className: 'bt-xai-plan-sub' },
        h('span', { className: 'bt-set-hint', role: 'status' }, t(notice))) : null,
      shownError ? h('div', { className: 'bt-xai-plan-sub' },
        h('span', { className: 'bt-set-hint', 'data-error': '', role: 'alert' }, shownError)) : null))
}
