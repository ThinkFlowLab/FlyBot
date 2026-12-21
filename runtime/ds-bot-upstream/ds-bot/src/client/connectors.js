// Settings → Connectors: connected rows, a catalog with search and categories,
// an Add menu, and the mailbox. One row component draws the mark, name, status
// and the expanding panels (browser sign-in, device code, key/token, client).
import { createElement as h, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Switch, SwitchRow } from './bot-settings.js'
import { Segmented, useMorph } from './motion.js'
import { openPage, reserveWindow } from './open-window.js'
import { contentText, currentPart } from './text.js'
import { useDockHold } from './card-hold.js'
import { heldCardKey } from './sources.js'
import { CellEmpty } from './cell-empty.js'
import { hostText, t } from './i18n.js'
import { CheckIcon, ChevronDownIcon } from './icons.js'
import { useEscape } from './overlay-hooks.js'
import { DeepView } from './ui/deep-view.js'
import { DeepViewActions, DeepViewFields, MaskedInput, useCardAction } from './ui/deep-view-blocks.js'
import { lruSet } from './memo.js'
import { clientFacts } from './diagnostics.js'

export { GitHubMark } from './connector-marks.js'
import { MARKS } from './connector-marks.js'
export { BotConnectors } from './bot-connectors.js'

const TOKEN_URL = 'https://github.com/settings/personal-access-tokens/new'
// Rows show the service mark, or a generated monogram for custom entries.
export function ConnectorMark({ connector }) {
  const Mark = MARKS[connector.id]
  if (Mark) return h(Mark)
  let hash = 0
  for (const ch of String(connector.id)) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0
  return h('span', { className: 'bt-connector-mono', style: { '--bt-hue': hash % 360 }, 'aria-hidden': true }, (connector.name ?? '?').slice(0, 1).toUpperCase())
}


export function cliSetupText(setup) {
  if (!setup) return null
  if (setup.phase === 'downloading') {
    return typeof setup.progress === 'number'
      ? t('Downloading Grok CLI… {percent}%', { percent: setup.progress })
      : t('Downloading Grok CLI…')
  }
  if (setup.phase === 'verifying') return t('Setting up Grok CLI…')
  return null
}

function statusText(connector) {
  if (connector.state === 'connecting') {
    if (connector.pending) return t('Waiting for sign-in…')
    return cliSetupText(connector.cli?.setup) ?? t('Connecting…')
  }
  if ((connector.state === 'off' || connector.state === 'needs-sign-in') && connector.auth?.allowlist && !connector.auth.client?.id) return t('Remote MCP unavailable')
  if (connector.state === 'needs-sign-in') return t('Sign in again')
  if (connector.state === 'needs-client') return t('This service needs an app client ID')
  if (connector.state === 'error') return t('Could not connect: {error}', { error: hostText(connector.error ?? '') })
  if (connector.state === 'ready') {
    const who = connector.account ? t('Connected as {account}', { account: connector.account }) : t('Connected')
    return connector.tools > 0 ? `${who} · ${t('{count} tools', { count: connector.tools })}` : who
  }
  return connector.about ? t(connector.about) : ''
}

// Sign-in pages open on their own when Connect is clicked; these panels say what
// is happening and keep a way back if the page was closed or never came back.
function BrowserPanel({ connector, actions, run }) {
  const [pasting, setPasting] = useState(false)
  const [input, setInput] = useState('')
  const controls = h('span', { className: 'bt-connector-form-actions' },
    h('button', { type: 'button', className: 'bt-connector-link', onClick: () => openPage(connector.pending.url) }, t('Open again')),
    h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => void run(actions.connectorCancel(connector.id)) }, t('Cancel')))
  return h('div', { className: 'bt-connector-form' },
    h('span', { className: 'bt-connector-wait' }, t('Finish signing in in your browser.')),
    pasting
      ? [
        h('div', { key: 'paste', className: 'bt-connector-form-row' },
          h('input', { className: 'bt-input', 'aria-label': t('Paste the address you land on'), placeholder: t('Paste the address you land on'), value: input, spellCheck: false, autoComplete: 'off', autoFocus: true, onChange: e => setInput(e.target.value) }),
          h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: input.trim() === '', onClick: () => void run(actions.connectorSignInCode(connector.id, input.trim())) }, t('Finish sign-in'))),
        h('div', { key: 'actions', className: 'bt-connector-form-row bt-connector-form-end' }, controls),
      ]
      : h('div', { className: 'bt-connector-form-row' },
        h('button', { type: 'button', className: 'bt-connector-link', onClick: () => setPasting(true) }, t('Did not come back here?')),
        controls))
}

// The copy has to start before the sign-in page takes the focus, and the host's
// update can mount the panel before or after it ends. The panel watches this
// count, so it says "copied" only for a write that worked, in either order.
const MAX_CODE_COPIES = 50
export const codeCopies = new Map()
const copyWatchers = new Set()
const copyCode = code => navigator.clipboard?.writeText(code).then(() => {
  lruSet(codeCopies, code, (codeCopies.get(code) ?? 0) + 1, MAX_CODE_COPIES)
  for (const watcher of copyWatchers) watcher()
}, () => {})
const watchCopies = (watcher) => { copyWatchers.add(watcher); return () => copyWatchers.delete(watcher) }

function DevicePanel({ connector, actions, run, onUseToken }) {
  const { userCode, verificationUri, verificationUriComplete } = connector.pending
  const openUrl = verificationUriComplete || verificationUri
  const hostLabel = verificationUri.replace(/^https?:\/\//, '').split('?')[0]
  const copies = useSyncExternalStore(watchCopies, () => codeCopies.get(userCode) ?? 0)
  return h('div', { className: 'bt-connector-form' },
    h('div', { className: 'bt-connector-device' },
      h('code', { className: 'bt-connector-code' }, userCode),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => void copyCode(userCode) }, t('Copy')),
      h('span', { className: 'bt-connector-copied', role: 'status' },
        copies > 0 ? h('span', { key: copies, className: 'bt-connector-copied-text' }, h(CheckIcon), t('Copied to clipboard')) : null)),
    h('div', { className: 'bt-connector-form-row' },
      h('span', { className: 'bt-connector-wait' }, t('Paste the code on {host} and authorize.', { host: hostLabel })),
      h('button', { type: 'button', className: 'bt-connector-link', onClick: () => openPage(openUrl) }, t('Open again')),
      connector.auth?.token === true && onUseToken ? h('button', { type: 'button', className: 'bt-connector-link', onClick: () => void run(actions.connectorCancel(connector.id), onUseToken) }, t('Use a token instead')) : null,
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => void run(actions.connectorCancel(connector.id)) }, t('Cancel'))))
}

// What a sign-in in progress shows, on a catalog tile and in the app's own view.
export function SignInPanel({ connector, actions, run, onUseToken }) {
  const kind = connector.pending?.kind
  if (kind === 'browser') return h(BrowserPanel, { connector, actions, run })
  if (kind === 'device') return h(DevicePanel, { connector, actions, run, onUseToken })
  return null
}

function ClientPanel({ connector, actions, run }) {
  const [clientId, setClientId] = useState('')
  const [clientSecret, setClientSecret] = useState('')
  const setup = connector.auth?.clientSetup
  const app = setup?.appUrl?.replace(/^https?:\/\//, '')
  const uri = connector.redirectUri
  const copies = useSyncExternalStore(watchCopies, () => codeCopies.get(uri) ?? 0)
  return h('div', { className: 'bt-connector-form' },
    // The app on the service side has to know the address the browser comes back
    // to, and its own MCP features, before the pasted client can sign in.
    h('div', { className: 'bt-connector-setup' },
      h('ol', { className: 'bt-connector-steps' },
        h('li', null,
          h('span', null, setup?.kind === 'slack'
            ? t('In OAuth & Permissions at {app}, add this redirect URL:', { app })
            : t('In the app settings, add this redirect URL:')),
          uri ? h('div', { className: 'bt-connector-setup-uri' },
            h('code', { className: 'bt-connector-uri' }, uri),
            h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => void copyCode(uri) }, t('Copy')),
            copies > 0 ? h('span', { className: 'bt-connector-copied', role: 'status' },
              h('span', { key: copies, className: 'bt-connector-copied-text' }, h(CheckIcon), t('Copied to clipboard'))) : null) : null),
        setup?.kind === 'slack' ? h('li', null, t('Turn on the MCP features and scopes the app needs.')) : null,
        h('li', null, t('Copy the Client ID and Client Secret here.')))),
    h('input', { className: 'bt-input', 'aria-label': t('Client ID'), placeholder: t('Client ID'), value: clientId, spellCheck: false, autoComplete: 'off', onChange: e => setClientId(e.target.value) }),
    h('label', { className: 'bt-q-field bt-secret-field' }, h(MaskedInput, { value: clientSecret, onChange: setClientSecret, label: t('Optional client secret') })),
    h('div', { className: 'bt-connector-form-row' },
      setup?.appUrl
        ? h('button', { type: 'button', className: 'bt-connector-link', onClick: () => openPage(setup.appUrl) }, t('Open app settings'))
        : h('span', { className: 'bt-connector-wait' }),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => void run(actions.connectorCancel(connector.id)) }, t('Cancel')),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: clientId.trim() === '', onClick: () => void run(actions.connectorClient(connector.id, clientId.trim(), clientSecret.trim() || undefined)) }, t('Continue'))))
}

function AllowlistPanel({ connector, onUseLocal, readOnly = false }) {
  const allowlist = connector.auth?.allowlist
  const localUrl = allowlist?.localUrl
  const docsUrl = allowlist?.docsUrl
  const copies = useSyncExternalStore(watchCopies, () => (localUrl ? codeCopies.get(localUrl) ?? 0 : 0))
  return h('div', { className: 'bt-connector-form' },
    h('div', { className: 'bt-connector-setup' },
      h('span', null, t('{name} remote MCP only allows approved clients.', { name: connector.name })),
      localUrl ? h('div', null,
        h('span', null, t('Use the desktop local MCP server instead:')),
        h('div', { className: 'bt-connector-setup-uri' },
          h('code', { className: 'bt-connector-uri' }, localUrl),
          h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => void copyCode(localUrl) }, t('Copy')),
          copies > 0 ? h('span', { className: 'bt-connector-copied', role: 'status' },
            h('span', { key: copies, className: 'bt-connector-copied-text' }, h(CheckIcon), t('Copied to clipboard'))) : null)) : null),
    (docsUrl || (localUrl && onUseLocal && !readOnly)) ? h('div', { className: 'bt-connector-form-row' },
      docsUrl
        ? h('button', { type: 'button', className: 'bt-connector-link', onClick: () => openPage(docsUrl) }, t('Official help'))
        : h('span', { className: 'bt-connector-wait' }),
      localUrl && onUseLocal && !readOnly
        ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => onUseLocal({ name: `${connector.name} Local`, url: localUrl }) }, t('Add local server'))
        : null) : null)
}

function TokenPanel({ connector, actions, run, onDone }) {
  const [token, setToken] = useState('')
  const isKey = connector.auth?.kind === 'key'
  const connect = () => {
    if (token.trim() === '') return
    void run(isKey ? actions.connectorConnect(connector.id, { key: token.trim() }) : actions.connectorConnect(connector.id, { token: token.trim() }), () => { setToken(''); onDone?.() })
  }
  return h('div', { className: 'bt-connector-form' },
    h('label', { className: 'bt-q-field bt-secret-field' }, h(MaskedInput, { value: token, onChange: setToken, onEnter: connect, label: isKey ? t('{name} key', { name: connector.name }) : t('{name} token', { name: connector.name }), autoFocus: true })),
    h('div', { className: 'bt-connector-form-row' },
      (connector.id === 'github' ? h('a', { className: 'bt-connector-link', href: TOKEN_URL, target: '_blank', rel: 'noopener noreferrer' }, t('Create a token on GitHub'))
        : connector.auth?.keyUrl ? h('a', { className: 'bt-connector-link', href: connector.auth.keyUrl, target: '_blank', rel: 'noopener noreferrer' }, t('Get a key')) : h('span', { className: 'bt-connector-wait' })),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: onDone }, t('Cancel')),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: token.trim() === '', onClick: connect }, t('Connect'))))
}

// Opens the sign-in page the host answers with: the browser page for OAuth, or the
// device page with the code already on the clipboard. The write has to finish
// first: the page takes the focus as it opens, and an unfocused page is refused.
export const openSignIn = (win, id, view) => {
  const pending = view?.connectors?.find(entry => entry.id === id)?.pending
  if (pending?.kind === 'browser') return void win.go(pending.url)
  if (pending?.kind === 'device') {
    const target = pending.verificationUriComplete || pending.verificationUri
    return void Promise.resolve(copyCode(pending.userCode)).then(() => win.go(target))
  }
  win.close()
}

// Auto-opens the device sign-in page once when an async CLI download finishes
// and transitions directly into device-code authorization.
export function useAutoOpenCliSignIn(connector, enabled = true) {
  const sawInstall = useRef(false)
  const openedCode = useRef('')
  const phase = connector?.cli?.setup?.phase
  const pending = connector?.pending
  useEffect(() => {
    if (!enabled) return
    if (phase === 'downloading' || phase === 'verifying') {
      sawInstall.current = true
      return
    }
    if (sawInstall.current && pending?.kind === 'device' && pending.userCode && openedCode.current !== pending.userCode) {
      sawInstall.current = false
      openedCode.current = pending.userCode
      const target = pending.verificationUriComplete || pending.verificationUri
      void Promise.resolve(copyCode(pending.userCode)).then(() => { if (target) openPage(target) })
      return
    }
    if (!pending && connector?.state !== 'connecting') {
      sawInstall.current = false
    }
  }, [enabled, phase, pending?.kind, pending?.userCode, pending?.verificationUri, pending?.verificationUriComplete, connector?.state])
}

const X_MODES = [['cli', 'Grok CLI'], ['api', 'X Platform API']]
const X_CONSOLE_URL = 'https://console.x.com'
const X_DEFAULT_REDIRECT_URI = 'http://127.0.0.1:56122/callback'

function CliPanel({ connector, actions, run, onCliConnect, readOnly, busy = false, xMode = 'cli', onModeChange }) {
  const cli = connector.cli ?? {}
  const redirectUri = connector.redirectUri || X_DEFAULT_REDIRECT_URI
  const [command, setCommand] = useState(cli.command ?? '')
  const [showPath, setShowPath] = useState(Boolean(cli.command))
  const [apiAuth, setApiAuth] = useState(connector.mode === 'api' ? 'bearer' : 'oauth')
  const [bearerToken, setBearerToken] = useState('')
  const [clientId, setClientId] = useState(connector.clientId ?? '')
  const [clientSecret, setClientSecret] = useState('')
  const [includeDms, setIncludeDms] = useState(connector.includeDms === true)
  const uriCopies = useSyncExternalStore(watchCopies, () => codeCopies.get(redirectUri) ?? 0)
  useEffect(() => {
    setCommand(cli.command ?? '')
    if (cli.command) setShowPath(true)
  }, [cli.command])
  useEffect(() => {
    if (connector.mode === 'api') setApiAuth('bearer')
    else if (connector.mode === 'oauth') setApiAuth('oauth')
  }, [connector.mode])
  useEffect(() => {
    if (connector.clientId) setClientId(connector.clientId)
  }, [connector.clientId])
  useEffect(() => {
    setIncludeDms(connector.includeDms === true)
  }, [connector.includeDms])

  const dirty = command.trim() !== (cli.command ?? '')
  const settingUp = connector.state === 'connecting' && Boolean(cli.setup)
  if (settingUp || connector.pending) return null

  const ready = connector.state === 'ready'
  if (ready) {
    if (readOnly || connector.mode === 'api' || connector.mode === 'oauth') return null
    return h('div', { className: 'bt-connector-form' },
      !showPath ? h('div', { className: 'bt-connector-form-row' },
        h('button', { type: 'button', className: 'bt-connector-link', onClick: () => setShowPath(true) }, t('Custom CLI path'))) : null,
      showPath ? h('div', { className: 'bt-connector-form-row' },
        h('input', {
          className: 'bt-input',
          'aria-label': t('Grok CLI path'),
          placeholder: 'grok',
          value: command,
          spellCheck: false,
          autoComplete: 'off',
          onChange: e => setCommand(e.target.value),
        }),
        dirty ? h('button', {
          type: 'button',
          className: 'bt-soft bt-soft-sm',
          disabled: busy,
          onClick: () => void run(actions.connectorSet(connector.id, { command: command.trim() }), () => { if (!command.trim()) setShowPath(false) }),
        }, t('Save')) : null,
        !cli.command && !dirty ? h('button', {
          type: 'button',
          className: 'bt-soft bt-soft-sm',
          onClick: () => setShowPath(false),
        }, t('Cancel')) : null) : null)
  }

  if (readOnly) return null

  const canInstallManaged = Boolean(cli.command) && cli.installed === false
  const consoleUrl = connector.consoleUrl || X_CONSOLE_URL
  const cliSummary = t('Auto-installs Grok CLI and signs in with SpaceXSI')
  const cliHint = t('Uses your SpaceXSI plan — no X API credits required')
  const apiHint = t('console.x.com → Keys and tokens → Bearer Token')
  const cliActionLabel = busy
    ? t('Connecting…')
    : connector.state === 'needs-sign-in'
      ? t('Sign in again')
      : connector.state === 'error'
        ? t('Try again')
        : t('Connect')
  const oauthReady = clientId.trim() !== ''
  const secretPlaceholder = connector.hasClientSecret && clientId.trim() === (connector.clientId ?? '')
    ? t('Client secret (saved)')
    : t('Client secret (optional)')

  const connectApi = () => {
    if (busy || bearerToken.trim() === '') return
    void run(actions.connectorConnect(connector.id, { mode: 'api', bearerToken: bearerToken.trim() }), () => { setBearerToken('') })
  }

  const connectOAuth = () => {
    if (busy || !oauthReady) return
    const win = reserveWindow()
    const payload = {
      mode: 'oauth',
      clientId: clientId.trim(),
      includeDms,
      ...(clientSecret.trim() !== '' ? { clientSecret: clientSecret.trim() } : {}),
    }
    void run(
      actions.connectorConnect(connector.id, payload),
      (view) => { setClientSecret(''); openSignIn(win, connector.id, view) },
      () => win.close(),
    )
  }

  return h('div', { className: 'bt-connector-form bt-x-form' },
    h(Segmented, { label: t('Connection method'), value: xMode, className: 'bt-x-seg' },
      X_MODES.map(([id, label]) => h('button', {
        key: id,
        type: 'button',
        'aria-pressed': xMode === id,
        disabled: busy,
        onClick: () => onModeChange?.(id),
      }, t(label)))),
    h('div', { className: 'bt-x-body' },
      xMode === 'api'
        ? (apiAuth === 'oauth'
          ? [
            h('div', { key: 'uri', className: 'bt-x-uri-row' },
              h('span', { className: 'bt-x-uri-label' }, t('Callback URL')),
              h('code', { className: 'bt-connector-uri bt-x-uri' }, redirectUri),
              h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => void copyCode(redirectUri) }, t('Copy')),
              h('span', { className: 'bt-connector-copied', role: 'status' },
                uriCopies > 0 ? h('span', { key: uriCopies, className: 'bt-connector-copied-text' }, h(CheckIcon), t('Copied')) : null)),
            h('div', { key: 'creds', className: 'bt-provider-pair' },
              h('input', {
                className: 'bt-input',
                'aria-label': t('Client ID'),
                placeholder: t('Client ID'),
                value: clientId,
                spellCheck: false,
                autoComplete: 'off',
                disabled: busy,
                onChange: e => setClientId(e.target.value),
                onKeyDown: e => { if (e.key === 'Enter' && oauthReady) connectOAuth() },
              }),
              h('label', { className: 'bt-q-field bt-secret-field bt-x-field' },
                h(MaskedInput, {
                  value: clientSecret,
                  onChange: setClientSecret,
                  onEnter: connectOAuth,
                  label: secretPlaceholder,
                  disabled: busy,
                }))),
            h('div', { key: 'opts', className: 'bt-x-subrow' },
              h('span', { className: 'bt-x-dm-toggle' },
                h(Switch, { label: t('Direct messages'), on: includeDms, disabled: busy, onChange: setIncludeDms }),
                h('span', { className: 'bt-x-hint' }, t('Direct messages'))),
              h('button', { type: 'button', className: 'bt-connector-link', disabled: busy, onClick: () => setApiAuth('bearer') }, t('Use Bearer Token instead'))),
          ]
          : [
            h('label', { key: 'token', className: 'bt-q-field bt-secret-field bt-x-field' },
              h(MaskedInput, {
                value: bearerToken,
                onChange: setBearerToken,
                onEnter: connectApi,
                label: t('X API Bearer Token'),
                disabled: busy,
              })),
            h('div', { key: 'hint', className: 'bt-x-subrow' },
              h('span', { className: 'bt-x-hint', title: apiHint }, apiHint),
              h('button', { type: 'button', className: 'bt-connector-link', disabled: busy, onClick: () => setApiAuth('oauth') }, t('Use OAuth 2.0 instead'))),
          ])
        : showPath
          ? [
            h('div', { key: 'path', className: 'bt-x-path-row' },
              h('input', {
                className: 'bt-input',
                'aria-label': t('Grok CLI path'),
                placeholder: 'grok',
                value: command,
                spellCheck: false,
                autoComplete: 'off',
                disabled: busy,
                onChange: e => setCommand(e.target.value),
              }),
              dirty ? h('button', {
                type: 'button',
                className: 'bt-soft bt-soft-sm',
                disabled: busy,
                onClick: () => void run(actions.connectorSet(connector.id, { command: command.trim() }), () => { if (!command.trim()) setShowPath(false) }),
              }, t('Save')) : null,
              !cli.command && !dirty ? h('button', {
                type: 'button',
                className: 'bt-soft bt-soft-sm',
                onClick: () => setShowPath(false),
              }, t('Cancel')) : null),
            h('span', { key: 'hint', className: 'bt-x-hint', title: cliHint }, cliHint),
          ]
          : [
            h('span', { key: 'summary', className: 'bt-x-summary', title: cliSummary }, cliSummary),
            h('span', { key: 'hint', className: 'bt-x-hint', title: cliHint }, cliHint),
          ]),
    h('div', { className: 'bt-connector-form-row bt-x-foot' },
      h('span', { className: 'bt-x-links' },
        xMode === 'api'
          ? h('button', { type: 'button', className: 'bt-connector-link', onClick: () => openPage(consoleUrl) }, t('Open X Developer Console'))
          : [
            canInstallManaged ? h('button', { key: 'install', type: 'button', className: 'bt-connector-link', disabled: busy, onClick: () => void run(actions.connectorConnect(connector.id, { mode: 'cli', install: true })) }, t('Install Grok CLI')) : null,
            !showPath ? h('button', { key: 'path', type: 'button', className: 'bt-connector-link', onClick: () => setShowPath(true) }, t('Custom CLI path')) : null,
          ]),
      xMode === 'api'
        ? (apiAuth === 'oauth'
          ? h('button', {
            type: 'button',
            className: 'bt-soft bt-soft-sm',
            disabled: busy || !oauthReady,
            onClick: connectOAuth,
          }, busy ? t('Connecting…') : t('Sign in with X'))
          : h('button', {
            type: 'button',
            className: 'bt-soft bt-soft-sm',
            disabled: busy || bearerToken.trim() === '',
            onClick: connectApi,
          }, busy ? t('Connecting…') : t('Connect')))
        : h('button', {
          type: 'button',
          className: 'bt-soft bt-soft-sm',
          disabled: busy,
          onClick: onCliConnect,
        }, cliActionLabel)))
}

export function ConnectorRow({ connector, actions, readOnly = false, initialError = null, onUseLocal = null }) {
  const [form, setForm] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(initialError)
  const [xMode, setXMode] = useState(connector.mode === 'api' || connector.mode === 'oauth' ? 'api' : 'cli')
  useEffect(() => {
    if (initialError) setError(initialError)
  }, [initialError])
  useEffect(() => {
    if (connector.state === 'ready') setError(null)
  }, [connector.state])
  useEffect(() => {
    if (connector.mode === 'api' || connector.mode === 'oauth') setXMode('api')
    else if (connector.mode === 'cli') setXMode('cli')
  }, [connector.mode])
  useAutoOpenCliSignIn(connector, connector.auth?.kind === 'cli')
  const run = (task, after, failed) => {
    setBusy(true); setError(null)
    return Promise.resolve(task).then(value => { after?.(value) }, (failure) => { failed?.(); setError(failure?.message ?? String(failure)) }).finally(() => setBusy(false))
  }
  const on = connector.state !== 'off' && connector.state !== 'needs-client'
  const allowlistBlocked = (connector.state === 'off' || connector.state === 'needs-sign-in') && Boolean(connector.auth?.allowlist && !connector.auth.client?.id)
  const pending = connector.pending
  const installingCli = connector.state === 'connecting' && Boolean(connector.cli?.setup) && !pending
  const isDualSetup = connector.auth?.kind === 'cli' && !readOnly && connector.state !== 'ready' && !installingCli && !pending
  const locked = busy || readOnly
  const row = useRef(null)
  useMorph(row, `${form}:${error !== null}:${connector.state}:${pending?.kind ?? ''}`)
  const signIn = () => {
    if (readOnly) return
    const win = reserveWindow()
    void run(actions.connectorConnect(connector.id, connector.auth?.kind === 'cli' ? { mode: 'cli' } : {}), view => openSignIn(win, connector.id, view), () => win.close())
  }
  const connect = () => {
    if (readOnly || allowlistBlocked) return undefined
    if (connector.auth?.kind === 'none') return void run(actions.connectorConnect(connector.id, {}))
    if (connector.auth?.kind === 'cli') return signIn()
    if (connector.auth?.kind === 'key') return setForm('token')
    if (connector.auth?.kind === 'oauth') return connector.auth.client?.id || !connector.auth.token ? signIn() : setForm('token')
    return undefined
  }
  const button = (label, onClick) => h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: locked, onClick: () => { if (!readOnly) onClick() } }, label)
  let actionsNode = null
  if (pending || form || connector.state === 'needs-client') actionsNode = null
  else if (allowlistBlocked) actionsNode = connector.state === 'needs-sign-in' ? button(connector.custom ? t('Remove') : t('Disconnect'), () => void run(actions.connectorDisconnect(connector.id))) : null
  else if (installingCli) actionsNode = button(t('Cancel'), () => void run(actions.connectorCancel(connector.id)))
  else if (isDualSetup) actionsNode = on ? button(t('Disconnect'), () => void run(actions.connectorDisconnect(connector.id))) : null
  else if (connector.state === 'needs-sign-in') actionsNode = [button(t('Sign in again'), signIn), button(t('Disconnect'), () => void run(actions.connectorDisconnect(connector.id)))]
  else if (connector.state === 'error') actionsNode = [button(t('Try again'), connector.auth?.kind === 'cli' ? signIn : () => void run(actions.connectorRetry(connector.id))), button(connector.custom ? t('Remove') : t('Disconnect'), () => void run(actions.connectorDisconnect(connector.id)))]
  else if (on) actionsNode = button(connector.custom ? t('Remove') : t('Disconnect'), () => void run(actions.connectorDisconnect(connector.id)))
  else {
    actionsNode = [
      connector.auth?.kind === 'oauth' && connector.auth.token === true && connector.auth.client?.id
        ? h('button', { key: 'token', type: 'button', className: 'bt-connector-link', disabled: locked, onClick: () => { if (!readOnly) setForm('token') } }, t('Use a token instead'))
        : null,
      h('button', { key: 'connect', type: 'button', className: 'bt-soft bt-soft-sm', disabled: locked, onClick: connect }, busy ? t('Connecting…') : t('Connect')),
      // An added server that has no sign-in token yet still needs a way to be removed.
      connector.custom ? h('button', { key: 'remove', type: 'button', className: 'bt-soft bt-soft-sm', disabled: locked, onClick: () => { if (!readOnly) void run(actions.connectorDisconnect(connector.id)) } }, t('Remove')) : null,
    ]
  }
  return h('div', { ref: row, className: 'bt-connector', 'data-state': connector.state },
    h('div', { className: 'bt-connector-head' },
      h('span', { className: 'bt-connector-mark' }, h(ConnectorMark, { connector })),
      h('span', { className: 'bt-connector-text' },
        h('span', { className: 'bt-connector-name' }, connector.name, connector.custom ? h('span', { className: 'bt-tag' }, t('Added')) : null),
        h('span', { className: 'bt-connector-status' }, statusText(connector))),
      actionsNode ? h('span', { className: 'bt-connector-actions' }, actionsNode) : null),
    connector.readOnly !== undefined && on && connector.state === 'ready' ? h('div', { className: 'bt-connector-ro' },
      h(SwitchRow, { label: t('Read-only'), on: connector.readOnly === true, disabled: readOnly, onChange: checked => { if (!readOnly) void run(actions.connectorSet(connector.id, { readOnly: checked })) } })) : null,
    h(SignInPanel, { connector, actions, run, onUseToken: () => { if (!readOnly) setForm('token') } }),
    connector.auth?.kind === 'cli' ? h(CliPanel, { connector, actions, run, onCliConnect: signIn, readOnly, busy, xMode, onModeChange: (next) => { setXMode(next); setError(null) } }) : null,
    allowlistBlocked && !pending?.kind ? h(AllowlistPanel, { connector, onUseLocal, readOnly }) : null,
    !readOnly && connector.state === 'needs-client' && !pending?.kind ? h(ClientPanel, { connector, actions, run }) : null,
    !readOnly && form === 'token' ? h(TokenPanel, { connector, actions, run, onDone: () => { setForm(null); setError(null) } }) : null,
    error ? h('div', { className: 'bt-connector-error', role: 'alert' }, hostText(error)) : null)
}

// Where each mail provider's authorization code or app password comes from.
const NETEASE_STEPS = [
  'Sign in at {host} and open Settings → POP3/SMTP/IMAP.',
  'Turn on IMAP/SMTP and send the text message it asks for.',
  'Paste the 16-character code below. It is shown only once.',
]
const NETEASE_HELP = 'https://help.mail.163.com/faqDetail.do?code=d7a5dc8471cd0c0e8b4b8f4f8e49998b374173cfe9171305fa1ce630d7f67ac2a5feb28b66796d3b'
const MAIL_GUIDES = {
  qq: {
    host: 'mail.qq.com',
    open: 'https://mail.qq.com',
    help: 'https://help.mail.qq.com/detail/106/985',
    label: 'Authorization code',
    steps: [
      'Sign in at mail.qq.com, click your avatar at the top right, and open Settings → Account and Security → Security Settings.',
      'Turn on the POP3/IMAP/SMTP service, then click Generate authorization code and verify yourself.',
      'Paste the 16-letter code below. Changing your QQ password cancels it.',
    ],
  },
  '163': { host: 'mail.163.com', open: 'https://mail.163.com', help: NETEASE_HELP, label: 'Authorization code', steps: NETEASE_STEPS },
  '126': { host: 'mail.126.com', open: 'https://mail.126.com', help: NETEASE_HELP, label: 'Authorization code', steps: NETEASE_STEPS },
  gmail: {
    host: 'myaccount.google.com',
    open: 'https://myaccount.google.com/apppasswords',
    help: 'https://support.google.com/accounts/answer/185833',
    label: 'App password',
    steps: [
      'Turn on 2-Step Verification for your Google Account.',
      'Open App passwords, create one, and paste the 16-character password below.',
      'Work and school accounts cannot use app passwords.',
    ],
  },
  icloud: {
    host: 'account.apple.com',
    open: 'https://account.apple.com',
    help: 'https://support.apple.com/102654',
    label: 'App password',
    steps: [
      'Your Apple Account needs two-factor authentication.',
      'Sign in at account.apple.com and open Sign-In and Security → App-Specific Passwords.',
      'Generate a password and paste it below.',
    ],
  },
}

export function MailAccount({ account, actions, run, readOnly = false }) {
  const [busy, setBusy] = useState(false)
  const remove = () => {
    if (busy || readOnly) return
    setBusy(true)
    void Promise.resolve(run(actions.mailAccountRemove(account.id))).finally(() => setBusy(false))
  }
  const markId = `mail-${account.provider}`
  return h('div', { className: 'bt-connector', 'data-state': account.error ? 'error' : 'ready' },
    h('div', { className: 'bt-connector-head' },
      h('span', { className: 'bt-connector-mark' }, h(ConnectorMark, { connector: { id: markId, name: account.address } })),
      h('span', { className: 'bt-connector-text' },
        h('span', { className: 'bt-connector-name' }, account.address),
        h('span', { className: 'bt-connector-status' }, account.error ? hostText(account.error) : t('Connected'))),
      h('span', { className: 'bt-connector-actions' },
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy || readOnly, onClick: remove }, t('Remove')))))
}

// A Google sign-in the host started; its page opened with the click.
export function MailPending({ pending }) {
  return h('div', { className: 'bt-connector', 'data-state': 'connecting' },
    h('div', { className: 'bt-connector-head' },
      h('span', { className: 'bt-connector-mark' }, h(ConnectorMark, { connector: { id: 'mail-gmail', name: 'Google' } })),
      h('span', { className: 'bt-connector-text' },
        h('span', { className: 'bt-connector-name' }, pending.address ?? 'Gmail'),
        h('span', { className: 'bt-connector-status' }, t('Finish signing in in your browser.'))),
      h('span', { className: 'bt-connector-actions' },
        h('button', { type: 'button', className: 'bt-connector-link', onClick: () => openPage(pending.url) }, t('Open again')))))
}

// The sending rules a mail card added; they only show once there is one.
export function MailRules({ mail, bots, actions, run, readOnly = false }) {
  const allowed = mail?.allowedRecipients ?? []
  const direct = mail?.noDraftFor ?? []
  if (allowed.length === 0 && direct.length === 0) return null
  const rule = (key, name, kind, onRemove) => h('div', { key, className: 'bt-mail-rule' },
    h('span', { className: 'bt-connector-text' },
      h('span', { className: 'bt-mail-rule-name' }, name),
      h('span', { className: 'bt-connector-status' }, kind)),
    h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: readOnly, onClick: () => { if (!readOnly) onRemove() } }, t('Remove')))
  return h('div', { className: 'bt-connector bt-mail-rules', 'data-state': 'ready' },
    h('div', { className: 'bt-mail-rules-title' }, t('Sending rules')),
    allowed.map(addr => rule(`r:${addr}`, addr, t('Allow recipient'), () => void run(actions.mailRuleSet({ removeRecipient: addr })))),
    direct.map(botId => rule(`b:${botId}`, (bots ?? []).find(b => b.id === botId)?.name ?? botId, t('Allow this Bot to send directly'), () => void run(actions.mailRuleSet({ botId, noDraft: false })))))
}

const PROVIDERS = [['qq', 'QQ'], ['163', '163'], ['126', '126'], ['gmail', 'Gmail'], ['icloud', 'iCloud'], ['other', 'Other']]
const guessProvider = (address) => {
  const domain = address.split('@')[1]?.toLowerCase() ?? ''
  if (['qq.com', 'foxmail.com'].includes(domain)) return 'qq'
  if (['163.com', '126.com'].includes(domain)) return domain.slice(0, 3)
  if (['gmail.com', 'googlemail.com'].includes(domain)) return 'gmail'
  if (['icloud.com', 'me.com', 'mac.com'].includes(domain)) return 'icloud'
  return ''
}

// The host's Gmail verification failures, by code. Copied diagnostics carry the code
// and the client facts only, never the address, the password or the host's text.
const GMAIL_FAILURES = {
  'bot/mail-gmail-timeout': 'Gmail did not answer within 20 seconds. Check that your network or proxy can reach Gmail, then try again.',
  'bot/mail-gmail-network': 'Could not reach Gmail. Check your network, firewall, or proxy, then try again.',
  'bot/mail-gmail-tls': 'Could not open a secure connection to Gmail. Check your network or proxy settings, then try again.',
  'bot/mail-gmail-auth': 'Gmail refused the sign-in. Check your app password, then try again.',
  'bot/mail-gmail-signin': 'Gmail needs a browser sign-in. Sign in to Google in your browser, complete any security checks, then try Add again.',
  'bot/mail-gmail-verification': 'Could not verify Gmail. Try again, or copy the diagnostics for support.',
}

export function mailDiagnostics(code, provider) {
  const facts = clientFacts()
  return [
    'DS Bot mailbox add diagnostics',
    `Code: ${code}`,
    `Provider: ${provider}`,
    `Surface: ${facts.surface}`,
    `Language: ${facts.language}`,
    `User agent: ${facts.userAgent}`,
    `Time: ${new Date().toISOString()}`,
  ].join('\n')
}

// The add form opens under the Mailbox catalog row. While the host verifies the
// login every field is disabled, so a second click cannot add twice; a good add
// closes the form and drops what was typed.
function MailForm({ mail, actions, onClose }) {
  const [fields, setFields] = useState({ address: '', password: '', provider: '', imapHost: '', smtpHost: '' })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const [copies, setCopies] = useState(0)
  const busyRef = useRef(false)
  const set = (key, value) => setFields(current => ({ ...current, [key]: value }))
  const chosen = fields.provider || guessProvider(fields.address) || 'qq'
  const guide = MAIL_GUIDES[chosen]
  const google = chosen === 'gmail' && mail?.google === true
  const go = (task, done) => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    setError(null)
    setCopies(0)
    void Promise.resolve().then(task).then(done, (failure) => {
      const code = typeof failure?.code === 'string' ? failure.code : undefined
      setError({ message: failure?.message ?? String(failure), code, provider: chosen })
    }).finally(() => { busyRef.current = false; setBusy(false) })
  }
  const gmailFailure = error && Object.hasOwn(GMAIL_FAILURES, error.code ?? '') ? GMAIL_FAILURES[error.code] : null
  const copyDiagnostics = () => {
    void navigator.clipboard?.writeText(mailDiagnostics(error.code, error.provider)).then(() => setCopies(n => n + 1), () => {})
  }
  const add = () => go(() => actions.mailAccountAdd({ address: fields.address.trim(), password: fields.password, provider: chosen, imapHost: fields.imapHost.trim(), smtpHost: fields.smtpHost.trim() }), onClose)
  const signInWithGoogle = () => {
    const win = reserveWindow()
    go(() => actions.mailAccountAdd({ address: fields.address.trim(), google: true }).catch((failure) => { win.close(); throw failure }), (view) => {
      const url = view?.mail?.pending?.at(-1)?.url ?? view?.pending?.at(-1)?.url
      if (url) win.go(url)
      else win.close()
      onClose()
    })
  }
  const input = (key, label, extra = {}) => h('input', { className: 'bt-input', 'aria-label': label, placeholder: label, value: fields[key], autoComplete: 'off', spellCheck: false, disabled: busy, onChange: e => set(key, e.target.value), ...extra })
  return h('div', { className: 'bt-connector-form bt-mail-form' },
    h(Segmented, { label: t('Provider'), value: chosen, className: 'bt-mail-seg' },
      PROVIDERS.map(([id, label]) => h('button', { key: id, type: 'button', 'aria-pressed': chosen === id, disabled: busy, onClick: () => set('provider', id) }, id === 'other' ? t(label) : label))),
    guide ? h('div', { className: 'bt-mail-guide' },
      h('ol', null, guide.steps.map(step => h('li', { key: step }, t(step, { host: guide.host })))),
      h('div', { className: 'bt-mail-links' },
        h('button', { type: 'button', className: 'bt-connector-link', onClick: () => openPage(guide.open) }, t('Open {host}', { host: guide.host })),
        h('button', { type: 'button', className: 'bt-connector-link', onClick: () => openPage(guide.help) }, t('Official help')))) : null,
    input('address', t('Email address'), { type: 'email' }),
    h('label', { className: 'bt-q-field bt-secret-field' }, h(MaskedInput, { value: fields.password, onChange: value => set('password', value), onEnter: add, label: t(guide?.label ?? 'Password or app password'), disabled: busy })),
    chosen === 'other' ? h('div', { className: 'bt-provider-pair' }, input('imapHost', t('IMAP host')), input('smtpHost', t('SMTP host'))) : null,
    busy && chosen === 'gmail' ? h('div', { className: 'bt-set-hint', role: 'status' }, t('Checking Gmail. This can take up to 20 seconds.')) : null,
    error ? h('div', { className: 'bt-mail-error', role: 'alert' }, gmailFailure ? t(gmailFailure) : hostText(error.message)) : null,
    gmailFailure ? h('div', { className: 'bt-mail-links' },
      h('button', { type: 'button', className: 'bt-connector-link', onClick: copyDiagnostics }, t('Copy diagnostics')),
      h('span', { className: 'bt-connector-copied', role: 'status' },
        copies > 0 ? h('span', { key: copies, className: 'bt-connector-copied-text' }, h(CheckIcon), t('Copied to clipboard')) : null)) : null,
    h('div', { className: 'bt-secret-row-actions' },
      google ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: signInWithGoogle }, t('Sign in with Google')) : null,
      h('span', { className: 'bt-set-hint' }),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: onClose }, t('Cancel')),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy || !fields.address.includes('@') || fields.password === '' || (chosen === 'other' && (fields.imapHost.trim() === '' || fields.smtpHost.trim() === '')), onClick: add }, busy ? t('Verifying…') : t('Add'))))
}

// The Mailbox in the catalog: one row for every mail service, with the add form.
export function MailCatalogRow({ mail, actions, readOnly = false }) {
  const [open, setOpen] = useState(false)
  const row = useRef(null)
  useMorph(row, String(open))
  return h('div', { ref: row, className: 'bt-connector', 'data-state': 'off' },
    h('div', { className: 'bt-connector-head' },
      h('span', { className: 'bt-connector-mark' }, h(ConnectorMark, { connector: { id: 'mail', name: t('Mailbox') } })),
      h('span', { className: 'bt-connector-text' },
        h('span', { className: 'bt-connector-name' }, t('Mailbox')),
        h('span', { className: 'bt-connector-status' }, t('QQ, 163, 126, Gmail, iCloud, and other IMAP mail'))),
      open ? null : h('span', { className: 'bt-connector-actions' },
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: readOnly, onClick: () => { if (!readOnly) setOpen(true) } }, (mail?.accounts?.length ?? 0) > 0 ? t('Add another') : t('Connect')))),
    !readOnly && open ? h(MailForm, { mail, actions, onClose: () => setOpen(false) }) : null)
}

// Your own MCP servers: an address, a command, or ones found in other apps.
export function AddMenu({ actions, run, initialKind = null, initialName = '', initialUrl = '', onCancel = null, readOnly = false }) {
  const [kind, setKind] = useState(initialKind)
  const [name, setName] = useState(initialName)
  const [url, setUrl] = useState(initialUrl)
  const [oauth, setOauth] = useState(false)
  const [command, setCommand] = useState('')
  const [found, setFound] = useState(null)
  const [picked, setPicked] = useState([])
  const row = useRef(null)
  useMorph(row, `${kind}:${found === null}`)
  const reset = () => {
    setKind(initialKind)
    setName('')
    setUrl('')
    setOauth(false)
    setCommand('')
    setFound(null)
    setPicked([])
    if (initialKind !== null) onCancel?.()
  }
  const choose = (next) => {
    setKind(next)
    // Only an address can sign in, so leaving that kind drops the choice with it.
    if (next !== 'url') setOauth(false)
    if (next === 'import' && found === null) void Promise.resolve(actions.connectorImportScan()).then(list => setFound(Array.isArray(list) ? list : list?.items ?? []), () => setFound([]))
  }
  const key = (item) => `${item.source}:${item.name}`
  const ready = name.trim() !== '' && (kind === 'url' ? url.trim() !== '' : command.trim() !== '')
  return h('div', { ref: row, className: 'bt-connector', 'data-state': 'off' },
    h('div', { className: 'bt-connector-head' },
      h('span', { className: 'bt-connector-mark' }, h(ConnectorMark, { connector: { id: 'custom', name: '+' } })),
      h('span', { className: 'bt-connector-text' },
        h('span', { className: 'bt-connector-name' }, t('Other MCP server')),
        h('span', { className: 'bt-connector-status' }, t('An address, a command, or one from Claude Desktop, Cursor, or VS Code'))),
      kind === null ? h('span', { className: 'bt-connector-actions' }, h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: readOnly, onClick: () => { if (!readOnly) choose('url') } }, t('Add'))) : null),
    kind === null ? null : h('div', { className: 'bt-connector-form' },
      h(Segmented, { label: t('Kind of server'), value: kind },
        [['url', t('Address')], ['command', t('Command')], ['import', t('Import from other apps')]].map(([id, label]) => h('button', { key: id, type: 'button', 'aria-pressed': kind === id, disabled: readOnly, onClick: () => { if (!readOnly) choose(id) } }, label))),
      kind === 'import'
        ? (found === null ? h('span', { className: 'bt-set-hint' }, t('Scanning…'))
          : found.length === 0 ? h('span', { className: 'bt-set-hint' }, t('No MCP servers found in Claude Desktop, Cursor, or VS Code settings.'))
            : h('div', { className: 'bt-mail-rules' }, found.map(item => h('div', { key: key(item), className: 'bt-mail-rule' },
              h('span', { className: 'bt-connector-text' },
                h('span', { className: 'bt-mail-rule-name' }, item.name),
                h('span', { className: 'bt-connector-status' }, `${item.source} · ${item.url ?? item.command}`)),
              h(Switch, { label: item.name, disabled: readOnly, on: picked.some(p => key(p) === key(item)), onChange: on => setPicked(list => on ? [...list, { source: item.source, name: item.name }] : list.filter(p => key(p) !== key(item))) })))))
        : [
          h('input', { key: 'name', className: 'bt-input', 'aria-label': t('Name'), placeholder: t('Name'), value: name, disabled: readOnly, onChange: e => setName(e.target.value) }),
          kind === 'url'
            ? h('input', { key: 'url', className: 'bt-input', 'aria-label': t('Server address'), placeholder: 'https://…', value: url, spellCheck: false, disabled: readOnly, onChange: e => setUrl(e.target.value) })
            : h('input', { key: 'cmd', className: 'bt-input', 'aria-label': t('Command'), placeholder: t('Command, e.g. npx -y some-mcp'), value: command, spellCheck: false, disabled: readOnly, onChange: e => setCommand(e.target.value) }),
          // A command has nowhere to send a browser sign-in; only an address offers it.
          kind === 'url' ? h(SwitchRow, { key: 'oauth', label: t('Sign in'), on: oauth, disabled: readOnly, onChange: setOauth }) : null,
        ],
      h('div', { className: 'bt-secret-row-actions' },
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: reset }, t('Cancel')),
        kind === 'import'
          ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: readOnly || picked.length === 0, onClick: () => { if (!readOnly) void run(actions.connectorImport(picked), reset) } }, t('Import {count}', { count: picked.length }))
          : h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: readOnly || !ready, onClick: () => { if (!readOnly) void run(kind === 'url' ? actions.connectorAdd({ name: name.trim(), url: url.trim(), ...(oauth ? { oauth: true } : {}) }) : actions.connectorAdd({ name: name.trim(), command: command.trim() }), reset) } }, t('Add')))))
}

// --- cards ---------------------------------------------------------------

// Request cards compose DeepView + declarative block primitives directly,
// keeping connectors.js decoupled from the lazy `deep-view` blueprint runtime.

const MailIcon = () => h('svg', { width: 14, height: 14, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
  h('rect', { x: 2.5, y: 4.5, width: 15, height: 11, rx: 2 }),
  h('path', { d: 'M3 5.5l7 5 7-5' }))

export function ConnectorCard({ sessionId, bot, request, actions, inline = false }) {
  const name = request.name ?? request.connectorId
  const hold = useDockHold(sessionId, 'connector', request.id, actions, inline)
  const { busy, error, run } = useCardAction(() => {
    hold()
    return actions.connectorRequestCancel(request.id)
  })
  const connect = () => {
    if (busy) return
    hold()
    actions.openConnectors?.()
  }
  const dismiss = () => { void run() }
  return h(DeepView, {
    className: 'bt-connector-card',
    title: t('{bot} needs {name}', { bot: bot.name, name }),
    detail: request.purpose || null,
    busy,
    error,
    onDismiss: busy ? null : dismiss,
    onFocusCapture: hold,
    onPointerDownCapture: hold,
    buttons: [
      { key: 'dismiss', label: t('Dismiss'), variant: 'secondary', disabled: busy, onClick: dismiss },
      { key: 'connect', label: t('Connect'), variant: 'primary', disabled: busy, onClick: connect },
    ],
  })
}

function SettledConnector({ bot, request }) {
  const connected = request.status === 'connected'
  return h(DeepView, {
    settled: true,
    className: 'bt-connector-card',
    title: t('{bot} needs {name}', { bot: bot.name, name: request.name ?? request.connectorId }),
    detail: request.purpose || null,
    dismissed: !connected,
    checked: connected,
    checkedLabel: t('Connected'),
    badge: h('span', { className: 'bt-q-badge' }, connected ? t('Connected') : t('Canceled')),
  })
}

const humanSize = bytes => bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : bytes >= 1024 ? `${Math.round(bytes / 1024)} KB` : `${bytes} B`

const NONE = {}
export function ConnectorToolCell({ sessionId, callId, done, content, roster, actions, heldCards = NONE }) {
  const bot = roster.byId[sessionId]
  if (!bot) return h(CellEmpty)
  const request = (roster.connectorRequests?.[bot.id] ?? []).find(entry => entry.callId === callId && (entry.sessionId ?? sessionId) === sessionId)
  if (request?.status === 'pending' && heldCards[heldCardKey('connector', request.id)] > 0) return h(CellEmpty)
  if (request) {
    return request.status === 'pending'
      ? h('div', { className: 'bt-q-inline' }, h(ConnectorCard, { sessionId, bot, request, actions, inline: true }))
      : h('div', { className: 'bt-q-inline' }, h(SettledConnector, { bot, request }))
  }
  if (done && /already connected/.test(contentText(content))) return h(CellEmpty)
  return h(CellEmpty)
}

export function ConnectorTail({ ctx }) {
  const { sessionId, actions, use } = ctx
  const roster = use.roster(value => value)
  const shown = use.cards(state => state[sessionId]) ?? NONE
  const held = use.heldCards(state => state[sessionId]) ?? NONE
  const bot = roster.byId?.[sessionId]
  if (!bot || currentPart(bot) !== sessionId) return null
  const drawn = entry => entry.callId && entry.sessionId === sessionId && shown[entry.callId] > 0 && !(held[heldCardKey('connector', entry.id)] > 0)
  const waiting = (roster.connectorRequests?.[bot.id] ?? []).filter(entry => entry.status === 'pending' && !drawn(entry))
  if (waiting.length === 0) return null
  return waiting.map(request => h('div', { key: request.id, className: 'bt-q-inline' },
    h(ConnectorCard, { sessionId, bot, request, actions })))
}

const RULE_LABELS = {
  'allow-recipient': 'Allow recipient',
  'require-approval': 'Needs approval',
  'no-draft': 'Allow this Bot to send directly',
}

function MailApprovalMenu({ bot, request, rule, onPick, actions, disabled = false }) {
  const [open, setOpen] = useState(false)
  const root = useRef(null)
  useEscape(() => setOpen(false), open)
  useEffect(() => {
    if (!open) return undefined
    const away = (event) => { if (!root.current?.contains(event.target)) setOpen(false) }
    document.addEventListener('pointerdown', away, true)
    return () => { document.removeEventListener('pointerdown', away, true) }
  }, [open])
  const choose = (mode) => {
    setOpen(false)
    onPick(mode)
    void Promise.resolve(actions.mailRuleSet?.({
      mode,
      botId: bot.id,
      recipients: [request.to, request.cc, request.bcc].filter(Boolean).join(', '),
    })).catch(() => {})
  }
  return h('div', { ref: root, className: 'bt-mail-rule-wrap' },
    h('button', {
      type: 'button', className: 'bt-mail-rule-btn', disabled,
      'aria-haspopup': 'menu', 'aria-expanded': open,
      onClick: () => setOpen(v => !v),
    }, t(RULE_LABELS[rule] ?? 'Needs approval'), h(ChevronDownIcon)),
    open ? h('div', { className: 'bt-menu bt-menu-up bt-mail-rule-menu', role: 'menu' },
      ['allow-recipient', 'require-approval', 'no-draft'].map(mode => h('button', {
        key: mode, type: 'button', role: 'menuitemradio', 'aria-checked': rule === mode,
        onClick: () => choose(mode),
      }, h('span', { className: 'bt-mail-rule-item-text' }, t(RULE_LABELS[mode])), rule === mode ? h(CheckIcon) : null)),
      h('div', { className: 'bt-menu-sep', role: 'separator' }),
      h('button', {
        type: 'button', role: 'menuitem',
        onClick: () => { setOpen(false); actions.openConnectors?.() },
      }, h('span', { className: 'bt-mail-rule-item-text' }, t('Manage rules')))) : null)
}

function mailFrom(request, roster) {
  const account = (roster?.connectors?.mail?.accounts ?? []).find(entry => entry.id === request.account)
  return account?.address ?? request.account ?? ''
}

export function MailSendCard({ sessionId, bot, request, roster, actions, inline = false }) {
  const from = mailFrom(request, roster)
  const [subject, setSubject] = useState(() => String(request.subject ?? ''))
  const [to, setTo] = useState(() => String(request.to ?? ''))
  const [cc, setCc] = useState(() => String(request.cc ?? ''))
  const [bcc, setBcc] = useState(() => String(request.bcc ?? ''))
  const [body, setBody] = useState(() => String(request.body ?? ''))
  const [rule, setRule] = useState('require-approval')
  const hold = useDockHold(sessionId, 'mail', request.id, actions, inline)
  const { busy, error, run } = useCardAction((choice, extra) => {
    hold()
    return actions.mailSendAnswer(request.id, choice, extra)
  })
  const send = () => {
    const fields = { subject, from: String(from), to, cc, ...(request.bcc ? { bcc } : {}), body }
    void run('send', { fields, rule })
  }
  const discard = () => { void run('cancel', { rule }) }
  const attachments = request.attachmentDetails?.length
    ? t('Attachments: {names}', { names: request.attachmentDetails.map(a => a.size !== undefined ? `${a.name} (${humanSize(a.size)})` : a.name).join(', ') })
    : ''
  const fields = [
    { id: 'subject', kind: 'text', ariaLabel: t('Subject'), placeholder: t('Subject'), value: subject, onChange: next => { hold(); setSubject(next) } },
    { id: 'from', kind: 'text', label: t('From'), inlineLabel: true, value: String(from), readOnly: true },
    { id: 'to', kind: 'text', label: t('To'), inlineLabel: true, placeholder: 'name@example.com', value: to, onChange: next => { hold(); setTo(next) } },
    { id: 'cc', kind: 'text', label: t('Cc'), inlineLabel: true, placeholder: 'name@example.com', value: cc, onChange: next => { hold(); setCc(next) } },
    ...(request.bcc ? [{ id: 'bcc', kind: 'text', label: t('Bcc'), inlineLabel: true, placeholder: 'name@example.com', value: bcc, onChange: next => { hold(); setBcc(next) } }] : []),
    { id: 'body', kind: 'textarea', ariaLabel: t('Message'), placeholder: t('Write a message…'), value: body, rows: 4, onChange: next => { hold(); setBody(next) } },
  ]
  return h(DeepView, {
    wide: true,
    className: 'bt-mail-card',
    title: t('Mail'),
    icon: h(MailIcon),
    busy,
    error,
    onDismiss: busy ? null : discard,
    onFocusCapture: hold,
    onPointerDownCapture: hold,
    footer: h(DeepViewActions, {
      start: h(MailApprovalMenu, { bot, request, rule, onPick: setRule, actions, disabled: busy }),
      actions: [
        { key: 'discard', label: t('Discard'), variant: 'secondary', disabled: busy, onClick: discard },
        { key: 'send', label: t('Send'), variant: 'primary', disabled: busy, onClick: send },
      ],
    }),
  },
  h(DeepViewFields, { dense: true, fields, busy, onSubmit: send }),
  attachments ? h('div', { className: 'bt-mail-attachments' }, attachments) : null)
}

function SettledMail({ request }) {
  const sent = request.status === 'sent'
  const failed = request.status === 'failed'
  const badgeText = sent ? t('Sent') : failed ? t('Failed') : t('Discarded')
  const detail = [request.subject, request.to ? `${t('To')}: ${request.to}` : ''].filter(Boolean).join(' · ') || null
  return h(DeepView, {
    settled: true,
    className: 'bt-mail-card',
    title: t('Mail'),
    icon: h(MailIcon),
    detail,
    dismissed: !sent && !failed,
    checked: sent,
    checkedLabel: t('Sent'),
    badge: h('span', { className: 'bt-q-badge' }, badgeText),
  })
}

export function MailToolCell({ sessionId, callId, roster, actions, heldCards = NONE }) {
  const bot = roster.byId[sessionId]
  if (!bot) return h(CellEmpty)
  const request = (roster.mailRequests?.[bot.id] ?? []).find(entry => entry.callId === callId && (entry.sessionId ?? sessionId) === sessionId)
  if (request?.status === 'pending' && heldCards[heldCardKey('mail', request.id)] > 0) return h(CellEmpty)
  if (request) {
    return request.status === 'pending'
      ? h('div', { className: 'bt-q-inline' }, h(MailSendCard, { sessionId, bot, request, roster, actions, inline: true }))
      : h('div', { className: 'bt-q-inline' }, h(SettledMail, { bot, request, roster }))
  }
  return h(CellEmpty)
}

export function MailTail({ ctx }) {
  const { sessionId, actions, use } = ctx
  const roster = use.roster(value => value)
  const shown = use.cards(state => state[sessionId]) ?? NONE
  const held = use.heldCards(state => state[sessionId]) ?? NONE
  const bot = roster.byId?.[sessionId]
  if (!bot || currentPart(bot) !== sessionId) return null
  const drawn = entry => entry.callId && entry.sessionId === sessionId && shown[entry.callId] > 0 && !(held[heldCardKey('mail', entry.id)] > 0)
  const waiting = (roster.mailRequests?.[bot.id] ?? []).filter(entry => entry.status === 'pending' && !drawn(entry))
  if (waiting.length === 0) return null
  return waiting.map(request => h('div', { key: request.id, className: 'bt-q-inline' },
    h(MailSendCard, { sessionId, bot, request, roster, actions })))
}

export const CONNECTOR_CSS = `
.bt-connector-mark{--bt-mark-ink:var(--bt-ink)}
.bt-provider-pair{display:grid;grid-template-columns:1fr 1fr;gap:8px}
.bt-provider-pair .bt-sel{height:36px}
.bt-connector-form .bt-set-row{padding:0}
.bt-connector-mono{display:inline-flex;width:20px;height:20px;border-radius:6px;align-items:center;justify-content:center;background:var(--bt-accent);color:var(--bt-card);font-size:12px;font-weight:600;filter:hue-rotate(calc(var(--bt-hue,0)*1deg))}
.bt-connector-name{display:inline-flex;align-items:center;gap:6px}
.bt-connector-search{display:flex;flex-direction:column;gap:8px;padding:12px}
.bt-connector-chips{display:flex;flex-wrap:wrap;gap:6px}
.bt-connector-chips .bt-secret-seg{height:26px;padding:0 10px;border:.5px solid var(--bt-line)}
.bt-connector-chips .bt-secret-seg[aria-pressed=true]{background:var(--bt-active)}
.bt-connector-ro{padding-left:48px}
.bt-connector-device{display:flex;flex-wrap:wrap;align-items:center;gap:10px}
.bt-connector-copied:empty{display:none}
.bt-connector-copied-text{display:inline-flex;align-items:center;gap:4px;font-size:12px;line-height:16px;color:var(--bt-ink-2);animation:bt-veil-in .2s ease-out}
.bt-connector-copied-text svg{flex:none;width:13px;height:13px;color:var(--bt-green)}
.bt-connector-code{font-family:ui-monospace,Menlo,monospace;font-size:16px;letter-spacing:.12em;padding:4px 10px;border-radius:8px;background:var(--bt-hover)}
.bt-connector-bot .bt-set-copy{min-width:0}
.bt-x-form{gap:10px}
.bt-x-seg{align-self:flex-start}
.bt-x-body{display:flex;flex-direction:column;justify-content:center;gap:8px;height:108px;min-width:0}
.bt-x-field{flex:none;height:36px;align-items:center}
.bt-x-uri-row{display:flex;align-items:center;gap:8px;height:28px;min-width:0}
.bt-x-uri-label{flex:none;font-size:12px;line-height:16px;color:var(--bt-ink-2)}
.bt-x-uri{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;word-break:normal}
.bt-x-subrow{display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:22px;min-width:0}
.bt-x-dm-toggle{display:inline-flex;align-items:center;gap:8px;min-width:0}
.bt-x-path-row{display:flex;align-items:center;gap:6px;height:36px;min-width:0}
.bt-x-path-row .bt-input{flex:1;min-width:0}
.bt-x-summary{font-size:13px;line-height:18px;font-weight:500;color:var(--bt-ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-x-hint{font-size:12px;line-height:16px;color:var(--bt-ink-3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-x-links{display:inline-flex;align-items:center;gap:12px;min-width:0}
.bt-x-foot{min-height:28px}
.bt-mail-rule-wrap{position:relative;display:inline-flex;align-items:center}
.bt-mail-rule-btn{display:inline-flex;align-items:center;gap:4px;height:30px;padding:0 8px;border:0;border-radius:8px;background:none;color:var(--bt-ink-2);font:inherit;font-size:13px;font-weight:500;cursor:pointer;transition:background-color .12s ease,color .12s ease}
.bt-mail-rule-btn:hover:not(:disabled){background:var(--bt-hover);color:var(--bt-ink)}
.bt-mail-rule-btn:disabled{opacity:.4;cursor:default}
.bt-mail-rule-btn svg{width:13px;height:13px;color:var(--bt-ink-2)}
.bt-menu.bt-mail-rule-menu{position:absolute;left:0;bottom:calc(100% + 6px);z-index:20;min-width:190px;--bt-origin:bottom left}
.bt-menu.bt-mail-rule-menu button{justify-content:space-between;gap:12px}
.bt-mail-rule-item-text{flex:1 1 auto;min-width:0}
.bt-mail-attachments{font-size:12px;line-height:17px;color:var(--bt-ink-2);overflow-wrap:anywhere}
`
