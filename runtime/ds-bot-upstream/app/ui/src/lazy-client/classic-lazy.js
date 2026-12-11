// Desktop-only lazy wrappers for Classic Agent UI modules so Bot-mode cold start never
// downloads or parses classic-sidebar, classic-controls, classic-questions, or tool views.
import { createElement as h, Suspense, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { probeClassicPlan, probeClassicQuestion } from '../../../../ds-bot/src/client/request-registry.js'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const loadClassicFeedbackStateChunk = createChunkLoader(
  () => import('../classic-feedback-state.js'),
  /\/classic-feedback-state(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)
let cachedFeedbackState = null
let inflightFeedbackState = null
function loadClassicFeedbackState() {
  if (cachedFeedbackState) return Promise.resolve(cachedFeedbackState)
  if (!inflightFeedbackState) {
    inflightFeedbackState = loadClassicFeedbackStateChunk(0)
      .catch(() => loadClassicFeedbackStateChunk(1))
      .then((mod) => { cachedFeedbackState = mod; return mod })
      .finally(() => { inflightFeedbackState = null })
  }
  return inflightFeedbackState
}

export function useSessionFeedback(sessionId, enabled) {
  const [available, setAvailable] = useState(false)
  const [items, setItems] = useState(() => new Map())
  const [pendingIds, setPendingIds] = useState(() => new Set())
  const itemsRef = useRef(items)
  itemsRef.current = items
  const queuesRef = useRef(new Map())
  const sessionRef = useRef(sessionId)
  sessionRef.current = sessionId

  useEffect(() => {
    setItems(new Map())
    setPendingIds(new Set())
    queuesRef.current.clear()
    if (!enabled || !sessionId) {
      setAvailable(false)
      return undefined
    }
    let alive = true
    void loadClassicFeedbackState()
      .then(mod => mod.listSessionFeedbackRpc(sessionId))
      .then((res) => {
        if (!alive) return
        setAvailable(res.available)
        setItems(res.items)
      })
      .catch(() => { if (alive) setAvailable(false) })
    return () => { alive = false }
  }, [sessionId, enabled])

  const enqueue = useCallback((messageId, fn) => {
    const prev = queuesRef.current.get(messageId) ?? Promise.resolve()
    const run = prev.catch(() => {}).then(async () => {
      setPendingIds(set => new Set(set).add(messageId))
      try {
        return await fn()
      } finally {
        if (sessionRef.current === sessionId) {
          setPendingIds((set) => {
            const next = new Set(set)
            next.delete(messageId)
            return next
          })
        }
      }
    })
    queuesRef.current.set(messageId, run)
    return run
  }, [sessionId])

  const submit = useCallback((messageId, payload) => enqueue(messageId, async () => {
    const mod = await loadClassicFeedbackState()
    const current = itemsRef.current.get(messageId) ?? null
    const outcome = await mod.submitSessionFeedbackRpc(sessionId, messageId, payload, current)
    if (sessionRef.current !== sessionId) return { ok: false, stale: true }
    if (outcome.ok && outcome.item) {
      setItems((prev) => { const next = new Map(prev); next.set(messageId, outcome.item); return next })
    } else if (outcome.code === 'version-conflict') {
      setItems((prev) => {
        const next = new Map(prev)
        if (outcome.current) next.set(messageId, outcome.current)
        else next.delete(messageId)
        return next
      })
    }
    return outcome
  }), [sessionId, enqueue])

  const retract = useCallback((messageId) => enqueue(messageId, async () => {
    const mod = await loadClassicFeedbackState()
    const current = itemsRef.current.get(messageId) ?? null
    const outcome = await mod.retractSessionFeedbackRpc(sessionId, messageId, current)
    if (sessionRef.current !== sessionId) return { ok: false, stale: true }
    if (outcome.ok && outcome.absent) {
      setItems((prev) => { const next = new Map(prev); next.delete(messageId); return next })
    } else if (outcome.code === 'version-conflict') {
      setItems((prev) => {
        const next = new Map(prev)
        if (outcome.current) next.set(messageId, outcome.current)
        else next.delete(messageId)
        return next
      })
    }
    return outcome
  }), [sessionId, enqueue])

  return useMemo(
    () => ({ available, items, pendingIds, submit, retract }),
    [available, items, pendingIds, submit, retract],
  )
}

const loadClassicSidebar = createChunkLoader(
  () => import('../classic-sidebar.js'),
  /\/classic-sidebar(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)
const loadClassicControls = createChunkLoader(
  () => import('../classic-controls.js'),
  /\/classic-controls(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)
const loadClassicQuestions = createChunkLoader(
  () => import('../classic-questions.js'),
  /\/classic-questions(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)
const loadClassicSessionUi = createChunkLoader(
  () => import('../classic-session-ui.js'),
  /\/classic-session-ui(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)
const loadClassicFeedback = createChunkLoader(
  () => import('../classic-feedback.js'),
  /\/classic-feedback(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)
const loadClassicGoalIsland = createChunkLoader(
  () => import('../classic-goal-island.js'),
  /\/classic-goal-island(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)
const loadSubagentViewer = createChunkLoader(
  () => import('../subagent-viewer.js'),
  /\/subagent-viewer(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)
const loadComputerToolView = createChunkLoader(
  () => import('../browser-computer-tool-views.js'),
  /\/browser-computer-tool-views(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

const LazyClassicSidebar = createRetryableLazy(loadClassicSidebar, m => m.ClassicSidebar)
const LazyClassicHeader = createRetryableLazy(loadClassicSidebar, m => m.ClassicHeader)
const LazyAgentEmptyHero = createRetryableLazy(loadClassicSidebar, m => m.AgentEmptyHero)
const LazyClassicControls = createRetryableLazy(loadClassicControls, m => m.ClassicControls)
const LazyContextMeter = createRetryableLazy(loadClassicControls, m => m.ContextMeter)
const LazyClassicPlanReviewTail = createRetryableLazy(loadClassicQuestions, m => m.ClassicPlanReviewTail)
const LazyClassicQuestionTail = createRetryableLazy(loadClassicQuestions, m => m.ClassicQuestionTail)
const LazyClassicSessionBar = createRetryableLazy(loadClassicSessionUi, m => m.ClassicSessionBar)
const LazyClassicPromptTrace = createRetryableLazy(loadClassicSessionUi, m => m.ClassicPromptTrace)
const LazyClassicStatsFooter = createRetryableLazy(loadClassicSessionUi, m => m.ClassicStatsFooter)
const LazyClassicFeedbackActions = createRetryableLazy(loadClassicFeedback, m => m.ClassicFeedbackActions)
const LazyClassicFeedbackDialog = createRetryableLazy(loadClassicFeedback, m => m.ClassicFeedbackDialog)
const LazyClassicSessionFeedbackDialog = createRetryableLazy(loadClassicFeedback, m => m.ClassicSessionFeedbackDialog)
const LazyClassicGoalIslandPod = createRetryableLazy(loadClassicGoalIsland, m => m.ClassicGoalIslandPod)
const LazySubagentLineageBar = createRetryableLazy(loadSubagentViewer, m => m.SubagentLineageBar)
const LazySubagentReadOnlyBar = createRetryableLazy(loadSubagentViewer, m => m.SubagentReadOnlyBar)
const LazyComputerToolView = createRetryableLazy(loadComputerToolView, m => m.ComputerToolView)

export const isComputerToolName = name => name === 'cua' || name === 'computer_handoff' || String(name ?? '').startsWith('cua_driver_native__')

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

export function ClassicSidebar(props) {
  return h(Suspense, { fallback: null }, h(LazyClassicSidebar, props))
}
export function ClassicHeader(props) {
  return h(Suspense, { fallback: null }, h(LazyClassicHeader, props))
}
export function AgentEmptyHero(props) {
  return h(Suspense, { fallback: null }, h(LazyAgentEmptyHero, props))
}
export function ClassicControls(props) {
  return h(Suspense, { fallback: null }, h(LazyClassicControls, props))
}
export function ContextMeter(props) {
  const windowTokens = props?.pressure?.contextWindow
  if (!Number.isFinite(windowTokens) || windowTokens <= 0) return null
  if (props?.subtle) {
    const rawUsed = Number.isFinite(props.pressure?.projectedTokens)
      ? props.pressure.projectedTokens
      : (Number.isFinite(props.pressure?.pressureTokens) ? props.pressure.pressureTokens : null)
    const bd = props.breakdown
    const breakdownSum = bd ? (bd.systemTokens ?? 0) + (bd.toolsTokens ?? 0) + (bd.messageTokens ?? 0) : 0
    const used = rawUsed ?? (breakdownSum > 0 ? breakdownSum : 0)
    const pct = Math.min(100, Math.round(Math.max(0, Math.min(1, used / windowTokens)) * 100))
    if (pct < 70) return null
  }
  return h(Suspense, { fallback: null }, h(LazyContextMeter, props))
}
export function ComputerToolView(props) {
  return h(Suspense, { fallback: null }, h(LazyComputerToolView, props))
}
export function ClassicGoalIslandPod(props) {
  if (!props?.goal || props.goal.phase === 'complete') return null
  return h(Suspense, { fallback: null }, h(LazyClassicGoalIslandPod, props))
}
export function ClassicFeedbackActions(props) {
  if (!props?.messageId || props.readOnly) return null
  return h(Suspense, { fallback: null }, h(LazyClassicFeedbackActions, props))
}
export function ClassicFeedbackDialog(props) {
  const everOpenedRef = useRef(false)
  if (props?.draft) everOpenedRef.current = true
  if (!everOpenedRef.current) return null
  return h(Suspense, { fallback: null }, h(LazyClassicFeedbackDialog, props))
}
export function ClassicSessionFeedbackDialog(props) {
  const everOpenedRef = useRef(false)
  if (props?.open) everOpenedRef.current = true
  if (!everOpenedRef.current) return null
  return h(Suspense, { fallback: null }, h(LazyClassicSessionFeedbackDialog, props))
}

export function ClassicPlanReviewTail(props) {
  const { ctx } = props
  const hasPlan = ctx.use.userQuestions(list => probeClassicPlan(list, ctx.sessionId))
  if (!hasPlan) return null
  return h(Suspense, { fallback: null }, h(LazyClassicPlanReviewTail, props))
}
export function ClassicQuestionTail(props) {
  const { ctx } = props
  const hasQuestion = ctx.use.userQuestions(list => probeClassicQuestion(list, ctx.sessionId))
  if (!hasQuestion) return null
  return h(Suspense, { fallback: null }, h(LazyClassicQuestionTail, props))
}

export function useClassicTab() {
  const id = useId()
  const [tab, setTab] = useState('conversation')
  return {
    id,
    tab,
    setTab,
    panelProps: panel => ({
      id: `${id}-panel-${panel}`,
      role: 'tabpanel',
      'aria-labelledby': `${id}-tab-${panel}`,
    }),
  }
}
export function ClassicSessionBar(props) {
  return h(Suspense, { fallback: null }, h(LazyClassicSessionBar, props))
}
export function ClassicPromptTrace(props) {
  const everOpenedRef = useRef(false)
  if (props?.active) everOpenedRef.current = true
  if (!everOpenedRef.current) return null
  return h(Suspense, { fallback: null }, h(LazyClassicPromptTrace, props))
}
export function ClassicStatsFooter(props) {
  return h(Suspense, { fallback: null }, h(LazyClassicStatsFooter, props))
}
export function SubagentLineageBar(props) {
  if (!Array.isArray(props?.stack) || props.stack.length === 0) return null
  return h(Suspense, { fallback: null }, h(LazySubagentLineageBar, props))
}
export function SubagentReadOnlyBar(props) {
  return h(Suspense, { fallback: null }, h(LazySubagentReadOnlyBar, props))
}
