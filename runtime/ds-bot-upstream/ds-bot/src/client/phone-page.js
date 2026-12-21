import { createElement as h, useEffect, useRef, useState } from 'react'
import qrcode from 'qrcode-generator'
import { Segmented, Switch } from './ui/controls.js'
import { dateLocale, hostText, t } from './i18n.js'
import { browserPairingUrl } from './phone-browser.js'

const OFFICIAL_RELAY = 'wss://relay.dsbot.app/v1/link'
const DEFAULT_TS = { useServe: true, servePort: 8443, localPort: 8789, publicUrl: '' }
const DEFAULT_SSH = {
  managed: false,
  target: '',
  sshPort: 22,
  identityFile: '',
  remoteBind: '127.0.0.1',
  remotePort: 8787,
  localPort: 8789,
  publicUrl: '',
  commands: {
    localForward: 'ssh -N -L 8789:127.0.0.1:8789 this-computer',
    reverseForward: 'ssh -N -R 127.0.0.1:8787:127.0.0.1:8789 user@your-server',
  },
}
const OFF = {
  mode: 'official',
  server: OFFICIAL_RELAY,
  customServer: '',
  on: false,
  status: 'off',
  webSupported: true,
  tailscale: DEFAULT_TS,
  ssh: DEFAULT_SSH,
  phones: [],
  pairing: null,
}
// The quiet zone around a QR code is part of the code: scanners need it to find the edges.
const QUIET = 4

const MODES = [
  ['official', 'Official relay'],
  ['custom-relay', 'Custom relay'],
  ['tailscale', 'Tailscale'],
  ['ssh', 'SSH tunnel'],
]

function effectiveMode(phone) {
  if (phone.mode === 'official' || phone.mode === 'custom-relay' || phone.mode === 'tailscale' || phone.mode === 'ssh') {
    return phone.mode
  }
  return phone.server && phone.server !== OFFICIAL_RELAY ? 'custom-relay' : 'official'
}

function statusText(phone, mode) {
  if (phone.error) return hostText(phone.error)
  if (!phone.on) return t('Off')
  if (phone.status === 'online') {
    return (phone.phones ?? []).some(entry => entry.connected) ? t('Phone online') : t('Ready')
  }
  if (phone.status === 'offline') {
    if (mode === 'tailscale') return t('Tailscale is not ready')
    if (mode === 'ssh') return phone.ssh?.managed ? t('SSH tunnel offline. Trying again…') : t('Local listener offline. Trying again…')
    return t('Cannot reach the Server. Trying again…')
  }
  return t('Connecting…')
}

function serverHost(value) {
  const raw = String(value ?? '').trim()
  if (raw === '') return t('Not configured')
  try { return new URL(raw).host || raw } catch { return raw }
}

function QrCode({ text }) {
  const qr = qrcode(0, 'M')
  qr.addData(text)
  qr.make()
  const count = qr.getModuleCount()
  const size = count + QUIET * 2
  let path = ''
  for (let y = 0; y < count; y += 1) {
    for (let x = 0; x < count; x += 1) if (qr.isDark(y, x)) path += `M${x + QUIET} ${y + QUIET}h1v1h-1z`
  }
  return h('svg', { className: 'bt-phone-qr', viewBox: `0 0 ${size} ${size}`, role: 'img', 'aria-label': t('Pairing QR code'), shapeRendering: 'crispEdges' },
    h('rect', { width: size, height: size }),
    h('path', { d: path }))
}

function minutesLeft(until) {
  return Math.max(0, Math.ceil((until - Date.now()) / 60_000))
}

function tailscaleHint(probe, probing) {
  if (probing) return t('Checking…')
  const info = probe?.tailscale
  if (!info) return t('Not checked')
  if (!info.running) {
    if (info.installed === false || info.backendState === 'NotInstalled') return t('Tailscale is not installed')
    if (info.backendState === 'NeedsLogin') return t('Tailscale is installed but not signed in')
    if (info.backendState === 'Stopped' && (!info.error || info.error === 'Tailscale is not running' || info.error === 'Tailscale is Stopped')) {
      return t('Tailscale is not running')
    }
    return info.error ? hostText(info.error) : t('Tailscale is not running')
  }
  const parts = []
  if (info.nodeName) parts.push(info.nodeName)
  if (info.ip) parts.push(info.ip)
  if (info.dnsName) parts.push(info.dnsName)
  return parts.join(' · ') || t('Connected')
}

// The phone app ships with each DS Bot release, as the release's Android APK.
const APP_DOWNLOAD = 'https://github.com/Fei-Craft/DS-Bot/releases/latest'

// Settings → Connect → Phone: official/custom relay, Tailscale mesh, or SSH tunnel.
export function PhonePage({ roster, actions, Section, Row }) {
  const readOnly = Boolean(roster?.readOnly)
  const phone = roster.phone ?? OFF
  const mode = effectiveMode(phone)
  const ts = { ...DEFAULT_TS, ...(phone.tailscale ?? {}) }
  const ssh = { ...DEFAULT_SSH, ...(phone.ssh ?? {}), commands: { ...DEFAULT_SSH.commands, ...(phone.ssh?.commands ?? {}) } }
  const cloudAuth = roster.cloudAuth ?? null
  const cloudSignedIn = Boolean(cloudAuth?.signedIn && cloudAuth?.user)
  const showCloudRow = Boolean(actions.openSettings) && (
    mode === 'official' || (mode === 'custom-relay' && (cloudSignedIn || phone.authRequired))
  )

  const savedCustomServer = phone.customServer ?? (phone.server && phone.server !== OFFICIAL_RELAY ? phone.server : '')
  const [server, setServer] = useState(savedCustomServer)
  const [tsServePort, setTsServePort] = useState(String(ts.servePort))
  const [tsLocalPort, setTsLocalPort] = useState(String(ts.localPort))
  const [tsPublicUrl, setTsPublicUrl] = useState(ts.publicUrl)
  const [sshTarget, setSshTarget] = useState(ssh.target)
  const [sshPort, setSshPort] = useState(String(ssh.sshPort))
  const [sshIdentityFile, setSshIdentityFile] = useState(ssh.identityFile)
  const [sshRemotePort, setSshRemotePort] = useState(String(ssh.remotePort))
  const [sshLocalPort, setSshLocalPort] = useState(String(ssh.localPort))
  const [sshPublicUrl, setSshPublicUrl] = useState(ssh.publicUrl)

  const [wantPair, setWantPair] = useState(false)
  const wantPairRef = useRef(false)
  const [busy, setBusy] = useState(false)
  const [probing, setProbing] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState(null)
  const testGen = useRef(0)
  const [error, setError] = useState(null)
  const [copiedKey, setCopiedKey] = useState(null)
  const copyTimer = useRef(null)
  const probedOnce = useRef(false)
  const prevState = useRef({ on: phone.on, status: phone.status, error: phone.error })
  const [, tick] = useState(0)

  useEffect(() => { setServer(savedCustomServer) }, [savedCustomServer])
  useEffect(() => {
    setTsServePort(String(ts.servePort))
    setTsLocalPort(String(ts.localPort))
    setTsPublicUrl(ts.publicUrl)
  }, [ts.servePort, ts.localPort, ts.publicUrl])
  useEffect(() => {
    setSshTarget(ssh.target)
    setSshPort(String(ssh.sshPort))
    setSshIdentityFile(ssh.identityFile)
    setSshRemotePort(String(ssh.remotePort))
    setSshLocalPort(String(ssh.localPort))
    setSshPublicUrl(ssh.publicUrl)
  }, [ssh.target, ssh.sshPort, ssh.identityFile, ssh.remotePort, ssh.localPort, ssh.publicUrl])
  useEffect(() => () => clearTimeout(copyTimer.current), [])
  useEffect(() => {
    setCopiedKey(null)
    clearTimeout(copyTimer.current)
    if (!phone.pairing) return undefined
    const timer = setInterval(() => tick(count => count + 1), 15_000)
    return () => clearInterval(timer)
  }, [phone.pairing])

  const triggerProbe = () => {
    if (!actions.phoneProbe || probing) return
    setProbing(true)
    setError(null)
    void Promise.resolve(actions.phoneProbe())
      .catch((failure) => { setError(failure?.message ?? String(failure)) })
      .finally(() => setProbing(false))
  }

  useEffect(() => {
    if ((mode === 'tailscale' || mode === 'ssh') && !phone.probe && !probedOnce.current && actions.phoneProbe) {
      probedOnce.current = true
      triggerProbe()
    }
  }, [mode, phone.probe])

  const run = task => {
    setBusy(true)
    setError(null)
    return Promise.resolve(task)
      .then(() => true, (failure) => { setError(failure?.message ?? String(failure)); return false })
      .finally(() => setBusy(false))
  }

  // One-click pairing: turning on phone access from the Pair button starts pairing as soon as online.
  // Only cancel pending intent on fresh transitions (not stale pre-click error/offline state);
  // clear wantPairRef synchronously so React StrictMode double-effects never invoke phonePair twice.
  useEffect(() => {
    const prev = prevState.current
    prevState.current = { on: phone.on, status: phone.status, error: phone.error }
    if (!wantPair || !wantPairRef.current) return
    if (phone.pairing) { wantPairRef.current = false; setWantPair(false); return }
    const newlyFailed = Boolean(phone.error) && phone.error !== prev.error
    const newlyOffline = phone.status === 'offline' && prev.status !== 'offline'
    const turnedOff = !phone.on && prev.on
    if (newlyFailed || newlyOffline || turnedOff) { wantPairRef.current = false; setWantPair(false); return }
    if (phone.on && phone.status === 'online') {
      wantPairRef.current = false
      setWantPair(false)
      void run(actions.phonePair())
    }
  }, [wantPair, phone.on, phone.status, phone.pairing, phone.error])

  const switchMode = (nextMode) => {
    if (readOnly || busy || nextMode === mode) return
    testGen.current += 1
    setTesting(false)
    setTestResult(null)
    void run(actions.phoneSet({ mode: nextMode }))
  }

  const saveCustomServer = () => {
    if (readOnly || busy || server.trim() === savedCustomServer) return
    testGen.current += 1
    setTestResult(null)
    void run(actions.phoneSet({ mode: 'custom-relay', server: server.trim() }))
  }

  const runRelayTest = () => {
    if (!actions.phoneTest || testing) return
    const target = server.trim()
    const myGen = ++testGen.current
    setTesting(true)
    setTestResult(null)
    setError(null)
    void Promise.resolve(actions.phoneTest(target))
      .then((res) => {
        if (testGen.current !== myGen) return
        setTestResult(res ?? { ok: false, error: t('Could not reach the Server') })
      })
      .catch((failure) => {
        if (testGen.current !== myGen) return
        setTestResult({ ok: false, error: failure?.message ?? String(failure) })
      })
      .finally(() => {
        if (testGen.current === myGen) setTesting(false)
      })
  }

  const tsDirty = (ts.useServe && tsServePort.trim() !== String(ts.servePort))
    || tsLocalPort.trim() !== String(ts.localPort)
    || tsPublicUrl.trim() !== ts.publicUrl

  const saveTailscale = () => {
    if (readOnly || busy || !tsDirty) return
    void run(actions.phoneSet({
      mode: 'tailscale',
      tailscale: {
        ...(ts.useServe ? { servePort: tsServePort.trim() } : {}),
        localPort: tsLocalPort.trim(),
        publicUrl: tsPublicUrl.trim(),
      },
    }))
  }

  const sshDirty = (ssh.managed && (
    sshTarget.trim() !== ssh.target
    || sshPort.trim() !== String(ssh.sshPort)
    || sshIdentityFile.trim() !== ssh.identityFile
    || sshRemotePort.trim() !== String(ssh.remotePort)
  ))
    || sshLocalPort.trim() !== String(ssh.localPort)
    || sshPublicUrl.trim() !== ssh.publicUrl

  const saveSsh = () => {
    if (readOnly || busy || !sshDirty) return
    void run(actions.phoneSet({
      mode: 'ssh',
      ssh: {
        ...(ssh.managed ? {
          target: sshTarget.trim(),
          sshPort: sshPort.trim(),
          identityFile: sshIdentityFile.trim(),
          remotePort: sshRemotePort.trim(),
        } : {}),
        localPort: sshLocalPort.trim(),
        publicUrl: sshPublicUrl.trim(),
      },
    }))
  }

  const startPair = () => {
    if (readOnly || busy) return
    if (phone.on && phone.status === 'online') {
      void run(actions.phonePair())
      return
    }
    if (phone.on && phone.status === 'offline') return
    wantPairRef.current = true
    setWantPair(true)
    if (!phone.on) {
      void run(actions.phoneSet({ on: true })).then((ok) => { if (!ok) { wantPairRef.current = false; setWantPair(false) } })
    }
  }

  const copyText = (key, text) => {
    const task = navigator.clipboard?.writeText(text)
    if (task === undefined) {
      setError(t('Clipboard is not available'))
      return
    }
    void run(task.then(() => {
      setCopiedKey(key)
      clearTimeout(copyTimer.current)
      copyTimer.current = setTimeout(() => setCopiedKey(null), 2_000)
    }))
  }

  const online = phone.on && phone.status === 'online'
  let browserUrl = null
  if (phone.pairing?.browserUri && phone.webSupported !== false) {
    try { browserUrl = browserPairingUrl(phone.server, phone.pairing.browserUri) } catch { /* malformed server URL */ }
  }

  const sshCommand = ssh.managed ? ssh.commands.reverseForward : ssh.commands.localForward
  const tsProbe = phone.probe?.tailscale
  const tsWarn = Boolean(tsProbe && !tsProbe.running)

  return h('div', { className: 'bt-phone' },
    h(Section, { title: t('Connection') },
      h(Row, { label: t('Phone access'), settingId: 'phone-access', hint: statusText(phone, mode), className: phone.error || phone.status === 'offline' ? 'bt-phone-warn' : '' },
        h(Switch, {
          on: phone.on,
          label: t('Phone access'),
          disabled: busy || readOnly,
          onChange: (on) => {
            if (readOnly) return
            if (!on) { wantPairRef.current = false; setWantPair(false) }
            void run(actions.phoneSet({ on }))
          },
        })),
      h(Row, { label: t('Connection mode'), stack: true, tour: 'phone-server', settingId: 'phone-mode' },
        h(Segmented, { label: t('Connection mode'), value: mode },
          MODES.map(([id, label]) => h('button', {
            key: id,
            type: 'button',
            'aria-pressed': mode === id,
            disabled: busy || readOnly,
            onClick: () => switchMode(id),
          }, t(label))))),

      // Official relay details
      showCloudRow ? h(Row, {
        label: t('DS Bot'),
        hint: cloudSignedIn
          ? (cloudAuth.user.displayName || cloudAuth.user.email || t('Signed in'))
          : (phone.authRequired ? t('Sign in required for this Relay Server') : t('Not signed in')),
        className: !cloudSignedIn && phone.authRequired ? 'bt-phone-warn' : '',
      },
      h('button', {
        type: 'button',
        className: !cloudSignedIn && phone.authRequired ? 'bt-send bt-soft-sm' : 'bt-soft bt-soft-sm',
        onClick: () => actions.openSettings('account'),
      }, cloudSignedIn ? t('Manage') : t('Sign in'))) : null,
      mode === 'official'
        ? h(Row, { label: t('Server'), hint: serverHost(OFFICIAL_RELAY) })
        : null,

      // Custom relay details
      mode === 'custom-relay' ? h('div', { className: 'bt-set-row bt-phone-server' },
        h('input', {
          className: 'bt-input bt-la-code-input',
          value: server,
          placeholder: 'wss://relay.example.com/v1/link',
          spellCheck: false,
          disabled: busy || readOnly,
          'aria-label': t('Server'),
          onChange: event => { testGen.current += 1; setTesting(false); setServer(event.target.value); setTestResult(null) },
          onKeyDown: event => { if (event.key === 'Enter') saveCustomServer() },
        }),
        actions.phoneTest ? h('button', {
          type: 'button',
          className: 'bt-soft bt-soft-sm',
          disabled: testing || !server.trim(),
          onClick: runRelayTest,
        }, testing ? t('Testing…') : t('Test')) : null,
        h('button', {
          type: 'button',
          className: 'bt-send bt-soft-sm',
          disabled: busy || readOnly || server.trim() === savedCustomServer,
          onClick: saveCustomServer,
        }, t('Save'))) : null,
      mode === 'custom-relay' && testResult ? h('div', {
        className: `bt-set-row bt-phone-test ${testResult.ok ? 'bt-phone-ok' : 'bt-phone-warn'}`,
        role: 'status',
        'aria-live': 'polite',
      }, h('span', { className: 'bt-set-hint' }, testResult.ok
        ? t('Reachable ({ms} ms)', { ms: testResult.latencyMs })
        : (testResult.error ? hostText(testResult.error) : t('Could not reach the Server')))) : null,

      // Tailscale mesh details
      mode === 'tailscale' ? [
        h(Row, {
          key: 'ts-status',
          label: t('Tailscale'),
          hint: tailscaleHint(phone.probe, probing),
          className: tsWarn ? 'bt-phone-warn' : '',
        },
        h('button', {
          type: 'button',
          className: 'bt-soft bt-soft-sm',
          disabled: probing || !actions.phoneProbe,
          onClick: triggerProbe,
        }, probing ? t('Checking…') : t('Refresh'))),
        h(Row, {
          key: 'ts-serve',
          label: t('Tailscale HTTPS'),
          hint: ts.useServe ? 'tailscale serve' : t('Direct IP'),
        },
        h(Switch, {
          on: ts.useServe,
          label: t('Tailscale HTTPS'),
          disabled: busy || readOnly,
          onChange: (useServe) => {
            if (readOnly) return
            void run(actions.phoneSet({ mode: 'tailscale', tailscale: { useServe } }))
          },
        })),
        h('form', { key: 'ts-fields', className: 'bt-phone-fields', onSubmit: e => { e.preventDefault(); saveTailscale() } },
          ts.useServe ? [
            h('div', { key: 'ts-ports', className: 'bt-set-form-row' },
              h('label', { className: 'bt-set-field' },
                h('span', { className: 'bt-set-hint' }, t('HTTPS port')),
                h('input', {
                  className: 'bt-input bt-la-code-input',
                  value: tsServePort,
                  placeholder: '8443',
                  spellCheck: false,
                  disabled: busy || readOnly,
                  'aria-label': t('HTTPS port'),
                  onChange: e => setTsServePort(e.target.value),
                })),
              h('label', { className: 'bt-set-field' },
                h('span', { className: 'bt-set-hint' }, t('Local port')),
                h('input', {
                  className: 'bt-input bt-la-code-input',
                  value: tsLocalPort,
                  placeholder: '8789',
                  spellCheck: false,
                  disabled: busy || readOnly,
                  'aria-label': t('Local port'),
                  onChange: e => setTsLocalPort(e.target.value),
                }))),
            h('label', { key: 'ts-pub', className: 'bt-set-field' },
              h('span', { className: 'bt-set-hint' }, t('Public address')),
              h('input', {
                className: 'bt-input bt-la-code-input',
                value: tsPublicUrl,
                placeholder: phone.server || 'wss://your-node.ts.net:8443/v1/link',
                spellCheck: false,
                disabled: busy || readOnly,
                'aria-label': t('Public address'),
                onChange: e => setTsPublicUrl(e.target.value),
              })),
          ] : h('div', { className: 'bt-phone-port-url' },
            h('label', { className: 'bt-set-field' },
              h('span', { className: 'bt-set-hint' }, t('Local port')),
              h('input', {
                className: 'bt-input bt-la-code-input',
                value: tsLocalPort,
                placeholder: '8789',
                spellCheck: false,
                disabled: busy || readOnly,
                'aria-label': t('Local port'),
                onChange: e => setTsLocalPort(e.target.value),
              })),
            h('label', { className: 'bt-set-field' },
              h('span', { className: 'bt-set-hint' }, t('Public address')),
              h('input', {
                className: 'bt-input bt-la-code-input',
                value: tsPublicUrl,
                placeholder: phone.server || `ws://100.x.y.z:${ts.localPort}/v1/link`,
                spellCheck: false,
                disabled: busy || readOnly,
                'aria-label': t('Public address'),
                onChange: e => setTsPublicUrl(e.target.value),
              }))),
          tsDirty && !readOnly ? h('div', { className: 'bt-phone-form-foot' },
            h('button', { type: 'submit', className: 'bt-send bt-soft-sm', disabled: busy }, t('Save'))) : null),
        phone.server ? h(Row, { key: 'ts-addr', label: t('Endpoint'), hint: phone.server }) : null,
      ] : null,

      // SSH tunnel details
      mode === 'ssh' ? [
        phone.probe?.ssh?.available === false ? h(Row, {
          key: 'ssh-missing',
          label: 'SSH',
          hint: t('OpenSSH not found'),
          className: 'bt-phone-warn',
        },
        h('button', {
          type: 'button',
          className: 'bt-soft bt-soft-sm',
          disabled: probing || !actions.phoneProbe,
          onClick: triggerProbe,
        }, probing ? t('Checking…') : t('Refresh'))) : null,
        h(Row, {
          key: 'ssh-managed',
          label: t('Reverse tunnel'),
          hint: ssh.managed ? 'ssh -N -R' : '127.0.0.1',
        },
        h(Switch, {
          on: ssh.managed,
          label: t('Reverse tunnel'),
          disabled: busy || readOnly,
          onChange: (managed) => {
            if (readOnly) return
            void run(actions.phoneSet({ mode: 'ssh', ssh: { managed } }))
          },
        })),
        ssh.managed ? h(Row, {
          key: 'ssh-bind',
          label: t('Remote bind'),
          hint: ssh.remoteBind === '0.0.0.0' ? t('Exposes port on all interfaces; use a wss:// proxy') : null,
          className: ssh.remoteBind === '0.0.0.0' ? 'bt-phone-warn' : '',
        },
        h(Segmented, { label: t('Remote bind'), value: ssh.remoteBind },
          ['127.0.0.1', '0.0.0.0'].map(bind => h('button', {
            key: bind,
            type: 'button',
            'aria-pressed': ssh.remoteBind === bind,
            disabled: busy || readOnly,
            onClick: () => {
              if (readOnly || busy || ssh.remoteBind === bind) return
              void run(actions.phoneSet({ mode: 'ssh', ssh: { remoteBind: bind } }))
            },
          }, bind)))) : null,
        h('form', { key: 'ssh-fields', className: 'bt-phone-fields', onSubmit: e => { e.preventDefault(); saveSsh() } },
          ssh.managed ? [
            h('div', { key: 'ssh-row-1', className: 'bt-set-form-row' },
              h('label', { className: 'bt-set-field' },
                h('span', { className: 'bt-set-hint' }, t('SSH target')),
                h('input', {
                  className: 'bt-input bt-la-code-input',
                  value: sshTarget,
                  placeholder: 'user@your-server',
                  spellCheck: false,
                  disabled: busy || readOnly,
                  'aria-label': t('SSH target'),
                  onChange: e => setSshTarget(e.target.value),
                })),
              h('label', { className: 'bt-set-field' },
                h('span', { className: 'bt-set-hint' }, t('Remote port')),
                h('input', {
                  className: 'bt-input bt-la-code-input',
                  value: sshRemotePort,
                  placeholder: '8787',
                  spellCheck: false,
                  disabled: busy || readOnly,
                  'aria-label': t('Remote port'),
                  onChange: e => setSshRemotePort(e.target.value),
                }))),
            h('div', { key: 'ssh-row-2', className: 'bt-set-form-row' },
              h('label', { className: 'bt-set-field' },
                h('span', { className: 'bt-set-hint' }, t('SSH port')),
                h('input', {
                  className: 'bt-input bt-la-code-input',
                  value: sshPort,
                  placeholder: '22',
                  spellCheck: false,
                  disabled: busy || readOnly,
                  'aria-label': t('SSH port'),
                  onChange: e => setSshPort(e.target.value),
                })),
              h('label', { className: 'bt-set-field' },
                h('span', { className: 'bt-set-hint' }, t('Local port')),
                h('input', {
                  className: 'bt-input bt-la-code-input',
                  value: sshLocalPort,
                  placeholder: '8789',
                  spellCheck: false,
                  disabled: busy || readOnly,
                  'aria-label': t('Local port'),
                  onChange: e => setSshLocalPort(e.target.value),
                }))),
            h('label', { key: 'ssh-key', className: 'bt-set-field' },
              h('span', { className: 'bt-set-hint' }, t('Identity file')),
              h('input', {
                className: 'bt-input bt-la-code-input',
                value: sshIdentityFile,
                placeholder: '~/.ssh/id_ed25519',
                spellCheck: false,
                disabled: busy || readOnly,
                'aria-label': t('Identity file'),
                onChange: e => setSshIdentityFile(e.target.value),
              })),
            h('label', { key: 'ssh-pub', className: 'bt-set-field' },
              h('span', { className: 'bt-set-hint' }, t('Public address')),
              h('input', {
                className: 'bt-input bt-la-code-input',
                value: sshPublicUrl,
                placeholder: 'wss://bot.example.com/v1/link',
                spellCheck: false,
                disabled: busy || readOnly,
                'aria-label': t('Public address'),
                onChange: e => setSshPublicUrl(e.target.value),
              })),
          ] : h('div', { className: 'bt-phone-port-url' },
            h('label', { className: 'bt-set-field' },
              h('span', { className: 'bt-set-hint' }, t('Local port')),
              h('input', {
                className: 'bt-input bt-la-code-input',
                value: sshLocalPort,
                placeholder: '8789',
                spellCheck: false,
                disabled: busy || readOnly,
                'aria-label': t('Local port'),
                onChange: e => setSshLocalPort(e.target.value),
              })),
            h('label', { className: 'bt-set-field' },
              h('span', { className: 'bt-set-hint' }, t('Public address')),
              h('input', {
                className: 'bt-input bt-la-code-input',
                value: sshPublicUrl,
                placeholder: `ws://127.0.0.1:${ssh.localPort}/v1/link`,
                spellCheck: false,
                disabled: busy || readOnly,
                'aria-label': t('Public address'),
                onChange: e => setSshPublicUrl(e.target.value),
              }))),
          sshDirty && !readOnly ? h('div', { className: 'bt-phone-form-foot' },
            h('button', { type: 'submit', className: 'bt-send bt-soft-sm', disabled: busy }, t('Save'))) : null),
        h('div', { key: 'ssh-cmd', className: 'bt-set-row bt-phone-cmd' },
          h('code', { className: 'bt-phone-code' }, sshCommand),
          h('button', {
            type: 'button',
            className: 'bt-soft bt-soft-sm',
            disabled: busy,
            onClick: () => copyText('ssh-cmd', sshCommand),
          }, copiedKey === 'ssh-cmd' ? t('Copied') : t('Copy'))),
      ] : null),

    error ? h('div', { className: 'bt-connector-error bt-phone-error', role: 'alert' }, hostText(error)) : null,

    h(Section, { title: t('Pair a phone'), tour: 'phone-pair', settingId: 'phone-pair' }, phone.pairing
      ? h('div', { className: 'bt-phone-pair' },
        h(QrCode, { text: phone.pairing.uri }),
        h('div', { className: 'bt-phone-pair-copy' },
          h('span', null, t('Scan this code with the DS Bot app on your phone.')),
          h('span', { className: 'bt-set-hint' }, t('The code works once. It stops working in {count} min.', { count: minutesLeft(phone.pairing.expiresAt) })),
          phone.server ? h('span', { className: 'bt-set-hint bt-phone-via' }, serverHost(phone.server)) : null,
          browserUrl !== null
            ? h('div', { className: 'bt-phone-pair-actions' },
              h('a', { className: 'bt-soft bt-soft-sm', href: browserUrl, target: '_blank', rel: 'noopener noreferrer' }, t('Open in a browser')),
              h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: () => copyText('browser', browserUrl) }, copiedKey === 'browser' ? t('Copied') : t('Copy browser link')))
            : null,
          browserUrl !== null ? h('span', { className: 'bt-set-hint' }, t('The browser runs the page the Server sends. Only use a Server you trust.')) : null,
          h('div', null, h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy || readOnly, onClick: () => void run(actions.phonePairCancel()) }, t('Cancel')))))
      : h(Row, {
        key: 'qr',
        label: t('Show QR code'),
        hint: mode === 'ssh' && ssh.managed && ssh.remoteBind === '127.0.0.1' && !phone.server
          ? t('Set a wss:// Public address first')
          : null,
        className: mode === 'ssh' && ssh.managed && ssh.remoteBind === '127.0.0.1' && !phone.server ? 'bt-phone-warn' : '',
      },
        wantPair
          ? [
              h('span', { key: 'wait', className: 'bt-set-hint' }, t('Waiting for connection…')),
              h('button', { key: 'cancel', type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => { wantPairRef.current = false; setWantPair(false) } }, t('Cancel')),
            ]
          : h('button', {
            type: 'button',
            className: 'bt-send bt-soft-sm',
            disabled: busy || readOnly || (phone.on && phone.status === 'offline') || (online && !phone.server),
            onClick: startPair,
          }, online ? t('Show QR code') : phone.on ? t('Connecting…') : t('Turn on & pair'))),
      h(Row, { key: 'app', label: t('Android beta') },
        h('a', { className: 'bt-soft bt-soft-sm', href: APP_DOWNLOAD, target: '_blank', rel: 'noopener noreferrer' }, t('Download')))),

    h(Section, { title: t('Paired devices'), settingId: 'phone-devices' }, phone.phones.length === 0
      ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('No phones yet')))
      : phone.phones.map(entry => h(Row, {
        key: entry.id,
        label: entry.kind === 'browser' ? t('Web browser') : entry.name || t('Phone'),
        hint: entry.connected ? t('Connected') : t('Paired on {date}', { date: new Date(entry.pairedAt).toLocaleDateString(dateLocale(), { dateStyle: 'medium' }) }),
      }, h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy || readOnly, onClick: () => { if (!readOnly) void run(actions.phoneRemove(entry.id)) } }, t('Remove'))))))
}
