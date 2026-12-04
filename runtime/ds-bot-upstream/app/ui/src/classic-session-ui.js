import { createElement as h, useEffect, useId, useState, useSyncExternalStore } from 'react'
import { call } from '../../../ds-bot/src/client/api.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { canViewSubagent, subagentPath } from './classic-session-data.js'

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

  const rows = catalog?.rows ?? []
  const selected = viewedId && rows.some(row => row.id === viewedId) ? viewedId : viewedId ? '#current' : ''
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
  return h('div', { className: 'dsb-classic-session-bar' },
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
    h('label', null, t('Subagents'), h('select', {
      value: selected,
      onFocus: () => setRefresh(value => value + 1),
      onChange: event => {
        const id = event.target.value
        const path = id ? subagentPath(rows, id) : []
        if (id && path.length === 0) return
        onSelect(path)
        tabs.setTab('conversation')
      },
    }, h('option', { value: '' }, t('Parent session')),
    selected === '#current' ? h('option', { value: '#current', disabled: true }, t('Subagent session')) : null,
    rows.map(row => {
      const status = row.status === 'running' ? t('Running') : row.status === 'inactive' ? t('Inactive') : t('Unavailable')
      const detail = row.external ? t('External') : status
      return h('option', { key: row.id, value: row.id, disabled: !canViewSubagent(row) },
        `${'  '.repeat(Math.max(0, row.depth - 1))}${row.title || row.agentName || row.id} · ${detail}`)
    }),
    !rows.length ? h('option', { disabled: true }, !catalog ? t('Loading…') : catalog.error ? t('Unavailable') : t('No subagents')) : null)))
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

  const pageTo = seq => { setChoice(null); setBeforeSeq(seq) }
  const page = trace?.beforeSeq === beforeSeq ? trace?.value : null
  const { steps = [], nextBeforeSeq, selected, prompt } = page ?? {}
  const matchesSelection = page && (choice
    ? selected && stepKey(selected) === stepKey(choice)
    : trace?.choice === null)
  const loading = pending || !matchesSelection
  const pickedStep = choice ?? (beforeSeq === undefined ? null : selected)
  const stepOptions = [...steps].reverse()
  if (pickedStep && !steps.some(step => stepKey(step) === stepKey(pickedStep))) stepOptions.push(pickedStep)
  const labelOf = step => t('Turn {turn} · Step {step}', { turn: step.turn, step: step.step })
  return h('section', { ...panelProps, hidden: !active, tabIndex: 0, className: 'dsb-classic-trace' },
    h('div', { className: 'dsb-classic-trace-inner' },
      h('header', null, h('h2', null, t('Prompt trace')),
        h('p', null, t('Recorded prompt before provider formatting.'))),
      trace ? h('div', { className: 'dsb-classic-trace-controls' },
        stepOptions.length ? h('label', null, t('Model step'), h('select', {
          value: pickedStep ? stepKey(pickedStep) : '',
          disabled: pending,
          onChange: event => {
            if (event.target.value === '') { pageTo(undefined); return }
            const step = stepOptions.find(row => stepKey(row) === event.target.value)
            if (step) setChoice({ turn: step.turn, step: step.step })
          },
        }, h('option', { value: '' }, selected && !pickedStep && matchesSelection ? labelOf(selected) : t('Latest step')),
        stepOptions.map(step => h('option', { key: stepKey(step), value: stepKey(step) }, labelOf(step))))) : null,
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

export function ClassicStatsFooter({ data }) {
  const stats = useSyncExternalStore(data.stats.subscribe, data.stats.getSnapshot)
  const { tokenUsage, contextPressure, sessionStats } = stats?.values ?? {}
  const number = (n, digits = 0) => Number.isFinite(n) ? n.toLocaleString(undefined, { maximumFractionDigits: digits }) : '—'
  const duration = ms => Number.isFinite(ms) ? `${number(ms / 1000, 2)} s` : '—'
  const average = sessionStats?.ttftSteps > 0 ? sessionStats.ttftMs / sessionStats.ttftSteps : null
  const metrics = [
    ['Uncached input', number(tokenUsage?.uncachedInputTokens)],
    ['Output tokens', number(tokenUsage?.outputTokens)],
    ['Cache read', number(tokenUsage?.cacheReadTokens)],
    ['Cache write', number(tokenUsage?.cacheWriteTokens)],
    ['Context window', Number.isFinite(contextPressure?.percent) ? `${number(contextPressure.percent)}%` : '—'],
    ['Model time', duration(sessionStats?.llmMs)],
    ['Tool time', duration(sessionStats?.toolMs)],
    ['Avg. first token', duration(average)],
  ]
  return h('footer', { className: 'dsb-classic-stats', 'aria-label': t('Session statistics') },
    h('dl', null, metrics.map(([label, value]) => h('div', { key: label }, h('dt', null, t(label)), h('dd', null, value)))))
}
