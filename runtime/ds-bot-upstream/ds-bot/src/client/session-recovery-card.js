// Recovery card for quarantined corrupt v4 session logs (#3093).
// Composes strictly from canonical `DeepView` / `DeepViewCode` / `DeepViewActions`
// inside `RequestTail` (both DSH Desktop/Web plugin mode and standalone Desktop app).
// Default view stays compact with a 1-click "Start a new chat" action; offline CLI
// repair details stay collapsed until the user explicitly expands them.
import { createElement as h, useEffect, useRef, useState } from 'react'
import {
  OFFLINE_REPAIR_DOCS_URL,
  buildSessionRecoveryCommands,
  isCorruptSessionError,
} from '../shared/session-corruption.js'
import { t } from './i18n.js'
import { CheckIcon, ChevronDownIcon, ChevronRightIcon, CopyIcon } from './icons.js'
import { DeepView, DeepViewActions, DeepViewCode } from './ui/deep-view.js'

function fallbackCopyText(text) {
  if (typeof document === 'undefined' || !document.body) return false
  const area = document.createElement('textarea')
  area.value = String(text ?? '')
  area.setAttribute('readonly', '')
  area.style.position = 'fixed'
  area.style.top = '-9999px'
  area.style.opacity = '0'
  document.body.appendChild(area)
  const previous = document.activeElement
  area.focus()
  area.select()
  let ok = false
  try { ok = document.execCommand('copy') } catch { ok = false }
  area.remove()
  if (previous && typeof previous.focus === 'function') previous.focus()
  return ok
}

const defaultCopyText = (text) => {
  if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
    return navigator.clipboard.writeText(text).then(() => true, () => fallbackCopyText(text))
  }
  return Promise.resolve(fallbackCopyText(text))
}

export const SESSION_RECOVERY_CSS = `
.bt-sr-toggle{display:inline-flex;align-items:center;gap:4px;padding:6px 10px;margin-left:-10px;border:0;border-radius:8px;background:transparent;color:var(--bt-ink-2);font:inherit;font-size:13px;line-height:18px;cursor:pointer;transition:background-color .12s ease,color .12s ease}
.bt-sr-toggle:hover{background:var(--bt-hover);color:var(--bt-ink)}
.bt-sr-toggle:focus-visible{outline:2px solid var(--bt-accent);outline-offset:2px}
.bt-sr-toggle svg{width:14px;height:14px;flex:none;opacity:.75}
.bt-sr-drawer{display:flex;flex-direction:column;gap:8px;padding-top:10px;border-top:1px solid var(--bt-q-rule,var(--bt-line))}
.bt-sr-card .dsb-tool-sec{margin:0}
.bt-sr-note{margin:0;font-size:12.5px;line-height:1.45;color:var(--bt-ink-2)}
.bt-sr-meta{margin:0;font-size:12px;line-height:1.4;color:var(--bt-ink-3);word-break:break-word}
.bt-sr-path{display:flex;align-items:center;gap:8px;font-size:12px;line-height:1.4;color:var(--bt-ink-2)}
.bt-sr-path-label{flex:none;font-weight:500;color:var(--bt-ink-3)}
.bt-sr-path-val{flex:1;min-width:0;font-family:var(--bt-mono);font-size:11.5px;word-break:break-all;user-select:all;color:var(--bt-ink)}
.bt-sr-drawer-bar{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;padding-top:2px}
.bt-sr-drawer-btns{display:inline-flex;align-items:center;flex-wrap:wrap;gap:6px;margin-left:auto}
.bt-sr-btn{height:28px;padding:0 11px;font-size:12px}
.bt-sr-link{font-size:12px;color:var(--bt-accent);text-decoration:none}
.bt-sr-link:hover{text-decoration:underline}
`

const FALLBACK_SHELL_PLATFORM = () => {
  const nav = typeof navigator !== 'undefined' ? (navigator.userAgentData?.platform ?? navigator.platform ?? navigator.userAgent ?? '') : ''
  return /win/i.test(String(nav)) ? 'win32' : 'posix'
}

function shellDisplayName(shell) {
  return shell === 'powershell' ? 'PowerShell' : t('Terminal')
}

function fallbackRecordFor(sessionId, openError) {
  const commands = buildSessionRecoveryCommands(undefined, { platform: FALLBACK_SHELL_PLATFORM() })
  return {
    sessionId,
    status: 'unknown',
    repairable: false,
    violationCount: 0,
    violationSummary: 'none',
    shell: commands.shell,
    hasPath: false,
    checkCommand: commands.checkCommand,
    repairCommand: commands.repairCommand,
    recoveryCommand: commands.recoveryCommand,
    docsUrl: commands.docsUrl,
    reason: typeof openError?.message === 'string' && openError.message.trim() !== '' ? openError.message.trim() : undefined,
  }
}

export function SessionRecoveryCard({
  record,
  loading = false,
  onStartNewChat = null,
  copyText = defaultCopyText,
}) {
  const [expanded, setExpanded] = useState(false)
  const [starting, setStarting] = useState(false)
  const [copied, setCopied] = useState('')
  const timerRef = useRef(null)
  const activeSessionRef = useRef(record?.sessionId ?? null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (timerRef.current !== null) clearTimeout(timerRef.current)
    }
  }, [])

  useEffect(() => {
    activeSessionRef.current = record?.sessionId ?? null
    setExpanded(false)
    setStarting(false)
    setCopied('')
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }, [record?.sessionId])

  if (!record) return null

  const status = record.status || 'unknown'
  const repairable = record.repairable === true
  const canStartNewChat = typeof onStartNewChat === 'function'
  const shell = record.shell === 'powershell' ? 'powershell' : 'posix'
  const shellLabel = shellDisplayName(shell)
  const checkCommand = record.checkCommand || buildSessionRecoveryCommands(record.logPath, { platform: shell === 'powershell' ? 'win32' : 'posix' }).checkCommand
  const repairCommand = record.repairCommand || record.recoveryCommand || checkCommand
  const primaryCommand = repairable ? repairCommand : checkCommand
  const docsUrl = typeof record.docsUrl === 'string' && /^https:\/\//i.test(record.docsUrl)
    ? record.docsUrl
    : OFFLINE_REPAIR_DOCS_URL
  const hasViolations = typeof record.violationSummary === 'string' && record.violationSummary !== '' && record.violationSummary !== 'none'

  const copy = (key, text) => {
    if (!text) return
    void Promise.resolve(copyText(text)).then((ok) => {
      if (ok === false || !mountedRef.current) return
      setCopied(key)
      if (timerRef.current !== null) clearTimeout(timerRef.current)
      timerRef.current = setTimeout(() => {
        timerRef.current = null
        if (mountedRef.current) setCopied('')
      }, 1500)
    })
  }

  const handleStartNewChat = () => {
    if (!canStartNewChat || starting) return
    const targetSessionId = record.sessionId ?? null
    setStarting(true)
    void Promise.resolve(onStartNewChat()).finally(() => {
      if (mountedRef.current && activeSessionRef.current === targetSessionId) {
        setStarting(false)
      }
    })
  }

  const title = t('This chat history can’t be opened')

  const badgeText = repairable
    ? t('Repairable')
    : status === 'unverified'
      ? t('Needs check')
      : t('Quarantined')

  const detail = loading
    ? t('Checking the saved log file…')
    : canStartNewChat
      ? t('The original log is kept untouched. Start a new chat to keep going with this Bot’s memory and settings intact.')
      : t('The original log is quarantined read-only and untouched. Expand below for offline repair steps.')

  const toggleLabel = expanded ? t('Hide repair steps') : t('Recover old history')

  const footer = canStartNewChat
    ? h(DeepViewActions, {
        start: h('button', {
          type: 'button',
          className: 'bt-sr-toggle',
          'data-sr-toggle': '',
          'aria-expanded': expanded,
          onClick: () => setExpanded(value => !value),
        },
        expanded ? h(ChevronDownIcon) : h(ChevronRightIcon),
        h('span', null, toggleLabel)),
        actions: [{
          key: 'start-new-chat',
          label: starting ? t('Starting…') : t('Start a new chat'),
          variant: 'primary',
          busy: starting,
          onClick: handleStartNewChat,
        }],
      })
    : h(DeepViewActions, {
        actions: [{
          key: 'toggle-repair',
          label: toggleLabel,
          variant: 'secondary',
          ariaExpanded: expanded,
          onClick: () => setExpanded(value => !value),
        }],
      })

  return h('div', { className: 'bt-q-inline' },
    h(DeepView, {
      role: 'alert',
      className: 'bt-sr-card',
      dotTone: repairable ? 'warn' : 'danger',
      busy: loading || starting,
      title,
      detail,
      badge: h('span', { className: 'bt-q-badge' }, badgeText),
      dataAttrs: {
        'data-session-recovery': '',
        'data-status': status,
        'data-repairable': repairable ? 'true' : 'false',
        'data-expanded': expanded ? 'true' : 'false',
      },
      footer,
    },
    expanded
      ? h('div', { className: 'bt-sr-drawer', 'data-sr-drawer': '' },
          h('p', { className: 'bt-sr-note' }, repairable
            ? t('Quit DS Bot first, then run this command in {shell}. A verified .bak backup is saved before replacing the log.', { shell: shellLabel })
            : t('Quit DS Bot first, then run this check command in {shell} to inspect format errors.', { shell: shellLabel })),
          h(DeepViewCode, {
            label: repairable
              ? t('Repair command ({shell})', { shell: shellLabel })
              : t('Check command ({shell})', { shell: shellLabel }),
            text: primaryCommand,
            foldLines: 4,
            foldChars: 1400,
            onCopy: text => copyText(text),
          }),
          record.logPath
            ? h('div', { className: 'bt-sr-path' },
                h('span', { className: 'bt-sr-path-label' }, t('Log file')),
                h('code', { className: 'bt-sr-path-val' }, record.logPath),
                h('button', {
                  type: 'button',
                  className: 'bt-mini dsb-tool-copy',
                  'aria-label': copied === 'path' ? t('Copied') : t('Copy log path'),
                  title: copied === 'path' ? t('Copied') : t('Copy log path'),
                  onClick: () => copy('path', record.logPath),
                }, copied === 'path' ? h(CheckIcon) : h(CopyIcon)))
            : null,
          hasViolations
            ? h('p', { className: 'bt-sr-meta' }, t('Detected: {summary}', { summary: record.violationSummary }))
            : (!repairable && record.reason
                ? h('p', { className: 'bt-sr-meta' }, record.reason)
                : null),
          h('div', { className: 'bt-sr-drawer-bar' },
            h('a', {
              className: 'bt-sr-link',
              href: docsUrl,
              target: '_blank',
              rel: 'noreferrer',
            }, t('Recovery guide')),
            h('div', { className: 'bt-sr-drawer-btns' },
              repairable
                ? h('button', {
                    type: 'button',
                    className: 'bt-q-btn bt-sr-btn',
                    onClick: () => copy('check', checkCommand),
                  }, copied === 'check' ? t('Copied') : t('Copy check command'))
                : null,
              h('button', {
                type: 'button',
                className: 'bt-q-btn bt-sr-btn',
                onClick: () => copy('primary', primaryCommand),
              }, copied === 'primary'
                ? t('Copied')
                : (repairable ? t('Copy repair command') : t('Copy check command'))))))
      : null))
}

export function SessionRecoveryTail({ ctx }) {
  const sessionId = ctx?.sessionId
  const rosterRecord = ctx.use.roster(r => (sessionId ? (r?.corruptSessions?.[sessionId] ?? null) : null))
  const recoverableBotId = ctx.use.roster((r) => {
    if (!sessionId || !ctx?.botId || ctx.isRoom || ctx.isClassic || ctx.readOnly) return null
    const bot = r?.byId?.[ctx.botId]
    if (!bot) return null
    const current = bot.sessionId ?? bot.id
    return current === sessionId ? bot.id : null
  })
  const openError = ctx.use.session?.(s => (s?.openState === 'error' ? (s.openError ?? null) : null)) ?? null
  const openCorrupt = isCorruptSessionError(openError)
  const openErrorKey = openCorrupt ? `${openError?.code ?? ''}\0${openError?.message ?? String(openError ?? '')}` : ''
  const probeKey = sessionId && openCorrupt ? `${sessionId}\0${openErrorKey}` : null
  const [probe, setProbe] = useState({ key: null, status: 'idle', record: null })

  useEffect(() => {
    if (probeKey === null || rosterRecord !== null) return undefined
    if (typeof ctx.actions?.inspectSessionRecovery !== 'function') return undefined
    let cancelled = false
    setProbe({ key: probeKey, status: 'loading', record: null })
    void Promise.resolve(ctx.actions.inspectSessionRecovery(sessionId))
      .then((res) => {
        if (cancelled) return
        setProbe({ key: probeKey, status: 'done', record: res?.record ?? null })
      })
      .catch(() => {
        if (!cancelled) setProbe({ key: probeKey, status: 'done', record: null })
      })
    return () => {
      cancelled = true
      setProbe(prev => (prev.key === probeKey && prev.status === 'loading'
        ? { key: null, status: 'idle', record: null }
        : prev))
    }
  }, [probeKey, sessionId, rosterRecord, ctx.actions])

  const activeProbe = probeKey !== null && probe.key === probeKey ? probe : null
  const record = rosterRecord ?? (openCorrupt ? (activeProbe?.record ?? fallbackRecordFor(sessionId, openError)) : null)
  if (record === null) return null
  const onStartNewChat = recoverableBotId && typeof ctx.actions?.recoverOpening === 'function'
    ? () => ctx.actions.recoverOpening(recoverableBotId)
    : null
  return h(SessionRecoveryCard, {
    record,
    loading: rosterRecord === null && activeProbe?.status === 'loading',
    onStartNewChat,
  })
}
