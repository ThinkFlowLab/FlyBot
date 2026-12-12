import { createElement as h, useEffect, useRef, useState } from 'react'
import { hostText, t } from './i18n.js'

const STATE_TEXT = {
  unsupported: 'ChatGPT sign-in requires the DS Bot desktop app and OS-backed secure storage.',
  'signed-out': 'Sign in to use your ChatGPT plan',
  'signing-in': 'Complete sign-in in your browser',
  connected: 'Connected',
  'plan-usage-off': 'Enable plan usage to load your ChatGPT models',
  'needs-sign-in': 'Your ChatGPT session expired or was revoked. Sign in again.',
  'temporarily-unavailable': 'ChatGPT is temporarily unavailable. Retry without signing out.',
}
const EMPTY_MODELS = 'No models are available for this ChatGPT account.'

// Polling is authoritative, including changes made by the desktop relay. A generation
// prevents an older status read from undoing a just-completed account operation.
export function ChatGPTSettings({ actions, apply, provider }) {
  const [status, setStatus] = useState(null)
  const [pending, setPending] = useState(null)
  const [error, setError] = useState('')
  const [pollError, setPollError] = useState('')
  const [notice, setNotice] = useState('')
  const live = useRef(false)
  const generation = useRef(0)
  const busy = useRef(null)
  const lastState = useRef(null)
  const applyRef = useRef(apply)
  applyRef.current = apply
  useEffect(() => {
    live.current = true
    let disposed = false
    let timer
    const poll = async () => {
      const version = generation.current
      try {
        const next = await actions.chatgpt()
        if (!disposed && version === generation.current) {
          const prev = lastState.current
          const transition = prev !== null && ((prev !== 'connected' && next?.state === 'connected') || (prev === 'connected' && next?.state !== 'connected'))
          lastState.current = next?.state ?? null
          setStatus(next)
          setPollError('')
          if (transition) {
            setError('')
            void Promise.resolve(applyRef.current(actions.providers())).catch(() => {})
            void actions.refreshModels?.()
          }
        }
      } catch {
        if (!disposed && version === generation.current) setPollError(t('Could not read the ChatGPT connection. Retry.'))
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
    if (kind === 'sign-in') setStatus(current => ({ ...current, state: 'signing-in' }))
    try {
      const next = await ({
        'sign-in': () => actions.chatgptSignIn(body),
        cancel: () => actions.chatgptCancel(),
        'sign-out': () => actions.chatgptSignOut(),
        models: () => actions.chatgptModels(),
        retry: () => actions.chatgpt(),
      })[kind]()
      if (live.current && version === generation.current) {
        if (kind !== 'models') {
          lastState.current = next?.state ?? null
          setStatus(next)
        }
        if (kind === 'models' && Array.isArray(next) && next.length === 0) setNotice(EMPTY_MODELS)
        if (kind === 'sign-out' && next.remoteRevocationConfirmed === false) setNotice('Local credentials were cleared, but remote revocation was not confirmed.')
      }
    } catch (failure) {
      if (live.current && version === generation.current) setError(hostText(failure?.message ?? String(failure)))
    } finally {
      // Failed operations can still change the session; never infer sign-out from an error.
      try {
        const next = await actions.chatgpt()
        if (live.current && version === generation.current) {
          lastState.current = next?.state ?? null
          setStatus(next)
        }
      } catch { /* Keep the last known account and the operation's error. */ }
      try {
        if (kind !== 'retry' && kind !== 'cancel') {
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
  return h(ChatGPTControls, { status, pending, error: error || pollError, notice, models: provider?.models ?? [], operate })
}

export function ChatGPTControls({ status, pending = null, error = '', notice = '', models = [], showEmptyModels = true, operate }) {
  const state = status?.state
  const account = status?.account
  const working = pending !== null
  const button = (label, kind, body, disabled = working, extraClass = '') => h('button', {
    key: kind, type: 'button', className: extraClass || `bt-soft bt-soft-sm${kind === 'sign-out' ? ' bt-secret-danger' : ''}`,
    disabled, onClick: () => operate(kind, body),
  }, t(label))
  const controls = []
  if (!status) controls.push(button('Retry', 'retry'))
  else if (state === 'unsupported') controls.push(button('Sign in with ChatGPT', 'sign-in', undefined, true, 'bt-send bt-soft-sm'))
  else if (state === 'signing-in') controls.push(button('Cancel', 'cancel', undefined, working && pending !== 'sign-in'))
  else {
    if (state === 'signed-out' || state === 'needs-sign-in') controls.push(button('Sign in with ChatGPT', 'sign-in', undefined, working, 'bt-send bt-soft-sm'))
    if (state === 'plan-usage-off') controls.push(button('Enable plan usage', 'sign-in', { consent: true }, working, 'bt-send bt-soft-sm'))
    if (state === 'temporarily-unavailable') controls.push(button('Retry', typeof status.planUsage === 'boolean' ? 'models' : 'sign-in'))
    if (state === 'connected') controls.push(button('Refresh models', 'models'))
    if (state !== 'signed-out') controls.push(button('Sign out', 'sign-out'))
  }
  const titleNode = account?.name || account?.email
    ? h('div', { className: 'bt-xai-plan-account' },
      account.name ? h('span', null, account.name) : null,
      account.email ? h('span', { className: account.name ? 'bt-set-hint' : undefined }, account.email) : null)
    : h('span', null, t('ChatGPT Plan'))
  const hintText = t(STATE_TEXT[state] ?? 'Checking ChatGPT connection…')
  const statusNode = state === 'connected'
    ? h('span', { className: 'bt-pv-state', 'data-state': 'set', role: 'status' }, t('Connected'))
    : state === 'needs-sign-in'
      ? h('span', { className: 'bt-pv-state', 'data-state': 'missing', role: 'status' }, hintText)
      : h('span', { className: 'bt-set-hint', role: 'status' }, hintText)
  const showEmptyNotice = state === 'connected' && !working && showEmptyModels && models.length === 0 && notice !== EMPTY_MODELS
  return h('section', { className: 'bt-set-section' },
    h('h3', null, t('Account')),
    h('div', { className: 'bt-set-card bt-pv-card bt-chatgpt' },
      h('div', { className: 'bt-set-row' },
        h('div', { className: 'bt-set-copy' },
          titleNode,
          statusNode,
          typeof status?.planUsage === 'boolean' && state !== 'signed-out' && state !== 'unsupported'
            ? h('span', { className: 'bt-set-hint' }, t(status.planUsage ? 'Plan usage enabled' : 'Plan usage disabled')) : null),
        h('div', { className: 'bt-set-control bt-xai-plan-actions', 'aria-busy': working || undefined }, controls)),
      showEmptyNotice ? h('div', { className: 'bt-xai-plan-sub' },
        h('span', { className: 'bt-set-hint' }, t(EMPTY_MODELS))) : null,
      models.length > 0 ? h('div', { className: 'bt-provider-models', 'aria-label': t('Models') },
        models.map(model => h('span', { key: model.ref ?? model.id, className: 'bt-tag', title: model.ref ?? model.id }, model.name ?? model.id))) : null,
      notice ? h('div', { className: 'bt-xai-plan-sub' },
        h('span', { className: 'bt-set-hint', role: 'status' }, t(notice))) : null,
      error ? h('div', { className: 'bt-xai-plan-sub' },
        h('span', { className: 'bt-set-hint', 'data-error': '', role: 'alert' }, error)) : null))
}
