import { createElement as h, useEffect, useId, useState } from 'react'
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
import { SelectMenu } from './select-menu.js'
import { toolArgs } from './text.js'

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
      h(Row, { label: t(PROVIDER_TEXT[provider.state]?.[0] ?? PROVIDER_TEXT.error[0]), hint: provider.message },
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
        h('span', { className: 'bt-cview-step-what' }, [step.app, step.action].filter(Boolean).join(' · ')),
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

// One line per computer call: the app and the action. A screenshot result adds a
// thumbnail that opens larger on click.
const ACTION_NAMES = { click: 'Click', doubleClick: 'Double click', rightClick: 'Right click', drag: 'Drag', typeText: 'Type', pressKey: 'Key', hotkey: 'Hotkey', scroll: 'Scroll', screenshot: 'Screenshot', getScreenSize: 'Screen size', getCapabilities: 'Capabilities', listApps: 'List apps', listWindows: 'List windows', getState: 'State', getAccessibilityTree: 'Accessibility tree', launchApp: 'Launch', killApp: 'Kill', bringToFront: 'Bring to front', invokeMenu: 'Menu', setValue: 'Set value', getWindowState: 'Window state', verifyState: 'Verify state' }
const actionName = (method) => {
  const known = ACTION_NAMES[method]
  if (known !== undefined) return known
  const words = String(method ?? '').replace(/^cua_driver_native__/, '').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ').trim()
  return words === '' ? 'Computer' : words[0].toUpperCase() + words.slice(1)
}
export function ComputerCallRow({ sessionId, call, roster, actions, hooks }) {
  const { value: argValue } = toolArgs(call)
  const method = argValue('method') ?? String(call?.name ?? '').replace(/^cua_driver_native__/, '')
  const stepApp = hooks?.useComputer?.(map => (map.bots?.[roster.byId[sessionId]?.id]?.steps ?? []).find(step => step.callId === call?.callId)?.app)
  const selector = argValue('params')?.selector
  // getApp names its target in the selector; a step record names the app later calls act on.
  const app = stepApp ?? (method === 'getApp' && typeof selector === 'string' && selector !== '' ? selector : undefined)
  const shot = (call?.content ?? []).find(block => (block?.type === 'image' || block?.type === 'file') && block.attachment !== undefined)?.attachment
  const [url, setUrl] = useState(null)
  const [open, setOpen] = useState(false)
  useEffect(() => {
    const id = shot?.attachmentId
    if (id === undefined || !actions.computerShot) { setUrl(null); return undefined }
    let current = true
    void Promise.resolve(actions.computerShot(id)).then(value => { if (current) setUrl(value?.dataUrl ?? null) }, () => {})
    return () => { current = false }
  }, [shot?.attachmentId])
  return h('div', { className: 'bt-cstep' },
    h('span', { className: 'bt-cstep-label' }, app !== undefined ? `${app} · ${actionName(method)}` : actionName(method)),
    url !== null ? h('button', { type: 'button', className: open ? 'bt-cstep-shot bt-cstep-shot-open' : 'bt-cstep-shot', onClick: () => setOpen(value => !value) },
      h('img', { src: url, alt: actionName(method) })) : null)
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
.bt-cstep{display:flex;align-items:center;gap:10px;padding:3px 0;color:var(--bt-ink-2);font-size:12.5px}
.bt-cstep-shot{flex:none;border:1px solid var(--bt-line);border-radius:8px;padding:0;background:none;cursor:zoom-in;overflow:hidden;max-height:40px}
.bt-cstep-shot img{display:block;max-height:40px;max-width:72px;object-fit:cover}
.bt-cstep-shot-open{max-height:none;cursor:zoom-out}
.bt-cstep-shot-open img{max-height:280px;max-width:480px}
@container (max-width:440px){.bt-sel.bt-level-pick{width:100%;min-width:0;max-width:100%}}
@media (max-width:768px){.bt-sel.bt-level-pick{width:100%;min-width:0;max-width:100%}}
`
