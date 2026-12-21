// Accounts on the Local agents page: each CLI's Global login and its named
// accounts, plus the official sign-in the CLI itself runs. The host starts the
// CLI's own login flow and hands back a cleaned challenge (link, code, expiry);
// no token or raw callback ever reaches this page.
import { createElement as h, useEffect, useRef, useState } from 'react'
import { AgentLogo, shortVersion } from './agent-cards.js'
import { TrashIcon } from './icons.js'
import { call } from './api.js'
import { t } from './i18n.js'

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])

// The host already checks the link; a second check here keeps a bad value from becoming an href.
export function safeAuthUrl(value) {
  try {
    const url = new URL(String(value))
    if (url.username !== '' || url.password !== '') return null
    if (url.protocol === 'https:') return url.href
    if (url.protocol === 'http:' && LOOPBACK.has(url.hostname)) return url.href
  } catch {}
  return null
}

const norm = value => String(value ?? '').trim().toLowerCase().replace(/[\s_]+/g, '-')
const SIGNED_IN = new Set(['signed-in', 'logged-in', 'ready'])
const SIGNED_OUT = new Set(['signed-out', 'not-signed-in', 'logged-out', 'needs-login', 'unauthenticated'])
const SIGNING_IN = new Set(['pending', 'signing-in', 'starting', 'waiting'])

// true, false, 'pending' or null (unknown). Unknown stays unknown, never "not signed in".
export function signedInOf(value) {
  if (value === true || value === false) return value
  const key = norm(value)
  if (SIGNED_IN.has(key)) return true
  if (SIGNED_OUT.has(key)) return false
  if (SIGNING_IN.has(key)) return 'pending'
  return null
}

export const routeOfAccount = account => account?.route
  ?? (account?.profileId ? `${account.baseRoute}@${account.profileId}` : account?.baseRoute)

const richOf = (accountsView) => {
  const list = Array.isArray(accountsView) ? accountsView : (accountsView?.accounts ?? [])
  const byRoute = new Map()
  for (const account of list) {
    const route = routeOfAccount(account)
    if (typeof route === 'string' && route !== '') byRoute.set(route, account)
  }
  return byRoute
}

const hasLogin = rich => Array.isArray(rich?.capabilities?.loginFlows) && rich.capabilities.loginFlows.length > 0

// The legacy `local-agents` view says what is installed and which profiles exist; the
// `local-agent-accounts` view adds sign-in state, plan, folders and use counts. Without the
// rich view the page still shows the legacy rows with the copy-command sign-in.
export function accountGroups(view, accountsView) {
  const rich = richOf(accountsView)
  const profiles = view?.profiles ?? []
  const groups = []
  const seen = new Set()
  const named = (profile, agentName) => {
    const extra = rich.get(profile.route)
    return {
      route: profile.route,
      isGlobal: false,
      title: profile.name,
      name: agentName,
      version: profile.version,
      configDir: extra?.configDir ?? profile.configDir ?? null,
      label: extra?.accountLabel ?? null,
      plan: extra?.plan ?? null,
      signIn: profile.signIn,
      signedIn: signedInOf(extra?.loginState ?? profile.signedIn),
      available: profile.available !== false,
      canLogin: hasLogin(extra),
      canLogout: extra?.capabilities?.logout === true,
      refs: extra?.refs ?? null,
      profile,
    }
  }
  for (const agent of view?.detected ?? []) {
    seen.add(agent.route)
    const extra = rich.get(agent.route)
    // The rich view says whether this CLI can take named accounts right now (a Grok that is too
    // old cannot); the legacy flag decides only when the host sent no rich view.
    const allowsNamed = extra?.capabilities?.namedAccounts
    groups.push({
      agent,
      installed: true,
      canAdd: typeof allowsNamed === 'boolean' ? allowsNamed : agent.supportsProfiles === true,
      accounts: [
        {
          route: agent.route,
          isGlobal: true,
          title: agent.name,
          name: agent.name,
          version: agent.version,
          path: agent.path,
          configDir: extra?.configDir ?? null,
          label: extra?.accountLabel ?? null,
          plan: extra?.plan ?? null,
          signIn: agent.signIn,
          signInCheckable: agent.signInCheckable,
          signedIn: signedInOf(extra?.loginState ?? agent.signedIn),
          available: true,
          canLogin: hasLogin(extra),
          canLogout: extra?.capabilities?.logout === true,
          refs: extra?.refs ?? null,
        },
        ...profiles.filter(profile => profile.baseRoute === agent.route).map(profile => named(profile, agent.name)),
      ],
    })
  }
  // A profile whose CLI is no longer installed still has to stay editable and removable.
  for (const profile of profiles) {
    if (seen.has(profile.baseRoute)) continue
    seen.add(profile.baseRoute)
    const name = String(profile.displayName ?? profile.name).replace(/\s*\([^)]*\)\s*$/u, '')
    groups.push({
      agent: { route: profile.baseRoute, name, supportsProfiles: false },
      installed: false,
      canAdd: false,
      accounts: profiles.filter(item => item.baseRoute === profile.baseRoute).map(item => named(item, name)),
    })
  }
  return groups
}

export function useCopySignIn(command) {
  const [note, setNote] = useState(null)
  const copy = () => {
    const done = copied => setNote({ copied, command })
    try {
      const writing = navigator.clipboard?.writeText(command)
      if (writing === undefined) { done(false); return }
      void Promise.resolve(writing).then(() => done(true), () => done(false))
    } catch {
      done(false)
    }
  }
  const message = note === null ? null : h('span', {
    className: note.copied ? 'bt-note bt-la-note' : 'bt-note bt-la-note bt-danger',
    role: note.copied ? 'status' : 'alert',
  }, note.copied
    ? t('Sign-in command copied. Run it in a terminal: {command}', { command: note.command })
    : t('Could not copy the sign-in command. Run this in a terminal: {command}', { command: note.command }))
  return { copy, message }
}

const STAGE = {
  done: ['complete', 'completed', 'done', 'success', 'signed-in'],
  failed: ['failed', 'error'],
  cancelled: ['cancelled', 'canceled'],
  expired: ['expired', 'timeout', 'timed-out'],
  waiting: ['waiting', 'pending'],
}
// `starting`, `waiting` and `submitting` are the only states of a sign-in that is still going on.
// `idle` (the host holds no run) and anything the page does not know are ended, never "waiting".
const stageOf = (challenge) => {
  if (challenge === null) return 'starting'
  const key = norm(challenge.state)
  if (key === 'starting' || key === 'submitting' || key === 'idle') return key
  for (const stage of ['done', 'failed', 'cancelled', 'expired', 'waiting']) if (STAGE[stage].includes(key)) return stage
  return 'unknown'
}
const RUNNING = new Set(['starting', 'waiting', 'submitting'])

const expiryOf = (challenge) => {
  const value = challenge?.expiresAt
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}
const clock = (ms) => {
  const total = Math.max(0, Math.ceil(ms / 1000))
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}

const hintOf = (challenge) => {
  if (challenge?.acceptsCode === true) return t('Open the page, sign in, then paste the code here.')
  switch (norm(challenge?.flow)) {
    case 'device': return t('Open the page and enter the code.')
    default: return t('Finish signing in in your browser.')
  }
}

// The CLI's own sign-in, shown under the account's row. The host owns the process: closing the
// panel waits for the host to confirm the stop, so nothing is left running in the background.
function LoginPanel({ account, replacing = false, onClose, onDone }) {
  const [challenge, setChallenge] = useState(null)
  const [error, setError] = useState('')
  const [cancelError, setCancelError] = useState('')
  const [cancelling, setCancelling] = useState(false)
  const [code, setCode] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  // The status reads kept failing. The sign-in itself may still be running, so `active` stays
  // set and closing the panel still asks the host to stop it.
  const [lost, setLost] = useState(false)
  // `attempt` numbers each sign-in run; an answer that belongs to an earlier run is dropped.
  const live = useRef({ active: false, closed: false, attempt: 0, polling: false, misses: 0, cancelling: false, stopping: undefined })
  const panel = useRef(null)
  const route = account.route
  const stage = stageOf(challenge)
  const expiresAt = expiryOf(challenge)
  const timedOut = stage === 'waiting' && expiresAt !== null && expiresAt <= now
  const shown = timedOut ? 'expired' : stage
  const waiting = !lost && RUNNING.has(shown)

  const adopt = (next, attempt) => {
    if (live.current.closed || attempt !== live.current.attempt || next === null || typeof next !== 'object') return
    const nextStage = stageOf(next)
    // An unknown state may still be a live run, so closing asks the host to stop it.
    live.current.active = RUNNING.has(nextStage) || nextStage === 'unknown'
    live.current.misses = 0
    setLost(false)
    setChallenge(next)
    if (nextStage === 'done') onDone()
  }
  // Resolves true once the host has confirmed the stop (or there was nothing to stop).
  // One cancel at a time: a second ask joins the one already on its way.
  const cancelHost = () => {
    if (!live.current.active) return Promise.resolve(true)
    if (live.current.stopping === undefined) {
      live.current.stopping = call('local-agent-login-cancel', { route }).then(
        () => { live.current.active = false; live.current.stopping = undefined; return true },
        () => { live.current.stopping = undefined; return false },
      )
    }
    return live.current.stopping
  }
  const begin = () => {
    const attempt = ++live.current.attempt
    setError('')
    setCancelError('')
    // A run that is still going stops before the next one starts; if it cannot be stopped, no
    // new one starts.
    void cancelHost().then((stopped) => {
      if (live.current.closed || attempt !== live.current.attempt) return undefined
      if (!stopped) { setCancelError(t('Could not cancel sign-in. Try again.')); return undefined }
      setCode('')
      setChallenge(null)
      setLost(false)
      setSubmitting(false)
      live.current.misses = 0
      live.current.polling = false
      live.current.active = true
      return call('local-agent-login-begin', { route }).then(
        next => adopt(next, attempt),
        (failure) => {
          if (live.current.closed || attempt !== live.current.attempt) return
          live.current.active = false
          setError(failure?.message ?? t('Could not start sign-in.'))
        },
      )
    })
  }
  // Cancel and Esc close the panel only after the host says the sign-in is stopped.
  const cancel = () => {
    if (live.current.cancelling) return
    live.current.cancelling = true
    setCancelling(true)
    setCancelError('')
    void cancelHost().then((stopped) => {
      live.current.cancelling = false
      if (live.current.closed) return
      setCancelling(false)
      if (stopped) onClose()
      else setCancelError(t('Could not cancel sign-in. Try again.'))
    })
  }

  useEffect(() => {
    panel.current?.focus()
    begin()
    return () => { live.current.closed = true; void cancelHost() }
  }, [])
  useEffect(() => {
    if (!waiting) return undefined
    const poll = setInterval(() => {
      if (live.current.polling) return
      const mine = live.current.attempt
      live.current.polling = true
      call('local-agent-login-status', { route }).then(next => adopt(next, mine), () => {
        if (live.current.closed || mine !== live.current.attempt) return
        live.current.misses += 1
        if (live.current.misses >= 3) setLost(true)
      }).finally(() => { if (mine === live.current.attempt) live.current.polling = false })
    }, 2000)
    const tick = setInterval(() => setNow(Date.now()), 1000)
    return () => { clearInterval(poll); clearInterval(tick) }
  }, [waiting])
  useEffect(() => { if (shown === 'expired') void cancelHost() }, [shown])

  const submit = () => {
    const value = code.trim()
    if (value === '' || submitting) return
    const mine = live.current.attempt
    setSubmitting(true)
    setError('')
    call('local-agent-login-submit', { route, code: value }).then(
      (next) => { if (mine === live.current.attempt) setCode(''); adopt(next, mine) },
      (failure) => { if (mine === live.current.attempt && !live.current.closed) setError(failure?.message ?? t('Sign-in failed')) },
    ).finally(() => { if (mine === live.current.attempt && !live.current.closed) setSubmitting(false) })
  }

  const url = challenge?.url === undefined || challenge?.url === null ? null : safeAuthUrl(challenge.url)
  const hint = hintOf(challenge)
  const ended = shown === 'idle' || shown === 'unknown'
  const failure = shown === 'failed' || lost || ended || (error !== '' && challenge === null)
  const retry = failure || shown === 'expired' || shown === 'cancelled'
  const detail = typeof challenge?.error === 'string' ? challenge.error.slice(0, 200) : ''

  let body
  if (retry) {
    body = h('div', { className: 'bt-la-login-line', role: 'alert' }, shown === 'expired' ? t('Sign-in timed out')
      : shown === 'cancelled' ? t('Sign-in was cancelled')
        : lost ? t('Could not check sign-in status.')
          : shown === 'idle' ? t('Sign-in is no longer active.')
            : shown === 'unknown' ? t('Sign-in status is unknown.') : (error || detail || t('Sign-in failed')))
  } else if (shown === 'done') {
    body = h('div', { className: 'bt-la-login-line', role: 'status' }, t('Signed in'))
  } else if (challenge === null) {
    body = h('div', { className: 'bt-la-login-line', role: 'status' }, t('Starting sign-in…'))
  } else {
    body = [
      h('div', { key: 'hint', className: 'bt-la-login-line' }, hint),
      url === null
        ? h('div', { key: 'bad', className: 'bt-error', role: 'alert' }, t('The sign-in link was not recognized.'))
        : h('div', { key: 'link', className: 'bt-la-login-link' },
          h('a', { className: 'bt-soft bt-soft-sm', href: url, target: '_blank', rel: 'noopener noreferrer' }, t('Open sign-in page')),
          h('span', { className: 'bt-la-path', title: url }, url)),
      challenge.userCode
        ? h('div', { key: 'code', className: 'bt-la-login-code' },
          h('span', { className: 'bt-note' }, t('Your code')),
          h('code', { className: 'bt-la-usercode' }, String(challenge.userCode)))
        : null,
      challenge.acceptsCode === true
        ? h('div', { key: 'paste', className: 'bt-la-login-paste' },
          h('input', {
            className: 'bt-input bt-la-code-input',
            value: code,
            disabled: submitting,
            placeholder: t('Authorization code'),
            'aria-label': t('Authorization code'),
            spellCheck: false,
            autoComplete: 'off',
            onChange: event => setCode(event.target.value),
            onKeyDown: (event) => { if (event.key === 'Enter') { event.preventDefault(); submit() } },
          }),
          h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: submitting || code.trim() === '', onClick: submit }, t('Submit code')))
        : null,
      error !== '' ? h('div', { key: 'error', className: 'bt-error', role: 'alert' }, error) : null,
      h('div', { key: 'wait', className: 'bt-note', role: 'status' },
        expiresAt === null ? t('Waiting for sign-in…') : `${t('Waiting for sign-in…')} ${t('Expires in {time}', { time: clock(expiresAt - now) })}`),
    ]
  }

  return h('div', {
    ref: panel,
    tabIndex: -1,
    className: 'bt-la-login',
    role: 'group',
    'aria-label': t('Sign in'),
    'aria-busy': cancelling,
    onKeyDown: (event) => { if (event.key === 'Escape') { event.stopPropagation(); cancel() } },
  },
  replacing && !retry && shown !== 'done'
    ? h('div', { className: 'bt-note bt-danger', role: 'status' }, t('Finishing sign-in ends and clears the CLI sessions on this account: Bots, group chats, tasks, Classic and archived sessions.'))
    : null,
  body,
  cancelError !== '' ? h('div', { className: 'bt-error', role: 'alert' }, cancelError) : null,
  h('div', { className: 'bt-set-actions bt-set-form-foot' },
    // Until the host confirms the stop, the only way out is to retry the stop.
    cancelError !== ''
      ? h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: cancelling, onClick: cancel }, t('Try again'))
      : [
        retry ? h('button', { key: 'again', type: 'button', className: 'bt-send bt-soft-sm', disabled: cancelling, onClick: begin }, t('Try again')) : null,
        h('button', { key: 'close', type: 'button', className: 'bt-soft bt-soft-sm', disabled: cancelling, onClick: shown === 'done' ? onClose : cancel }, retry || shown === 'done' ? t('Close') : t('Cancel')),
      ]))
}

const usesOf = (refs) => {
  if (refs === null || refs === undefined) return ''
  return [['Bots', refs.bots], ['Group chats', refs.rooms], ['Classic sessions', refs.classic], ['Archived sessions', refs.archived]]
    .filter(([, count]) => Number(count) > 0)
    .map(([label, count]) => `${t(label)} ${count}`)
    .join(' · ')
}

export function uniquePaths(list) {
  const seen = new Set()
  const out = []
  for (const raw of list) {
    const value = typeof raw === 'string' ? raw.trim() : ''
    if (value !== '' && !seen.has(value)) {
      seen.add(value)
      out.push(value)
    }
  }
  return out
}

// One account's row: who it is, whether it is signed in, and what can be done with it.
// A CLI with no guided sign-in keeps the copy-command button.
export function AccountRow({ account, readOnly = false, quotaAction = null, addAction = null, armedRemove = false, armedLogout = false, onEdit, onRemove, onLogout, onBlurRemove, onChanged, onLoginOpenChange }) {
  const [open, setOpen] = useState(false)
  // Focus goes back to the Sign in button when the panel closes.
  const signButton = useRef(null)
  const wasOpen = useRef(false)
  const onLoginOpenRef = useRef(onLoginOpenChange)
  onLoginOpenRef.current = onLoginOpenChange
  const effectiveOpen = open && !readOnly
  useEffect(() => {
    if (wasOpen.current && !effectiveOpen && !readOnly) signButton.current?.focus()
    if (wasOpen.current !== effectiveOpen) onLoginOpenRef.current?.(effectiveOpen)
    wasOpen.current = effectiveOpen
  }, [effectiveOpen, readOnly])
  useEffect(() => () => { if (wasOpen.current) onLoginOpenRef.current?.(false) }, [])
  const { copy, message } = useCopySignIn(account.signIn)
  const version = shortVersion(account.version)
  const named = account.profile !== undefined
  const present = account.available !== false
  const guided = present && account.canLogin === true
  const canCopy = present && !guided && Boolean(account.signIn) && account.signedIn !== true
  // A CLI with no sign-in check cannot answer, so say unknown instead of leaving the
  // row looking signed out (#2648). A check that answered null still means signed out.
  const status = !present ? t('Not installed')
    : account.signedIn === true ? t('Signed in')
      : account.signedIn === false ? t('Not signed in')
        : account.signedIn === 'pending' ? t('Signing in…')
          : account.signInCheckable === false ? t('Sign-in unknown') : null
  const signLabel = account.signedIn === true ? t('Sign in again') : t('Sign in')
  const uses = usesOf(account.refs)
  const cliTag = named && account.name && account.title !== account.name ? account.name : null
  const person = [cliTag, account.label, account.plan].filter(Boolean).join(' · ')
  const busy = readOnly || open
  const row = h('div', { key: 'row', className: 'bt-set-row bt-la-row' },
    h(AgentLogo, { route: account.route, name: account.name, size: 32, className: 'bt-cli-logo bt-la-logo' }),
    h('div', { className: 'bt-set-copy bt-la-copy' },
      h('span', { className: 'bt-la-head' },
        h('span', { className: 'bt-la-name' }, account.title),
        version ? h('span', { className: 'bt-la-ver', title: version }, version) : null),
      person !== '' ? h('span', { className: 'bt-la-sub' }, person) : null,
      armedRemove && uses !== '' ? h('span', { className: 'bt-note bt-la-note bt-danger', role: 'alert' }, t('Still used by {uses}. They will need another account.', { uses })) : null,
      armedLogout && account.profile === undefined ? h('span', { className: 'bt-note bt-la-note bt-danger', role: 'alert' }, t('This also signs {agent} out in your terminal.', { agent: account.name })) : null,
      message),
    status !== null || guided || canCopy || named || quotaAction !== null || addAction !== null ? h('div', { className: 'bt-set-control bt-la-actions' },
      status !== null ? h('span', { className: 'bt-la-state', 'data-state': String(present ? account.signedIn : false) },
        h('i', { className: 'bt-cli-dot', 'aria-hidden': true }), status) : null,
      guided ? h('button', { ref: signButton, type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: () => { if (!busy) setOpen(true) } }, signLabel) : null,
      canCopy ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', title: t('Copies the sign-in command'), onClick: copy }, t('Sign in')) : null,
      guided && account.canLogout && account.signedIn === true ? h('button', {
        type: 'button',
        className: armedLogout ? 'bt-soft bt-soft-sm bt-danger bt-la-armed' : 'bt-soft bt-soft-sm',
        disabled: busy,
        onClick: onLogout,
        onBlur: onBlurRemove,
      }, armedLogout ? t('Sign out?') : t('Sign out')) : null,
      addAction,
      quotaAction,
      named ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: onEdit }, t('Edit')) : null,
      named ? h('button', {
        type: 'button',
        disabled: busy,
        className: armedRemove ? 'bt-soft bt-soft-sm bt-danger bt-la-armed' : 'bt-soft bt-soft-sm bt-danger',
        'aria-label': armedRemove ? t('Click again to remove') : t('Remove'),
        onClick: onRemove,
        onBlur: onBlurRemove,
      }, armedRemove ? t('Remove?') : h(TrashIcon)) : null) : null)
  if (!open || readOnly) return row
  const close = () => setOpen(false)
  return [
    row,
    h(LoginPanel, { key: 'login', account, replacing: account.signedIn === true, onClose: close, onDone: () => { close(); onChanged?.() } }),
  ]
}
