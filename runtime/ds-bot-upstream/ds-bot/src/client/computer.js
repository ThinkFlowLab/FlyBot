import { createElement as h, useEffect, useId, useRef, useState } from 'react'
import { BotAvatar } from './mark.js'
import { useDockHold } from './card-hold.js'
import { heldCardKey } from './sources.js'
import { CellEmpty } from './cell-empty.js'
import { DeepView } from './ui/deep-view.js'
import { useCardAction } from './ui/deep-view-blocks.js'
import { IslandPanel, IslandPod } from './ui/island.js'
import { AppAccessCard } from './approval-card.js'
import { lookOf } from './characters.js'
import { inkFill } from './inks.js'
import { t } from './i18n.js'
import { ChevronDownIcon, ComputerUseIcon, GlobeIcon } from './icons.js'
import { SelectMenu } from './select-menu.js'
import { contentText, toolArgs, toolName } from './text.js'

// -------------------------------------------------------------------------
// Computer use: the switch page, a Bot's Control card, its Computer drawer page,
// the app-access card, the handoff card's computer variant, and the bar that
// lists who holds a lease.

export const LEVELS = [
  ['off', 'Off'],
  ['view', 'View only'],
  ['background', 'Background'],
  ['foreground', 'Foreground'],
  ['full', 'Full access'],
]
const levelId = bot => LEVELS.some(([id]) => id === bot?.computer?.level) ? bot.computer.level : 'background'

export function LevelPicker({ bot, actions, run, disabled }) {
  const level = levelId(bot)
  return h(SelectMenu, {
    className: level === 'full' ? 'bt-level-pick bt-level-pick-danger' : 'bt-level-pick',
    'aria-label': t('Computer use level'),
    value: level,
    disabled,
    options: LEVELS.map(([id, label]) => ({ value: id, label: t(label) })),
    onChange: next => run(actions.computerSetLevel(bot.id, next)),
  })
}

const PROVIDER_TEXT = {
  loading: ['Loading the provider…', 'loading'],
  ready: ['Ready', 'ready'],
  error: ['Could not load the provider', 'error'],
  missing: ['The provider package is not installed', 'error'],
  occupied: ['Another computer-use provider is running', 'error'],
  unsupported: ['Computer use is not available on this platform', 'error'],
}
// A built-in provider whose DSH switch is off reports `missing` with this reason:
// nothing needs installing, the switch needs turning on.
const providerTitle = provider => provider.state === 'missing' && provider.reason === 'builtin-off'
  ? 'Built-in computer use is turned off'
  : (PROVIDER_TEXT[provider.state]?.[0] ?? PROVIDER_TEXT.error[0])

// A missing provider package: what to install, and the command to copy.
function InstallRow({ install, Row }) {
  const [copied, setCopied] = useState(false)
  const copy = () => { void navigator.clipboard?.writeText(install.command).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1600) }, () => {}) }
  return h(Row, { label: t('Install it in this DSH'), hint: t('Run {command}, then restart DSH.', { command: install.command }) },
    h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: copy }, copied ? t('Copied') : t('Copy command')))
}

const providerWorks = provider => provider.state === 'ready' || provider.state === 'loading'

// Settings → Computer use. The switch, where the provider stands, the macOS
// permission rows, and every Bot's level.
export function ComputerPage({ roster, actions, run, Section, Row, Switch }) {
  const readOnly = Boolean(roster?.readOnly)
  const computer = roster.computer ?? { enabled: false }
  const [system, setSystem] = useState(null)
  const provider = computer.provider ?? { state: computer.enabled ? 'loading' : 'off' }
  const refresh = () => { if (actions.computerSystemStatus) void Promise.resolve(actions.computerSystemStatus()).then(setSystem, () => {}) }
  useEffect(() => {
    if (computer.enabled && computer.macos === true && provider.state === 'ready') refresh()
    else setSystem(null)
    return undefined
  }, [computer.enabled, computer.macos, provider.state])
  const perms = system ?? {}
  const permRow = (key, label) => {
    const state = perms[key]?.state ?? perms[key]
    const granted = state === 'granted' || state === true
    return h(Row, { key, label: t(label) },
      h('span', { className: 'bt-perm-state', 'data-on': granted || undefined }, granted ? t('Allowed') : t('Not allowed')),
      granted ? null : h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: readOnly, onClick: () => { if (!readOnly) void run(Promise.resolve(actions.computerPermission(key)).then(refresh)) } }, t('Grant')))
  }
  return [
    h(Section, { key: 'switch', tour: 'comp-switch' },
      h(Row, { label: t('Let Bots use the computer'), settingId: 'computer-enabled' },
        Switch === undefined ? null : h(Switch, { label: t('Let Bots use the computer'), on: computer.enabled === true, disabled: readOnly, onChange: on => run(actions.computerSetEnabled(on)) }))),
    computer.enabled ? h(Section, { key: 'provider', title: t('Computer provider') },
      h(Row, { label: t(providerTitle(provider)), hint: provider.message },
        ['error', 'missing', 'occupied'].includes(provider.state) && actions.computerProviderRetry
          ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: readOnly, onClick: () => { if (!readOnly) void run(actions.computerProviderRetry()) } }, t('Retry')) : null),
      provider.state === 'missing' && provider.install?.command ? h(InstallRow, { install: provider.install, Row }) : null,
      computer.macos === true && provider.state === 'ready' ? [permRow('accessibility', 'Accessibility'), permRow('screenRecording', 'Screen Recording')] : null) : null,
    h(Section, { key: 'bots', title: t('Bots'), tour: 'comp-bots' },
      computer.enabled && !providerWorks(provider) ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('Bots get no computer tools until the provider is ready.'))) : null,
      roster.bots.map(bot => h(Row, {
        key: bot.id,
        label: h('span', { className: 'bt-comp-bot' }, h(BotAvatar, { bot, size: 22, badge: false, live: false }), h('span', null, bot.name)),
      }, h(LevelPicker, { bot, actions, run, disabled: readOnly || !computer.enabled })))),
  ]
}

// The Bot's own card in its settings: its level and the apps the user Always allows.
export function BotComputerCard({ bot, roster, actions, run, Card, Row, disabled = false }) {
  const computer = roster.computer ?? { enabled: false }
  const apps = Object.entries(bot.computer?.apps ?? {})
  return h(Card, { title: t('Control') },
    !computer.enabled
      ? h(Row, { label: t('Computer use'), hint: t('Off') },
          actions.openSettings
            ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => actions.openSettings('computer') }, t('Turn on'))
            : null)
      : [
          h(Row, { key: 'level', label: t('Computer use'), hint: providerWorks(computer.provider ?? { state: 'loading' }) ? undefined : t('Bots get no computer tools until the provider is ready.') }, h(LevelPicker, { bot, actions, run, disabled })),
          apps.map(([key, app]) => h(Row, { key, label: app.name },
            h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled, onClick: () => { if (!disabled) void run(actions.computerRevokeApp(bot.id, key)) } }, t('Revoke')))),
        ])
}

// The drawer's Computer page: what the Bot does on the computer right now.
export function ComputerView({ bot, actions, hooks }) {
  const live = hooks.useComputer?.(map => map) ?? {}
  const entry = live.bots?.[bot.id] ?? { state: 'idle', steps: [] }
  const [shot, setShot] = useState(null)
  useEffect(() => {
    const id = entry.lastShot?.attachmentId
    if (id === undefined || !actions.computerShot) { setShot(null); return undefined }
    let current = true
    void Promise.resolve(actions.computerShot(id)).then(value => { if (current) setShot(value) }, () => {})
    return () => { current = false }
  }, [entry.lastShot?.attachmentId])
  const controlLabel = { idle: 'Idle', bot: 'Operating', user: 'You have the computer', waiting: 'Waiting for you' }[entry.state] ?? 'Idle'
  return h('div', { className: 'bt-cview' },
    h('div', { className: 'bt-cview-head' },
      h('span', { className: 'bt-cview-state', 'data-state': entry.state }, t(controlLabel)),
      entry.app ? h('span', { className: 'bt-cview-app' }, entry.app) : null),
    shot?.dataUrl ? h('img', { className: 'bt-cview-shot', src: shot.dataUrl, alt: t('Latest screenshot') }) : null,
    entry.waitingFor === 'user-idle'
      ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => void actions.computerAllowForeground(bot.id) }, t('Let it continue'))
      : null,
    h('div', { className: 'bt-cview-actions' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => void actions.computerStop(bot.id) }, t('Stop')),
      entry.state !== 'user'
        ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => void actions.computerTakeover(bot.id) }, t('Take over the computer'))
        : h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => void actions.computerHandback(bot.id) }, t('Hand back'))),
    entry.steps.length > 0 ? h('div', { className: 'bt-cview-steps' },
      h('div', { className: 'bt-section-title' }, t('Recent steps')),
      [...entry.steps].reverse().map((step, index) => h('div', { key: index, className: 'bt-cview-step', 'data-ok': step.ok === false ? 'no' : undefined },
        h('span', { className: 'bt-cview-step-what' }, [step.app, step.action ? actionName(step.action) : ''].filter(Boolean).join(' · ')),
        step.ok === false ? h('span', { className: 'bt-cview-step-err', title: step.error }, t('failed')) : null))) : null)
}

// ---- The app-access card: "Allow {bot} to use {app}?" ----
export function PendingAppAccess({ ask, actions, inline, readOnly = false }) {
  const [closed, setClosed] = useState(false)
  const titleId = useId()
  const keep = useDockHold(ask.sessionId, 'computer-app', ask.id, actions, inline)
  const onAnswer = (choice) => {
    keep()
    setClosed(true)
    return Promise.resolve(actions.computerAppAnswer(ask.id, choice)).catch((error) => {
      setClosed(false)
      throw error
    })
  }
  return h(AppAccessCard, {
    ask,
    actions,
    readOnly,
    onAnswer,
    titleId,
    hidden: closed,
    onFocusCapture: keep,
    onPointerDownCapture: keep,
  })
}

// One line per computer call: the app, the action, and a short target detail.
// A screenshot result adds a thumbnail that opens larger on click.
const ACTION_NAMES = {
  click: 'Click',
  doubleClick: 'Double click',
  double_click: 'Double click',
  rightClick: 'Right click',
  right_click: 'Right click',
  drag: 'Drag',
  mouseMove: 'Move pointer',
  toggleMouse: 'Mouse button',
  typeText: 'Type text',
  type_text: 'Type text',
  paste: 'Paste',
  pressKey: 'Press key',
  press_key: 'Press key',
  sendKeyEvent: 'Press key',
  hotkey: 'Hotkey',
  scroll: 'Scroll',
  screenshot: 'Screenshot',
  getScreenSize: 'Screen size',
  get_screen_size: 'Screen size',
  getCapabilities: 'Capabilities',
  getActionSchema: 'Action schema',
  listApps: 'List apps',
  list_apps: 'List apps',
  findApps: 'Find apps',
  getApp: 'Select app',
  listWindows: 'List windows',
  list_windows: 'List windows',
  getState: 'Read state',
  listActions: 'List actions',
  permissionStatus: 'Permission status',
  applicationIcons: 'App icons',
  requestPermission: 'Request permission',
  openPermissionSettings: 'Open permission settings',
  getAccessibilityTree: 'Accessibility tree',
  get_accessibility_tree: 'Accessibility tree',
  launchApp: 'Launch app',
  launch_app: 'Launch app',
  killApp: 'Close app',
  kill_app: 'Close app',
  bringToFront: 'Focus app',
  activate: 'Focus app',
  hover: 'Hover',
  invokeMenu: 'Invoke menu',
  invoke_menu: 'Invoke menu',
  invoke: 'Invoke',
  performAction: 'Action',
  performSecondaryAction: 'Secondary action',
  setValue: 'Set value',
  set_value: 'Set value',
  selectText: 'Select text',
  show: 'Show window',
  getWindowState: 'Window state',
  get_window_state: 'Window state',
  verifyState: 'Verify state',
  verify_state: 'Verify state',
  clipboard_read: 'Read clipboard',
  clipboard_write: 'Write clipboard',
  get_desktop_state: 'Desktop state',
  get_cursor_position: 'Cursor position',
  zoom: 'Zoom',
  cua_run_code: 'Run computer script',
  runCode: 'Run computer script',
}
const actionName = (method) => {
  const raw = String(method ?? '').replace(/^cua_driver_native__/, '').trim()
  if (raw === '' || raw === 'cua') return t('Computer action')
  if (Object.hasOwn(ACTION_NAMES, raw)) return t(ACTION_NAMES[raw])
  const words = raw.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ').trim()
  return words === '' ? t('Computer action') : words[0].toUpperCase() + words.slice(1)
}
const compactStepText = (text, max = 36) => {
  const oneLine = String(text ?? '').replace(/\s+/g, ' ').trim()
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine
}
const readCuaParams = (arg, argValue) => {
  const raw = argValue('params')
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw
  const text = typeof raw === 'string' ? raw : arg('params')
  if (typeof text === 'string' && text.trim() !== '') {
    try {
      const parsed = JSON.parse(text)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    } catch {}
  }
  // Native driver calls (`cua_driver_native__*`) carry their arguments at top level.
  const top = {}
  let found = false
  for (const key of ['app', 'appName', 'app_name', 'selector', 'name', 'url', 'href', 'uri', 'site', 'domain', 'text', 'value', 'keys', 'key', 'element', 'menuPath', 'x', 'y', 'direction', 'query']) {
    const val = argValue(key)
    if (val !== undefined) {
      top[key] = val
      found = true
    }
  }
  return found ? top : null
}
const parseWebTarget = (raw, allowBareDomain = false) => {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.length > 2048) return null
  let candidate = null
  if (/^https?:\/\//i.test(trimmed)) {
    candidate = trimmed
  } else if (allowBareDomain && /^[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:[/:?#].*)?$/i.test(trimmed)) {
    candidate = `https://${trimmed}`
  }
  if (!candidate) return null
  try {
    const parsed = new URL(candidate)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    const host = parsed.hostname.replace(/^www\./i, '')
    if (!host || !host.includes('.')) return null
    return { origin: parsed.origin, host }
  } catch {
    return null
  }
}
const SITE_RESULT_METHODS = new Set(['getState', 'getWindowState', 'get_window_state', 'openUrl', 'navigate', 'getApp', 'launchApp', 'launch_app', 'activate', 'bringToFront'])
const extractCallSite = (method, params, call) => {
  if (params) {
    for (const key of ['url', 'href', 'uri', 'origin']) {
      const hit = parseWebTarget(params[key], false)
      if (hit) return hit
    }
    for (const key of ['site', 'domain']) {
      const hit = parseWebTarget(params[key], true)
      if (hit) return hit
    }
  }
  if (!SITE_RESULT_METHODS.has(method)) return null
  const rawResult = contentText(call?.content).trim()
  if (rawResult.startsWith('{') && rawResult.length <= 16_384) {
    try {
      const parsed = JSON.parse(rawResult)
      if (parsed && typeof parsed === 'object') {
        const hit = parseWebTarget(parsed.url, false)
          ?? parseWebTarget(parsed.pageUrl, false)
          ?? parseWebTarget(parsed.window?.url, false)
          ?? parseWebTarget(parsed.tab?.url, false)
        if (hit) return hit
      }
    } catch {}
  }
  return null
}
const joinStringItems = (list, sep) => {
  if (!Array.isArray(list)) return ''
  const parts = list.filter(item => typeof item === 'string' && item.trim() !== '').map(item => item.trim())
  return parts.length > 0 ? compactStepText(parts.join(sep)) : ''
}
const stepDetail = (method, params, app) => {
  if (!params) return ''
  // Never surface raw typed text or field values in collapsed/expanded transcript chrome
  // because computer-use input may contain passwords, OTPs, or other sensitive content.
  const keysText = joinStringItems(params.keys, '+')
  if (keysText) return keysText
  if (typeof params.key === 'string' && params.key.trim() !== '') return compactStepText(params.key)
  if (typeof params.element === 'string' && params.element.trim() !== '') return compactStepText(params.element)
  if (typeof params.menuPath === 'string' && params.menuPath.trim() !== '') return compactStepText(params.menuPath)
  const menuText = joinStringItems(params.menuPath, ' › ')
  if (menuText) return menuText
  if (Number.isFinite(params.x) && Number.isFinite(params.y)) return `(${Math.round(params.x)}, ${Math.round(params.y)})`
  if (typeof params.direction === 'string' && params.direction.trim() !== '') return compactStepText(params.direction)
  if (method === 'findApps') {
    const query = params.query ?? params.selector ?? params.name
    if (typeof query === 'string' && query.trim() !== '' && query.trim() !== app) return compactStepText(query)
  }
  return ''
}
const stepErrorSummary = (call) => {
  const err = call?.error
  const structured = [
    typeof err?.code === 'string' && err.code.trim() !== '' ? err.code.trim() : '',
    typeof err?.reason === 'string' && err.reason.trim() !== '' ? err.reason.trim() : '',
  ].filter(Boolean).join(' · ')
  const msg = typeof err?.message === 'string' && err.message.trim() !== ''
    ? err.message
    : (structured || contentText(call?.content))
  const first = (String(msg ?? '').split(/\r?\n/).find(line => line.trim() !== '') ?? '').replace(/^Error:\s*/i, '').trim()
  return first ? compactStepText(first, 140) : ''
}
const describeComputerCall = (call, stepMap) => {
  const { text: arg, value: argValue } = toolArgs(call)
  const rawName = String(toolName(call ?? {}) ?? '')
  const method = arg('method') ?? (rawName === 'cua' ? '' : rawName.replace(/^cua_driver_native__/, ''))
  const params = readCuaParams(arg, argValue)
  const stepApp = call?.callId ? stepMap.get(call.callId) : undefined
  const paramApp = (typeof params?.app === 'string' && params.app.trim() !== '' ? params.app.trim() : undefined)
    ?? (typeof params?.appName === 'string' && params.appName.trim() !== '' ? params.appName.trim() : undefined)
    ?? (typeof params?.app_name === 'string' && params.app_name.trim() !== '' ? params.app_name.trim() : undefined)
    ?? ((method === 'getApp' || method === 'launchApp' || method === 'launch_app' || method === 'killApp' || method === 'kill_app')
      && typeof (params?.selector ?? params?.name) === 'string'
      && String(params.selector ?? params.name).trim() !== ''
      ? String(params.selector ?? params.name).trim()
      : undefined)
  const app = stepApp ?? paramApp
  const action = actionName(method)
  const detail = stepDetail(method, params, app)
  const settled = call?.kind === 'tool-result' || call?.phase === 'result'
  const failed = settled && call?.isError === true
  const site = settled && !failed ? extractCallSite(method, params, call) : null
  const errorHint = failed ? stepErrorSummary(call) : ''
  const shots = (call?.content ?? [])
    .filter(block => (block?.type === 'image' || block?.type === 'file') && block.attachment?.attachmentId !== undefined)
    .map(block => block.attachment)
  return {
    app,
    site,
    action,
    detail,
    collapsedSummary: [app ?? site?.host, action].filter(Boolean).join(' · '),
    summary: [app ?? site?.host, action, detail].filter(Boolean).join(' · '),
    running: !settled,
    failed,
    errorHint,
    shots,
  }
}

const TARGET_ICON_CACHE = new Map()
const TARGET_ICON_FLIGHT = new Map()
const TARGET_ICON_CACHE_MAX = 128
const TARGET_ICON_NEG_TTL_MS = 30_000

const readCachedTargetIcon = (key) => {
  if (!key || !TARGET_ICON_CACHE.has(key)) return undefined
  const entry = TARGET_ICON_CACHE.get(key)
  if (entry.expiresAt !== 0 && Date.now() >= entry.expiresAt) {
    TARGET_ICON_CACHE.delete(key)
    return undefined
  }
  return entry.url
}

const cacheTargetIcon = (key, dataUrl) => {
  if (TARGET_ICON_CACHE.has(key)) TARGET_ICON_CACHE.delete(key)
  TARGET_ICON_CACHE.set(key, {
    url: dataUrl,
    expiresAt: dataUrl === null ? Date.now() + TARGET_ICON_NEG_TTL_MS : 0,
  })
  if (TARGET_ICON_CACHE.size > TARGET_ICON_CACHE_MAX) {
    const oldest = TARGET_ICON_CACHE.keys().next().value
    if (oldest !== undefined) TARGET_ICON_CACHE.delete(oldest)
  }
}

function useTargetIcon(kind, target, actions, hooks, allowRemote = true) {
  const liveFavicon = hooks?.useBrowserPages?.((map) => {
    if (kind !== 'site' || !target || !map || typeof map !== 'object') return null
    for (const page of Object.values(map)) {
      if (typeof page?.favicon === 'string' && page.favicon.startsWith('data:') && typeof page?.url === 'string') {
        try { if (new URL(page.url).origin === target) return page.favicon } catch {}
      }
    }
    return null
  }) ?? null
  const key = kind && target ? `${kind}:${target.toLowerCase()}` : ''
  const cached = readCachedTargetIcon(key)
  const [loaded, setLoaded] = useState(() => ({ key, url: liveFavicon ?? (cached !== undefined ? cached : null) }))
  const [failedSrc, setFailedSrc] = useState(null)
  const fetchIconRef = useRef(actions?.computerTargetIcon)
  fetchIconRef.current = actions?.computerTargetIcon

  useEffect(() => {
    const update = (nextKey, nextUrl) => {
      setLoaded(prev => (prev.key === nextKey && prev.url === nextUrl ? prev : { key: nextKey, url: nextUrl }))
    }
    if (liveFavicon) { update(key, liveFavicon); return undefined }
    if (!key) { update('', null); return undefined }
    const hit = readCachedTargetIcon(key)
    if (hit !== undefined) { update(key, hit); return undefined }
    if (kind === 'site' && !allowRemote) { update(key, null); return undefined }
    const fetchIcon = fetchIconRef.current
    if (typeof fetchIcon !== 'function') { update(key, null); return undefined }
    let active = true
    let pending = TARGET_ICON_FLIGHT.get(key)
    if (!pending) {
      pending = Promise.resolve()
        .then(() => fetchIcon(kind, target))
        .then(res => (typeof res?.dataUrl === 'string' && res.dataUrl.startsWith('data:image/') ? res.dataUrl : null), () => null)
        .then((url) => {
          cacheTargetIcon(key, url)
          return url
        })
        .finally(() => { TARGET_ICON_FLIGHT.delete(key) })
      TARGET_ICON_FLIGHT.set(key, pending)
    }
    void pending.then((url) => { if (active) update(key, url) })
    return () => { active = false }
  }, [key, kind, target, liveFavicon, allowRemote])

  const asyncUrl = loaded.key === key ? loaded.url : null
  const src = liveFavicon ?? (cached !== undefined ? cached : asyncUrl)
  if (!src || failedSrc === src) return { src: null, onError: null }
  return { src, onError: () => setFailedSrc(src) }
}

function ComputerHeadMarks({ targets, actions, hooks, allowRemoteSite = false }) {
  const first = targets[0] ?? null
  const second = targets[1] ?? null
  const third = targets[2] ?? null
  const icon0 = useTargetIcon(first?.kind ?? '', first?.target ?? '', actions, hooks, first?.kind === 'site' ? allowRemoteSite : true)
  const icon1 = useTargetIcon(second?.kind ?? '', second?.target ?? '', actions, hooks, second?.kind === 'site' ? allowRemoteSite : true)
  const icon2 = useTargetIcon(third?.kind ?? '', third?.target ?? '', actions, hooks, third?.kind === 'site' ? allowRemoteSite : true)
  const resolved = []
  for (const [entry, icon] of [[first, icon0], [second, icon1], [third, icon2]]) {
    if (!entry) continue
    if (icon.src) {
      resolved.push({ key: `${entry.kind}:${entry.target}`, kind: entry.kind, src: icon.src, onError: icon.onError })
    } else if (entry.kind === 'site') {
      resolved.push({ key: `${entry.kind}:${entry.target}`, kind: 'site', src: null, onError: null })
    }
  }
  return h('span', { className: 'bt-crun-lead', 'aria-hidden': true },
    h('span', { className: 'bt-crun-logo' }, h(ComputerUseIcon)),
    resolved.length > 0 ? h('span', { className: 'bt-crun-lead-div' }) : null,
    resolved.length > 0
      ? h('span', { className: 'bt-crun-marks' },
        resolved.map(item => h('span', { key: item.key, className: item.src ? 'bt-crun-mark' : 'bt-crun-mark bt-crun-mark-globe' },
          item.src
            ? h('img', { src: item.src, alt: '', onError: item.onError })
            : h(GlobeIcon))))
      : null)
}

function StepAppBadge({ name, actions, hooks }) {
  const icon = useTargetIcon('app', name, actions, hooks)
  return h('span', { className: 'bt-crun-step-app' },
    icon.src ? h('img', { className: 'bt-crun-step-ico', src: icon.src, alt: '', 'aria-hidden': true, onError: icon.onError }) : null,
    name)
}

function StepSiteBadge({ site, actions, hooks }) {
  const icon = useTargetIcon('site', site.origin, actions, hooks)
  return h('span', { className: 'bt-crun-step-site', title: site.origin },
    icon.src
      ? h('img', { className: 'bt-crun-step-ico', src: icon.src, alt: '', 'aria-hidden': true, onError: icon.onError })
      : h('span', { className: 'bt-crun-step-globe', 'aria-hidden': true }, h(GlobeIcon)),
    site.host)
}

function ComputerShotThumb({ shot, alt, actions }) {
  const [url, setUrl] = useState(null)
  const [zoomed, setZoomed] = useState(false)
  useEffect(() => {
    const id = shot?.attachmentId
    if (id === undefined || !actions?.computerShot) { setUrl(null); return undefined }
    let current = true
    void Promise.resolve(actions.computerShot(id)).then(value => { if (current) setUrl(value?.dataUrl ?? null) }, () => {})
    return () => { current = false }
  }, [shot?.attachmentId, actions?.computerShot])
  if (url === null) return null
  return h('button', {
    type: 'button',
    className: zoomed ? 'bt-cstep-shot bt-cstep-shot-open' : 'bt-cstep-shot',
    onClick: () => setZoomed(value => !value),
    title: alt || undefined,
  }, h('img', { src: url, alt: alt || t('Screenshot') }))
}

// Collapses one or more consecutive computer-use calls into a single hairline pill that
// expands in place into a calm timeline + screenshot strip, matching EventGroup's craft.
export function ComputerRunRow({ sessionId, calls, roster, actions, hooks, defaultOpen = false, forceRunning = false }) {
  const list = Array.isArray(calls) ? calls.filter(Boolean) : []
  const bot = roster?.byId?.[sessionId]
  const liveSteps = hooks?.useComputer?.(map => map.bots?.[bot?.id]?.steps)
  const [open, setOpen] = useState(Boolean(defaultOpen))
  if (list.length === 0) return null

  const stepMap = new Map()
  if (Array.isArray(liveSteps)) {
    for (const step of liveSteps) {
      if (step?.callId && step.app) stepMap.set(step.callId, step.app)
    }
  }
  const items = list.map((call, index) => ({ key: call.callId ?? index, ...describeComputerCall(call, stepMap) }))
  const running = Boolean(forceRunning) || items.some(item => item.running)
  const failedCount = items.filter(item => item.failed).length
  const seenShotIds = new Set()
  const shots = []
  for (const item of items) {
    for (const shot of item.shots) {
      if (seenShotIds.has(shot.attachmentId)) continue
      seenShotIds.add(shot.attachmentId)
      shots.push({ shot, app: item.app, action: item.action })
    }
  }

  // Pick the primary app & primary website (most frequent, first appearance on ties)
  // so the pill stays compact and shows real app/site icons without truncating text.
  const appCounts = new Map()
  const siteCounts = new Map()
  const siteByOrigin = new Map()
  for (const item of items) {
    if (item.app) appCounts.set(item.app, (appCounts.get(item.app) ?? 0) + 1)
    if (item.site) {
      siteCounts.set(item.site.origin, (siteCounts.get(item.site.origin) ?? 0) + 1)
      if (!siteByOrigin.has(item.site.origin)) siteByOrigin.set(item.site.origin, item.site)
    }
  }
  const rankedApps = [...appCounts.entries()].sort((a, b) => b[1] - a[1]).map(([name]) => name)
  const rankedSites = [...siteCounts.entries()].sort((a, b) => b[1] - a[1]).map(([origin]) => siteByOrigin.get(origin))
  const primaryApp = rankedApps[0] ?? ''
  const primarySite = rankedSites[0] ?? null

  // Head icon marks: always lead with the Computer Use logo, then follow with up to 3 unique app/site icons.
  const headTargets = []
  if (primaryApp) headTargets.push({ kind: 'app', target: primaryApp })
  if (primarySite) headTargets.push({ kind: 'site', target: primarySite.origin })
  for (const name of rankedApps.slice(1)) {
    if (headTargets.length >= 3) break
    headTargets.push({ kind: 'app', target: name })
  }
  for (const site of rankedSites.slice(1)) {
    if (headTargets.length >= 3) break
    headTargets.push({ kind: 'site', target: site.origin })
  }

  const single = items.length === 1 ? items[0] : null
  const primarySubject = primarySite ? primarySite.host : primaryApp
  const pillLabel = running
    ? (primarySubject ? `${primarySubject} · ${t('Using the computer')}` : t('Using the computer'))
    : (single
      ? (single.collapsedSummary || t('Used the computer'))
      : (primarySubject || t('Used the computer')))
  const pillCount = items.length > 1 ? t('{count} steps', { count: items.length }) : ''
  const shotBadge = shots.length > 0
    ? (shots.length === 1 ? t('1 screenshot') : t('{count} screenshots', { count: shots.length }))
    : ''
  const failBadge = failedCount > 0
    ? (single ? t('failed') : t('{count} failed', { count: failedCount }))
    : ''
  const canOpenComputer = Boolean(bot) && roster?.computer?.enabled === true && typeof actions?.showDetails === 'function'
  const summaryTitle = [pillLabel, pillCount, shotBadge, failBadge].filter(Boolean).join(' · ')

  return h('details', {
    className: 'bt-crun',
    open,
    'data-open': open ? '' : undefined,
    'data-error': failedCount > 0 ? 'true' : undefined,
    'data-running': running ? 'true' : undefined,
    onToggle: event => setOpen(event.currentTarget.open),
  },
  h('summary', { className: 'bt-crun-head', title: single?.errorHint || summaryTitle },
    h(ComputerHeadMarks, { targets: headTargets, actions, hooks, allowRemoteSite: open }),
    h('span', { className: 'bt-crun-label' }, pillLabel),
    pillCount !== '' ? h('span', { className: 'bt-crun-sep', 'aria-hidden': true }, '·') : null,
    pillCount !== '' ? h('span', { className: 'bt-crun-meta' }, pillCount) : null,
    shotBadge !== '' ? h('span', { className: 'bt-crun-sep', 'aria-hidden': true }, '·') : null,
    shotBadge !== '' ? h('span', { className: 'bt-crun-meta' }, shotBadge) : null,
    failedCount > 0 ? h('span', { className: 'bt-crun-warn-dot', 'aria-label': failBadge, title: failBadge }) : null,
    h('span', { className: 'bt-crun-chev', 'aria-hidden': true }, h(ChevronDownIcon))),
  open ? h('div', { className: 'bt-crun-body', role: 'region', 'aria-label': summaryTitle },
    h('div', { className: 'bt-crun-timeline' },
      items.map((item, idx) => {
        const prevApp = idx > 0 ? items[idx - 1].app : undefined
        const showApp = Boolean(item.app) && item.app !== prevApp
        const prevOrigin = idx > 0 ? items[idx - 1].site?.origin : undefined
        const showSite = Boolean(item.site) && item.site.origin !== prevOrigin
        return h('div', {
          key: item.key,
          className: 'bt-crun-step',
          'data-bt-call-id': typeof item.key === 'string' ? item.key : undefined,
          'data-state': item.failed ? 'error' : (item.running ? 'running' : 'done'),
          title: item.errorHint || item.summary || undefined,
        },
        h('span', { className: 'bt-crun-rail', 'aria-hidden': true }, h('span', { className: 'bt-crun-dot' })),
        h('div', { className: 'bt-crun-step-body' },
          h('div', { className: 'bt-crun-step-line' },
            showApp ? h(StepAppBadge, { name: item.app, actions, hooks }) : null,
            showSite ? h(StepSiteBadge, { site: item.site, actions, hooks }) : null,
            h('span', { className: 'bt-crun-step-act' }, item.action),
            item.detail ? h('span', { className: 'bt-crun-step-detail' }, item.detail) : null,
            item.failed ? h('span', { className: 'bt-cstep-err' }, t('failed')) : null),
          item.failed && item.errorHint ? h('div', { className: 'bt-cstep-err-detail' }, compactStepText(item.errorHint, 100)) : null))
      })),
    shots.length > 0 ? h('div', { className: 'bt-crun-shots' },
      shots.map(item => h(ComputerShotThumb, {
        key: item.shot.attachmentId,
        shot: item.shot,
        alt: [item.app, item.action].filter(Boolean).join(' · '),
        actions,
      }))) : null,
    canOpenComputer ? h('div', { className: 'bt-crun-foot' },
      h('button', {
        type: 'button',
        className: 'bt-crun-open',
        onClick: () => actions.showDetails(sessionId, 'computer'),
      }, t('Open computer panel'))) : null) : null)
}

export function ComputerCallRow({ sessionId, call, calls, roster, actions, hooks, defaultOpen = false, forceRunning = false }) {
  return ComputerRunRow({ sessionId, calls: calls ?? (call ? [call] : []), roster, actions, hooks, defaultOpen, forceRunning })
}

// The call the ask waits on: drawn at it in the chat, like the handoff card.
export function AppAccessCall({ sessionId, callId, roster, actions, heldCards, hooks }) {
  const bot = roster.byId[sessionId]
  const ask = hooks.useComputer?.(map => Object.values(map.asks ?? {}).find(item => item.callId === callId))
  if (!bot || ask === undefined || !actions.computerAppAnswer) return h(CellEmpty)
  if (heldCards?.[heldCardKey('computer-app', ask.id)] > 0) return h(CellEmpty)
  return h('div', { className: 'bt-q-inline' }, h(PendingAppAccess, { key: ask.id, ask: { ...ask, botName: bot.name }, actions, inline: true, readOnly: Boolean(roster?.readOnly) }))
}

// An app ask in the conversation tail of the Bot's own chat: its own-chat
// turn when not drawn inline. Group-session asks live in the group's header
// island and details panel instead (#1623).
export function AppAccessTail({ ctx }) {
  const { sessionId, actions, use } = ctx
  const bot = use.roster(value => value.byId?.[sessionId])
  const readOnly = use.roster(value => Boolean(value?.readOnly))
  const ask = use.computer(map => (bot ? Object.values(map.asks ?? {}).find(item => item.botId === bot.id && item.roomId === undefined) : undefined))
  const drawn = ctx.useDrawn(ask?.callId)
  const held = ctx.useHeld('computer-app', ask?.id)
  if (!bot || ask === undefined || !actions.computerAppAnswer || (drawn && !held)) return null
  return h('div', { className: 'bt-q-inline' }, h(PendingAppAccess, { key: ask.id, ask: { ...ask, botName: bot.name }, actions, inline: false, readOnly }))
}

// ---- The handoff card's computer variant ----
const HANDOFF_TITLES = {
  login: 'Sign-in needed',
  payment: 'Payment needed',
  captcha: 'Verification needed',
  confirm: 'Needs your confirmation',
  other: 'Help needed on the computer',
}
const handoffTitle = hold => t(HANDOFF_TITLES[hold.reason] ?? HANDOFF_TITLES.other)

export function PendingComputerHandoff({ sessionId, bot, hold, actions, inline }) {
  const [closed, setClosed] = useState(false)
  const titleId = useId()
  const keep = useDockHold(sessionId, 'handoff', hold.callId ?? hold.id, actions, inline)
  const taken = hold.by === 'user'
  const { busy, run } = useCardAction(
    (make, close) => {
      keep()
      if (close) setClosed(true)
      return make()
    },
    {
      onError: (error) => {
        setClosed(false)
        actions.reportError?.(error, 'handoff')
      },
    },
  )
  const answer = outcome => { void run(() => actions.computerHoldAnswer(bot.id, { callId: hold.callId ?? hold.id, outcome }), true) }
  const takeOver = () => {
    void run(async () => {
      await actions.computerTakeover(bot.id)
      actions.showDetails?.(sessionId, 'computer')
    }, false)
  }
  return h(DeepView, {
    className: 'bt-handoff',
    titleId,
    hidden: closed,
    busy,
    onFocusCapture: keep,
    onPointerDownCapture: keep,
    title: handoffTitle(hold),
    detail: hold.note || null,
    headMeta: taken ? h('div', { className: 'bt-handoff-state', role: 'status' },
      h('span', { className: 'bt-handoff-dot', 'aria-hidden': true }),
      t('You control the computer')) : null,
    buttons: [
      { key: 'skip', label: t('Skip'), variant: 'secondary', disabled: busy, onClick: () => answer('skip') },
      taken ? null : { key: 'takeover', label: t('Take over'), variant: 'secondary', disabled: busy, onClick: takeOver },
      { key: 'done', label: t("I'm done"), variant: 'primary', disabled: busy, onClick: () => answer('done') },
    ],
  })
}

export function ComputerHandoffCall({ sessionId, callId, roster, actions, heldCards, hooks }) {
  const bot = roster.byId[sessionId]
  const hold = hooks.useComputer?.(map => (bot ? map.holds?.[bot.id] : undefined))
  if (!bot || hold?.callId !== callId || !actions.computerHoldAnswer) return h(CellEmpty, { className: 'bt-q-gone' })
  if (heldCards?.[heldCardKey('handoff', callId)] > 0) return h(CellEmpty)
  return h('div', { className: 'bt-q-inline' }, h(PendingComputerHandoff, { key: callId, sessionId, bot, hold, actions, inline: true }))
}

export function ComputerHandoffTail({ ctx }) {
  const { sessionId, actions, use } = ctx
  const bot = use.roster(value => value.byId?.[sessionId])
  const hold = use.computer(map => (bot ? map.holds?.[bot.id] : undefined))
  const holdKey = hold?.callId ?? hold?.id
  const drawn = ctx.useDrawn(holdKey)
  const held = ctx.useHeld('handoff', holdKey)
  if (!bot || holdKey === undefined || !actions.computerHoldAnswer || (drawn && !held)) return null
  return h('div', { className: 'bt-q-inline' }, h(PendingComputerHandoff, { key: JSON.stringify([sessionId, holdKey]), sessionId, bot, hold, actions, inline: false }))
}

// The settled card, for a persisted computer handoff reply.
export function SettledComputerHandoff({ handoff }) {
  const skipped = handoff.outcome === 'skipped'
  const returned = handoff.outcome === 'returned'
  const title = t(HANDOFF_TITLES[handoff.reason] ?? HANDOFF_TITLES.other)
  return h('div', { className: 'bt-q-inline' }, h(DeepView, {
    settled: true,
    title,
    dismissed: skipped,
    badge: skipped || returned ? h('span', { className: 'bt-q-badge' }, t(skipped ? 'Skipped' : 'Returned')) : null,
    checked: !skipped && !returned,
    checkedLabel: t('Done'),
  }))
}

// ---- DynamicIsland pod: who is on the computer, with a Stop for each. ----
export function computerLeasesOf(live) {
  const leases = Array.isArray(live?.leases) ? live.leases : []
  const waiting = Object.entries(live?.bots ?? {}).filter(([, entry]) => entry?.waitingFor === 'user-idle')
  return { leases, waiting, total: leases.length + waiting.length }
}

export function ComputerIslandPod({ useComputer, useRoster, actions, open = false, onToggle }) {
  const live = useComputer?.(map => map) ?? {}
  const roster = useRoster(value => value)
  const { leases, waiting } = computerLeasesOf(live)
  if (leases.length === 0 && waiting.length === 0) return null
  const botOf = id => roster.byId?.[id]
  const nameOf = id => botOf(id)?.name ?? t('a Bot')
  const avatarOf = (id) => {
    const look = lookOf(botOf(id))
    if (typeof look.image === 'string' && look.image.startsWith('data:image/')) return h('img', { className: 'bt-cuse-ava', src: look.image, alt: '' })
    return h('span', { className: 'bt-cuse-ava bt-cuse-ava-dot', style: { background: inkFill(look.color) } }, String(nameOf(id)).slice(0, 1))
  }
  const entries = [
    ...leases.map(entry => ({ key: `l:${entry.botId}`, botId: entry.botId, waiting: false, app: entry.kind === 'foreground' ? t('In the foreground') : entry.appName })),
    ...waiting.map(([botId]) => ({ key: `w:${botId}`, botId, waiting: true, app: t('waits for the computer') })),
  ]
  const [first] = entries
  const label = `${nameOf(first.botId)} · ${first.app}`
  const faces = h('span', { className: 'bt-goal-faces', 'aria-hidden': true },
    entries.slice(0, 3).map(entry => h('span', { key: entry.key, className: 'bt-goal-face' }, avatarOf(entry.botId))))
  const panel = h(IslandPanel, {
    label: t('Computer use'),
    className: 'bt-cuse-island-panel',
    footer: leases.length > 1
      ? h('button', {
          type: 'button',
          className: 'bt-q-btn bt-card-btn-danger bt-cuse-all',
          onClick: () => void actions.computerStop(null, true),
        }, t('Stop all'))
      : null,
  },
  entries.map(entry => h('div', { key: entry.key, className: 'bt-cuse-row', 'data-waiting': entry.waiting || undefined },
    avatarOf(entry.botId),
    h('span', { className: 'bt-cuse-text' },
      h('span', { className: 'bt-cuse-name' }, nameOf(entry.botId)),
      h('span', { className: 'bt-cuse-app' }, entry.app)),
    entry.waiting
      ? h('button', {
          type: 'button',
          className: 'bt-cuse-go',
          onClick: () => void actions.computerAllowForeground(entry.botId),
        }, t('Let it continue'))
      : h('button', {
          type: 'button',
          className: 'bt-cuse-stop',
          'aria-label': t('Stop'),
          title: t('Stop'),
          onClick: () => void actions.computerStop(entry.botId),
        }, t('Stop')))))
  return h(IslandPod, {
    dotTone: 'danger',
    label,
    count: entries.length > 1 ? entries.length : null,
    faces,
    open,
    onClick: onToggle,
    barClassName: 'bt-cuse-island-bar',
    panel,
  })
}

export const COMPUTER_CSS = `
.bt-comp-bot{display:inline-flex;align-items:center;gap:8px;min-width:0}
.bt-sel.bt-level-pick{max-width:200px}
.bt-sel.bt-level-pick-danger{color:var(--bt-danger);border-color:color-mix(in srgb,var(--bt-danger) 24%,var(--bt-line-2))}
.bt-perm-state{font-size:13px;color:var(--bt-ink-2);margin-right:8px}
.bt-perm-state[data-on]{color:var(--bt-green)}
.bt-cview{display:flex;flex-direction:column;gap:12px}
.bt-cview-head{display:flex;align-items:center;gap:8px}
.bt-cview-state{font-size:13px;font-weight:500}
.bt-cview-state[data-state=user]{color:var(--bt-accent)}
.bt-cview-app{font-size:13px;color:var(--bt-ink-2)}
.bt-cview-shot{max-width:100%;border-radius:8px;border:1px solid var(--bt-line)}
.bt-cview-actions{display:flex;gap:8px}
.bt-cview-steps{display:flex;flex-direction:column;gap:4px}
.bt-cview-step{display:flex;align-items:center;gap:6px;font-size:12.5px;color:var(--bt-ink-2)}
.bt-cview-step[data-ok=no]{color:var(--bt-danger)}
.bt-cview-step-err{font-size:11px}
.bt-cuse-ava{flex:none;width:18px;height:18px;border-radius:50%;corner-shape:round;object-fit:cover}
.bt-cuse-ava-dot{display:inline-flex;align-items:center;justify-content:center;color:var(--bt-accent-ink);font-size:10px;font-weight:600;line-height:1}
.bt-cuse-row{display:flex;align-items:center;gap:8px;min-width:0;padding:4px 2px}
.bt-cuse-text{flex:1 1 auto;min-width:0;display:flex;align-items:baseline;gap:6px;overflow:hidden;font-size:13px;line-height:18px}
.bt-cuse-name{flex:none;font-weight:600;color:var(--bt-ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-cuse-app{min-width:0;color:var(--bt-ink-2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-cuse-go,.bt-cuse-stop{flex:none;height:26px;padding:0 10px;border-radius:999px;font:inherit;font-size:12px;font-weight:500;cursor:pointer;white-space:nowrap;border:1px solid var(--bt-line-2)}
.bt-cuse-go{background:var(--bt-accent-soft);color:var(--bt-accent);border-color:var(--bt-accent-soft)}
.bt-cuse-stop{background:var(--bt-danger-soft);color:var(--bt-danger);border-color:var(--bt-danger-soft)}
.bt-cuse-all{margin-left:auto;height:28px;font-size:12px}
.bt-crun{width:fit-content;max-width:min(520px,calc(var(--bt-msg-w) * 100%));margin:2px 0 4px;border-radius:12px;background:color-mix(in srgb,var(--bt-ink) 3.5%,transparent);box-shadow:inset 0 0 0 .5px var(--bt-line);transition:background-color .14s ease,box-shadow .14s ease}
body[data-bt-layout=flat] .bt-crun{max-width:min(520px,calc(var(--bt-flat-w) * 100%))}
.bt-crun:not([open]):hover{background:var(--bt-hover);box-shadow:inset 0 0 0 .5px var(--bt-line-2)}
.bt-crun[open]{width:min(460px,100%);background:color-mix(in srgb,var(--bt-ink) 2.5%,transparent)}
.bt-crun-head{list-style:none;display:flex;align-items:center;gap:6px;min-height:28px;padding:4px 10px;border-radius:12px;cursor:pointer;color:var(--bt-ink-2);font-size:12px;line-height:16px;user-select:none;box-sizing:border-box}
.bt-crun-head:focus-visible{outline:2px solid var(--bt-accent);outline-offset:2px}
.bt-crun-head::-webkit-details-marker{display:none}
.bt-crun-lead{flex:none;display:inline-flex;align-items:center;gap:5px}
.bt-crun-logo{flex:none;display:inline-flex;align-items:center;justify-content:center;width:15px;height:15px;color:var(--bt-ink-2);opacity:.86}
.bt-crun-logo svg{width:15px;height:15px}
.bt-crun-lead-div{flex:none;width:1px;height:11px;background:var(--bt-line-2)}
.bt-crun-marks{flex:none;display:inline-flex;align-items:center;gap:3px}
.bt-crun-mark{display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;border-radius:4px;overflow:hidden}
.bt-crun-mark img{display:block;width:100%;height:100%;object-fit:contain}
.bt-crun-mark-globe{color:var(--bt-ink-3)}
.bt-crun-mark-globe svg{width:13px;height:13px}
.bt-crun[data-running=true] .bt-crun-logo{color:var(--bt-accent);opacity:1}
.bt-crun-label{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500;color:var(--bt-ink-2)}
.bt-crun-sep{flex:none;color:var(--bt-ink-3);opacity:.65}
.bt-crun-meta{flex:none;color:var(--bt-ink-3);white-space:nowrap;font-variant-numeric:tabular-nums}
.bt-crun-warn-dot{flex:none;width:5px;height:5px;border-radius:50%;corner-shape:round;background:var(--bt-danger);opacity:.85}
.bt-crun-chev{flex:none;margin-left:auto;display:inline-flex;align-items:center;justify-content:center;width:12px;height:12px;color:var(--bt-ink-3);transition:transform .14s ease,color .14s ease}
.bt-crun-chev svg{width:12px;height:12px}
.bt-crun[open] .bt-crun-chev{transform:rotate(180deg);color:var(--bt-ink-2)}
.bt-crun-body{border-top:.5px solid var(--bt-line);padding:8px 12px 10px;max-height:360px;overflow-y:auto;overscroll-behavior:contain;scrollbar-width:thin}
.bt-crun-timeline{display:flex;flex-direction:column}
.bt-crun-step{display:flex;align-items:stretch;gap:8px;min-width:0;font-size:12px;line-height:17px;color:var(--bt-ink-2)}
.bt-crun-rail{position:relative;flex:none;width:10px;display:flex;justify-content:center}
.bt-crun-rail::before{content:"";position:absolute;top:0;bottom:0;left:50%;width:1px;transform:translateX(-.5px);background:var(--bt-line)}
.bt-crun-step:first-child .bt-crun-rail::before{top:11px}
.bt-crun-step:last-child .bt-crun-rail::before{bottom:calc(100% - 11px)}
.bt-crun-step:only-child .bt-crun-rail::before{display:none}
.bt-crun-dot{position:relative;margin-top:8px;width:5px;height:5px;border-radius:50%;corner-shape:round;background:var(--bt-ink-3);opacity:.7;flex:none}
.bt-crun-step[data-state=error] .bt-crun-dot{background:var(--bt-danger);opacity:1}
.bt-crun-step[data-state=running] .bt-crun-dot{background:var(--bt-accent);opacity:1}
.bt-crun-step-body{flex:1 1 auto;min-width:0;padding:2px 0 6px}
.bt-crun-step:last-child .bt-crun-step-body{padding-bottom:2px}
.bt-crun-step-line{display:flex;align-items:center;flex-wrap:wrap;gap:6px;min-width:0}
.bt-crun-step-app,.bt-crun-step-site{flex:none;display:inline-flex;align-items:center;gap:4px;font-size:11px;line-height:15px;font-weight:500;padding:1px 6px;border-radius:999px;background:var(--bt-tag-bg);color:var(--bt-ink-2)}
.bt-crun-step-site{color:var(--bt-ink-2)}
.bt-crun-step-ico{flex:none;display:block;width:13px;height:13px;border-radius:4px;object-fit:contain}
.bt-crun-step-globe{flex:none;display:inline-flex;align-items:center;justify-content:center;width:12px;height:12px;color:var(--bt-ink-3)}
.bt-crun-step-globe svg{width:12px;height:12px}
.bt-crun-step-act{flex:none;color:var(--bt-ink)}
.bt-crun-step-detail{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--bt-ink-3)}
.bt-cstep-err{flex:none;font-size:11px;line-height:16px;font-weight:500;padding:0 5px;border-radius:4px;background:var(--bt-danger-soft);color:var(--bt-danger)}
.bt-cstep-err-detail{margin-top:2px;font-size:11px;line-height:15px;color:var(--bt-ink-3);overflow-wrap:anywhere}
.bt-crun-shots{display:flex;flex-wrap:wrap;gap:8px;margin-top:8px;padding-left:18px}
.bt-cstep-shot{flex:none;border:.5px solid var(--bt-line-2);border-radius:8px;padding:0;background:var(--bt-card);cursor:zoom-in;overflow:hidden;width:108px;height:68px;transition:border-color .12s ease}
.bt-cstep-shot:hover{border-color:var(--bt-ink-3)}
.bt-cstep-shot img{display:block;width:100%;height:100%;object-fit:cover}
.bt-cstep-shot-open{width:auto;height:auto;max-width:min(420px,100%);cursor:zoom-out}
.bt-cstep-shot-open img{width:auto;height:auto;max-width:100%;max-height:260px;object-fit:contain}
.bt-crun-foot{margin-top:8px;padding-top:6px;border-top:.5px solid var(--bt-line);display:flex;justify-content:flex-end}
.bt-crun-open{border:0;background:none;padding:2px 6px;border-radius:6px;color:var(--bt-ink-2);font:inherit;font-size:11.5px;cursor:pointer;transition:background-color .12s ease,color .12s ease}
.bt-crun-open:hover{background:var(--bt-hover);color:var(--bt-ink)}
@container (max-width:440px){.bt-sel.bt-level-pick{width:100%;min-width:0;max-width:100%}}
@media (max-width:768px){.bt-sel.bt-level-pick{width:100%;min-width:0;max-width:100%}}
`
