// Classic Agent DSH `ask_user_question` and `exit_plan_mode` review docks above the composer.
// Reuses DS Bot's `.bt-q` / `.bt-q-raised` / `.bt-key` card language so Bot and Classic
// interactive prompts look and feel like one cohesive interface.
import { createElement as h, Fragment, useEffect, useId, useMemo, useRef, useState } from 'react'
import { MarkdownText, writeClipboard } from '../../../ds-bot/src/client/dsh-primitives.js'
import { isImeComposing, sendsOnEnter } from '../../../ds-bot/src/client/enter-key.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { CheckIcon, ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon, ChevronUpIcon, CloseIcon, CopyIcon, SidebarIcon } from '../../../ds-bot/src/client/icons.js'
import { useEscape } from '../../../ds-bot/src/client/overlay-hooks.js'
import { keyLetter, useOptionKeys } from '../../../ds-bot/src/client/questions.js'
import { ActionCard } from '../../../ds-bot/src/client/ui/card.js'
import { PlanModeIcon } from './classic-controls.js'

const RECOMMENDED_SUFFIX = /\s*(?:\((?:recommended|推荐)\)|（(?:recommended|推荐)）)\s*$/iu
const HEADING_RE = /^#{1,6}\s+(.+?)\s*$/m
const LEADING_H1_RE = /^\s*#\s+(.+?)\s*(?:\r?\n|$)/

export function parseRecommendedLabel(rawLabel) {
  const label = String(rawLabel ?? '')
  return RECOMMENDED_SUFFIX.test(label)
    ? { label: label.replace(RECOMMENDED_SUFFIX, ''), recommended: true }
    : { label, recommended: false }
}

export function extractPlanHeading(markdown) {
  if (typeof markdown !== 'string') return ''
  const match = HEADING_RE.exec(markdown)
  return match?.[1]?.trim() ?? ''
}

// Strip the leading `# Heading` when it matches the header title so Plan cards
// never display the exact same title twice in a row.
export function stripPlanHeading(markdown, heading) {
  if (typeof markdown !== 'string') return ''
  const trimmed = markdown.trim()
  if (trimmed === '') return ''
  const match = LEADING_H1_RE.exec(trimmed)
  if (!match) return trimmed
  const firstTitle = match[1]?.trim() ?? ''
  if (heading && firstTitle !== heading) return trimmed
  return trimmed.slice(match[0].length).replace(/^\s+/, '')
}

// Persists in-progress Classic question answers across chat switches so returning to a
// session restores selected options, custom text, current page index, and minimized state.
const classicQuestionProgress = new Map()

// Scopes stored progress (and React component keys) by `sessionId` + `callId ?? id` so two
// Classic sessions whose provider reuses short callIds (e.g. `call_0`) never overwrite or
// prefill each other, while blocking -> continued transitions in the same session keep one key.
export function questionProgressKey(entry) {
  const token = entry?.callId !== undefined && entry?.callId !== null && entry?.callId !== ''
    ? entry.callId
    : entry?.id
  if (token === undefined || token === null || token === '') return ''
  return typeof entry?.sessionId === 'string' && entry.sessionId !== ''
    ? `${entry.sessionId}:${token}`
    : String(token)
}

export function clearClassicQuestionProgress(key) {
  if (key === undefined) classicQuestionProgress.clear()
  else classicQuestionProgress.delete(typeof key === 'object' && key !== null ? questionProgressKey(key) : key)
}

function normalizeOptions(question) {
  return (Array.isArray(question?.options) ? question.options : [])
    .map(opt => (typeof opt === 'string' ? { label: opt } : opt))
    .filter(opt => opt !== null && typeof opt === 'object' && typeof opt.label === 'string')
}

function emptyDraftFor(question) {
  const options = normalizeOptions(question)
  const selected = question?.multiSelect === true
    ? options.filter(opt => parseRecommendedLabel(opt.label).recommended).map(opt => opt.label)
    : (() => {
      const first = options.find(opt => parseRecommendedLabel(opt.label).recommended)
      return first ? [first.label] : []
    })()
  return {
    id: question?.id,
    selected,
    custom: '',
    skipped: false,
  }
}

function readStoredProgress(stableKey, questions) {
  const saved = classicQuestionProgress.get(stableKey)
  if (!saved || !Array.isArray(saved.drafts) || saved.drafts.length !== questions.length) {
    return {
      index: 0,
      drafts: questions.map(emptyDraftFor),
      minimized: false,
      visited: [0],
    }
  }
  const sameIds = saved.drafts.every((d, idx) => d?.id === questions[idx]?.id)
  if (!sameIds) {
    return {
      index: 0,
      drafts: questions.map(emptyDraftFor),
      minimized: false,
      visited: [0],
    }
  }
  const clampedIndex = Math.max(0, Math.min(saved.index ?? 0, Math.max(0, questions.length - 1)))
  const visited = Array.isArray(saved.visited) && saved.visited.length > 0
    ? Array.from(new Set([...saved.visited.filter(n => Number.isInteger(n) && n >= 0 && n < questions.length), clampedIndex]))
    : [clampedIndex]
  return {
    index: clampedIndex,
    drafts: saved.drafts.map(d => ({ ...d, selected: [...(d.selected ?? [])] })),
    minimized: Boolean(saved.minimized),
    visited,
  }
}

function isDraftAnswered(draft) {
  return draft.skipped === true || draft.selected.length > 0 || draft.custom.trim() !== ''
}

function buildAnswerPayload(drafts) {
  return drafts.map((draft) => {
    if (draft.skipped) return { id: draft.id, selected: [] }
    const custom = draft.custom.trim()
    return {
      id: draft.id,
      selected: [...draft.selected],
      ...(custom !== '' ? { custom } : {}),
    }
  })
}

function formatCountdown(ms) {
  const secs = Math.max(0, Math.ceil(ms / 1000))
  const mins = Math.floor(secs / 60)
  const rem = secs % 60
  return mins > 0 ? `${mins}:${String(rem).padStart(2, '0')}` : `${secs}s`
}

function ClassicQuestionCard({ entry, enterToSend, readOnly, actions }) {
  const questions = (Array.isArray(entry?.questions) ? entry.questions : [])
    .filter(item => item !== null && typeof item === 'object')
  const total = questions.length
  const stableKey = questionProgressKey(entry)
  const initialProgress = useMemo(() => readStoredProgress(stableKey, questions), [stableKey])
  const [progressKey, setProgressKey] = useState(stableKey)
  const [index, setIndex] = useState(() => initialProgress.index)
  const [drafts, setDrafts] = useState(() => initialProgress.drafts)
  const [minimized, setMinimized] = useState(() => initialProgress.minimized)
  const [visited, setVisited] = useState(() => initialProgress.visited)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const isTimed = entry.mode === 'blocking' && (entry.timed === true || Number.isFinite(entry.deadlineAt))
  const [explicitHeld, setExplicitHeld] = useState(() => entry.held === true)
  const [focused, setFocused] = useState(false)
  const [edited, setEdited] = useState(false)
  const [remainingMs, setRemainingMs] = useState(() => (
    entry.mode === 'blocking' && Number.isFinite(entry.deadlineAt)
      ? Math.max(0, entry.deadlineAt - Date.now())
      : (entry.mode === 'blocking' && Number.isFinite(entry.remainingMs) ? entry.remainingMs : null)
  ))
  const formRef = useRef(null)
  const ownRef = useRef(null)
  const titleId = useId()
  const prevKeyRef = useRef(stableKey)
  const lastHostHeldRef = useRef(entry.held === true)

  // Restore saved progress when switching to a genuinely different question (`sessionId:callId`),
  // never when a timed question transitions from blocking `<uuid>` to `continued:<callId>`.
  useEffect(() => {
    if (prevKeyRef.current === stableKey) return
    prevKeyRef.current = stableKey
    const restored = readStoredProgress(stableKey, questions)
    setProgressKey(stableKey)
    setIndex(restored.index)
    setDrafts(restored.drafts)
    setMinimized(restored.minimized)
    setVisited(restored.visited)
    setBusy(false)
    setError('')
    setExplicitHeld(entry.held === true)
    setFocused(false)
    setEdited(false)
    lastHostHeldRef.current = entry.held === true
  }, [stableKey])

  // Record every visited question index so multi-question cards with every option marked
  // `(Recommended)` still guide the user through each question before offering Submit.
  useEffect(() => {
    setVisited(prev => (prev.includes(index) ? prev : [...prev, index]))
  }, [index])

  // Persist live progress so switching away from this session and coming back keeps answers.
  // Skip writing when `progressKey !== stableKey` so a reused instance never saves old-session
  // state under a newly selected session's key before the restored state renders.
  useEffect(() => {
    if (!stableKey || progressKey !== stableKey) return
    classicQuestionProgress.set(stableKey, { index, drafts, minimized, visited })
  }, [stableKey, progressKey, index, drafts, minimized, visited])

  // Compute local hold intent without feeding host-acknowledged `entry.held` back in,
  // so blurring after a temporary focus hold properly resumes the countdown.
  const countdownPaused = Boolean(explicitHeld || focused || edited)

  useEffect(() => {
    if (!isTimed || readOnly) return
    if (lastHostHeldRef.current === countdownPaused) return
    lastHostHeldRef.current = countdownPaused
    if (typeof actions?.holdUserQuestion === 'function') {
      void Promise.resolve(actions.holdUserQuestion(entry.sessionId, entry.id, countdownPaused)).catch(() => {})
    }
  }, [isTimed, readOnly, countdownPaused, actions, entry.sessionId, entry.id])

  useEffect(() => {
    if (!isTimed) {
      setRemainingMs(null)
      return undefined
    }
    if (countdownPaused) {
      if (Number.isFinite(entry.remainingMs)) setRemainingMs(entry.remainingMs)
      return undefined
    }
    if (!Number.isFinite(entry.deadlineAt)) {
      return undefined
    }
    const update = () => setRemainingMs(Math.max(0, entry.deadlineAt - Date.now()))
    update()
    const timer = setInterval(update, 1000)
    return () => clearInterval(timer)
  }, [isTimed, countdownPaused, entry.deadlineAt, entry.remainingMs])

  const safeIndex = Math.max(0, Math.min(index, Math.max(0, total - 1)))
  const question = questions[safeIndex]
  const draft = drafts[safeIndex] ?? (question ? emptyDraftFor(question) : null)

  const noteCustomDraft = (q, idx, text) => {
    if (!stableKey || !entry?.sessionId) return
    actions?.noteQuestionDraft?.({
      kind: 'blocking',
      id: stableKey,
      subId: q?.id ?? String(idx),
      sessionId: entry.sessionId,
      text,
    })
  }

  const updateDraft = (at, updater) => {
    setDrafts(prev => prev.map((item, idx) => (idx === at ? updater(item) : item)))
    setError('')
  }

  const submitDrafts = async (nextDrafts) => {
    if (busy || readOnly) return
    setBusy(true)
    setError('')
    if (stableKey) actions?.beginQuestionSettle?.('blocking', stableKey, 'answered')
    try {
      await actions.answerUserQuestion(entry.sessionId, entry.id, buildAnswerPayload(nextDrafts))
      if (stableKey) {
        actions?.finishQuestionSettle?.('blocking', stableKey, true)
        classicQuestionProgress.delete(stableKey)
      }
    } catch (failure) {
      if (stableKey) actions?.finishQuestionSettle?.('blocking', stableKey, false)
      setError(failure?.message ?? t('Couldn’t submit answer'))
      setBusy(false)
    }
  }

  const dismiss = async () => {
    if (busy || readOnly) return
    if (entry.mode === 'continued') {
      setMinimized(true)
      return
    }
    setBusy(true)
    setError('')
    if (stableKey) actions?.beginQuestionSettle?.('blocking', stableKey, 'dismissed')
    try {
      await actions.dismissUserQuestion(entry.sessionId, entry.id)
      if (stableKey) {
        actions?.finishQuestionSettle?.('blocking', stableKey, true)
        classicQuestionProgress.delete(stableKey)
      }
    } catch (failure) {
      if (stableKey) actions?.finishQuestionSettle?.('blocking', stableKey, false)
      setError(failure?.message ?? t('Couldn’t dismiss question'))
      setBusy(false)
    }
  }

  const options = normalizeOptions(question)
  const multi = question?.multiSelect === true

  const chooseOption = (rawLabel) => {
    if (!question || busy || readOnly) return
    setEdited(true)
    if (multi) {
      updateDraft(safeIndex, cur => {
        const has = cur.selected.includes(rawLabel)
        return {
          ...cur,
          skipped: false,
          selected: has ? cur.selected.filter(x => x !== rawLabel) : [...cur.selected, rawLabel],
        }
      })
      return
    }
    // Single-select: clear custom text and select this option without auto-submitting on click.
    noteCustomDraft(question, safeIndex, '')
    const nextDrafts = drafts.map((item, idx) => (idx === safeIndex
      ? { ...item, selected: [rawLabel], custom: '', skipped: false }
      : item))
    setDrafts(nextDrafts)
    setError('')
    if (total > 1) {
      const nextUnanswered = nextDrafts.findIndex((item, idx) => idx > safeIndex && !isDraftAnswered(item))
      if (nextUnanswered >= 0) setIndex(nextUnanswered)
      else if (safeIndex < total - 1) setIndex(safeIndex + 1)
    }
  }

  const skipCurrent = () => {
    if (!question || busy || readOnly) return
    setEdited(true)
    noteCustomDraft(question, safeIndex, '')
    const nextDrafts = drafts.map((item, idx) => (idx === safeIndex
      ? { id: item.id, selected: [], custom: '', skipped: true }
      : item))
    setDrafts(nextDrafts)
    setError('')
    if (total === 1) {
      void submitDrafts(nextDrafts)
      return
    }
    if (safeIndex < total - 1) {
      setIndex(safeIndex + 1)
    } else if (nextDrafts.every(isDraftAnswered)) {
      void submitDrafts(nextDrafts)
    }
  }

  const hints = useOptionKeys(
    minimized || busy || readOnly ? 0 : options.length,
    optionIdx => { if (options[optionIdx]) chooseOption(options[optionIdx].label) },
    ownRef,
  )

  if (!question || !draft) return null

  const answeredCount = drafts.filter(isDraftAnswered).length
  const allReady = drafts.every(isDraftAnswered)
  const allVisited = total <= 1 || visited.length >= total
  const currentReady = isDraftAnswered(draft)
  const ownLetter = options.length > 0 ? keyLetter(options.length) : undefined

  const handleCustomSubmit = () => {
    if (busy || readOnly) return
    if (total === 1) {
      if (currentReady) void submitDrafts(drafts)
      return
    }
    if (allReady && (allVisited || safeIndex === total - 1)) {
      void submitDrafts(drafts)
    } else if (safeIndex < total - 1) {
      setIndex(safeIndex + 1)
    } else {
      const firstOpen = drafts.findIndex(item => !isDraftAnswered(item))
      if (firstOpen >= 0) setIndex(firstOpen)
    }
  }

  if (minimized) {
    return h(ActionCard, {
      mode: 'dock',
      wrap: false,
      as: 'div',
      className: 'dsb-cq-mini',
      dataAttrs: { 'data-classic-question': '' },
    },
    h('div', { className: 'dsb-cq-mini-bar' },
      h('span', { className: 'dsb-cq-mini-title' }, question.header ? `${question.header} · ${question.question}` : question.question),
      total > 1 ? h('span', { className: 'bt-q-badge' }, `${answeredCount}/${total}`) : null,
      h('button', {
        type: 'button',
        className: 'bt-q-btn dsb-cq-mini-btn',
        onClick: () => setMinimized(false),
      }, t('Expand'))))
  }

  const takeMyTime = () => {
    if (busy || readOnly || !isTimed) return
    setExplicitHeld(true)
    if (lastHostHeldRef.current !== true) {
      lastHostHeldRef.current = true
      if (typeof actions?.holdUserQuestion === 'function') {
        void Promise.resolve(actions.holdUserQuestion(entry.sessionId, entry.id, true)).catch(() => {})
      }
    }
  }

  return h(ActionCard, {
    mode: 'dock',
    wrap: false,
    as: 'form',
    cardRef: formRef,
    className: 'dsb-cq',
    titleId,
    busy,
    dataAttrs: {
      'data-classic-question': '',
      ...(isTimed && countdownPaused ? { 'data-countdown-paused': '' } : {}),
    },
    onFocus: () => {
      if (isTimed && !readOnly) setFocused(true)
    },
    onBlur: (event) => {
      if (!isTimed) return
      const nextTarget = event?.relatedTarget
      if (nextTarget && formRef.current?.contains?.(nextTarget)) return
      setFocused(false)
    },
    onSubmit: (event) => {
      event.preventDefault()
      handleCustomSubmit()
    },
    header: h('div', { className: 'bt-q-head' },
      h('div', { className: 'bt-q-text' },
        total > 1 ? h('div', { className: 'dsb-cq-pager' },
          h('span', { className: 'dsb-cq-step' }, t('Question {current} of {total}', { current: safeIndex + 1, total })),
          h('div', { className: 'dsb-cq-nav' },
            h('button', {
              type: 'button',
              className: 'dsb-cq-nav-btn',
              disabled: safeIndex === 0 || busy,
              'aria-label': t('Previous question'),
              title: t('Previous question'),
              onClick: () => setIndex(Math.max(0, safeIndex - 1)),
            }, h(ChevronLeftIcon)),
            h('button', {
              type: 'button',
              className: 'dsb-cq-nav-btn',
              disabled: safeIndex >= total - 1 || busy,
              'aria-label': t('Next question'),
              title: t('Next question'),
              onClick: () => setIndex(Math.min(total - 1, safeIndex + 1)),
            }, h(ChevronRightIcon)))) : null,
        h('p', { className: 'bt-q-title', id: titleId }, question.header ? `${question.header} · ` : '', question.question),
        question.detail ? h('div', { className: 'bt-q-detail' }, h(MarkdownText, { text: question.detail })) : null,
        multi ? h('div', { className: 'bt-q-detail' }, t('Choose all that apply')) : null),
      h('div', { className: 'dsb-cq-head-acts' },
        isTimed && !explicitHeld && !readOnly
          ? h('button', {
            type: 'button',
            className: 'dsb-cq-hold-btn',
            disabled: busy,
            onClick: takeMyTime,
          }, t('Take my time'))
          : null,
        isTimed && explicitHeld
          ? h('span', { className: 'dsb-cq-timer is-paused', 'aria-live': 'off' }, t('Paused'))
          : (remainingMs !== null ? h('span', { className: 'dsb-cq-timer', 'aria-live': 'off' }, formatCountdown(remainingMs)) : null),
        h('button', {
          type: 'button',
          className: 'bt-q-x',
          'aria-label': t('Minimize'),
          title: t('Minimize'),
          disabled: busy,
          onClick: () => setMinimized(true),
        }, h(ChevronDownIcon)),
        entry.mode !== 'continued' ? h('button', {
          type: 'button',
          className: 'bt-q-x',
          'aria-label': t('Dismiss question'),
          title: t('Dismiss'),
          disabled: busy || readOnly,
          onClick: () => { void dismiss() },
        }, h(CloseIcon)) : null)),
    footer: h('div', { className: 'bt-q-foot dsb-cq-foot' },
      draft.skipped ? h('span', { className: 'bt-q-badge' }, t('Skipped')) : null,
      h('div', { className: 'dsb-cq-foot-acts' },
        h('button', {
          type: 'button',
          className: 'bt-q-btn',
          disabled: busy || readOnly,
          onClick: skipCurrent,
        }, t('Skip')),
        total > 1 && safeIndex < total - 1 && (!allReady || !allVisited)
          ? h('button', {
            type: 'button',
            className: 'bt-q-submit',
            disabled: !currentReady || busy || readOnly,
            onClick: () => setIndex(safeIndex + 1),
          }, t('Next question'))
          : h('button', {
            type: 'submit',
            className: 'bt-q-submit',
            disabled: (total > 1 ? !allReady : !currentReady) || busy || readOnly,
          }, total > 1 ? t('Submit ({answered}/{total})', { answered: answeredCount, total }) : t('Submit')))),
  },
  h('div', { className: 'bt-q-list', role: 'group' },
    options.map((option, optionIndex) => {
      const parsed = parseRecommendedLabel(option.label)
      const selected = draft.selected.includes(option.label)
      return h('button', {
        key: `${option.label}:${optionIndex}`,
        type: 'button',
        className: 'bt-q-opt',
        disabled: busy || readOnly,
        'aria-pressed': selected,
        'aria-keyshortcuts': hints ? keyLetter(optionIndex).toLowerCase() : undefined,
        onClick: () => chooseOption(option.label),
      },
      hints ? h('span', { className: 'bt-key', 'aria-hidden': true }, keyLetter(optionIndex)) : null,
      h('span', { className: 'bt-q-body' },
        h('span', { className: 'bt-q-label dsb-cq-opt-head' },
          h('span', null, parsed.label),
          parsed.recommended ? h('span', { className: 'dsb-cq-rec' }, t('Recommended')) : null),
        option.description ? h('span', { className: 'bt-q-desc' }, option.description) : null),
      selected ? h('span', { className: 'bt-q-check', title: t('Selected') }, h(CheckIcon)) : null)
    }),
    h('label', {
      key: 'own',
      className: options.length > 0 ? 'bt-q-opt bt-q-ownrow' : 'dsb-cq-free',
      'data-filled': draft.custom.trim() !== '' ? '' : undefined,
    },
    options.length > 0 && hints && ownLetter ? h('span', { className: 'bt-key', 'aria-hidden': true }, ownLetter) : null,
    h('span', { className: 'bt-q-body' },
      h('textarea', {
        ref: ownRef,
        rows: 1,
        value: draft.custom,
        readOnly: busy || readOnly,
        disabled: readOnly,
        autoComplete: 'off',
        spellCheck: false,
        className: 'bt-q-input',
        'aria-label': t('Your own answer'),
        placeholder: t('Type your own answer'),
        'aria-keyshortcuts': options.length > 0 && hints ? ownLetter?.toLowerCase() : undefined,
        onChange: (event) => {
          if (busy || readOnly) return
          const value = event.target.value
          setEdited(true)
          noteCustomDraft(question, safeIndex, value)
          updateDraft(safeIndex, cur => ({
            ...cur,
            skipped: false,
            custom: value,
            selected: !multi && value.trim() !== '' ? [] : cur.selected,
          }))
        },
        onKeyDown: (event) => {
          if (event.key !== 'Enter' || event.shiftKey || isImeComposing(event)) return
          const modEnter = event.metaKey || event.ctrlKey
          if (!enterToSend && !modEnter) return
          event.preventDefault()
          handleCustomSubmit()
        },
      })))),
  error ? h('p', { className: 'dsb-cq-error', role: 'alert' }, error) : null)
}

const NO_CONN_HOOK = selector => selector({ status: 'connected' })

export function ClassicQuestionDock({ sessionId, useUserQuestions, useRoster, useConnection = NO_CONN_HOOK, actions, readOnly = false }) {
  const list = useUserQuestions?.(items => (Array.isArray(items) ? items : [])) ?? []
  const enterToSend = useRoster(state => sendsOnEnter(state.prefs))
  const connected = useConnection(state => (state?.status ?? 'connected') === 'connected')
  useEffect(() => {
    // Do not wipe in-progress answers on transient disconnects when the feed drops `list` temporarily.
    if (!connected || classicQuestionProgress.size === 0) return
    const activeKeys = new Set(list.map(questionProgressKey).filter(Boolean))
    for (const key of classicQuestionProgress.keys()) {
      if (!activeKeys.has(key)) classicQuestionProgress.delete(key)
    }
  }, [list, connected])
  const entry = useMemo(
    () => list.find(item => item?.sessionId === sessionId && item.kind !== 'plan-review'),
    [list, sessionId],
  )
  if (!entry) return null
  return h(ClassicQuestionCard, { key: questionProgressKey(entry), entry, enterToSend, readOnly, actions })
}

function ClassicPlanReviewCard({ entry, enterToSend, readOnly, actions }) {
  const question = Array.isArray(entry?.questions) ? entry.questions[0] : undefined
  const planMarkdown = typeof question?.detail === 'string' ? question.detail : ''
  const title = extractPlanHeading(planMarkdown) || t('Plan review')
  const bodyMarkdown = stripPlanHeading(planMarkdown, title)
  const planOptions = normalizeOptions(question)
  const approveLabel = question?.intent?.approve ?? planOptions[0]?.label ?? 'Approve'
  const keepLabel = planOptions.find(opt => opt.label !== approveLabel)?.label ?? 'Keep planning'
  const stableKey = questionProgressKey(entry)

  const [expanded, setExpanded] = useState(false)
  const [askingChanges, setAskingChanges] = useState(false)
  const [feedback, setFeedback] = useState('')
  const [copied, setCopied] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const feedbackRef = useRef(null)
  const titleId = useId()

  useEffect(() => {
    setExpanded(false)
    setAskingChanges(false)
    setFeedback('')
    setCopied(false)
    setBusy(false)
    setError('')
  }, [stableKey])

  useEffect(() => {
    if (askingChanges) feedbackRef.current?.focus?.()
  }, [askingChanges])

  // Coordinate Escape through the shared overlay stack so cancelling feedback
  // never closes drawers or panels behind the plan card.
  useEscape(() => {
    if (!busy) {
      setAskingChanges(false)
      setError('')
    }
  }, askingChanges, { priority: 20 })

  if (!question) return null

  const approve = async () => {
    if (busy || readOnly) return
    setBusy(true)
    setError('')
    try {
      await actions.answerUserQuestion(entry.sessionId, entry.id, [{ id: question.id, selected: [approveLabel] }])
    } catch (failure) {
      setError(failure?.message ?? t('Couldn’t submit answer'))
      setBusy(false)
    }
  }

  const requestChanges = async () => {
    if (busy || readOnly) return
    const trimmed = feedback.trim()
    setBusy(true)
    setError('')
    try {
      await actions.answerUserQuestion(entry.sessionId, entry.id, [{
        id: question.id,
        selected: [keepLabel],
        ...(trimmed !== '' ? { custom: trimmed } : {}),
      }])
    } catch (failure) {
      setError(failure?.message ?? t('Couldn’t submit answer'))
      setBusy(false)
    }
  }

  const dismiss = async () => {
    if (busy || readOnly || entry.mode === 'continued') return
    setBusy(true)
    setError('')
    try {
      await actions.dismissUserQuestion(entry.sessionId, entry.id)
    } catch (failure) {
      setError(failure?.message ?? t('Couldn’t dismiss question'))
      setBusy(false)
    }
  }

  const copyPlan = async () => {
    const ok = await writeClipboard(planMarkdown)
    if (ok) {
      setCopied(true)
      setTimeout(() => setCopied(false), 1800)
    }
  }

  const canOpenInPanel = Boolean(planMarkdown && typeof actions?.openMarkdownPreview === 'function')
  const openInPanel = () => {
    if (!canOpenInPanel) return
    actions.openMarkdownPreview({
      id: `plan:${stableKey || entry.id || title}`,
      title,
      content: planMarkdown,
      sessionId: entry.sessionId,
    })
  }

  return h(ActionCard, {
    mode: 'dock',
    wrap: false,
    className: 'dsb-plan-review',
    titleId,
    busy,
    dataAttrs: { 'data-plan-review': '' },
    header: h('div', { className: 'dsb-plan-review-head' },
      h('span', { className: 'dsb-plan-review-ico', 'aria-hidden': true }, h(PlanModeIcon)),
      h('div', { className: 'dsb-plan-review-titles' },
        h('h3', { id: titleId, className: 'dsb-plan-review-title' }, title),
        h('span', { className: 'dsb-plan-badge', 'data-tone': 'pending' }, t('Pending review'))),
      h('div', { className: 'dsb-plan-review-tools' },
        canOpenInPanel ? h('button', {
          type: 'button',
          className: 'bt-q-x',
          'data-plan-open-panel': '',
          'aria-label': t('Open in panel'),
          title: t('Open in panel'),
          onClick: openInPanel,
        }, h(SidebarIcon)) : null,
        planMarkdown ? h('button', {
          type: 'button',
          className: 'bt-q-x',
          'aria-label': copied ? t('Copied') : t('Copy plan'),
          title: copied ? t('Copied') : t('Copy plan'),
          onClick: () => { void copyPlan() },
        }, copied ? h(CheckIcon) : h(CopyIcon)) : null,
        bodyMarkdown ? h('button', {
          type: 'button',
          className: 'bt-q-x',
          'aria-label': expanded ? t('Collapse plan') : t('Show full plan'),
          title: expanded ? t('Collapse plan') : t('Show full plan'),
          'aria-expanded': expanded,
          onClick: () => setExpanded(value => !value),
        }, expanded ? h(ChevronUpIcon) : h(ChevronDownIcon)) : null,
        entry.mode !== 'continued' ? h('button', {
          type: 'button',
          className: 'bt-q-x',
          'aria-label': t('Dismiss'),
          title: t('Dismiss'),
          disabled: busy || readOnly,
          onClick: () => { void dismiss() },
        }, h(CloseIcon)) : null)),
    footer: h('div', { className: 'bt-q-foot dsb-plan-review-foot' },
      askingChanges
        ? h(Fragment, null,
          h('button', {
            type: 'button',
            className: 'bt-q-btn',
            disabled: busy,
            onClick: () => { setAskingChanges(false); setError('') },
          }, t('Cancel')),
          h('button', {
            type: 'button',
            className: 'bt-q-submit',
            disabled: busy || readOnly,
            onClick: () => { void requestChanges() },
          }, t('Send feedback')))
        : h(Fragment, null,
          h('button', {
            type: 'button',
            className: 'bt-q-btn',
            disabled: busy || readOnly,
            onClick: () => setAskingChanges(true),
          }, t('Ask for changes')),
          h('button', {
            type: 'button',
            className: 'bt-q-submit',
            disabled: busy || readOnly,
            onClick: () => { void approve() },
          }, t('Approve')))),
  },
  bodyMarkdown ? h('div', {
    className: 'dsb-plan-review-body',
    'data-expanded': expanded ? '' : undefined,
  }, h(MarkdownText, { text: bodyMarkdown })) : null,
  askingChanges ? h('div', { className: 'dsb-plan-feedback' },
    h('textarea', {
      ref: feedbackRef,
      rows: 2,
      value: feedback,
      disabled: busy || readOnly,
      className: 'dsb-plan-feedback-input',
      'aria-label': t('Describe the changes you want…'),
      placeholder: t('Describe the changes you want…'),
      onChange: event => { setFeedback(event.target.value); setError('') },
      onKeyDown: (event) => {
        if (event.key !== 'Enter' || event.shiftKey || isImeComposing(event)) return
        const modEnter = event.metaKey || event.ctrlKey
        if (!enterToSend && !modEnter) return
        event.preventDefault()
        void requestChanges()
      },
    })) : null,
  error ? h('p', { className: 'dsb-cq-error', role: 'alert' }, error) : null)
}

export function ClassicPlanReviewDock({ sessionId, useUserQuestions, useRoster, actions, readOnly = false }) {
  const list = useUserQuestions?.(items => (Array.isArray(items) ? items : [])) ?? []
  const enterToSend = useRoster(state => sendsOnEnter(state.prefs))
  const entry = useMemo(
    () => list.find(item => item?.sessionId === sessionId && item.kind === 'plan-review'),
    [list, sessionId],
  )
  if (!entry) return null
  return h(ClassicPlanReviewCard, { key: questionProgressKey(entry), entry, enterToSend, readOnly, actions })
}
