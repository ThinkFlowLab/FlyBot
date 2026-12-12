// The Local agents page: the agent CLIs found on this machine with their Global login
// and named accounts, and custom ACP agents the user added. A Bot runs on one of these
// when the user chooses it: on the Create Bot form, or later under Runs on in the Bot's
// settings.
import { createElement as h, useEffect, useMemo, useRef, useState } from 'react'
import { AgentLogo } from './agent-cards.js'
import { AccountRow, accountGroups, signedInOf, uniquePaths } from './local-agent-accounts.js'
import { PlusIcon, TrashIcon } from './icons.js'
import { call } from './api.js'
import { t } from './i18n.js'
import { QuotaHoverRow, invalidateClientQuotas, useAutoQuotas } from './quota-strip.js'
import { SelectMenu } from './ui/controls.js'


function AgentForm({ initial, submit, close }) {
  const [name, setName] = useState(initial?.name ?? '')
  const [command, setCommand] = useState(initial?.command ?? '')
  const [args, setArgs] = useState((initial?.args ?? []).join(' '))
  const [error, setError] = useState('')
  const save = () => {
    const payload = { name, command, args: args.split(/\s+/).filter(Boolean) }
    submit(payload).then(() => close()).catch(failure => setError(failure?.message ?? String(failure)))
  }
  return h('div', { className: 'bt-set-form' },
    h('label', { className: 'bt-set-field' }, h('span', null, t('Name')), h('input', { className: 'bt-input', value: name, autoFocus: true, onChange: event => setName(event.target.value) })),
    h('div', { className: 'bt-set-form-row' },
      h('label', { className: 'bt-set-field' }, h('span', null, t('Command')), h('input', { className: 'bt-input bt-la-code-input', value: command, placeholder: 'my-agent', spellCheck: false, onChange: event => setCommand(event.target.value) })),
      h('label', { className: 'bt-set-field' }, h('span', null, t('Arguments')), h('input', { className: 'bt-input bt-la-code-input', value: args, placeholder: 'acp', spellCheck: false, onChange: event => setArgs(event.target.value) }))),
    error ? h('div', { className: 'bt-error', role: 'alert' }, error) : null,
    h('div', { className: 'bt-set-actions bt-set-form-foot' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: close }, t('Cancel')),
      h('button', { type: 'button', className: 'bt-send bt-soft-sm', onClick: save }, t('Save'))))
}

function ProfileForm({ initial, detected, submit, close }) {
  const [baseRoute, setBaseRoute] = useState(initial?.baseRoute ?? detected[0]?.route ?? '')
  const [name, setName] = useState(initial?.name ?? '')
  const [configDir, setConfigDir] = useState(initial?.customConfigDir ?? '')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const savingRef = useRef(false)
  const isEdit = Boolean(initial)
  const selectedBaseRoute = isEdit
    ? initial.baseRoute
    : (detected.some(item => item.route === baseRoute) ? baseRoute : (detected[0]?.route ?? ''))
  const canSave = !saving && (isEdit || selectedBaseRoute !== '')
  const save = () => {
    if (savingRef.current || !canSave) return
    savingRef.current = true
    setSaving(true)
    setError('')
    const payload = isEdit
      ? { route: initial.route, name, configDir: configDir.trim() === '' ? null : configDir.trim() }
      : { baseRoute: selectedBaseRoute, name, ...(configDir.trim() === '' ? {} : { configDir: configDir.trim() }) }
    submit(payload)
      .then(() => close())
      .catch((failure) => {
        savingRef.current = false
        setSaving(false)
        setError(failure?.message ?? String(failure))
      })
  }
  return h('div', { className: 'bt-set-form' },
    h('div', { className: 'bt-set-form-row' },
      isEdit
        ? h('label', { className: 'bt-set-field' },
          h('span', null, t('Agent')),
          h('input', { className: 'bt-input', value: detected.find(item => item.route === initial.baseRoute)?.name ?? initial.baseRoute, disabled: true }))
        : h('div', { className: 'bt-set-field' },
          h('span', null, t('Agent')),
          h(SelectMenu, {
            'aria-label': t('Agent'),
            value: selectedBaseRoute,
            disabled: saving || detected.length === 0,
            options: detected.map(agent => ({ value: agent.route, label: agent.name })),
            onChange: value => setBaseRoute(value),
          })),
      h('label', { className: 'bt-set-field' },
        h('span', null, t('Account name')),
        h('input', { className: 'bt-input', value: name, autoFocus: true, disabled: saving, placeholder: 'Work', maxLength: 32, onChange: event => setName(event.target.value) }))),
    h('label', { className: 'bt-set-field' },
      h('span', null, t('Config folder')),
      h('input', { className: 'bt-input bt-la-code-input', value: configDir, disabled: saving, placeholder: t('Default folder'), spellCheck: false, onChange: event => setConfigDir(event.target.value) })),
    error ? h('div', { className: 'bt-error', role: 'alert' }, error) : null,
    h('div', { className: 'bt-set-actions bt-set-form-foot' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: saving, onClick: close }, t('Cancel')),
      h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: !canSave, onClick: save }, saving ? t('Saving…') : t('Save'))))
}

// A detected agent's row: logo, name + version, path, and sign-in state. An agent that is
// already signed in or has no sign-in of its own shows no Sign in button; a CLI without a
// guided sign-in copies its command, and the copy result stays visible (#1083).
export function AgentSignInRow({ agent, account = null, ...rest }) {
  const resolved = account ?? {
    route: agent.route,
    isGlobal: true,
    title: agent.name,
    name: agent.name,
    version: agent.version,
    path: agent.path,
    signIn: agent.signIn,
    signInCheckable: agent.signInCheckable,
    signedIn: signedInOf(agent.signedIn),
  }
  const paths = uniquePaths([resolved.path, resolved.configDir])
  const row = h(AccountRow, { ...rest, account: resolved })
  return paths.length > 0 ? h(QuotaHoverRow, { supportsQuota: false, paths }, row) : row
}

function CustomAgentRow({ agent, readOnly, armed, onEdit, onRemove, onBlurRemove }) {
  const command = [agent.command, ...(agent.args ?? [])].join(' ').trim()
  const row = h('div', { className: 'bt-set-row bt-la-row' },
    h(AgentLogo, { route: agent.route, name: agent.name, size: 32, className: 'bt-cli-logo bt-la-logo' }),
    h('div', { className: 'bt-set-copy bt-la-copy' },
      h('span', { className: 'bt-la-head' }, h('span', { className: 'bt-la-name' }, agent.name))),
    h('div', { className: 'bt-set-control bt-la-actions' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: readOnly, onClick: onEdit }, t('Edit')),
      h('button', {
        type: 'button',
        disabled: readOnly,
        className: armed ? 'bt-soft bt-soft-sm bt-danger bt-la-armed' : 'bt-soft bt-soft-sm bt-danger',
        'aria-label': armed ? t('Click again to remove') : t('Remove'),
        onClick: onRemove,
        onBlur: onBlurRemove,
      }, armed ? t('Remove?') : h(TrashIcon))))
  return h(QuotaHoverRow, { supportsQuota: false, paths: uniquePaths([command]) }, row)
}

function quotaEligibleRoutesOf(viewData) {
  if (!viewData || viewData.available === false) return []
  const routes = []
  const detectedByRoute = new Map()
  for (const agent of (viewData.detected ?? [])) {
    if (!agent?.route) continue
    detectedByRoute.set(agent.route, agent)
    if (agent.supportsQuota === true && agent.signedIn !== false) routes.push(agent.route)
  }
  for (const profile of (viewData.profiles ?? [])) {
    if (!profile?.route || profile.supportsQuota !== true || profile.signedIn === false) continue
    if (profile.baseRoute && !detectedByRoute.has(profile.baseRoute)) continue
    routes.push(profile.route)
  }
  return routes
}

export function LocalAgentsPage({ run, readOnly = false }) {
  const [view, setView] = useState(null)
  const [editing, setEditing] = useState(null) // 'new' | 'profile:new' | custom.id | 'profile:' + route
  const [armedRemove, setArmedRemove] = useState(null) // custom.id | 'profile:' + route | 'logout:' + route
  const [failed, setFailed] = useState(false)
  const [loginOpenRoutes, setLoginOpenRoutes] = useState(() => new Set())
  const [accounts, setAccounts] = useState(null)
  const [accountsError, setAccountsError] = useState(false)
  const accountsSeq = useRef(0)
  const loadSeq = useRef(0)
  const latestViewRef = useRef(null)
  const latestLoadPromiseRef = useRef(null)
  const droppedRoutesRef = useRef(new Set())
  // run() reports a failure and resolves to whether it worked, so the page's
  // data is taken from the call itself.
  // Only a host that does not know the endpoint falls back to the copy-command sign-in; any
  // other failure is shown, so a CLI with guided sign-in is never quietly downgraded.
  const loadAccounts = () => {
    const mine = ++accountsSeq.current
    return call('local-agent-accounts').then((next) => {
      if (mine !== accountsSeq.current) return
      setAccounts(next)
      setAccountsError(false)
    }, (failure) => {
      if (mine !== accountsSeq.current) return
      setAccounts(null)
      setAccountsError(failure?.code !== 'bot/not-found' && failure?.code !== 'HTTP_404')
    })
  }
  const load = (endpoint) => {
    const mine = ++loadSeq.current
    setFailed(false)
    let loaded = null
    const task = run(call(endpoint).then((next) => {
      loaded = next
      if (mine !== loadSeq.current) return next
      latestViewRef.current = next
      droppedRoutesRef.current.clear()
      setView(next)
      setFailed(false)
      void loadAccounts()
      return next
    }, (err) => {
      if (mine === loadSeq.current) setFailed(true)
      throw err
    })).then((ok) => {
      if (!ok) return null
      if (mine === loadSeq.current) return loaded
      const latest = latestLoadPromiseRef.current
      if (latest && latest !== task) return latest.then(newer => newer ?? latestViewRef.current ?? loaded)
      return latestViewRef.current ?? loaded
    })
    latestLoadPromiseRef.current = task
    return task
  }
  useEffect(() => { void load('local-agents') }, [])

  const groups = useMemo(() => (view && view.available !== false ? accountGroups(view, accounts) : []), [view, accounts])
  const addableAgents = useMemo(
    () => groups.filter(group => group.installed && group.canAdd).map(group => group.agent),
    [groups],
  )

  // Prefetch quotas for every signed-in quota-capable account as soon as Models → Local agents
  // loads, so hovering any row shows its meters immediately without waiting for a cold CLI probe.
  const { quotaRoutes, initialQuotas } = useMemo(() => {
    const routes = []
    const initial = {}
    for (const group of groups) {
      for (const account of group.accounts) {
        const profile = account.profile
        const supportsQuota = account.isGlobal
          ? group.agent.supportsQuota === true
          : account.available !== false && profile?.supportsQuota === true
        if (!supportsQuota || account.signedIn === false) continue
        routes.push(account.route)
        const snap = account.isGlobal ? (group.agent.quota ?? null) : (profile?.quota ?? null)
        if (snap !== null) initial[account.route] = snap
      }
    }
    return { quotaRoutes: routes, initialQuotas: initial }
  }, [groups])

  const { quotas, loadingByRoute, refreshOne, refreshRoutes } = useAutoQuotas(quotaRoutes, initialQuotas)

  const refresh = () => {
    if (readOnly) return Promise.resolve(null)
    return load('local-agent-refresh').then((next) => {
      if (next === null) return null
      const dropped = droppedRoutesRef.current
      const freshRoutes = quotaEligibleRoutesOf(next).filter(route => !dropped.has(route))
      invalidateClientQuotas([...new Set([...quotaRoutes, ...freshRoutes, ...dropped])])
      refreshRoutes(freshRoutes, true)
      return next
    })
  }

  const reloadAfterAccountChange = (route, { refetch = true } = {}) => {
    if (refetch) droppedRoutesRef.current.delete(route)
    else droppedRoutesRef.current.add(route)
    invalidateClientQuotas([route])
    return load('local-agents').then((next) => {
      if (next !== null && refetch && !droppedRoutesRef.current.has(route) && quotaEligibleRoutesOf(next).includes(route)) {
        refreshRoutes([route], true)
      }
      return next
    })
  }

  if (view === null) {
    return h('section', { className: 'bt-set-section', 'data-tour': 'la-detected' },
      h('div', { className: 'bt-la-sec-head' }, h('h3', null, t('Detected agents'))),
      h('div', { className: 'bt-set-card' },
        failed
          ? h('div', { className: 'bt-set-row' },
              h('span', { className: 'bt-set-hint bt-danger', role: 'alert' }, t('Could not load local agents.')),
              h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => void load('local-agents') }, t('Try again')))
          : h('div', { className: 'bt-set-row' },
              h('span', { className: 'bt-set-hint', role: 'status' }, t('Checking local agents…')))))
  }
  if (view.available === false) return h('p', { className: 'bt-set-hint' }, t('This DSH cannot register local agent routes.'))
  // The first click arms, the second acts; leaving the button disarms.
  const confirmed = (key) => {
    if (readOnly) return false
    if (armedRemove !== key) { setArmedRemove(key); return false }
    setArmedRemove(null)
    return true
  }
  const disarm = (key) => { if (armedRemove === key) setArmedRemove(null) }
  const renderAccountRow = (group, account) => {
    const profile = account.profile
    const key = profile === undefined ? null : `profile:${account.route}`
    if (key !== null && editing === key && !readOnly) {
      return h(ProfileForm, {
        key,
        initial: profile,
        detected: [group.agent],
        close: () => setEditing(null),
        submit: payload => call('local-agent-profile-update', payload).then(() => reloadAfterAccountChange(account.route)),
      })
    }
    const logoutKey = `logout:${account.route}`
    const row = h(AccountRow, {
      key: account.route,
      account,
      readOnly,
      armedRemove: key !== null && armedRemove === key,
      armedLogout: armedRemove === logoutKey,
      onEdit: () => { if (!readOnly) { setArmedRemove(null); setEditing(key) } },
      onRemove: () => { if (confirmed(key)) void run(call('local-agent-profile-remove', { route: account.route })).then((ok) => { if (ok) void reloadAfterAccountChange(account.route, { refetch: false }) }) },
      onLogout: () => { if (confirmed(logoutKey)) void run(call('local-agent-logout', { route: account.route })).then((ok) => { if (ok) void reloadAfterAccountChange(account.route, { refetch: false }) }) },
      onBlurRemove: () => { disarm(key); disarm(logoutKey) },
      onChanged: () => { void reloadAfterAccountChange(account.route) },
      onLoginOpenChange: (isOpen) => setLoginOpenRoutes((prev) => {
        const has = prev.has(account.route)
        if (isOpen === has) return prev
        const next = new Set(prev)
        if (isOpen) next.add(account.route)
        else next.delete(account.route)
        return next
      }),
    })
    const supportsQuota = (account.isGlobal
      ? group.agent.supportsQuota === true
      : account.available !== false && profile?.supportsQuota === true) && account.signedIn !== false
    const paths = uniquePaths([account.path, account.configDir])
    if (!supportsQuota && paths.length === 0) return row
    return h(QuotaHoverRow, {
      key: account.route,
      route: account.route,
      supportsQuota,
      initialQuota: account.isGlobal ? (group.agent.quota ?? null) : (profile?.quota ?? null),
      quota: supportsQuota ? (quotas[account.route] ?? null) : null,
      loading: supportsQuota ? loadingByRoute[account.route] === true : false,
      onRefresh: supportsQuota ? () => refreshOne(account.route) : undefined,
      paths,
      disabled: loginOpenRoutes.has(account.route),
    }, row)
  }
  return [
    h('section', { key: 'found', className: 'bt-set-section', 'data-tour': 'la-detected' },
      h('div', { className: 'bt-la-sec-head' },
        h('h3', null, t('Detected agents')),
        h('div', { className: 'bt-la-sec-actions' },
          addableAgents.length > 0 && editing !== 'profile:new'
            ? h('button', {
              type: 'button',
              className: 'bt-soft bt-soft-sm bt-with-icon',
              disabled: readOnly,
              'aria-label': t('Add account'),
              onClick: () => { if (!readOnly) { setArmedRemove(null); setEditing('profile:new') } },
            }, h(PlusIcon), t('Add account'))
            : null,
          h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: readOnly, onClick: refresh }, t('Refresh')))),
      h('div', { className: 'bt-set-card' },
        accountsError ? h('div', { className: 'bt-set-row' },
          h('span', { className: 'bt-set-hint bt-danger', role: 'alert' }, t('Could not load account details.')),
          h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => void loadAccounts() }, t('Try again'))) : null,
        groups.length === 0 && editing !== 'profile:new'
          ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('No agent CLIs found')))
          : null,
        groups.map(group => group.accounts.map(account => renderAccountRow(group, account))),
        editing === 'profile:new' && !readOnly && addableAgents.length > 0
          ? h(ProfileForm, {
            key: 'profile:new',
            detected: addableAgents,
            close: () => setEditing(null),
            submit: payload => call('local-agent-profile-add', payload).then(() => load('local-agents')),
          })
          : null)),
    h('section', { key: 'custom', className: 'bt-set-section' },
      h('div', { className: 'bt-la-sec-head' },
        h('h3', null, t('Custom agents')),
        editing === 'new' ? null : h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-with-icon', disabled: readOnly, 'aria-label': t('Add agent'), 'data-tour': 'la-add', onClick: () => { if (!readOnly) { setArmedRemove(null); setEditing('new') } } }, h(PlusIcon), t('Add agent'))),
      h('div', { className: 'bt-set-card' },
        view.custom.length === 0 && editing !== 'new'
          ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('No custom agents yet.')))
          : null,
        view.custom.map(agent => (editing === agent.id && !readOnly
          ? h(AgentForm, { key: agent.id, initial: agent, close: () => setEditing(null), submit: payload => call('local-agent-update', { id: agent.id, ...payload }).then(() => load('local-agents')) })
          : h(CustomAgentRow, {
            key: agent.id,
            agent,
            readOnly,
            armed: armedRemove === agent.id,
            onEdit: () => { if (!readOnly) { setArmedRemove(null); setEditing(agent.id) } },
            onRemove: () => {
              if (readOnly) return
              if (armedRemove !== agent.id) { setArmedRemove(agent.id); return }
              setArmedRemove(null)
              void run(call('local-agent-remove', { id: agent.id })).then(() => load('local-agents'))
            },
            onBlurRemove: () => { if (armedRemove === agent.id) setArmedRemove(null) },
          }))),
        editing === 'new'
          ? h(AgentForm, { key: 'new', close: () => setEditing(null), submit: payload => call('local-agent-add', payload).then(() => load('local-agents')) })
          : null)),
  ]
}
