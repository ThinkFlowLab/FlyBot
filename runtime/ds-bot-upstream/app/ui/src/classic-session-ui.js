import { createElement as h, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { call } from '../../../ds-bot/src/client/api.js'
import { localeKey, t } from '../../../ds-bot/src/client/i18n.js'
import { GaugeIcon, LayersIcon } from '../../../ds-bot/src/client/icons.js'
import { ESCAPE_PRIORITY, useEscape } from '../../../ds-bot/src/client/overlay-hooks.js'
import { SelectMenu } from '../../../ds-bot/src/client/select-menu.js'
import { canViewSubagent, subagentPath } from './classic-session-data.js'

const EMPTY_ROWS = []
const STAT_POP_MARGIN = 12
const STAT_POP_GAP = 8

export function useClassicTab() {
  const id = useId()
  const [tab, setTab] = useState('conversation')
  return {
    id, tab, setTab,
    panelProps: panel => ({
      id: `${id}-panel-${panel}`,
      role: 'tabpanel',
      'aria-labelledby': `${id}-tab-${panel}`,
    }),
  }
}

function useSettledCursor(data) {
  const cursor = useSyncExternalStore(data.cursor.subscribe, data.cursor.getSnapshot)
  const [settled, setSettled] = useState(cursor)
  useEffect(() => {
    const timer = setTimeout(() => setSettled(cursor), 300)
    return () => clearTimeout(timer)
  }, [cursor])
  return settled
}

export function ClassicSessionBar({ sessionId, data, tabs, viewedId, onSelect }) {
  const cursor = useSettledCursor(data)
  const [catalog, setCatalog] = useState(null)
  const [refresh, setRefresh] = useState(0)
  useEffect(() => {
    const request = new AbortController()
    void call('session-subagents', { sessionId }, request.signal).then(value => {
      if (!request.signal.aborted && value?.sessionId === sessionId) setCatalog({ rows: value.descendants ?? [] })
    }, () => {
      if (!request.signal.aborted) setCatalog({ error: true })
    })
    return () => request.abort()
  }, [sessionId, cursor, refresh])

  const lang = localeKey()
  const rows = catalog?.rows ?? EMPTY_ROWS
  const selected = viewedId && rows.some(row => row.id === viewedId) ? viewedId : viewedId ? '#current' : ''
  const showSubagents = rows.length > 0 || Boolean(viewedId)
  const options = [['conversation', t('Conversation')], ['trace', t('Prompt trace')]]
  const selectTab = tab => {
    if (tab === 'trace' && viewedId) onSelect([])
    tabs.setTab(tab)
  }
  const navigate = event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const target = event.key === 'Home' ? 'conversation' : event.key === 'End' ? 'trace'
      : tabs.tab === 'trace' ? 'conversation' : 'trace'
    selectTab(target)
    event.currentTarget.ownerDocument.getElementById(`${tabs.id}-tab-${target}`)?.focus()
  }
  const subagentOptions = useMemo(() => {
    const list = [{ value: '', label: t('Parent session') }]
    if (selected === '#current') {
      list.push({ value: '#current', label: t('Subagent session'), disabled: true })
    }
    for (const row of rows) {
      const status = row.status === 'running' ? t('Running') : row.status === 'inactive' ? t('Inactive') : t('Unavailable')
      const detail = row.external ? t('External') : status
      list.push({
        value: row.id,
        label: `${'\u00A0\u00A0'.repeat(Math.max(0, row.depth - 1))}${row.title || row.agentName || row.id} · ${detail}`,
        disabled: !canViewSubagent(row),
      })
    }
    return list
  }, [rows, selected, lang])

  const triggerRefresh = () => setRefresh(value => value + 1)

  return h('div', { className: 'dsb-classic-session-bar' },
    h('div', { className: 'dsb-classic-session-bar-inner' },
      h('div', { role: 'tablist', 'aria-label': t('Session views') },
        options.map(([id, label]) => h('button', {
          key: id,
          type: 'button',
          role: 'tab',
          id: `${tabs.id}-tab-${id}`,
          'aria-selected': tabs.tab === id,
          'aria-controls': `${tabs.id}-panel-${id}`,
          tabIndex: tabs.tab === id ? 0 : -1,
          onClick: () => selectTab(id),
          onKeyDown: navigate,
        }, label))),
      showSubagents ? h('div', {
        className: 'dsb-classic-subagents',
        onPointerDown: triggerRefresh,
        onKeyDown: (event) => {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Enter' || event.key === ' ') {
            triggerRefresh()
          }
        },
      },
      h(SelectMenu, {
        value: selected,
        options: subagentOptions,
        'aria-label': t('Subagents'),
        className: 'dsb-classic-subagent-sel',
        onChange: id => {
          const path = id ? subagentPath(rows, id) : []
          if (id && path.length === 0) return
          onSelect(path)
          tabs.setTab('conversation')
        },
      })) : null))
}

const stepKey = step => `${step.turn}:${step.step}`

export function ClassicPromptTrace({ sessionId, data, active, panelProps }) {
  const cursor = useSettledCursor(data)
  const [beforeSeq, setBeforeSeq] = useState(undefined)
  const [choice, setChoice] = useState(null)
  const [trace, setTrace] = useState(null)
  const [pending, setPending] = useState(true)
  const [error, setError] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const liveCursor = beforeSeq === undefined ? cursor : null
  useEffect(() => {
    if (!active) return undefined
    const request = new AbortController()
    setPending(true)
    setError(false)
    void call('session-trace', {
      sessionId,
      ...(choice ?? {}),
      ...(beforeSeq === undefined ? {} : { beforeSeq }),
    }, request.signal).then(value => {
      if (request.signal.aborted || value?.sessionId !== sessionId) return
      setTrace({ value, beforeSeq, choice })
      setPending(false)
    }, () => {
      if (request.signal.aborted) return
      setError(true)
      setPending(false)
    })
    return () => request.abort()
  }, [active, sessionId, choice, beforeSeq, liveCursor, refresh])

  const lang = localeKey()
  const pageTo = seq => { setChoice(null); setBeforeSeq(seq) }
  const page = trace?.beforeSeq === beforeSeq ? trace?.value : null
  const { steps = EMPTY_ROWS, nextBeforeSeq, selected, prompt } = page ?? {}
  const matchesSelection = page && (choice
    ? selected && stepKey(selected) === stepKey(choice)
    : trace?.choice === null)
  const loading = pending || !matchesSelection
  const pickedStep = choice ?? (beforeSeq === undefined ? null : selected)
  const stepOptions = useMemo(() => {
    const list = [...steps].reverse()
    if (pickedStep && !steps.some(step => stepKey(step) === stepKey(pickedStep))) list.push(pickedStep)
    return list
  }, [steps, pickedStep])
  const menuOptions = useMemo(() => {
    const labelOf = step => t('Turn {turn} · Step {step}', { turn: step.turn, step: step.step })
    return [
      { value: '', label: selected && !pickedStep && matchesSelection ? labelOf(selected) : t('Latest step') },
      ...stepOptions.map(step => ({ value: stepKey(step), label: labelOf(step) })),
    ]
  }, [selected, pickedStep, matchesSelection, stepOptions, lang])

  return h('section', { ...panelProps, hidden: !active, tabIndex: 0, className: 'dsb-classic-trace' },
    h('div', { className: 'dsb-classic-trace-inner' },
      h('header', null, h('h2', null, t('Prompt trace')),
        h('p', null, t('Recorded prompt before provider formatting.'))),
      trace ? h('div', { className: 'dsb-classic-trace-controls' },
        stepOptions.length ? h('div', { className: 'dsb-classic-trace-field' },
          h('span', { className: 'dsb-classic-trace-label' }, t('Model step')),
          h(SelectMenu, {
            value: pickedStep ? stepKey(pickedStep) : '',
            options: menuOptions,
            disabled: pending || !active,
            'aria-label': t('Model step'),
            className: 'dsb-classic-trace-sel',
            onChange: value => {
              if (value === '') { pageTo(undefined); return }
              const step = stepOptions.find(row => stepKey(row) === value)
              if (step) setChoice({ turn: step.turn, step: step.step })
            },
          })) : null,
        beforeSeq !== undefined ? h('button', { type: 'button', disabled: pending, onClick: () => pageTo(undefined) }, t('Newest steps')) : null,
        nextBeforeSeq != null ? h('button', { type: 'button', disabled: pending, onClick: () => pageTo(nextBeforeSeq) }, t('Older steps')) : null) : null,
      error ? h('p', { role: 'alert' }, t('Couldn’t load the prompt trace.'), ' ',
        h('button', { type: 'button', onClick: () => setRefresh(n => n + 1) }, t('Retry')))
        : loading ? h('p', { role: 'status' }, t('Loading…'))
          : !selected ? h('p', null, t('No model steps recorded yet.'))
            : !prompt ? h('p', null, t('This step’s prompt has not been recorded yet.')) : null,
      !error && matchesSelection && selected && prompt ? h(RecordedPrompt, { key: stepKey(selected), prompt }) : null))
}

function RecordedPrompt({ prompt }) {
  const { header, messages, omitted, system } = prompt
  const incomplete = omitted.header || omitted.system || omitted.messages > 0
  return h('div', null,
    incomplete ? h('p', { className: 'dsb-classic-trace-notice' }, t('Some prompt data was omitted because of size limits.')) : null,
    header ? h('details', { className: 'dsb-classic-trace-entry' },
      h('summary', null, t('Request configuration')),
      h('pre', null, JSON.stringify(header, null, 2))) : null,
    system && !messages.some(message => message.id === system.id) ? h('details', { className: 'dsb-classic-trace-entry' },
      h('summary', null, t('System prompt')),
      renderPromptBlocks(system.content)) : null,
    messages.map((message, index) => h('article', {
      key: message.id ?? index,
      className: 'dsb-classic-trace-entry',
    }, h('h3', null, message.role), renderPromptBlocks(message.content))))
}

const renderPromptBlocks = blocks => blocks?.map((block, i) => h('pre', { key: i }, block.type === 'text' ? block.text : JSON.stringify(block, null, 2)))

function formatCompactTokens(value) {
  if (!Number.isFinite(value) || value < 0) return '0'
  if (value < 1000) return String(Math.round(value))
  const scale = n => (n >= 100 ? String(Math.round(n)) : String(Math.round(n * 10) / 10))
  if (value < 1_000_000) return `${scale(value / 1000)}k`
  return `${scale(value / 1_000_000)}M`
}

function formatCompactDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return ''
  if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`
  const roundedTenths = Math.round((ms / 1000) * 10) / 10
  if (roundedTenths < 60) return `${roundedTenths}s`
  const whole = Math.round(ms / 1000)
  return `${Math.floor(whole / 60)}m${whole % 60}s`
}

function formatCacheHitPercent(readTokens, billedInput) {
  if (!Number.isFinite(billedInput) || billedInput <= 0 || !Number.isFinite(readTokens) || readTokens <= 0) return null
  if (readTokens >= billedInput) return '100'
  const pct = (readTokens / billedInput) * 100
  const rounded = Math.round(pct)
  return String(rounded >= 100 ? 99 : rounded)
}

function measureStatPopover(trigger) {
  if (typeof window === 'undefined' || !trigger || typeof trigger.getBoundingClientRect !== 'function') {
    return { left: STAT_POP_MARGIN, bottom: 40 }
  }
  const rect = trigger.getBoundingClientRect()
  const vw = window.innerWidth || 1000
  const vh = window.innerHeight || 800
  const maxWidth = Math.max(180, Math.min(360, vw - STAT_POP_MARGIN * 2))
  const width = Math.min(280, maxWidth)
  const centered = rect.left + (rect.width - width) / 2
  const left = Math.round(Math.max(STAT_POP_MARGIN, Math.min(centered, vw - width - STAT_POP_MARGIN)))
  const bottom = Math.round(Math.max(STAT_POP_MARGIN, vh - rect.top + STAT_POP_GAP))
  return { left, bottom, minWidth: Math.min(260, maxWidth), maxWidth }
}

const isNodeTarget = target => typeof Node !== 'undefined' && target instanceof Node

export function ClassicStatsFooter({ data }) {
  const stats = useSyncExternalStore(data.stats.subscribe, data.stats.getSnapshot)
  const [openPill, setOpenPill] = useState(null)
  const [popPlace, setPopPlace] = useState(null)
  const rootRef = useRef(null)
  const panelRef = useRef(null)
  const activityBtnRef = useRef(null)
  const usageBtnRef = useRef(null)

  const { tokenUsage, contextPressure, sessionStats } = stats?.values ?? {}
  const number = (n, digits = 0) => Number.isFinite(n) ? n.toLocaleString(undefined, { maximumFractionDigits: digits }) : '—'
  const duration = ms => Number.isFinite(ms) ? `${number(ms / 1000, 2)} s` : '—'

  const uncached = Number.isFinite(tokenUsage?.uncachedInputTokens) ? tokenUsage.uncachedInputTokens : 0
  const cacheRead = Number.isFinite(tokenUsage?.cacheReadTokens) ? tokenUsage.cacheReadTokens : 0
  const cacheWrite = Number.isFinite(tokenUsage?.cacheWriteTokens) ? tokenUsage.cacheWriteTokens : 0
  const output = Number.isFinite(tokenUsage?.outputTokens) ? tokenUsage.outputTokens : 0
  const billedInput = uncached + cacheRead + cacheWrite
  const totalTokens = billedInput + output
  const hasUsage = totalTokens > 0
  const cacheHit = hasUsage ? formatCacheHitPercent(cacheRead, billedInput) : null

  const turns = Number.isFinite(sessionStats?.turns) && sessionStats.turns > 0 ? Math.round(sessionStats.turns) : 0
  const steps = Number.isFinite(sessionStats?.steps) && sessionStats.steps > 0 ? Math.round(sessionStats.steps) : 0
  const llmMs = Number.isFinite(sessionStats?.llmMs) && sessionStats.llmMs > 0 ? sessionStats.llmMs : 0
  const toolMs = Number.isFinite(sessionStats?.toolMs) && sessionStats.toolMs > 0 ? sessionStats.toolMs : 0
  const averageTtft = Number.isFinite(sessionStats?.ttftSteps) && sessionStats.ttftSteps > 0 && Number.isFinite(sessionStats?.ttftMs)
    ? sessionStats.ttftMs / sessionStats.ttftSteps
    : null
  const decodeMs = Number.isFinite(sessionStats?.decodeMs) && sessionStats.decodeMs > 0 ? sessionStats.decodeMs : 0
  const decodeTokens = Number.isFinite(sessionStats?.decodeTokens) && sessionStats.decodeTokens > 0 ? sessionStats.decodeTokens : 0
  const speedText = decodeMs > 0 && decodeTokens > 0
    ? t('{speed} tok/s', { speed: (decodeTokens / (decodeMs / 1000)).toFixed(1) })
    : null
  const contextPct = Number.isFinite(contextPressure?.percent) ? `${number(contextPressure.percent)}%` : null
  const countsLabel = steps > 0
    ? [
      turns > 0 ? (turns === 1 ? t('1 turn') : t('{count} turns', { count: turns })) : '',
      steps === 1 ? t('1 step') : t('{count} steps', { count: steps }),
    ].filter(Boolean).join(' ')
    : ''
  const hasActivityDetails = llmMs > 0 || toolMs > 0 || averageTtft !== null || speedText !== null || contextPct !== null
  const hasActivity = hasActivityDetails

  const usageLabel = hasUsage
    ? (cacheHit !== null
      ? t('{tokens} tok · Cache hit {hit}%', { tokens: formatCompactTokens(totalTokens), hit: cacheHit })
      : `${formatCompactTokens(totalTokens)} tok`)
    : ''
  let activityLabel = ''
  if (countsLabel !== '') {
    activityLabel = speedText ? `${countsLabel} · ${speedText}` : countsLabel
  } else if (speedText) {
    activityLabel = speedText
  } else if (llmMs > 0 || toolMs > 0) {
    activityLabel = [formatCompactDuration(llmMs), formatCompactDuration(toolMs)].filter(Boolean).join(' · ')
  } else if (averageTtft !== null) {
    activityLabel = formatCompactDuration(averageTtft)
  } else if (contextPct !== null) {
    activityLabel = t('Context {percent}%', { percent: number(contextPressure.percent) })
  }

  // Close open popover when switching sessions or when its underlying stat disappears.
  useEffect(() => { setOpenPill(null) }, [data])
  useEffect(() => {
    if ((openPill === 'activity' && !hasActivity) || (openPill === 'usage' && !hasUsage)) {
      setOpenPill(null)
    }
  }, [openPill, hasActivity, hasUsage])

  const activeButton = openPill === 'activity' ? activityBtnRef.current : (openPill === 'usage' ? usageBtnRef.current : null)

  useLayoutEffect(() => {
    if (!openPill) { setPopPlace(null); return undefined }
    const update = () => {
      const btn = openPill === 'activity' ? activityBtnRef.current : usageBtnRef.current
      setPopPlace(measureStatPopover(btn))
    }
    update()
    if (typeof window === 'undefined') return undefined
    window.addEventListener('resize', update)
    return () => { window.removeEventListener('resize', update) }
  }, [openPill, activityLabel, usageLabel])

  useEscape(() => {
    const btn = activeButton
    setOpenPill(null)
    btn?.focus?.({ preventScroll: true })
  }, openPill !== null, { priority: ESCAPE_PRIORITY.MENU })

  useEffect(() => {
    if (!openPill || typeof document === 'undefined') return undefined
    const isInside = (target) => isNodeTarget(target)
      && (Boolean(rootRef.current?.contains(target)) || Boolean(panelRef.current?.contains(target)))
    const onOutside = (event) => {
      if (!isInside(event.target)) setOpenPill(null)
    }
    document.addEventListener('pointerdown', onOutside)
    document.addEventListener('click', onOutside, true)
    return () => {
      document.removeEventListener('pointerdown', onOutside)
      document.removeEventListener('click', onOutside, true)
    }
  }, [openPill])

  const usageRows = hasUsage ? [
    ...(cacheHit !== null ? [[t('Cache hit'), `${cacheHit}%`]] : []),
    ...(Number.isFinite(tokenUsage?.uncachedInputTokens) ? [[t('Uncached input'), number(tokenUsage.uncachedInputTokens)]] : []),
    ...(Number.isFinite(tokenUsage?.cacheReadTokens) ? [[t('Cache read'), number(tokenUsage.cacheReadTokens)]] : []),
    ...(cacheWrite > 0 ? [[t('Cache write'), number(cacheWrite)]] : []),
    ...(Number.isFinite(tokenUsage?.outputTokens) ? [[t('Output tokens'), number(tokenUsage.outputTokens)]] : []),
  ] : []

  const activityRows = hasActivity ? [
    ...(llmMs > 0 ? [[t('Model time'), duration(llmMs)]] : []),
    ...(toolMs > 0 ? [[t('Tool time'), duration(toolMs)]] : []),
    ...(averageTtft !== null ? [[t('Avg. first token'), duration(averageTtft)]] : []),
    ...(contextPct !== null ? [[t('Context window'), contextPct]] : []),
  ] : []

  const toggle = key => setOpenPill(prev => (prev === key ? null : key))
  const portalTarget = typeof document === 'undefined' ? null : document.body
  const renderPopover = (key, icon, title, titleValue, rows) => {
    if (openPill !== key || !portalTarget) return null
    return createPortal(h('div', {
      ref: panelRef,
      className: 'dsb-classic-stat-pop',
      role: 'region',
      'aria-label': title,
      style: popPlace ?? undefined,
    },
    h('div', { className: 'dsb-classic-stat-head' },
      h('span', { className: 'dsb-classic-stat-title' }, icon, title),
      titleValue ? h('span', { className: 'dsb-classic-stat-total' }, titleValue) : null),
    h('dl', { className: 'dsb-classic-stat-dl' },
      rows.map(([label, value]) => h('div', { key: label }, h('dt', null, label), h('dd', null, value))))), portalTarget)
  }

  return h('footer', { ref: rootRef, className: 'dsb-classic-stats', 'aria-label': t('Session statistics') },
    hasActivity ? h('span', { className: 'dsb-classic-stat-anchor', 'data-classic-stat': 'activity' },
      h('button', {
        ref: activityBtnRef,
        type: 'button',
        className: 'dsb-classic-stat-pill',
        'aria-expanded': openPill === 'activity',
        'aria-label': activityLabel,
        onClick: () => toggle('activity'),
      }, h(GaugeIcon), h('span', { className: 'dsb-classic-stat-label' }, activityLabel)),
      renderPopover('activity', h(GaugeIcon), t('Session statistics'), countsLabel, activityRows)) : null,
    hasUsage ? h('span', { className: 'dsb-classic-stat-anchor', 'data-classic-stat': 'usage' },
      h('button', {
        ref: usageBtnRef,
        type: 'button',
        className: 'dsb-classic-stat-pill',
        'aria-expanded': openPill === 'usage',
        'aria-label': usageLabel,
        onClick: () => toggle('usage'),
      }, h(LayersIcon), h('span', { className: 'dsb-classic-stat-label' }, usageLabel)),
      renderPopover('usage', h(LayersIcon), t('Usage'), number(totalTokens), usageRows)) : null)
}
