// Tool cards for Subagents (`subagent`, `subagent_fork`, `list_agents`, `list_subagent_models`,
// `wait_agent`, `send_message`, `interrupt_agent`, `spawn_teammate`) and Background Jobs
// (`job_list`, `job_output`, `job_kill`, plus backgrounded/promoted `bash` / `pwsh` shells).
import { createElement as h, useCallback, useEffect, useMemo, useState } from 'react'
import { call } from '../../../ds-bot/src/client/api.js'
import { PeopleIcon, TerminalIcon } from '../../../ds-bot/src/client/icons.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { BackgroundJobPanel, JOB_STATUS_LABELS, JobStopButton, jobStatusTone } from './background-job-panel.js'
import { CodeSection, formatArgs, formatResult, formatToolDuration } from './tool-card.js'
import { ToolCardShell, compact, errorLineOf, readArgText } from './tool-view-shared.js'

export { BackgroundJobPanel, JobStopButton, jobStatusTone }

export const SUBAGENT_TOOL_NAMES = [
  'subagent',
  'subagent_fork',
  'list_agents',
  'list_subagent_models',
  'wait_agent',
  'send_message',
  'interrupt_agent',
  'spawn_teammate',
]

export const JOB_TOOL_NAMES = ['job_list', 'job_output', 'job_kill']

const SUBAGENT_LABELS = {
  subagent: 'Subagent',
  subagent_fork: 'Fork subagent',
  list_agents: 'List agents',
  list_subagent_models: 'Subagent models',
  wait_agent: 'Wait for agent',
  send_message: 'Send to agent',
  interrupt_agent: 'Interrupt agent',
  spawn_teammate: 'Teammate',
}

const JOB_LABELS = {
  job_list: 'Background jobs',
  job_output: 'Job output',
  job_kill: 'Stop job',
}

const TERMINAL_JOB_STATUSES = new Set(['completed', 'failed', 'killed'])

// ---------------------------------------------------------------------------
// Subagent catalog resolution & parsers

/**
 * Extracts a deduplicated catalog of child subagent sessions from a SessionLog's
 * snapshot projection (`log.projections.values.subagentCatalog`) and live `subagent/catalog` events.
 */
export function resolveSubagentCatalog(log) {
  const byId = new Map()
  const add = (raw) => {
    if (!raw || typeof raw !== 'object') return
    const childSessionId = typeof raw.id === 'string' && raw.id !== '' ? raw.id
      : (typeof raw.childId === 'string' && raw.childId !== '' ? raw.childId
        : (typeof raw.childSessionId === 'string' && raw.childSessionId !== '' ? raw.childSessionId
          : (typeof raw.sessionId === 'string' && raw.sessionId !== '' ? raw.sessionId : '')))
    if (!childSessionId) return
    const prev = byId.get(childSessionId) ?? {}
    const createdAt = Number.isFinite(raw.createdAt) ? raw.createdAt
      : (Number.isFinite(raw.childCreatedAt) ? raw.childCreatedAt : prev.createdAt)
    byId.set(childSessionId, {
      childSessionId,
      name: typeof raw.name === 'string' && raw.name !== '' ? raw.name : (prev.name ?? ''),
      mode: typeof raw.mode === 'string' && raw.mode !== '' ? raw.mode : (prev.mode ?? 'unknown'),
      label: typeof raw.label === 'string' && raw.label !== '' ? raw.label : (prev.label ?? ''),
      createdAt,
    })
  }
  const proj = log?.projections?.values?.subagentCatalog
  if (Array.isArray(proj)) {
    for (const item of proj) add(item)
  } else if (proj && typeof proj === 'object') {
    for (const item of Object.values(proj)) add(item)
  }
  for (const event of Array.isArray(log?.events) ? log.events : []) {
    if (event?.type === 'subagent/catalog') add(event.data)
  }
  return [...byId.values()]
}

function subagentModeLabel(mode) {
  if (mode === 'continuable') return t('Continuable')
  if (mode === 'one-shot' || mode === 'one_shot') return t('One-shot')
  if (mode === 'external') return t('External')
  return mode
}

export function findSubagentInCatalog(catalog, { childId, name }) {
  if (!Array.isArray(catalog) || catalog.length === 0) return null
  if (childId) {
    const exact = catalog.find(item => item.childSessionId === childId)
    if (exact) return exact
  }
  if (name) {
    for (let i = catalog.length - 1; i >= 0; i -= 1) {
      if (catalog[i].name === name) return catalog[i]
    }
  }
  return null
}

export function parseSubagentRef(toolName, block, rawResult) {
  const meta = block?.meta && typeof block.meta === 'object' ? block.meta : null
  let childId = ''
  let name = ''
  let mode = ''

  if (typeof meta?.subagentId === 'string' && meta.subagentId !== '') childId = meta.subagentId
  if (typeof meta?.childId === 'string' && meta.childId !== '') childId = meta.childId
  if (typeof meta?.sessionId === 'string' && meta.sessionId !== '') childId = meta.sessionId
  if (typeof meta?.name === 'string' && meta.name !== '') name = meta.name
  if (typeof meta?.mode === 'string' && meta.mode !== '') mode = meta.mode

  if (!name) name = readArgText(block, 'name', 'to', 'target', 'agent')
  if (!childId) childId = readArgText(block, 'subagent_id', 'session_id', 'child_id')

  const text = typeof rawResult === 'string' ? rawResult : ''
  if (!childId && text !== '') {
    const started = /\bstarted subagent\s+([\w-]+)/i.exec(text)
      ?? /\b(?:subagent|session|child)[_\s-]?id[:=]\s*([\w-]+)/i.exec(text)
    if (started?.[1]) childId = started[1]
  }
  if (!name && text !== '') {
    const named = /\bname[:=]\s*([\w.-]+)/i.exec(text)
    if (named?.[1]) name = named[1]
  }

  return { childId, name, mode }
}

export function parseListAgentsResult(raw) {
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw) && Array.isArray(raw.agents)) {
    const running = Number.isInteger(raw.running) ? raw.running : undefined
    const limit = Number.isInteger(raw.limit) ? raw.limit : undefined
    const rows = raw.agents
      .filter(entry => entry && typeof entry === 'object' && typeof entry.name === 'string' && entry.name !== '')
      .map(entry => ({
        idOrName: entry.name,
        status: typeof entry.status === 'string' ? entry.status : '',
        detail: typeof entry.description === 'string' ? entry.description : '',
      }))
    return {
      capacity: running !== undefined && limit !== undefined ? { running, limit } : null,
      rows,
    }
  }
  if (typeof raw !== 'string' || raw.trim() === '') return { capacity: null, rows: [] }
  const trimmedAll = raw.trim()
  if (trimmedAll.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmedAll)
      if (parsed && typeof parsed === 'object' && Array.isArray(parsed.agents)) return parseListAgentsResult(parsed)
    } catch { /* fall through to line parser */ }
  }
  let capacity = null
  const rows = []
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('(')) continue
    const capMatch = /^Subagent capacity:\s*running=(\d+),\s*limit=(\d+)$/i.exec(trimmed)
    if (capMatch) {
      capacity = { running: Number(capMatch[1]), limit: Number(capMatch[2]) }
      continue
    }
    const match = /^([\w./-]+)\s*(?:\[([^\]]+)\])?\s*(?:[:—-]\s*(.*))?$/.exec(trimmed)
    if (match) rows.push({ idOrName: match[1], status: match[2] ?? '', detail: match[3] ?? '' })
  }
  return { capacity, rows }
}

function parseListedAgents(text) {
  return parseListAgentsResult(text).rows
}

/**
 * Tool card for subagent tools with "Open session" navigation into the child Session.
 */
export function SubagentToolView({
  toolName,
  block,
  phase,
  useDisclosure,
  sessionId,
  subagentCatalog,
  onOpenSubagent,
}) {
  const disclosure = useDisclosure()
  const isError = phase === 'result' && block?.isError === true
  const rawResult = useMemo(() => (phase === 'result' ? formatResult(block) : ''), [phase, block])
  const errLine = errorLineOf(block, isError)
  const ref = useMemo(() => parseSubagentRef(toolName, block, rawResult), [toolName, block, rawResult])
  const catalogMatch = useMemo(
    () => findSubagentInCatalog(subagentCatalog, ref),
    [subagentCatalog, ref],
  )
  const promptArg = readArgText(block, 'prompt', 'task', 'message', 'instructions')
  const descriptionArg = readArgText(block, 'description', 'label')
  const argsText = useMemo(() => (promptArg ? '' : formatArgs(block)), [promptArg, block])
  const listAgents = useMemo(
    () => (toolName === 'list_agents' && phase === 'result' ? parseListAgentsResult(rawResult) : { capacity: null, rows: [] }),
    [toolName, phase, rawResult],
  )
  const listed = listAgents.rows

  const targetSessionId = catalogMatch?.childSessionId || ref.childId
  const targetName = catalogMatch?.name || ref.name
  const targetMode = catalogMatch?.mode || ref.mode || 'unknown'
  const summary = compact(descriptionArg || catalogMatch?.label || targetName || promptArg || targetSessionId)

  const openChild = (child) => {
    if (typeof onOpenSubagent !== 'function' || !sessionId || !child?.childSessionId) return
    onOpenSubagent({
      sessionId: child.childSessionId,
      parentSessionId: sessionId,
      mode: child.mode || 'unknown',
      label: child.label || child.name || child.childSessionId,
      name: child.name || '',
    })
  }

  const badges = []
  if (listAgents.capacity) {
    badges.push(h('span', { key: 'cap', className: 'dsb-tool-pill' }, `${listAgents.capacity.running} / ${listAgents.capacity.limit}`))
  }
  if (targetName && targetName !== summary) {
    badges.push(h('span', { key: 'name', className: 'dsb-tool-pill' }, targetName))
  }
  if (targetMode && targetMode !== 'unknown') {
    badges.push(h('span', { key: 'mode', className: 'dsb-tool-pill' }, subagentModeLabel(targetMode)))
  }

  const canOpen = Boolean(targetSessionId && sessionId && targetMode !== 'external' && typeof onOpenSubagent === 'function')
  const headerAction = canOpen
    ? h('button', {
      type: 'button',
      className: 'dsb-tool-action',
      onClick: () => openChild({
        childSessionId: targetSessionId,
        mode: targetMode,
        label: descriptionArg || catalogMatch?.label || targetName || targetSessionId,
        name: targetName,
      }),
    }, t('Open session'))
    : null

  const hasBody = promptArg !== '' || argsText !== '' || rawResult !== '' || errLine !== '' || listed.length > 0 || canOpen

  return h(ToolCardShell, {
    icon: PeopleIcon,
    label: t(SUBAGENT_LABELS[toolName] ?? 'Subagent'),
    summary,
    summaryTitle: descriptionArg || promptArg || targetSessionId || undefined,
    badges,
    headerAction,
    phase,
    isError,
    duration: formatToolDuration(block, phase),
    expanded: disclosure.expanded,
    onToggle: disclosure.toggle,
    hasBody,
  },
  errLine !== '' ? h('div', { className: 'dsb-tool-errline', role: 'status' }, errLine) : null,
  listed.length > 0 ? h('div', { className: 'dsb-subagent-list' },
    listed.map((row, index) => {
      const found = findSubagentInCatalog(subagentCatalog, { childId: row.idOrName, name: row.idOrName })
      return h('div', { key: `${row.idOrName}:${index}`, className: 'dsb-subagent-row' },
        h('span', { className: 'dsb-subagent-name' }, row.idOrName),
        row.status ? h('span', { className: 'dsb-tool-pill' }, row.status) : null,
        row.detail ? h('span', { className: 'dsb-subagent-detail' }, row.detail) : null,
        found && found.mode !== 'external' && typeof onOpenSubagent === 'function' ? h('button', {
          type: 'button',
          className: 'dsb-tool-action',
          onClick: () => openChild(found),
        }, t('Open session')) : null)
    })) : null,
  promptArg !== '' ? h(CodeSection, { label: t('Prompt'), text: promptArg }) : null,
  argsText !== '' ? h(CodeSection, { label: t('Arguments'), text: argsText }) : null,
  rawResult !== '' && listed.length === 0 ? h(CodeSection, { label: isError ? t('Error') : t('Output'), text: rawResult, error: isError }) : null)
}

// ---------------------------------------------------------------------------
// Background job parsers & live controller UI

/**
 * Extracts a DSH background job ID from a `bash` / `pwsh` tool result (either started
 * with `run_in_background: true` or promoted on timeout).
 */
export function parseBackgroundJobIdFromShell(text, meta) {
  if (typeof meta?.jobId === 'string' && meta.jobId !== '') return meta.jobId
  const source = typeof text === 'string' ? text : ''
  const started = /^started background job (\S+)/m.exec(source)
  if (started?.[1]) return started[1]
  const moved = /\[still running after \d+ms; moved to background job ([^\]\s]+)\]/.exec(source)
  if (moved?.[1]) return moved[1]
  return ''
}

export function parseJobListText(text) {
  const source = typeof text === 'string' ? text.trim() : ''
  if (source === '' || /^\(no background jobs\)$/i.test(source)) return []
  const items = []
  for (const line of source.split('\n')) {
    const match = /^(\S+)\s+\[([^\]]+)\]\s+(\S+)\s+[—-]\s+(.*)$/.exec(line.trim())
    if (match) {
      items.push({ id: match[1], kind: match[2], status: match[3], label: match[4] })
    }
  }
  return items
}

export function parseJobOutputText(text) {
  let body = typeof text === 'string' ? text : ''
  let status = ''
  let detail = ''
  let truncated = false
  const statusMatch = /\n?\[status:\s*([^,\]]+?)(?:,\s*([^\]]+))?\]\s*$/.exec(body)
  if (statusMatch) {
    status = statusMatch[1].trim()
    detail = (statusMatch[2] ?? '').trim()
    body = body.slice(0, statusMatch.index)
  }
  const truncMatch = /\n?\[output truncated\]\s*$/.exec(body)
  if (truncMatch) {
    truncated = true
    body = body.slice(0, truncMatch.index)
  }
  return { body, status, detail, truncated }
}

export function parseJobKillText(text) {
  const source = typeof text === 'string' ? text.trim() : ''
  const req = /^requested cancellation of job (\S+)/i.exec(source)
  if (req) return { jobId: req[1], outcome: 'stopping' }
  const done = /^job (\S+) had already finished(?:\s+\[status:\s*([^\]]+)\])?/i.exec(source)
  if (done) return { jobId: done[1], outcome: 'finished', status: done[2] ?? '' }
  return { jobId: '', outcome: '' }
}

const isActiveJob = item => item?.status === 'running' || item?.status === 'stopping'

/**
 * Tool card for `job_list`, `job_output`, and `job_kill`.
 */
export function JobToolView({ toolName, block, phase, useDisclosure, sessionId, feed, readOnly }) {
  const disclosure = useDisclosure(toolName === 'job_list')
  const [liveJobs, setLiveJobs] = useState(null)
  const [listUnavailable, setListUnavailable] = useState(false)
  const [liveOutputStatus, setLiveOutputStatus] = useState('')
  const [liveUnavailable, setLiveUnavailable] = useState(false)
  const isError = phase === 'result' && block?.isError === true
  const rawResult = useMemo(() => (phase === 'result' ? formatResult(block) : ''), [phase, block])
  const errLine = errorLineOf(block, isError)
  const jobId = readArgText(block, 'job_id', 'id')

  const parsedList = useMemo(
    () => (toolName === 'job_list' && phase === 'result' ? parseJobListText(rawResult) : []),
    [toolName, phase, rawResult],
  )
  const parsedOutput = useMemo(
    () => (toolName === 'job_output' && phase === 'result' ? parseJobOutputText(rawResult) : null),
    [toolName, phase, rawResult],
  )
  const parsedKill = useMemo(
    () => (toolName === 'job_kill' && phase === 'result' ? parseJobKillText(rawResult) : null),
    [toolName, phase, rawResult],
  )

  const refreshList = useCallback(async () => {
    if (!sessionId || toolName !== 'job_list') return
    try {
      const res = await call('job-list', { sessionId })
      if (!Array.isArray(res?.jobs)) return
      if (res.jobs.length === 0 && parsedList.length > 0) {
        // Keep the historical snapshot intact once live jobs have been pruned or after restart.
        setListUnavailable(true)
        return
      }
      setLiveJobs(res.jobs)
    } catch (error) {
      if (error?.code === 'bot/not-found' || error?.code === 'bot/refused') setListUnavailable(true)
    }
  }, [sessionId, toolName, parsedList.length])

  const snapshotListActive = toolName === 'job_list' && phase === 'result' && parsedList.some(isActiveJob)
  const watchJobList = snapshotListActive
    && Boolean(sessionId)
    && disclosure.expanded
    && !listUnavailable
    && (liveJobs === null || liveJobs.some(isActiveJob))

  useEffect(() => {
    if (!watchJobList) return undefined
    void refreshList()
    if (!feed) return undefined
    return feed.on((event, data) => {
      if (event === 'jobs' && (!data?.sessionId || data.sessionId === sessionId)) void refreshList()
    })
  }, [watchJobList, sessionId, feed, refreshList])

  const snapshotInProgress = parsedOutput?.status === 'running' || parsedOutput?.status === 'stopping'
  const effectiveOutputStatus = liveOutputStatus || parsedOutput?.status || ''
  const watchCollapsedStatus = toolName === 'job_output'
    && Boolean(sessionId && jobId)
    && !disclosure.expanded
    && snapshotInProgress
    && !liveUnavailable
    && !TERMINAL_JOB_STATUSES.has(effectiveOutputStatus)

  // Keep collapsed `job_output` status badge synchronized via lightweight `job-list`
  // (never `job-read` from 0) and stop watching once terminal or pruned.
  useEffect(() => {
    if (!watchCollapsedStatus) return undefined
    let alive = true
    const syncStatus = async () => {
      try {
        const res = await call('job-list', { sessionId })
        if (!alive || !Array.isArray(res?.jobs)) return
        const match = res.jobs.find(item => item?.id === jobId)
        if (match?.status) setLiveOutputStatus(match.status)
        else setLiveUnavailable(true)
      } catch (error) {
        if (!alive) return
        if (error?.code === 'bot/not-found' || error?.code === 'bot/refused') setLiveUnavailable(true)
      }
    }
    void syncStatus()
    if (!feed) return () => { alive = false }
    const off = feed.on((event, data) => {
      if (event !== 'jobs') return
      if (data?.sessionId && data.sessionId !== sessionId) return
      if (data?.jobId && data.jobId !== jobId) return
      void syncStatus()
    })
    return () => { alive = false; off?.() }
  }, [watchCollapsedStatus, sessionId, jobId, feed])

  const shownList = Array.isArray(liveJobs) && (liveJobs.length > 0 || parsedList.length === 0)
    ? liveJobs
    : parsedList
  const activeCount = shownList.filter(isActiveJob).length

  const badges = []
  if (toolName === 'job_list' && phase === 'result') {
    badges.push(h('span', { key: 'cnt', className: 'dsb-tool-pill', 'data-tone': activeCount > 0 ? 'warn' : undefined },
      shownList.length === 0 ? t('No jobs')
        : shownList.length === 1 ? t('1 job')
          : t('{count} jobs', { count: shownList.length })))
  } else if (toolName === 'job_output' && effectiveOutputStatus) {
    badges.push(h('span', { key: 'st', className: 'dsb-tool-pill', 'data-tone': jobStatusTone(effectiveOutputStatus) },
      t(JOB_STATUS_LABELS[effectiveOutputStatus] ?? effectiveOutputStatus)))
    if (parsedOutput?.truncated) {
      badges.push(h('span', { key: 'tr', className: 'dsb-tool-pill', 'data-tone': 'warn' }, t('Truncated')))
    }
  } else if (toolName === 'job_kill' && parsedKill?.outcome) {
    badges.push(h('span', { key: 'kill', className: 'dsb-tool-pill', 'data-tone': parsedKill.outcome === 'stopping' ? 'warn' : undefined },
      parsedKill.outcome === 'stopping' ? t('Stopping') : t('Already finished')))
  }

  const summary = toolName === 'job_list'
    ? (activeCount > 0 ? t('{count} running', { count: activeCount }) : '')
    : compact(jobId || parsedKill?.jobId || '')

  // Keep the live panel mounted after a running snapshot completes so post-snapshot output
  // stays visible (polling stops automatically at terminal status). Fall back to the static
  // snapshot only when the job can no longer be read (e.g. pruned after restart).
  const showLivePanel = toolName === 'job_output'
    && Boolean(sessionId && jobId)
    && snapshotInProgress
    && !liveUnavailable

  const hasBody = errLine !== ''
    || shownList.length > 0
    || Boolean(parsedOutput && (parsedOutput.body !== '' || parsedOutput.detail !== ''))
    || showLivePanel
    || rawResult !== ''

  return h(ToolCardShell, {
    icon: TerminalIcon,
    label: t(JOB_LABELS[toolName] ?? 'Background job'),
    summary,
    badges,
    phase,
    isError,
    duration: formatToolDuration(block, phase),
    expanded: disclosure.expanded,
    onToggle: disclosure.toggle,
    hasBody,
  },
  errLine !== '' ? h('div', { className: 'dsb-tool-errline', role: 'status' }, errLine) : null,
  toolName === 'job_list' && shownList.length > 0 ? h('div', { className: 'dsb-job-list' },
    shownList.map(item => h('div', { key: item.id, className: 'dsb-job-row' },
      h('span', { className: 'dsb-job-id' }, item.id),
      h('span', { className: 'dsb-tool-pill', 'data-tone': jobStatusTone(item.status) }, t(JOB_STATUS_LABELS[item.status] ?? item.status)),
      h('span', { className: 'dsb-job-label', title: item.label }, item.label),
      item.status === 'running' && !readOnly && !listUnavailable && sessionId
        ? h(JobStopButton, { sessionId, jobId: item.id, onStopped: () => { void refreshList() } })
        : null))) : null,
  showLivePanel ? h(BackgroundJobPanel, { sessionId, jobId, feed, readOnly, initialStatus: parsedOutput?.status || effectiveOutputStatus, onStatusChange: setLiveOutputStatus, onUnavailable: setLiveUnavailable }) : null,
  toolName === 'job_output' && parsedOutput?.detail ? h('div', { className: 'dsb-job-detail' }, parsedOutput.detail) : null,
  toolName === 'job_output' && !showLivePanel && parsedOutput?.body !== ''
    ? h(CodeSection, { label: isError ? t('Error') : t('Output'), text: parsedOutput.body, error: isError, ansi: true })
    : null,
  toolName !== 'job_list' && toolName !== 'job_output' && rawResult !== ''
    ? h(CodeSection, { label: isError ? t('Error') : t('Result'), text: rawResult, error: isError })
    : null)
}
