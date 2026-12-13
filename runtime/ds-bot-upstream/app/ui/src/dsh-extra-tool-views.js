// Dedicated structured tool views for DSH's ask_user_question and built-in tool families
// (PTY terminals, session query, schedules, goal/ralph/workflow, agent team tasks,
// cordis, lsp, propose_action, workspace dependencies & worktree creation).
// Uses the DSH `DetailsRow` pattern (icon + summary subtitle + structured key/value detail rows).
import { createElement as h, useMemo } from 'react'
import {
  BlocksIcon,
  CalendarIcon,
  ChatsIcon,
  CodeIcon,
  FolderIcon,
  GoalIcon,
  LayersIcon,
  ListCheckIcon,
  PuzzleIcon,
  SearchIcon,
  TerminalIcon,
} from '../../../ds-bot/src/client/icons.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { CodeSection, argSummary, formatResult, formatToolDuration, isInteractiveOpenFile } from './tool-card.js'
import {
  DetailsRows,
  ToolCardShell,
  compact,
  errorLineOf,
  readArgText,
  readArgValue,
  shortPath,
} from './tool-view-shared.js'

const RECOMMENDED_SUFFIX = /\s*(?:\((?:recommended|推荐)\)|（(?:recommended|推荐)）)\s*$/iu

function tryParseJson(text) {
  if (typeof text !== 'string') return null
  const trimmed = text.trim()
  if (trimmed === '' || (trimmed[0] !== '{' && trimmed[0] !== '[')) return null
  try {
    return JSON.parse(trimmed)
  } catch {
    return null
  }
}

function readStringVal(obj, ...keys) {
  if (!obj || typeof obj !== 'object') return ''
  for (const key of keys) {
    const val = obj[key]
    if (typeof val === 'string' && val.trim() !== '') return val.trim()
    if (typeof val === 'number' || typeof val === 'boolean') return String(val)
  }
  return ''
}

function readArgDisplay(block, ...keys) {
  for (const key of keys) {
    const str = readArgText(block, key)
    if (str !== '') return str
    const val = readArgValue(block, key)
    if (typeof val === 'number' || typeof val === 'boolean') return String(val)
    if (Array.isArray(val) && val.length > 0) {
      return val.map(item => (typeof item === 'string' ? item : JSON.stringify(item))).join(', ')
    }
  }
  return ''
}

function normalizeQuestionList(raw) {
  if (!Array.isArray(raw)) return []
  return raw
    .filter(item => item !== null && typeof item === 'object')
    .map((item, idx) => ({
      id: typeof item.id === 'string' && item.id !== '' ? item.id : `q-${idx + 1}`,
      header: typeof item.header === 'string' ? item.header.trim() : '',
      question: typeof item.question === 'string' ? item.question.trim() : '',
      multiSelect: item.multiSelect === true,
    }))
    .filter(item => item.question !== '' || item.header !== '')
}

function normalizeAnswerList(raw) {
  if (!Array.isArray(raw)) return []
  return raw
    .filter(item => item !== null && typeof item === 'object')
    .map((item, idx) => ({
      id: typeof item.id === 'string' && item.id !== '' ? item.id : `q-${idx + 1}`,
      selected: Array.isArray(item.selected)
        ? item.selected.filter(x => typeof x === 'string' && x.trim() !== '').map(x => x.replace(RECOMMENDED_SUFFIX, ''))
        : [],
      custom: typeof item.custom === 'string' ? item.custom.trim() : '',
    }))
}

/**
 * Pure parser for `ask_user_question` tool call state, pairing ALL questions and answers by `id`
 * and classifying `waiting` / `pending` / `answered` / `cancelled` / `interrupted` / `error` / `unknown`.
 */
export function parseAskQuestionState(block, phase) {
  const questions = normalizeQuestionList(readArgValue(block, 'questions'))
  if (phase === 'preparing' || phase === 'start') {
    return {
      status: 'waiting',
      items: questions.map(q => ({ question: q, answer: null })),
      rawResult: '',
    }
  }
  const rawResult = formatResult(block)
  const parsed = tryParseJson(rawResult)
  const errorCode = block?.error?.code ?? ''
  const isError = block?.isError === true

  let status = 'unknown'
  if (isError) {
    if (errorCode === 'ASK_CANCELLED' || /\bcancell?ed\b/i.test(rawResult)) status = 'cancelled'
    else if (errorCode === 'ASK_ABORTED' || errorCode === 'interrupted' || /\baborted\b|\binterrupted\b/i.test(rawResult)) status = 'interrupted'
    else if (errorCode === 'ASK_TIMED_OUT' || /\btimed?\s*out\b/i.test(rawResult)) status = 'pending'
    else status = 'error'
  } else if (parsed && Array.isArray(parsed.answers)) {
    status = 'answered'
  } else if (
    parsed?.status === 'continued'
    || parsed?.status === 'pending'
    || parsed?.timedOut === true
    || /\btimed?\s*out\b|\bcontinued\b|\bpending\b|\bawaiting\b/i.test(rawResult)
  ) {
    status = 'pending'
  } else if (/\bcancell?ed\b/i.test(rawResult)) {
    status = 'cancelled'
  } else if (/\baborted\b|\binterrupted\b/i.test(rawResult)) {
    status = 'interrupted'
  }

  const answers = parsed && Array.isArray(parsed.answers) ? normalizeAnswerList(parsed.answers) : []
  const answerById = new Map()
  for (const ans of answers) answerById.set(ans.id, ans)

  const matchedIds = new Set()
  const items = questions.map((q, idx) => {
    let answer = answerById.get(q.id) ?? null
    if (!answer && answers[idx] && !questions.some(other => other.id === answers[idx].id)) {
      answer = answers[idx]
    }
    if (answer) matchedIds.add(answer.id)
    return { question: q, answer }
  })
  for (const ans of answers) {
    if (!matchedIds.has(ans.id)) {
      items.push({
        question: { id: ans.id, header: '', question: ans.id, multiSelect: false },
        answer: ans,
      })
    }
  }

  return { status, items, rawResult }
}

const ASK_STATUS_META = {
  waiting: { label: 'Waiting for answer', tone: 'warn' },
  pending: { label: 'Timed out', tone: 'warn' },
  answered: { label: 'Answered', tone: 'ok' },
  cancelled: { label: 'Cancelled', tone: undefined },
  interrupted: { label: 'Interrupted', tone: 'warn' },
  error: { label: 'Error', tone: 'danger' },
  unknown: { label: 'Completed', tone: undefined },
}

export function AskQuestionToolView({ block, phase, useDisclosure }) {
  const parsed = useMemo(() => parseAskQuestionState(block, phase), [block, phase])
  const disclosure = useDisclosure(parsed.items.length > 0)
  const isError = phase === 'result' && block?.isError === true && parsed.status === 'error'
  const errLine = errorLineOf(block, isError)
  const statusMeta = ASK_STATUS_META[parsed.status] ?? ASK_STATUS_META.unknown

  const badges = []
  if (parsed.items.length > 1) {
    badges.push(h('span', { key: 'cnt', className: 'dsb-tool-pill' }, t('{count} questions', { count: parsed.items.length })))
  }
  badges.push(h('span', { key: 'st', className: 'dsb-tool-pill', 'data-tone': statusMeta.tone }, t(statusMeta.label)))

  const firstQuestion = parsed.items[0]?.question
  const summary = firstQuestion
    ? compact(firstQuestion.header ? `${firstQuestion.header} · ${firstQuestion.question}` : firstQuestion.question)
    : ''
  const hasBody = parsed.items.length > 0 || errLine !== '' || (parsed.status === 'unknown' && parsed.rawResult !== '')

  return h(ToolCardShell, {
    icon: ChatsIcon,
    label: t('Question'),
    summary,
    summaryTitle: firstQuestion?.question || undefined,
    badges,
    phase,
    isError,
    duration: formatToolDuration(block, phase),
    expanded: disclosure.expanded,
    onToggle: disclosure.toggle,
    hasBody,
  },
  errLine !== '' ? h('div', { className: 'dsb-tool-errline', role: 'status' }, errLine) : null,
  parsed.items.length > 0 ? h('div', { className: 'dsb-ask-list', 'data-ask-status': parsed.status },
    parsed.items.map(({ question, answer }, index) => {
      const hasAnswer = answer !== null && (answer.selected.length > 0 || answer.custom !== '')
      const skipped = parsed.status === 'answered' && answer !== null && !hasAnswer
      return h('div', { key: `${question.id}:${index}`, className: 'dsb-ask-item' },
        h('div', { className: 'dsb-ask-q' },
          question.header ? h('span', { className: 'dsb-ask-header' }, question.header) : null,
          h('span', { className: 'dsb-ask-prompt' }, question.question)),
        hasAnswer
          ? h('div', { className: 'dsb-ask-a' },
            answer.selected.map((opt, optIdx) => h('span', { key: `${opt}:${optIdx}`, className: 'dsb-tool-pill', 'data-tone': 'ok' }, opt)),
            answer.custom ? h('span', { className: 'dsb-ask-custom' }, answer.custom) : null)
          : skipped
            ? h('div', { className: 'dsb-ask-a is-muted' }, t('Skipped'))
            : parsed.status === 'waiting' || parsed.status === 'pending'
              ? h('div', { className: 'dsb-ask-a is-muted' }, parsed.status === 'waiting' ? t('Waiting for answer') : t('Pending answer'))
              : parsed.status === 'cancelled' || parsed.status === 'interrupted'
                ? h('div', { className: 'dsb-ask-a is-muted' }, t(statusMeta.label))
                : null)
    })) : null,
  (parsed.status === 'unknown' || isError) && parsed.rawResult !== ''
    ? h(CodeSection, { label: isError ? t('Error') : t('Result'), text: parsed.rawResult, error: isError })
    : null)
}

// ---------------------------------------------------------------------------
// PTY Terminal tool family

const TERMINAL_LABELS = {
  terminal_open: 'Open terminal',
  terminal_send: 'Terminal send',
  terminal_read: 'Terminal read',
  terminal_list: 'Terminals',
  terminal_signal: 'Terminal signal',
  terminal_close: 'Close terminal',
}

function TerminalToolView({ toolName, block, cwd, phase, useDisclosure }) {
  const disclosure = useDisclosure()
  const isError = phase === 'result' && block?.isError === true
  const rawResult = useMemo(() => (phase === 'result' ? formatResult(block) : ''), [phase, block])
  const parsed = useMemo(() => tryParseJson(rawResult), [rawResult])
  const errLine = errorLineOf(block, isError)

  const termId = readArgDisplay(block, 'terminal_id', 'terminalId', 'id')
    || readStringVal(parsed, 'terminalId', 'terminal_id', 'id')
    || readStringVal(block?.meta, 'terminalId', 'id')
  const command = readArgText(block, 'command', 'input', 'data', 'text', 'shell')
  const workdir = readArgText(block, 'cwd', 'workdir') || readStringVal(block?.meta, 'cwd')
  const signal = readArgDisplay(block, 'signal', 'sig')
  const cols = readArgDisplay(block, 'cols')
  const rowsCount = readArgDisplay(block, 'rows')
  const dims = cols && rowsCount ? `${cols}×${rowsCount}` : ''
  const linesArg = readArgDisplay(block, 'lines', 'limit', 'max_lines')

  const badges = []
  if (termId) badges.push(h('span', { key: 'id', className: 'dsb-tool-pill' }, termId))
  if (signal) badges.push(h('span', { key: 'sig', className: 'dsb-tool-pill', 'data-tone': 'warn' }, signal))
  if (dims) badges.push(h('span', { key: 'dims', className: 'dsb-tool-pill' }, dims))

  const summary = toolName === 'terminal_send'
    ? compact(command || termId)
    : toolName === 'terminal_open'
      ? compact(command || (workdir ? shortPath(workdir, cwd) : '') || termId)
      : toolName === 'terminal_signal'
        ? compact([termId, signal].filter(Boolean).join(' · '))
        : compact(termId || argSummary(block?.args))

  const details = [
    termId ? { label: t('Terminal'), value: termId, mono: true } : null,
    workdir ? { label: t('Working directory'), value: shortPath(workdir, cwd), title: workdir, mono: true } : null,
    signal ? { label: t('Signal'), value: signal, mono: true } : null,
    dims ? { label: t('Size'), value: dims, mono: true } : null,
    linesArg ? { label: t('Lines'), value: linesArg, mono: true } : null,
  ].filter(Boolean)

  const showCommandBlock = (toolName === 'terminal_send' || toolName === 'terminal_open') && command !== ''
  const hasBody = details.length > 0 || showCommandBlock || rawResult !== '' || errLine !== ''

  return h(ToolCardShell, {
    icon: TerminalIcon,
    label: t(TERMINAL_LABELS[toolName] ?? 'Terminal'),
    summary,
    summaryTitle: command || workdir || termId || undefined,
    badges,
    phase,
    isError,
    duration: formatToolDuration(block, phase),
    expanded: disclosure.expanded,
    onToggle: disclosure.toggle,
    hasBody,
  },
  errLine !== '' ? h('div', { className: 'dsb-tool-errline', role: 'status' }, errLine) : null,
  h(DetailsRows, { rows: details }),
  showCommandBlock ? h(CodeSection, { label: toolName === 'terminal_send' ? t('Input') : t('Command'), text: command }) : null,
  rawResult !== '' ? h(CodeSection, { label: isError ? t('Error') : t('Output'), text: rawResult, error: isError, ansi: true }) : null)
}

// ---------------------------------------------------------------------------
// Session Query tool family

const SESSION_QUERY_LABELS = {
  session_search: 'Search sessions',
  session_event_search: 'Search events',
  session_trace: 'Session trace',
  session_event_trace: 'Event trace',
  session_event_read: 'Read event',
}

function SessionQueryToolView({ toolName, block, phase, useDisclosure }) {
  const disclosure = useDisclosure()
  const isError = phase === 'result' && block?.isError === true
  const rawResult = useMemo(() => (phase === 'result' ? formatResult(block) : ''), [phase, block])
  const errLine = errorLineOf(block, isError)

  const query = readArgDisplay(block, 'query', 'pattern', 'text', 'q')
  const targetSession = readArgDisplay(block, 'session_id', 'sessionId')
  const seq = readArgDisplay(block, 'seq', 'event_seq', 'from_seq')
  const eventTypes = readArgDisplay(block, 'types', 'type', 'event_types')
  const limit = readArgDisplay(block, 'limit', 'max_results')

  const summary = compact(query || [targetSession, seq ? `#${seq}` : ''].filter(Boolean).join(' · ') || argSummary(block?.args))
  const details = [
    query ? { label: t('Query'), value: query } : null,
    targetSession ? { label: t('Session'), value: targetSession, mono: true } : null,
    seq ? { label: t('Sequence'), value: seq, mono: true } : null,
    eventTypes ? { label: t('Types'), value: eventTypes, mono: true } : null,
    limit ? { label: t('Limit'), value: limit, mono: true } : null,
  ].filter(Boolean)

  const hasBody = details.length > 0 || rawResult !== '' || errLine !== ''

  return h(ToolCardShell, {
    icon: SearchIcon,
    label: t(SESSION_QUERY_LABELS[toolName] ?? 'Session query'),
    summary,
    badges: [],
    phase,
    isError,
    duration: formatToolDuration(block, phase),
    expanded: disclosure.expanded,
    onToggle: disclosure.toggle,
    hasBody,
  },
  errLine !== '' ? h('div', { className: 'dsb-tool-errline', role: 'status' }, errLine) : null,
  h(DetailsRows, { rows: details }),
  rawResult !== '' ? h(CodeSection, { label: isError ? t('Error') : t('Result'), text: rawResult, error: isError }) : null)
}

// ---------------------------------------------------------------------------
// Schedule tool family

const SCHEDULE_LABELS = {
  schedule_create: 'Create schedule',
  schedule_list: 'Schedules',
  schedule_view: 'View schedule',
  schedule_edit: 'Edit schedule',
  schedule_update: 'Update schedule',
  schedule_delete: 'Delete schedule',
}

function ScheduleToolView({ toolName, block, phase, useDisclosure }) {
  const disclosure = useDisclosure()
  const isError = phase === 'result' && block?.isError === true
  const rawResult = useMemo(() => (phase === 'result' ? formatResult(block) : ''), [phase, block])
  const parsed = useMemo(() => tryParseJson(rawResult), [rawResult])
  const errLine = errorLineOf(block, isError)

  const id = readArgDisplay(block, 'id', 'schedule_id', 'scheduleId') || readStringVal(parsed, 'id')
  const name = readArgDisplay(block, 'name', 'title') || readStringVal(parsed, 'name', 'title')
  const cron = readArgDisplay(block, 'cron', 'schedule', 'when', 'at', 'interval', 'rrule')
    || readStringVal(parsed, 'cron', 'schedule', 'when')
  const prompt = readArgDisplay(block, 'prompt', 'message', 'task', 'command')
  const enabledVal = readArgValue(block, 'enabled')

  const badges = []
  if (cron) badges.push(h('span', { key: 'cron', className: 'dsb-tool-pill' }, compact(cron, 28)))
  if (enabledVal === false) badges.push(h('span', { key: 'dis', className: 'dsb-tool-pill', 'data-tone': 'warn' }, t('Paused')))

  const summary = compact(name || prompt || id || cron || argSummary(block?.args))
  const details = [
    id ? { label: t('ID'), value: id, mono: true } : null,
    name ? { label: t('Name'), value: name } : null,
    cron ? { label: t('Schedule'), value: cron, mono: true } : null,
    prompt ? { label: t('Prompt'), value: prompt } : null,
    typeof enabledVal === 'boolean' ? { label: t('Status'), value: enabledVal ? t('Enabled') : t('Paused') } : null,
  ].filter(Boolean)

  const hasBody = details.length > 0 || rawResult !== '' || errLine !== ''

  return h(ToolCardShell, {
    icon: CalendarIcon,
    label: t(SCHEDULE_LABELS[toolName] ?? 'Schedule'),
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
  h(DetailsRows, { rows: details }),
  rawResult !== '' ? h(CodeSection, { label: isError ? t('Error') : t('Result'), text: rawResult, error: isError }) : null)
}

// ---------------------------------------------------------------------------
// Goal / Ralph / Workflow tool family

const GOAL_WORKFLOW_LABELS = {
  create_goal: 'Create goal',
  get_goal: 'Goal',
  update_goal: 'Update goal',
  ralph: 'Ralph loop',
  workflow: 'Workflow',
}

function GoalWorkflowToolView({ toolName, block, phase, useDisclosure }) {
  const disclosure = useDisclosure()
  const isError = phase === 'result' && block?.isError === true
  const rawResult = useMemo(() => (phase === 'result' ? formatResult(block) : ''), [phase, block])
  const parsed = useMemo(() => tryParseJson(rawResult), [rawResult])
  const errLine = errorLineOf(block, isError)

  const id = readArgDisplay(block, 'id', 'goal_id', 'goalId', 'workflow_id') || readStringVal(parsed, 'id')
  const title = readArgDisplay(block, 'title', 'name', 'goal', 'objective', 'description') || readStringVal(parsed, 'title', 'name')
  const action = readArgDisplay(block, 'action', 'mode', 'command')
  const status = readArgDisplay(block, 'status', 'state') || readStringVal(parsed, 'status', 'state')
  const prompt = readArgDisplay(block, 'prompt', 'instructions', 'completion_promise')
  const maxIter = readArgDisplay(block, 'max_iterations', 'maxIterations', 'max_rounds', 'maxRounds')

  const badges = []
  if (status) {
    const tone = status === 'completed' || status === 'done' ? 'ok'
      : status === 'failed' ? 'danger'
        : status === 'paused' || status === 'cancelled' ? 'warn' : undefined
    badges.push(h('span', { key: 'st', className: 'dsb-tool-pill', 'data-tone': tone }, status))
  }
  if (action && action !== status) badges.push(h('span', { key: 'act', className: 'dsb-tool-pill' }, action))

  const summary = compact(title || prompt || action || id || argSummary(block?.args))
  const details = [
    id ? { label: t('ID'), value: id, mono: true } : null,
    title ? { label: t('Goal'), value: title } : null,
    action ? { label: t('Action'), value: action, mono: true } : null,
    status ? { label: t('Status'), value: status } : null,
    maxIter ? { label: t('Max iterations'), value: maxIter, mono: true } : null,
    prompt && prompt !== title ? { label: t('Instructions'), value: prompt } : null,
  ].filter(Boolean)

  const hasBody = details.length > 0 || rawResult !== '' || errLine !== ''

  return h(ToolCardShell, {
    icon: toolName === 'workflow' ? LayersIcon : GoalIcon,
    label: t(GOAL_WORKFLOW_LABELS[toolName] ?? 'Goal'),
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
  h(DetailsRows, { rows: details }),
  rawResult !== '' ? h(CodeSection, { label: isError ? t('Error') : t('Result'), text: rawResult, error: isError }) : null)
}

// ---------------------------------------------------------------------------
// Agent Team Task tool family

const TEAM_TASK_LABELS = {
  team_task_create: 'Create team task',
  team_task_get: 'Team task',
  team_task_update: 'Update team task',
  team_task_list: 'Team tasks',
}

function TeamTaskToolView({ toolName, block, phase, useDisclosure }) {
  const disclosure = useDisclosure()
  const isError = phase === 'result' && block?.isError === true
  const rawResult = useMemo(() => (phase === 'result' ? formatResult(block) : ''), [phase, block])
  const parsed = useMemo(() => tryParseJson(rawResult), [rawResult])
  const errLine = errorLineOf(block, isError)

  const taskId = readArgDisplay(block, 'task_id', 'taskId', 'id') || readStringVal(parsed, 'id', 'taskId')
  const subject = readArgDisplay(block, 'subject', 'title', 'name') || readStringVal(parsed, 'subject', 'title')
  const status = readArgDisplay(block, 'status', 'state') || readStringVal(parsed, 'status', 'state')
  const owner = readArgDisplay(block, 'owner', 'assignee', 'agent') || readStringVal(parsed, 'owner', 'assignee')
  const description = readArgDisplay(block, 'description', 'details')

  const badges = []
  if (status) {
    const tone = status === 'completed' || status === 'done' ? 'ok'
      : status === 'failed' || status === 'blocked' ? 'danger'
        : status === 'in_progress' ? 'warn' : undefined
    badges.push(h('span', { key: 'st', className: 'dsb-tool-pill', 'data-tone': tone }, status))
  }
  if (owner) badges.push(h('span', { key: 'own', className: 'dsb-tool-pill' }, owner))

  const summary = compact(subject || taskId || argSummary(block?.args))
  const details = [
    taskId ? { label: t('Task'), value: taskId, mono: true } : null,
    subject ? { label: t('Title'), value: subject } : null,
    status ? { label: t('Status'), value: status } : null,
    owner ? { label: t('Owner'), value: owner } : null,
    description ? { label: t('Description'), value: description } : null,
  ].filter(Boolean)

  const hasBody = details.length > 0 || rawResult !== '' || errLine !== ''

  return h(ToolCardShell, {
    icon: ListCheckIcon,
    label: t(TEAM_TASK_LABELS[toolName] ?? 'Team task'),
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
  h(DetailsRows, { rows: details }),
  rawResult !== '' ? h(CodeSection, { label: isError ? t('Error') : t('Result'), text: rawResult, error: isError }) : null)
}

// ---------------------------------------------------------------------------
// Cordis plugin & inspection tool family

const CORDIS_LABELS = {
  cordis_define: 'Define plugin',
  cordis_run: 'Run plugin',
  cordis_stop: 'Stop plugin',
  cordis_undefine: 'Undefine plugin',
  cordis_inspect_list: 'Inspect plugins',
  cordis_inspect_query: 'Inspect query',
  cordis_inspect_self: 'Inspect self',
}

function CordisToolView({ toolName, block, phase, useDisclosure }) {
  const disclosure = useDisclosure()
  const isError = phase === 'result' && block?.isError === true
  const rawResult = useMemo(() => (phase === 'result' ? formatResult(block) : ''), [phase, block])
  const errLine = errorLineOf(block, isError)

  const pluginName = readArgDisplay(block, 'name', 'plugin', 'id', 'target')
  const query = readArgDisplay(block, 'query', 'filter', 'service', 'kind')
  const code = readArgText(block, 'code', 'source', 'module')

  const summary = compact(pluginName || query || argSummary(block?.args))
  const details = [
    pluginName ? { label: t('Plugin'), value: pluginName, mono: true } : null,
    query ? { label: t('Query'), value: query, mono: true } : null,
  ].filter(Boolean)

  const hasBody = details.length > 0 || code !== '' || rawResult !== '' || errLine !== ''

  return h(ToolCardShell, {
    icon: PuzzleIcon,
    label: t(CORDIS_LABELS[toolName] ?? 'Cordis'),
    summary,
    badges: [],
    phase,
    isError,
    duration: formatToolDuration(block, phase),
    expanded: disclosure.expanded,
    onToggle: disclosure.toggle,
    hasBody,
  },
  errLine !== '' ? h('div', { className: 'dsb-tool-errline', role: 'status' }, errLine) : null,
  h(DetailsRows, { rows: details }),
  code !== '' ? h(CodeSection, { label: t('Code'), text: code }) : null,
  rawResult !== '' ? h(CodeSection, { label: isError ? t('Error') : t('Result'), text: rawResult, error: isError }) : null)
}

// ---------------------------------------------------------------------------
// LSP, Propose Action, Workspace Dependencies, Create Worktree

function LspToolView({ block, cwd, phase, useDisclosure, openFile, sessionId }) {
  const disclosure = useDisclosure()
  const isError = phase === 'result' && block?.isError === true
  const rawResult = useMemo(() => (phase === 'result' ? formatResult(block) : ''), [phase, block])
  const errLine = errorLineOf(block, isError)

  const operation = readArgDisplay(block, 'operation', 'action', 'method', 'command')
  const rawPath = readArgText(block, 'file_path', 'path', 'file', 'uri')
  const cleanPath = rawPath.startsWith('file://') ? rawPath.replace(/^file:\/\//, '') : rawPath
  const lineVal = readArgValue(block, 'line')
  const colVal = readArgValue(block, 'character') ?? readArgValue(block, 'column') ?? readArgValue(block, 'col')
  const symbol = readArgDisplay(block, 'query', 'symbol', 'name')
  const loc = cleanPath
    ? `${shortPath(cleanPath, cwd)}${Number.isInteger(lineVal) ? `:${lineVal}${Number.isInteger(colVal) ? `:${colVal}` : ''}` : ''}`
    : ''
  const canOpen = isInteractiveOpenFile(openFile) && cleanPath !== ''

  const badges = operation ? [h('span', { key: 'op', className: 'dsb-tool-pill' }, operation)] : []
  const summary = compact(loc || symbol || operation || argSummary(block?.args))
  const details = [
    operation ? { label: t('Operation'), value: operation, mono: true } : null,
    cleanPath ? {
      label: t('File'),
      value: loc || shortPath(cleanPath, cwd),
      title: cleanPath,
      mono: true,
      onClick: canOpen ? () => openFile({
        path: cleanPath,
        ...(Number.isInteger(lineVal) && lineVal > 0 ? { line: lineVal } : {}),
        ...(sessionId ? { sessionId } : {}),
      }) : undefined,
    } : null,
    symbol ? { label: t('Symbol'), value: symbol, mono: true } : null,
  ].filter(Boolean)

  const hasBody = details.length > 0 || rawResult !== '' || errLine !== ''

  return h(ToolCardShell, {
    icon: CodeIcon,
    label: 'LSP',
    summary,
    summaryTitle: cleanPath || undefined,
    badges,
    phase,
    isError,
    duration: formatToolDuration(block, phase),
    expanded: disclosure.expanded,
    onToggle: disclosure.toggle,
    hasBody,
  },
  errLine !== '' ? h('div', { className: 'dsb-tool-errline', role: 'status' }, errLine) : null,
  h(DetailsRows, { rows: details }),
  rawResult !== '' ? h(CodeSection, { label: isError ? t('Error') : t('Result'), text: rawResult, error: isError }) : null)
}

function ProposeActionToolView({ block, phase, useDisclosure }) {
  const disclosure = useDisclosure()
  const isError = phase === 'result' && block?.isError === true
  const rawResult = useMemo(() => (phase === 'result' ? formatResult(block) : ''), [phase, block])
  const errLine = errorLineOf(block, isError)

  const title = readArgDisplay(block, 'title', 'label', 'name', 'action')
  const kind = readArgDisplay(block, 'kind', 'type')
  const description = readArgDisplay(block, 'description', 'reason', 'summary')
  const command = readArgDisplay(block, 'command', 'url')

  const badges = kind ? [h('span', { key: 'kind', className: 'dsb-tool-pill' }, kind)] : []
  const summary = compact(title || description || command || argSummary(block?.args))
  const details = [
    title ? { label: t('Action'), value: title } : null,
    kind ? { label: t('Type'), value: kind, mono: true } : null,
    description ? { label: t('Description'), value: description } : null,
    command ? { label: t('Command'), value: command, mono: true } : null,
  ].filter(Boolean)

  const hasBody = details.length > 0 || rawResult !== '' || errLine !== ''

  return h(ToolCardShell, {
    icon: BlocksIcon,
    label: t('Propose action'),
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
  h(DetailsRows, { rows: details }),
  rawResult !== '' ? h(CodeSection, { label: isError ? t('Error') : t('Result'), text: rawResult, error: isError }) : null)
}

function WorkspaceExtraToolView({ toolName, block, cwd, phase, useDisclosure }) {
  const disclosure = useDisclosure()
  const isError = phase === 'result' && block?.isError === true
  const rawResult = useMemo(() => (phase === 'result' ? formatResult(block) : ''), [phase, block])
  const errLine = errorLineOf(block, isError)

  const isWorktree = toolName === 'create_worktree'
  const branch = readArgDisplay(block, 'branch', 'name')
  const base = readArgDisplay(block, 'base', 'base_ref', 'ref')
  const rawPath = readArgDisplay(block, 'path', 'dir', 'directory', 'workspace')
  const deps = readArgDisplay(block, 'packages', 'dependencies', 'names', 'targets')

  const badges = []
  if (isWorktree && branch) badges.push(h('span', { key: 'br', className: 'dsb-tool-pill' }, branch))

  const summary = isWorktree
    ? compact(branch || (rawPath ? shortPath(rawPath, cwd) : '') || argSummary(block?.args))
    : compact(deps || (rawPath ? shortPath(rawPath, cwd) : '') || argSummary(block?.args))

  const details = isWorktree
    ? [
      branch ? { label: t('Branch'), value: branch, mono: true } : null,
      base ? { label: t('Base'), value: base, mono: true } : null,
      rawPath ? { label: t('Path'), value: shortPath(rawPath, cwd), title: rawPath, mono: true } : null,
    ].filter(Boolean)
    : [
      deps ? { label: t('Dependencies'), value: deps, mono: true } : null,
      rawPath ? { label: t('Workspace'), value: shortPath(rawPath, cwd), title: rawPath, mono: true } : null,
    ].filter(Boolean)

  const hasBody = details.length > 0 || rawResult !== '' || errLine !== ''

  return h(ToolCardShell, {
    icon: isWorktree ? FolderIcon : LayersIcon,
    label: isWorktree ? t('Create worktree') : t('Load dependencies'),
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
  h(DetailsRows, { rows: details }),
  rawResult !== '' ? h(CodeSection, { label: isError ? t('Error') : t('Result'), text: rawResult, error: isError }) : null)
}

export const EXTRA_BUILTIN_VIEWS = [
  ['ask_user_question', AskQuestionToolView],
  ['terminal_open', TerminalToolView],
  ['terminal_send', TerminalToolView],
  ['terminal_read', TerminalToolView],
  ['terminal_list', TerminalToolView],
  ['terminal_signal', TerminalToolView],
  ['terminal_close', TerminalToolView],
  ['session_search', SessionQueryToolView],
  ['session_event_search', SessionQueryToolView],
  ['session_trace', SessionQueryToolView],
  ['session_event_trace', SessionQueryToolView],
  ['session_event_read', SessionQueryToolView],
  ['schedule_create', ScheduleToolView],
  ['schedule_list', ScheduleToolView],
  ['schedule_view', ScheduleToolView],
  ['schedule_edit', ScheduleToolView],
  ['schedule_update', ScheduleToolView],
  ['schedule_delete', ScheduleToolView],
  ['create_goal', GoalWorkflowToolView],
  ['get_goal', GoalWorkflowToolView],
  ['update_goal', GoalWorkflowToolView],
  ['ralph', GoalWorkflowToolView],
  ['workflow', GoalWorkflowToolView],
  ['team_task_create', TeamTaskToolView],
  ['team_task_get', TeamTaskToolView],
  ['team_task_update', TeamTaskToolView],
  ['team_task_list', TeamTaskToolView],
  ['cordis_define', CordisToolView],
  ['cordis_run', CordisToolView],
  ['cordis_stop', CordisToolView],
  ['cordis_undefine', CordisToolView],
  ['cordis_inspect_list', CordisToolView],
  ['cordis_inspect_query', CordisToolView],
  ['cordis_inspect_self', CordisToolView],
  ['lsp', LspToolView],
  ['propose_action', ProposeActionToolView],
  ['load_workspace_dependencies', WorkspaceExtraToolView],
  ['create_worktree', WorkspaceExtraToolView],
]
