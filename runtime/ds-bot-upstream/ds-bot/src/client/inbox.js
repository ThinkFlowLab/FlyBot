// The inbox: one place for everything across Bots and group chats that waits on the
// user. The host derives the list (src/host/inbox.js) and every surface reads it: the
// sidebar trigger beside New…, this page, the sidebar's marks and the notifications.
// Each waiting item pairs a quiet attribution eyebrow with the chat's own canonical
// ViewCard in a single column so the user can triage top-to-bottom with zero nested boxes.
import { createElement as h, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useOptionKeys as useBlueprintOptionKeys } from '../deep-view/option-keys.js'
import { BotAvatar, RoomAvatar } from './mark.js'
import { SPRING_POP, SPRING_SHAPE, SPRING_TRAIL, Segmented, reducedMotion, spring } from './motion.js'
import { Collapse } from './ui/popover.js'
import { DeepView } from './ui/deep-view.js'
import { useOptionKeys } from './ui/deep-view-blocks.js'
import { Dialog } from './ui/dialog.js'
import { CheckIcon, ChevronRightIcon, CloseIcon } from './icons.js'
import { Elapsed } from './cells.js'
import { ApprovalCard, ComputerAppApprovalCard } from './member-status.js'
import { PendingQuestion } from './questions.js'
import { PendingView } from './widget-cell.js'
import { SecretCard } from './secret-card.js'
import { ConnectorCard, MailSendCard } from './connectors.js'
import { PendingHandoff } from './handoff-card.js'
import { PendingComputerHandoff } from './computer.js'
import { ProposalCard } from './learning-card.js'
import { sendsOnEnter } from './enter-key.js'
import { currentPart, previewOf } from './text.js'
import { t } from './i18n.js'
import { INBOX_SECTIONS, inboxSummary, inboxTag } from './inbox-text.js'
import { InboxEntry, InboxIcon, inboxItems, isInboxOnlySecret, secretRequestOf, waitLineOf, waitsOf } from './inbox-summary.js'

export { InboxEntry, InboxIcon, inboxItems, waitLineOf, waitsOf }

const NONE = []
const useNothing = () => undefined
const noop = () => {}
const DEFAULT_OUTCOME = Object.freeze({ tone: 'ok', label: 'Handled' })
// Kinds whose card either holds sensitive inputs (secret: masked values / plaintext op://)
// or self-collapses to empty/hidden as soon as answered (question, view, handoff).
// Unmounting them on lock while holding the measured body height protects secret inputs
// and avoids leaving a blank padded frame during the settle beat.
const SCRUB_ON_LOCK = new Set(['secret', 'question', 'view', 'handoff'])

function outcomeOf(kind, choice) {
  if (kind === 'approval') {
    if (choice === 'allow') return { tone: 'ok', label: 'Approved once' }
    if (choice === 'always') return { tone: 'ok', label: 'Approved' }
    if (choice === 'reject') return { tone: 'reject', label: 'Rejected' }
  }
  if (kind === 'computer') {
    if (choice === 'once') return { tone: 'ok', label: 'Approved once' }
    if (choice === 'always' || choice === 'full') return { tone: 'ok', label: 'Approved' }
    if (choice === 'deny') return { tone: 'reject', label: 'Rejected' }
  }
  return DEFAULT_OUTCOME
}

// While the inbox covers the chat and stacks multiple items in one view, bare
// document-wide option letters (A/B/C) would be ambiguous across cards or could
// answer a covered chat behind the inbox. Holding two leases on the shared
// useOptionKeys registry keeps its count >= 2 so neither hints nor listeners fire
// (without calling preventDefault on letter keys) until the inbox unmounts.
function OptionKeyGuard() {
  const emptyRef = useRef(null)
  useOptionKeys(1, noop, emptyRef)
  useOptionKeys(1, noop, emptyRef)
  useBlueprintOptionKeys(1, noop, emptyRef)
  useBlueprintOptionKeys(1, noop, emptyRef)
  return null
}

// Resolve the live backing payload for an item so header link logic and body rendering
// share one source of truth, and TriageCard can hold the last resolved payload steady
// across async store updates (work/computer updating before roster) and the settle beat.
function resolvePayload(item, bot, roster, hooks) {
  switch (item.kind) {
    case 'approval': return bot ? (hooks.approvals.find(entry => entry.id === item.ref) ?? null) : null
    case 'computer': return bot ? (hooks.asks[item.ref] ?? null) : null
    case 'question': {
      const card = roster.questions?.[item.sessionId]
      return card && (card.id === undefined || String(card.id) === String(item.ref)) ? card : null
    }
    case 'view': {
      const card = roster.views?.[item.sessionId]
      return card && (card.id === undefined || String(card.id) === String(item.ref)) ? card : null
    }
    case 'secret': return bot ? (secretRequestOf(roster, item) ?? null) : null
    case 'connector': return bot ? ((roster.connectorRequests?.[item.botId] ?? NONE).find(entry => entry.id === item.ref) ?? null) : null
    case 'mail': return bot ? ((roster.mailRequests?.[item.botId] ?? NONE).find(entry => entry.id === item.ref) ?? null) : null
    case 'handoff': {
      if (!bot) return null
      if (item.surface === 'computer') {
        const hold = hooks.computerHolds[item.botId]
        return hold && String(hold.id ?? item.botId) === String(item.ref) ? hold : null
      }
      const hold = hooks.browserHolds[item.botId]
      return hold && hold.callId !== undefined && String(hold.callId) === String(item.ref) ? hold : null
    }
    case 'room-paused':
    case 'blocked': return true
    case 'learning': return (roster.learning?.[item.botId] ?? NONE).find(entry => entry.id === item.ref) ?? null
    default: return null
  }
}

// A card asked in a group lives in that group's chat, not in the member's own.
function openItem(item, actions) {
  if (item.roomId !== undefined) {
    actions.openSession(item.roomId)
    actions.closeInbox?.()
    if (item.kind === 'approval' || item.kind === 'computer') actions.openApproval?.(item.roomId)
    else if (item.kind === 'goal') actions.openGoal?.(item.roomId)
  } else if (item.botId !== undefined) {
    actions.openSession(item.botId)
    actions.closeInbox?.()
  } else {
    actions.closeInbox?.()
  }
}

function ItemAvatar({ item, bot, room, roster, size = 20 }) {
  if (bot && !(item.kind === 'room-paused' || item.kind === 'goal')) {
    return h(BotAvatar, { bot, size, badge: false, live: false })
  }
  if (room) return h(RoomAvatar, { room, roster, size })
  return h('span', { className: 'bt-ib-noface', style: { width: size, height: size } })
}

// The chat's own canonical ViewCard rendered directly beneath the item's eyebrow.
function ItemBody({ item, bot, payload, locked, summary, roster, actions, hooks, onOutcome }) {
  const [busy, setBusy] = useState(false)
  const inFlightRef = useRef(null)
  // An approval answer rethrows so its card frees the buttons and shows the error;
  // other actions report it. Record the semantic outcome before calling the action
  // because host pull callbacks settle roster synchronously before the promise returns.
  const run = (make, { rethrow = false, outcome } = {}) => {
    if (inFlightRef.current) return inFlightRef.current
    if (locked) return undefined
    setBusy(true)
    const token = outcome ? Symbol('outcome') : null
    if (outcome) onOutcome?.(item.id, outcome, token)
    const pending = Promise.resolve().then(make)
      .catch((error) => {
        if (outcome) onOutcome?.(item.id, null, token)
        if (rethrow) throw error
        actions.reportError?.(error, 'inbox')
      })
      .finally(() => { inFlightRef.current = null; setBusy(false) })
    inFlightRef.current = pending
    return pending
  }
  const open = () => openItem(item, actions)
  const compact = (label, onClick, { disabled = false, primary = true, dotTone = null, secondary = null } = {}) => h(DeepView, {
    as: 'div',
    className: 'bt-ib-compact-card',
    ariaLabel: summary || undefined,
    header: h('div', { className: 'bt-ib-compact' },
      dotTone ? h('span', { className: 'bt-card-dot bt-ib-compact-dot', 'data-tone': dotTone, 'aria-hidden': true }) : null,
      h('span', { className: 'bt-ib-compact-text' }, summary),
      secondary
        ? h('span', { className: 'bt-ib-actions' },
            h('button', { type: 'button', className: 'bt-q-btn bt-ib-btn', disabled: (secondary.disabled ?? disabled) || locked, onClick: secondary.onClick }, t(secondary.label)),
            h('button', { type: 'button', className: primary ? 'bt-q-submit bt-ib-btn' : 'bt-q-btn bt-ib-btn', disabled: disabled || locked, onClick }, t(label)))
        : h('button', { type: 'button', className: primary ? 'bt-q-submit bt-ib-btn' : 'bt-q-btn bt-ib-btn', disabled: disabled || locked, onClick }, t(label))),
  })
  const openFallback = () => compact('Open in chat', open, { primary: false })
  // Guard synchronous double-clicks on approval buttons (returning the in-flight promise
  // so ApprovalCard keeps its disabled state until settled) and ensure browser/computer
  // takeover dismisses the inbox pane (z 44) before revealing the right panel (z 40).
  const guardedActions = {
    ...actions,
    answerApproval: (id, choice) => run(() => actions.answerApproval(id, choice), { rethrow: true, outcome: outcomeOf('approval', choice) }),
    computerAppAnswer: (id, choice) => run(() => actions.computerAppAnswer(id, choice), { rethrow: true, outcome: outcomeOf('computer', choice) }),
    ...(bot ? {
      openBrowser: (id) => {
        actions.openSession?.(bot.id)
        actions.closeInbox?.()
        return actions.openBrowser?.(id)
      },
      showDetails: (id, tab) => {
        actions.openSession?.(bot.id)
        actions.closeInbox?.()
        return actions.showDetails?.(id, tab)
      },
    } : {}),
  }
  // Keep `readOnly` tied strictly to `roster.readOnly` (not `locked`) so settling an
  // approval never hides its Always-allow button or scope line and shifts card height.
  const readOnly = Boolean(roster?.readOnly)
  switch (item.kind) {
    case 'approval':
      return payload && bot
        ? h(ApprovalCard, { approval: payload, bot, actions: guardedActions, readOnly })
        : openFallback()
    case 'computer':
      return payload && bot
        ? h(ComputerAppApprovalCard, { ask: payload, bot, actions: guardedActions, readOnly })
        : openFallback()
    case 'question':
      return payload ? h(PendingQuestion, { sessionId: item.sessionId, question: payload, actions, inline: true, enterToSend: sendsOnEnter(roster.prefs) }) : openFallback()
    case 'view':
      return payload ? h(PendingView, { sessionId: item.sessionId, view: payload, actions, inline: true }) : openFallback()
    case 'secret':
      return payload && bot ? h(SecretCard, { sessionId: payload.sessionId ?? currentPart(bot), bot, request: payload, roster, actions, inline: true }) : openFallback()
    case 'connector':
      return payload && bot ? h(ConnectorCard, { sessionId: payload.sessionId ?? currentPart(bot), bot, request: payload, roster, actions, inline: true }) : openFallback()
    case 'mail':
      return payload && bot ? h(MailSendCard, { sessionId: payload.sessionId ?? currentPart(bot), bot, request: payload, roster, actions, inline: true }) : openFallback()
    case 'handoff':
      if (!bot || !payload) return openFallback()
      if (item.surface === 'computer') {
        return h(PendingComputerHandoff, { sessionId: item.sessionId ?? currentPart(bot), bot, hold: payload, actions: guardedActions, inline: true })
      }
      return h(PendingHandoff, { sessionId: item.sessionId ?? currentPart(bot), bot, hold: payload, hooks: hooks.browser, actions: guardedActions, inline: true })
    case 'room-paused':
      return compact('Continue', () => { if (!readOnly) void run(() => actions.resumeRoomPause(item.roomId)) }, { disabled: busy || readOnly, dotTone: 'warn' })
    // The chat's own failure card holds every fix (a key, a sign-in, another model).
    // Dismiss clears the notice for one the user chooses not to retry.
    case 'blocked':
      return compact(
        'Retry',
        () => { if (!readOnly) void run(() => actions.resume(item.botId, { sessionId: item.sessionId, roomId: item.roomId })) },
        {
          disabled: busy || readOnly,
          dotTone: 'danger',
          secondary: typeof actions.dismissBlocked === 'function'
            ? {
                label: 'Dismiss',
                disabled: busy || readOnly,
                onClick: () => { if (!readOnly) void run(() => actions.dismissBlocked(item.botId, item.at)) },
              }
            : null,
        },
      )
    case 'learning':
      return payload ? h(ProposalCard, { proposal: payload, actions, onFailure: () => {}, onResolved: () => {} }) : openFallback()
    default:
      return openFallback()
  }
}

function TriageCard({ item, bot, room, livePayload, generation, leavePhase, outcome, onOutcome, entering, roster, actions, hooks, itemRef }) {
  const who = [bot?.name, room?.name].filter(Boolean).join(' · ')
  const summary = inboxSummary(item, t, id => roster.byId?.[id]?.name)
  const cachedRef = useRef({ id: null, value: null })
  const payload = livePayload ?? (cachedRef.current.id === item.id ? cachedRef.current.value : null)
  const stale = livePayload === null && payload !== null
  const gone = leavePhase !== null
  const exiting = leavePhase === 'exiting'
  const settled = gone || (stale && outcome !== undefined)
  const locked = settled || stale
  const detailRef = useRef(null)
  const heightRef = useRef(0)
  const captureHeight = () => {
    if (locked) return
    const hNow = detailRef.current?.offsetHeight ?? 0
    if (hNow > 0) heightRef.current = hNow
  }
  useLayoutEffect(() => {
    if (livePayload !== null) cachedRef.current = { id: item.id, value: livePayload }
  }, [item.id, livePayload])
  useLayoutEffect(() => {
    heightRef.current = 0
  }, [item.id, generation])
  useLayoutEffect(() => {
    const node = detailRef.current
    if (!node) return
    if (!locked && node.offsetHeight > 0) heightRef.current = node.offsetHeight
    if ('inert' in node) node.inert = locked
  }, [locked, generation])
  const scrub = locked && SCRUB_ON_LOCK.has(item.kind)
  const frozenMinHeight = scrub && heightRef.current > 0 ? `${heightRef.current}px` : undefined
  const shownOutcome = outcome ?? DEFAULT_OUTCOME
  const showOpenLink = !locked && !isInboxOnlySecret(roster, item) && livePayload !== null
  return h('div', {
    className: 'bt-ib-slot',
    'data-exiting': exiting || undefined,
    'data-entering': entering || undefined,
  },
  h('div', { className: 'bt-ib-slot-in' },
    h('article', {
      ref: itemRef,
      tabIndex: locked ? undefined : -1,
      className: 'bt-ib-row',
      'data-item-id': item.id,
      'data-gone': gone || undefined,
      'data-settled': settled || undefined,
      'data-exiting': exiting || undefined,
      'data-tone': settled ? shownOutcome.tone : undefined,
    },
    h('div', { className: 'bt-ib-bar' },
      h('span', { className: 'bt-ib-who' },
        h(ItemAvatar, { item, bot, room, roster, size: 18 }),
        who ? h('span', { className: 'bt-ib-name' }, who) : null,
        who ? h('span', { className: 'bt-ib-sep', 'aria-hidden': true }, '·') : null,
        h('span', { className: 'bt-ib-kind', 'data-group': item.group }, t(inboxTag(item))),
        !settled && item.at > 0 ? h('span', { className: 'bt-ib-sep', 'aria-hidden': true }, '·') : null,
        !settled && item.at > 0 ? h(Elapsed, { at: item.at, className: 'bt-ib-time', dot: false }) : null),
      settled
        ? h('span', { className: 'bt-ib-ok', 'data-tone': shownOutcome.tone },
            shownOutcome.tone === 'reject' ? h(CloseIcon) : h(CheckIcon),
            t(shownOutcome.label))
        : showOpenLink
          ? h('button', { type: 'button', className: 'bt-ib-link', onClick: () => openItem(item, actions) },
              t('Open in chat'), h(ChevronRightIcon))
          : null),
    h('div', {
      ref: detailRef,
      className: 'bt-ib-detail',
      'data-locked': locked || undefined,
      'data-scrubbed': scrub || undefined,
      'aria-hidden': locked || undefined,
      style: frozenMinHeight ? { minHeight: frozenMinHeight } : undefined,
      onPointerDownCapture: captureHeight,
      onKeyDownCapture: captureHeight,
    },
    scrub
      ? h(DeepView, {
          settled: true,
          className: 'bt-ib-scrub-card',
          title: summary || who,
          ariaLabel: summary || who,
          dismissed: shownOutcome.tone === 'reject',
        })
      : h(ItemBody, { key: generation, item, bot, payload, locked, summary, roster, actions, hooks, onOutcome })))))
}

// An answered item holds its full height briefly with a clear status pill (and, on
// ok outcomes, a single diagonal specular gleam matching connector/plugin activation)
// so the next card never jumps under the pointer, then collapses in one smooth glide.
const SETTLE_MS = 580
const REDUCED_SETTLE_MS = 320
const EXIT_MS = SPRING_TRAIL.duration
const EXIT_BUFFER_MS = 48
function useLeaving(items, { onSettled, onRestored, onRemoved }) {
  const [gone, setGone] = useState(() => new Map())
  const last = useRef(items)
  const tokenRef = useRef(0)
  const generationsRef = useRef(new Map())
  const orphanedRef = useRef(false)
  // Track live leaving tokens outside React state updaters so React 18/19 automatic
  // batching (which defers setState callbacks inside setTimeout) never skips phase 2.
  const activeTokens = useRef(new Map())
  const timers = useRef(new Map())
  const callbacksRef = useRef({ onSettled, onRestored, onRemoved })
  callbacksRef.current = { onSettled, onRestored, onRemoved }
  const clearFor = (id) => {
    const active = timers.current.get(id)
    if (!active) return
    clearTimeout(active)
    timers.current.delete(id)
  }
  useEffect(() => {
    if (orphanedRef.current) {
      orphanedRef.current = false
      setGone(current => (current.size === 0 ? current : new Map()))
    }
    return () => {
      if (activeTokens.current.size > 0) orphanedRef.current = true
      for (const timer of timers.current.values()) clearTimeout(timer)
      timers.current.clear()
      activeTokens.current.clear()
    }
  }, [])
  const ids = new Set(items.map(item => item.id))
  const leftNow = last.current.filter(item => !ids.has(item.id))
  const backNow = [...gone.keys()].filter(id => ids.has(id))
  const effective = (() => {
    if (backNow.length === 0 && leftNow.length === 0) return gone
    const next = new Map(gone)
    for (const id of backNow) next.delete(id)
    for (const item of leftNow) next.set(item.id, { item, phase: 'settled', token: 0 })
    return next
  })()
  const backSet = backNow.length > 0 ? new Set(backNow) : null
  const generationOf = (id) => (generationsRef.current.get(id) ?? 0) + (backSet?.has(id) ? 1 : 0)
  useEffect(() => {
    const currentIds = new Set(items.map(item => item.id))
    const left = last.current.filter(item => !currentIds.has(item.id))
    last.current = items
    const restored = [...activeTokens.current.keys()].filter(id => currentIds.has(id))
    for (const id of restored) {
      clearFor(id)
      activeTokens.current.delete(id)
      generationsRef.current.set(id, (generationsRef.current.get(id) ?? 0) + 1)
    }
    const entries = left.map((item) => {
      const token = ++tokenRef.current
      clearFor(item.id)
      activeTokens.current.set(item.id, token)
      return { item, phase: 'settled', token }
    })
    if (restored.length > 0 || entries.length > 0) {
      // One that is back (its answer failed or was re-raised) is not leaving any more.
      setGone((current) => {
        const next = new Map(current)
        for (const id of restored) next.delete(id)
        for (const entry of entries) next.set(entry.item.id, entry)
        return next
      })
    }
    for (const id of restored) callbacksRef.current.onRestored?.(id)
    if (entries.length === 0) return
    callbacksRef.current.onSettled?.(entries.map(entry => entry.item))
    const quiet = reducedMotion()
    const settleDelay = quiet ? REDUCED_SETTLE_MS : SETTLE_MS
    const remove = (entry) => {
      if (activeTokens.current.get(entry.item.id) !== entry.token) return
      activeTokens.current.delete(entry.item.id)
      timers.current.delete(entry.item.id)
      generationsRef.current.delete(entry.item.id)
      setGone((current) => {
        if (current.get(entry.item.id)?.token !== entry.token) return current
        const next = new Map(current)
        next.delete(entry.item.id)
        return next
      })
      callbacksRef.current.onRemoved?.(entry.item.id)
    }
    for (const entry of entries) {
      const timer = setTimeout(() => {
        if (activeTokens.current.get(entry.item.id) !== entry.token) return
        if (quiet || reducedMotion()) { remove(entry); return }
        setGone((current) => {
          if (current.get(entry.item.id)?.token !== entry.token) return current
          const next = new Map(current)
          next.set(entry.item.id, { ...entry, phase: 'exiting' })
          return next
        })
        timers.current.set(entry.item.id, setTimeout(() => remove(entry), EXIT_MS + EXIT_BUFFER_MS))
      }, settleDelay)
      timers.current.set(entry.item.id, timer)
    }
  }, [items])
  return { gone: effective, generationOf }
}

function Empty({ text, soft = false }) {
  return h('div', { className: 'bt-ib-empty', 'data-soft': soft || undefined },
    h('span', { className: 'bt-ib-empty-mark', 'aria-hidden': true }, h(InboxIcon, { size: 22 })),
    h('span', { className: 'bt-ib-empty-text' }, text))
}

/**
 * The inbox page over the conversation column. Waiting for you: a single-column batch
 * triage list where every item is directly actionable with one click and zero nested
 * boxes. New replies: unread conversations; clicking opens the chat.
 */
export function InboxPane({ paneLeft, modal, roster, actions, useSessions, useWork, useComputer, useSessionStatus, useBotCompletions, useBrowserHolds, useBrowserTabs, useBrowserPages }) {
  const [tab, setTab] = useState('wait')
  const [who, setWho] = useState('all')
  const [dismissingAll, setDismissingAll] = useState(false)
  const dismissingAllRef = useRef(false)
  const paneRef = useRef(null)
  const stageRef = useRef(null)
  const pillsSlotRef = useRef(null)
  const refs = useRef(new Map())
  const readOnly = Boolean(roster?.readOnly)
  const lastFocusedIdRef = useRef(null)
  const hadPayloadRef = useRef(new Set())
  const outcomesRef = useRef(new Map())
  const activeGoneRef = useRef(new Set())
  const [, bumpOutcomes] = useState(0)
  const [announcement, setAnnouncement] = useState('')
  const announceTickRef = useRef(0)
  const bornLiveRef = useRef(new Set())
  const seenRef = useRef(null)
  const sourceOrderRef = useRef([])
  const rosterRef = useRef(roster)
  rosterRef.current = roster
  const onOutcome = useCallback((id, outcome, token) => {
    if (outcome) {
      outcomesRef.current.set(id, { value: outcome, token })
      return
    }
    if (activeGoneRef.current.has(id)) return
    const current = outcomesRef.current.get(id)
    if (!current || (token !== undefined && current.token !== token)) return
    outcomesRef.current.delete(id)
    bumpOutcomes(n => n + 1)
  }, [])
  const onSettled = useCallback((settledItems) => {
    if (settledItems.length === 0) return
    const snap = rosterRef.current
    const pad = (++announceTickRef.current % 2) === 1 ? '\u200B' : ''
    if (settledItems.length === 1) {
      const [item] = settledItems
      const label = outcomesRef.current.get(item.id)?.value?.label ?? DEFAULT_OUTCOME.label
      const whoLabel = [
        item.botId === undefined ? undefined : snap.byId?.[item.botId]?.name,
        item.roomId === undefined ? undefined : snap.roomsById?.[item.roomId]?.name,
      ].filter(Boolean).join(' · ')
      const line = whoLabel ? `${whoLabel} · ${t(label)}` : t(label)
      setAnnouncement(`${line}${pad}`)
    } else {
      setAnnouncement(`${settledItems.length} · ${t('Handled')}${pad}`)
    }
  }, [])
  const onRestored = useCallback((id) => {
    outcomesRef.current.delete(id)
    bornLiveRef.current.delete(id)
  }, [])
  const onRemoved = useCallback((id) => {
    outcomesRef.current.delete(id)
    bornLiveRef.current.delete(id)
    hadPayloadRef.current.delete(id)
    seenRef.current?.ids.delete(id)
  }, [])

  useEffect(() => {
    const opener = typeof document !== 'undefined' ? document.activeElement : null
    paneRef.current?.focus?.({ preventScroll: true })
    return () => {
      if (typeof document === 'undefined' || !opener || typeof opener.focus !== 'function' || opener.isConnected === false) return
      const active = document.activeElement
      if (!active || active === document.body || paneRef.current?.contains?.(active)) {
        opener.focus({ preventScroll: true })
      }
    }
  }, [])

  const items = inboxItems(roster)
  const { gone, generationOf } = useLeaving(items, { onSettled, onRestored, onRemoved })
  activeGoneRef.current = new Set(gone.keys())
  const approvals = (useWork ?? useNothing)(work => work?.approvals) ?? NONE
  const asks = (useComputer ?? useNothing)(computer => computer?.asks) ?? {}
  const computerHolds = (useComputer ?? useNothing)(computer => computer?.holds) ?? {}
  const browserHolds = (useBrowserHolds ?? useNothing)(holds => holds) ?? {}
  const hooks = { approvals, asks, computerHolds, browserHolds, browser: { useBrowserTabs, useBrowserPages } }

  const visible = [...items, ...[...gone.values()].map(entry => entry.item)]
    .filter((item, index, all) => all.findIndex(other => other.id === item.id) === index)
  const rawSources = []
  for (const item of visible) {
    for (const id of [item.roomId, item.roomId === undefined ? item.botId : undefined]) {
      if (id !== undefined && !rawSources.includes(id)) rawSources.push(id)
    }
  }
  const rawSourceSet = new Set(rawSources)
  // Keep filter pill order stable while an item is settling/exiting so the answered
  // Bot's pill does not jump to the far right before disappearing.
  const sources = [
    ...sourceOrderRef.current.filter(id => rawSourceSet.has(id)),
    ...rawSources.filter(id => !sourceOrderRef.current.includes(id)),
  ]
  const sourcesKey = sources.join('\u0000')
  useEffect(() => { sourceOrderRef.current = sources }, [sourcesKey])
  // Reset a depleted filter synchronously during render so the empty state never flashes
  // for one frame before the effect restores `who` to 'all'.
  const activeWho = who !== 'all' && !sources.includes(who) ? 'all' : who
  const shown = visible.filter(item => activeWho === 'all' || item.botId === activeWho || item.roomId === activeWho)
  const scopeKey = `${tab}\u0000${activeWho}`
  const scopeChanged = seenRef.current === null || seenRef.current.scope !== scopeKey
  const freshIds = scopeChanged ? NONE : items.filter(item => !seenRef.current.ids.has(item.id)).map(item => item.id)
  const freshKey = freshIds.join('\u0000')
  const itemsKey = items.map(item => item.id).join('\u0000')
  useEffect(() => {
    if (seenRef.current === null || seenRef.current.scope !== scopeKey) {
      seenRef.current = { scope: scopeKey, ids: new Set(items.map(item => item.id)) }
      bornLiveRef.current.clear()
      return
    }
    for (const id of freshIds) {
      seenRef.current.ids.add(id)
      bornLiveRef.current.add(id)
    }
  }, [scopeKey, freshKey, itemsKey])
  const prevWhoRef = useRef({ tab, who: activeWho })
  useLayoutEffect(() => {
    const prev = prevWhoRef.current
    prevWhoRef.current = { tab, who: activeWho }
    if (prev.tab !== tab || prev.who === activeWho || reducedMotion()) return
    stageRef.current?.animate?.([{ opacity: 0.68 }, { opacity: 1 }], { duration: 140, easing: 'ease-out' })
  }, [tab, activeWho])
  const nameOf = id => roster.byId?.[id]?.name ?? roster.roomsById?.[id]?.name ?? ''
  useEffect(() => { if (who !== 'all' && !sources.includes(who)) setWho('all') }, [who, sourcesKey])

  // Conversations with replies not read yet: a Bot's own chat, or a group chat. A Bot's
  // chat reads the window's completions (bot-completions.js leaves out exchanges the user
  // does not see) where it has them, else the Session's own status.
  const completedBots = (useBotCompletions ?? useNothing)(map => Object.keys(map ?? {}).filter(id => map[id] === true).sort().join('|'))
  const statusBots = (useSessionStatus ?? useNothing)(map => (roster.bots ?? []).map(bot => currentPart(bot)).filter(id => map?.get?.(id)?.completionUnread === true).join('|'))
  const botUnread = (useBotCompletions ? completedBots : statusBots) ?? ''
  const roomUnread = (useSessionStatus ?? useNothing)(map => (roster.rooms ?? []).filter(room => map?.get?.(room.sessionId ?? room.id)?.completionUnread === true).map(room => room.id).join('|')) ?? ''
  const unreadParts = new Set(botUnread.split('|').filter(Boolean))
  const unreadRoomIds = roomUnread.split('|').filter(Boolean)
  const roomMetaKey = (useSessions ?? useNothing)(list => unreadRoomIds.map((id) => {
    const room = roster.roomsById?.[id]
    if (!room) return ''
    const part = room.sessionId ?? room.id
    return `${id}\u0000${list?.byId?.[part]?.updatedAt ?? 0}\u0000${previewOf(list, part)}`
  }).join('\u0001')) ?? ''
  const roomMeta = new Map(roomMetaKey ? roomMetaKey.split('\u0001').filter(Boolean).map((entry) => {
    const [id, at, preview] = entry.split('\u0000')
    return [id, { at: Number(at) || 0, preview: preview ?? '' }]
  }) : [])
  const replies = [
    ...(roster.bots ?? []).filter(bot => unreadParts.has(currentPart(bot))).map(bot => ({ id: bot.id, bot, at: bot.lastAt ?? 0, preview: bot.preview })),
    ...unreadRoomIds.map(id => roster.roomsById?.[id]).filter(Boolean).map((room) => {
      const meta = roomMeta.get(room.id)
      return { id: room.id, room, at: room.lastAt || meta?.at || 0, preview: room.preview || meta?.preview || '' }
    }),
  ].sort((a, b) => b.at - a.at)

  const sections = INBOX_SECTIONS.map(([group, title]) => {
    const rows = shown.filter(item => item.group === group).sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1))
    return { group, title, rows }
  }).filter(section => section.rows.length > 0)

  const orderedRows = sections.flatMap(section => section.rows)
  const payloadById = new Map()
  const lockedIds = new Set()
  for (const item of orderedRows) {
    const bot = item.botId === undefined ? undefined : roster.byId?.[item.botId]
    const livePayload = resolvePayload(item, bot, roster, hooks)
    payloadById.set(item.id, livePayload)
    if (gone.has(item.id) || (livePayload === null && hadPayloadRef.current.has(item.id))) {
      lockedIds.add(item.id)
    }
  }
  const payloadIdsKey = orderedRows.filter(item => payloadById.get(item.id) !== null).map(item => item.id).join('\u0000')
  useLayoutEffect(() => {
    for (const item of orderedRows) {
      if (payloadById.get(item.id) !== null) hadPayloadRef.current.add(item.id)
    }
  }, [payloadIdsKey])
  const lockedKey = [...lockedIds].join('\u0000')
  // Keep focus inside the inbox when the focused card locks (inert, disabled button, or
  // removed tabIndex). Track lastFocusedId via onFocusCapture because child effects and
  // commit-time button disabling trigger browser focus fixup back to document.body first.
  useLayoutEffect(() => {
    if (tab !== 'wait' || typeof document === 'undefined') return
    const active = document.activeElement
    const bodyReset = !active || active === document.body
    const settledIndex = orderedRows.findIndex((item) => {
      if (!lockedIds.has(item.id)) return false
      if (bodyReset) return lastFocusedIdRef.current === item.id
      const node = refs.current.get(item.id)
      return node === active || Boolean(node?.contains?.(active))
    })
    if (settledIndex === -1) return
    const after = orderedRows.slice(settledIndex + 1).find(item => !lockedIds.has(item.id))
    const before = orderedRows.slice(0, settledIndex).reverse().find(item => !lockedIds.has(item.id))
    const nextItem = after ?? before ?? null
    lastFocusedIdRef.current = nextItem ? nextItem.id : null
    const target = nextItem ? refs.current.get(nextItem.id) : paneRef.current
    target?.focus?.({ preventScroll: true })
  }, [tab, lockedKey])

  const onFocusCapture = (event) => {
    const row = typeof event.target?.closest === 'function' ? event.target.closest('.bt-ib-row[data-item-id]') : null
    lastFocusedIdRef.current = row?.getAttribute?.('data-item-id') ?? null
  }

  // ↑ ↓ step focus across cards or replies without stealing keys handled by inner
  // widgets (charts, menus, sliders, radiogroups, form inputs).
  const onKey = (event) => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key]
    if (step === undefined || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return
    if (typeof Element !== 'undefined' && event.target instanceof Element
      && event.target.closest('input,textarea,select,[contenteditable=true],[role=menu],[role=listbox],[role=slider],[role=radiogroup]')) return
    const ids = tab === 'wait'
      ? orderedRows.filter(item => !lockedIds.has(item.id)).map(item => item.id)
      : replies.map(entry => `reply:${entry.id}`)
    if (ids.length === 0) return
    event.preventDefault()
    const active = typeof document !== 'undefined' ? document.activeElement : null
    const at = ids.findIndex((id) => {
      const node = refs.current.get(id)
      return node === active || Boolean(active && node?.contains?.(active))
    })
    const next = ids[at === -1 ? 0 : Math.max(0, Math.min(ids.length - 1, at + step))]
    const target = refs.current.get(next)
    target?.focus?.({ preventScroll: false })
    target?.scrollIntoView?.({ block: 'nearest' })
  }

  const count = items.length
  const dismissAllBlocked = (targets) => {
    if (readOnly || dismissingAllRef.current || targets.length === 0 || typeof actions.dismissBlocked !== 'function') return
    dismissingAllRef.current = true
    setDismissingAll(true)
    void Promise.resolve()
      .then(() => actions.dismissBlocked(targets.map(item => ({ botId: item.botId, at: item.at }))))
      .catch(error => actions.reportError?.(error, 'inbox'))
      .finally(() => { dismissingAllRef.current = false; setDismissingAll(false) })
  }
  const showPills = tab === 'wait' && sources.length > 1
  useLayoutEffect(() => {
    const node = pillsSlotRef.current
    if (node && 'inert' in node) node.inert = !showPills
  }, [showPills])
  const [emptySoft, setEmptySoft] = useState(false)
  const prevWaitRef = useRef({ tab, count: shown.length })
  const becameEmptyNow = tab === 'wait' && prevWaitRef.current.tab === 'wait' && prevWaitRef.current.count > 0 && shown.length === 0
  const softEmpty = tab === 'wait' && shown.length === 0 && (emptySoft || becameEmptyNow)
  useEffect(() => {
    const prev = prevWaitRef.current
    prevWaitRef.current = { tab, count: shown.length }
    if (tab !== 'wait' || shown.length > 0) {
      setEmptySoft(false)
    } else if (prev.tab === 'wait' && prev.count > 0) {
      setEmptySoft(true)
    }
  }, [tab, shown.length])

  return h('div', { className: 'bt-pane bt-ib-pane', style: { left: paneLeft } },
    h(OptionKeyGuard),
    h(Dialog, { variant: 'sheet', local: true, ariaModal: Boolean(modal), focusTrap: false, dialogRef: paneRef, label: t('Inbox'), onClose: () => actions.closeInbox?.(), className: 'bt-ib-page', dataAttrs: { onKeyDown: onKey, onFocusCapture } },
      h('div', { className: 'bt-ib-sr', role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' }, announcement),
      h('header', { className: 'bt-ib-top', 'data-window-drag': true },
        h('div', { className: 'bt-ib-top-in' },
          h('div', { className: 'bt-ib-head-row' },
            h('div', { className: 'bt-ib-head-left' },
              h('h1', null, t('Inbox')),
              h(Segmented, { label: t('Inbox'), value: tab, className: 'bt-ib-seg' },
                h('button', { type: 'button', 'aria-pressed': tab === 'wait', onClick: () => setTab('wait') },
                  t('Waiting for you'), count > 0 ? h('span', { className: 'bt-ib-tab-n' }, String(count)) : null),
                h('button', { type: 'button', 'aria-pressed': tab === 'replies', onClick: () => setTab('replies') },
                  t('New replies'), replies.length > 0 ? h('span', { className: 'bt-ib-tab-n' }, String(replies.length)) : null))),
            h('button', { type: 'button', className: 'bt-icon-btn bt-ib-close', 'aria-label': t('Close'), title: t('Close'), onClick: () => actions.closeInbox?.() }, h(CloseIcon))),
          h('div', { ref: pillsSlotRef, className: 'bt-ib-pills-slot', 'data-closed': !showPills || undefined, 'aria-hidden': !showPills || undefined },
            h(Collapse, { open: showPills },
              h('div', { className: 'bt-ib-pills', role: 'group', 'aria-label': t('Filter by Bot or group chat') },
                h('button', {
                  type: 'button', className: 'bt-ib-pill', 'aria-pressed': activeWho === 'all',
                  onClick: () => setWho('all'),
                }, t('All')),
                sources.map((id) => {
                  const sourceBot = roster.byId?.[id]
                  const sourceRoom = roster.roomsById?.[id]
                  return h('button', {
                    key: id, type: 'button', className: 'bt-ib-pill', 'aria-pressed': activeWho === id,
                    onClick: () => setWho(current => (current === id ? 'all' : id)),
                  },
                  sourceBot ? h(BotAvatar, { bot: sourceBot, size: 16, badge: false, live: false })
                    : sourceRoom ? h(RoomAvatar, { room: sourceRoom, roster, size: 16 }) : null,
                  h('span', null, nameOf(id)))
                })))))),
      h('div', { className: 'bt-ib-scroll' },
        h('div', { key: tab, ref: stageRef, className: 'bt-ib-stage' },
          tab === 'wait'
            ? (shown.length === 0
                ? h(Empty, { text: t('Nothing waits for you'), soft: softEmpty })
                : h('div', { className: 'bt-ib-sections' }, sections.map(({ group, title, rows }) => {
                    const left = rows.filter(item => !gone.has(item.id)).length
                    const sectionExiting = rows.length > 0 && rows.every(item => gone.get(item.id)?.phase === 'exiting')
                    const dismissible = group === 'fix' ? rows.filter(item => !gone.has(item.id) && item.kind === 'blocked') : NONE
                    const showDismissAll = dismissible.length >= 2 && typeof actions.dismissBlocked === 'function'
                    return h('div', { key: group, className: 'bt-ib-sec-slot', 'data-exiting': sectionExiting || undefined },
                      h('section', { className: 'bt-ib-sec', 'data-exiting': sectionExiting || undefined },
                        h('div', { className: 'bt-ib-sec-head-slot', 'data-exiting': sectionExiting || undefined },
                          h('div', { className: 'bt-ib-sec-head-in' },
                            h('div', { className: 'bt-ib-sec-head' },
                              h('h3', null,
                                h('span', { className: 'bt-ib-dot', 'data-group': group, 'aria-hidden': true }),
                                t(title),
                                left > 0 ? h('span', { className: 'bt-ib-sec-n' }, String(left)) : null),
                              showDismissAll
                                ? h('button', {
                                    type: 'button',
                                    className: 'bt-ib-sec-act',
                                    disabled: dismissingAll || readOnly,
                                    onClick: () => dismissAllBlocked(dismissible),
                                  }, t('Dismiss all'))
                                : null))),
                        h('div', { className: 'bt-ib-list' }, rows.map((item) => {
                          const bot = item.botId === undefined ? undefined : roster.byId?.[item.botId]
                          const room = item.roomId === undefined ? undefined : roster.roomsById?.[item.roomId]
                          return h(TriageCard, {
                            key: item.id,
                            item,
                            bot,
                            room,
                            livePayload: payloadById.get(item.id) ?? null,
                            generation: generationOf(item.id),
                            leavePhase: gone.get(item.id)?.phase ?? null,
                            outcome: outcomesRef.current.get(item.id)?.value,
                            onOutcome,
                            entering: bornLiveRef.current.has(item.id) || freshIds.includes(item.id),
                            roster,
                            actions,
                            hooks,
                            itemRef: (node) => { if (node) refs.current.set(item.id, node); else refs.current.delete(item.id) },
                          })
                        }))))
                  })))
            : (replies.length === 0
                ? h(Empty, { text: t('No new replies') })
                : h('div', { className: 'bt-ib-replies' }, replies.map(entry => h('button', {
                    key: entry.id,
                    ref: (node) => { const key = `reply:${entry.id}`; if (node) refs.current.set(key, node); else refs.current.delete(key) },
                    type: 'button',
                    className: 'bt-ib-row bt-ib-reply-row',
                    'data-item-id': `reply:${entry.id}`,
                    onClick: () => { actions.openSession(entry.id); actions.closeInbox?.() },
                  },
                  entry.bot ? h(BotAvatar, { bot: entry.bot, size: 36, badge: false, live: false }) : h(RoomAvatar, { room: entry.room, roster, size: 36 }),
                  h('span', { className: 'bt-ib-copy' },
                    h('span', { className: 'bt-ib-reply-head' },
                      h('span', { className: 'bt-ib-reply-top' },
                        h('span', { className: 'bt-ib-unread-dot', 'aria-hidden': true }),
                        h('span', { className: 'bt-ib-name' }, (entry.bot ?? entry.room).name)),
                      entry.at > 0 ? h(Elapsed, { at: entry.at, className: 'bt-ib-time', dot: false }) : null),
                    entry.preview ? h('span', { className: 'bt-ib-preview' }, entry.preview) : null),
                  h('span', { className: 'bt-ib-go', 'aria-hidden': true }, h(ChevronRightIcon))))))))))
}

export const INBOX_CSS = `
.bt-ib-trigger{position:relative}
.bt-ib-trigger[data-has]{color:var(--bt-ink)}
.bt-side-top .bt-ib-trigger[aria-current=page],.bt-leftcol-foot-rail .bt-ib-trigger[aria-current=page]{background:var(--bt-active);color:var(--bt-ink)}
.bt-ib-badge{position:absolute;top:-1px;right:-2px;min-width:15px;height:15px;padding:0 4px;box-sizing:border-box;border-radius:999px;corner-shape:round;background:var(--bt-accent);color:var(--bt-accent-ink);font-size:10px;line-height:15px;font-weight:600;text-align:center;font-variant-numeric:tabular-nums;box-shadow:0 0 0 1.5px var(--bt-sidebar);pointer-events:none}
.bt-ib-trigger[data-rail] .bt-ib-badge{top:-3px;right:-3px;min-width:16px;height:16px;line-height:16px}
.bt-ib-pane{z-index:44}
.bt-ib-page{flex:1;min-width:0;display:flex;flex-direction:column;--bt-flat-w:1;--bt-ib-settled-bg:color-mix(in srgb,var(--bt-ink) 3%,var(--bt-card));--bt-ib-gleam:linear-gradient(105deg,transparent 31%,color-mix(in srgb,var(--bt-ink) 6%,transparent) 42%,color-mix(in srgb,var(--bt-card) 58%,transparent) 47.5%,color-mix(in srgb,var(--bt-card) 74%,transparent) 50%,color-mix(in srgb,var(--bt-card) 58%,transparent) 52.5%,color-mix(in srgb,var(--bt-ink) 6%,transparent) 58%,transparent 69%);--bt-ib-rim-peak:inset 0 0 0 1px color-mix(in srgb,var(--bt-ink) 18%,transparent),inset 0 1px 0 var(--bt-card);background:var(--bt-main);color:var(--bt-ink);font-family:var(--bt-font);animation:bt-ib-fade .14s ease-out}
body[data-ds-dark-theme] .bt-ib-page{--bt-ib-settled-bg:color-mix(in srgb,var(--bt-card) 70%,var(--bt-main));--bt-ib-gleam:linear-gradient(105deg,transparent 31%,color-mix(in srgb,var(--bt-ink) 4%,transparent) 39%,color-mix(in srgb,var(--bt-ink) 18%,transparent) 47%,color-mix(in srgb,var(--bt-ink) 22%,transparent) 49.5%,color-mix(in srgb,var(--bt-ink) 7%,transparent) 52.5%,color-mix(in srgb,var(--bt-ink) 14%,transparent) 56%,color-mix(in srgb,var(--bt-ink) 3%,transparent) 62%,transparent 69%);--bt-ib-rim-peak:inset 0 0 0 1px color-mix(in srgb,var(--bt-ink) 30%,transparent),inset 0 1px 0 color-mix(in srgb,var(--bt-ink) 24%,transparent),inset 0 0 14px -6px color-mix(in srgb,var(--bt-ink) 10%,transparent)}
.bt-ib-page:focus{outline:none}
.bt-ib-top{flex:none;padding:14px 28px 12px;border-bottom:1px solid var(--bt-line);box-sizing:border-box}
.bt-ib-top-in{display:flex;flex-direction:column;max-width:680px;margin:0 auto}
.bt-ib-head-row{display:flex;align-items:center;justify-content:space-between;gap:12px}
.bt-ib-head-left{display:flex;align-items:center;gap:16px;min-width:0;flex-wrap:wrap}
.bt-ib-top h1{margin:0;font-size:18px;line-height:24px;font-weight:600;letter-spacing:-.015em;white-space:nowrap}
.bt-ib-close{flex:none;color:var(--bt-ink-2)}
.bt-ib-seg{flex:none}
.bt-ib-seg button{display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 12px;font-size:13px;white-space:nowrap}
.bt-ib-tab-n{font-size:11px;line-height:16px;font-weight:600;color:var(--bt-ink-3);font-variant-numeric:tabular-nums}
.bt-ib-seg button[aria-pressed=true] .bt-ib-tab-n{color:var(--bt-ink-2)}
.bt-ib-sr{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap;border:0}
.bt-ib-pills-slot{margin:0 -3px -3px;transition:${spring(SPRING_SHAPE, 'margin-bottom')}}
.bt-ib-pills-slot[data-closed]{margin-bottom:0}
.bt-ib-pills{display:flex;align-items:center;gap:4px;flex-wrap:wrap;min-width:0;padding:10px 3px 3px;box-sizing:border-box}
.bt-ib-pill{display:inline-flex;align-items:center;gap:6px;height:26px;padding:0 9px;border:0;border-radius:999px;background:transparent;color:var(--bt-ink-2);font:inherit;font-size:12px;line-height:16px;font-weight:500;cursor:pointer;white-space:nowrap;transition:background-color .12s ease,color .12s ease}
.bt-ib-pill:hover{background:var(--bt-hover);color:var(--bt-ink)}
.bt-ib-pill[aria-pressed=true]{background:var(--bt-active);color:var(--bt-ink)}
.bt-ib-pill:focus-visible,.bt-ib-link:focus-visible,.bt-ib-sec-act:focus-visible{outline:2px solid var(--bt-accent);outline-offset:1px}
.bt-ib-scroll{flex:1;min-height:0;overflow-y:auto;overflow-anchor:none;padding:22px 28px 44px;display:flex;flex-direction:column;box-sizing:border-box}
.bt-ib-stage{width:100%;max-width:680px;margin:0 auto;box-sizing:border-box;animation:bt-ib-fade .16s ease-out backwards}
.bt-ib-sections{display:flex;flex-direction:column;margin-bottom:-28px}
.bt-ib-sec-slot{padding-bottom:28px;transition:${spring(SPRING_TRAIL, 'padding-bottom')}}
.bt-ib-sec-slot[data-exiting]{padding-bottom:0;pointer-events:none}
.bt-ib-sec{display:flex;flex-direction:column}
.bt-ib-sec-head-slot{display:grid;grid-template-rows:1fr;transition:${spring(SPRING_TRAIL, 'grid-template-rows')},opacity .2s ease-out}
.bt-ib-sec-head-slot[data-exiting]{grid-template-rows:0fr;opacity:0}
.bt-ib-sec-head-in{min-height:0;overflow:hidden}
.bt-ib-sec-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin:0 0 12px;padding:0 4px}
.bt-ib-sec-head h3{display:flex;align-items:center;gap:7px;margin:0;padding:0;font-size:12px;line-height:16px;font-weight:600;color:var(--bt-ink-2)}
.bt-ib-sec-act{flex:none;display:inline-flex;align-items:center;height:24px;padding:0 8px;margin:-4px -4px -4px 0;border:0;border-radius:6px;background:transparent;color:var(--bt-ink-2);font:inherit;font-size:12px;line-height:16px;font-weight:500;cursor:pointer;white-space:nowrap;transition:background-color .12s ease,color .12s ease}
.bt-ib-sec-act:hover:not(:disabled){background:var(--bt-hover);color:var(--bt-ink)}
.bt-ib-sec-act:disabled{opacity:.45;cursor:default}
.bt-ib-dot{width:6px;height:6px;border-radius:50%;corner-shape:round;flex:none;background:var(--bt-ink-3)}
.bt-ib-dot[data-group=decide]{background:var(--bt-star)}
.bt-ib-dot[data-group=fix]{background:var(--bt-danger)}
.bt-ib-dot[data-group=suggest]{background:var(--bt-accent)}
.bt-ib-sec-n{color:var(--bt-ink-3);font-weight:500;font-variant-numeric:tabular-nums}
.bt-ib-list{display:flex;flex-direction:column;margin:-4px -5px -14px;transition:${spring(SPRING_TRAIL, 'margin-top', 'margin-bottom')}}
.bt-ib-sec[data-exiting]>.bt-ib-list{margin-top:0;margin-bottom:0}
.bt-ib-slot{display:grid;grid-template-rows:1fr;transition:${spring(SPRING_TRAIL, 'grid-template-rows')}}
.bt-ib-slot[data-exiting]{grid-template-rows:0fr;pointer-events:none}
.bt-ib-slot[data-entering]{animation:bt-ib-enter ${SPRING_SHAPE.duration}ms ${SPRING_SHAPE.easing} backwards,bt-ib-fade .2s ease-out backwards}
.bt-ib-slot-in{min-height:0;overflow:hidden}
.bt-ib-slot-in>.bt-ib-row{margin:4px 5px 14px}
.bt-ib-row{display:flex;flex-direction:column;gap:6px;box-sizing:border-box;transform-origin:50% 0%;transition:opacity .22s ease-out,${spring(SPRING_TRAIL, 'translate', 'scale')}}
article.bt-ib-row:focus{outline:none}
article.bt-ib-row:focus-visible>.bt-ib-detail .bt-q{outline:2px solid var(--bt-accent);outline-offset:2px}
.bt-ib-row[data-exiting]{opacity:0;translate:0 -8px;scale:.986}
.bt-ib-bar{display:flex;align-items:center;justify-content:space-between;gap:10px;min-height:24px;padding:0 4px;box-sizing:border-box}
.bt-ib-who{display:flex;align-items:center;gap:6px;min-width:0;font-size:12px;line-height:16px;color:var(--bt-ink-2);transition:opacity .2s ease}
.bt-ib-row[data-settled]>.bt-ib-bar .bt-ib-who{opacity:.58}
.bt-ib-noface{flex:none}
.bt-ib-name{min-width:0;font-size:12px;line-height:16px;font-weight:500;color:var(--bt-ink-2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-ib-sep{flex:none;color:var(--bt-ink-3)}
.bt-ib-kind{flex:none;font-weight:500;color:var(--bt-ink-3)}
.bt-ib-kind[data-group=decide]{color:var(--bt-warn)}
.bt-ib-kind[data-group=fix]{color:var(--bt-danger)}
.bt-ib-kind[data-group=suggest]{color:var(--bt-accent)}
.bt-ib-time{flex:none;font-size:11px;line-height:16px;color:var(--bt-ink-3);font-variant-numeric:tabular-nums;white-space:nowrap}
.bt-ib-ok{flex:none;display:inline-flex;align-items:center;gap:4px;height:24px;padding:0 9px 0 7px;border-radius:999px;background:var(--bt-card);border:1px solid var(--bt-line-2);font-size:12px;line-height:16px;color:var(--bt-ink);font-weight:500;white-space:nowrap;box-sizing:border-box;animation:bt-ib-ok-shift ${SPRING_TRAIL.duration}ms ${SPRING_TRAIL.easing} backwards,bt-ib-fade .18s ease-out backwards}
.bt-ib-ok svg{flex:none;width:13px;height:13px;color:color-mix(in srgb,var(--bt-green) 76%,var(--bt-ink));animation:bt-check-pop ${SPRING_POP.duration}ms ${SPRING_POP.easing} backwards}
body[data-ds-dark-theme] .bt-ib-ok:not([data-tone=reject]) svg{color:var(--bt-green)}
.bt-ib-ok[data-tone=reject]{border-style:dotted;background:transparent;color:var(--bt-ink-2)}
.bt-ib-ok[data-tone=reject] svg{color:color-mix(in srgb,var(--bt-danger) 72%,var(--bt-ink-2))}
.bt-ib-link{flex:none;display:inline-flex;align-items:center;gap:2px;height:24px;padding:0 8px;border:0;border-radius:999px;background:transparent;color:var(--bt-ink-2);font:inherit;font-size:12px;line-height:16px;font-weight:500;cursor:pointer;white-space:nowrap;transition:background-color .12s ease,color .12s ease}
.bt-ib-link:hover{background:var(--bt-hover);color:var(--bt-ink)}
.bt-ib-detail{box-sizing:border-box}
.bt-ib-detail[data-locked]{pointer-events:none;user-select:none}
.bt-ib-detail[data-scrubbed]{display:flex}
.bt-ib-page .bt-ib-detail .bt-q-inline{margin:0;max-width:none;width:100%;order:0}
.bt-ib-page .bt-ib-detail .bt-q,.bt-ib-page .bt-ib-detail .bt-q-inline .bt-q{position:relative;margin:0;max-width:none;width:100%;order:0;animation:none;transition:box-shadow .2s ease,background-color .2s ease}
.bt-ib-page .bt-ib-row:hover:not([data-settled])>.bt-ib-detail .bt-q{--bt-q-edge:color-mix(in srgb,var(--bt-ink) 16%,transparent)}
body[data-ds-dark-theme] .bt-ib-page .bt-ib-row:hover:not([data-settled])>.bt-ib-detail .bt-q{--bt-q-edge:color-mix(in srgb,var(--bt-ink) 22%,transparent)}
.bt-ib-page .bt-ib-row[data-settled]>.bt-ib-detail .bt-q{background:var(--bt-ib-settled-bg);box-shadow:0 0 0 0 transparent,inset 0 0 0 1px var(--bt-line)}
.bt-ib-page .bt-ib-row[data-settled][data-tone=ok]>.bt-ib-detail .bt-q{overflow:hidden;isolation:isolate}
.bt-ib-page .bt-ib-row[data-settled][data-tone=ok]>.bt-ib-detail .bt-q::before{content:"";position:absolute;inset:0;z-index:1;pointer-events:none;border-radius:inherit;opacity:0;box-shadow:var(--bt-ib-rim-peak);animation:bt-ib-gleam-rim .54s ease-out both}
.bt-ib-page .bt-ib-row[data-settled][data-tone=ok]>.bt-ib-detail .bt-q::after{content:"";position:absolute;inset:0 -30%;z-index:2;pointer-events:none;opacity:0;background:var(--bt-ib-gleam);animation:bt-ib-gleam .54s ease-out both}
.bt-ib-page .bt-ib-detail .bt-q>*{transition:opacity .2s ease}
.bt-ib-page .bt-ib-row[data-settled]>.bt-ib-detail .bt-q>*{opacity:.42}
.bt-ib-page .bt-ib-row[data-settled][data-tone=ok]>.bt-ib-detail .bt-q>*{opacity:.5;transition:opacity .26s ease-out .18s}
.bt-ib-page .bt-ib-detail .bt-q-submit,.bt-ib-page .bt-ib-detail .dv-q-submit{animation:none}
.bt-ib-scrub-card{min-height:inherit;justify-content:center}
.bt-ib-scrub-card .bt-q-title{color:var(--bt-ink-2)}
.bt-ib-compact{display:flex;align-items:center;flex-wrap:wrap;gap:10px;min-width:0}
.bt-ib-compact-dot{margin-top:0}
.bt-ib-compact-text{flex:1;min-width:0;font-size:14px;line-height:20px;font-weight:500;color:var(--bt-ink);overflow-wrap:anywhere}
.bt-ib-actions{flex:none;display:inline-flex;align-items:center;gap:8px}
.bt-ib-btn{flex:none}
.bt-ib-replies{display:flex;flex-direction:column;gap:4px}
.bt-ib-row.bt-ib-reply-row{width:100%;display:flex;flex-direction:row;align-items:center;gap:12px;padding:12px 14px;border-radius:12px;background:transparent;border:0;color:inherit;font:inherit;text-align:left;cursor:pointer;transition:background-color .12s ease}
.bt-ib-row.bt-ib-reply-row:hover{background:var(--bt-hover)}
.bt-ib-row.bt-ib-reply-row:focus-visible{outline:2px solid var(--bt-accent);outline-offset:1px}
.bt-ib-reply-row .bt-ib-name{font-size:14px;line-height:20px;color:var(--bt-ink)}
.bt-ib-copy{flex:1;min-width:0;display:flex;flex-direction:column;gap:3px}
.bt-ib-reply-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px;min-width:0}
.bt-ib-reply-top{display:inline-flex;align-items:center;gap:7px;min-width:0;font-size:14px;line-height:20px;font-weight:500;color:var(--bt-ink)}
.bt-ib-unread-dot{width:6px;height:6px;border-radius:50%;corner-shape:round;flex:none;background:var(--bt-accent)}
.bt-ib-preview{font-size:13px;line-height:18px;color:var(--bt-ink-2);overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
.bt-ib-go{flex:none;display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;color:var(--bt-ink-3);transition:color .12s ease}
.bt-ib-reply-row:hover .bt-ib-go{color:var(--bt-ink-2)}
.bt-ib-empty{display:flex;flex-direction:column;align-items:center;gap:12px;margin-top:108px!important;text-align:center}
.bt-ib-empty[data-soft]{animation:bt-ib-enter ${SPRING_SHAPE.duration}ms ${SPRING_SHAPE.easing} backwards,bt-ib-fade .24s ease-out backwards}
.bt-ib-empty-mark{width:48px;height:48px;border-radius:50%;corner-shape:round;display:inline-flex;align-items:center;justify-content:center;background:var(--bt-hover);color:var(--bt-ink-3)}
.bt-ib-empty-text{font-size:14px;line-height:20px;font-weight:500;color:var(--bt-ink-2)}
@keyframes bt-ib-fade{from{opacity:0}}
@keyframes bt-ib-enter{from{translate:0 8px}}
@keyframes bt-ib-ok-shift{from{translate:4px 0}}
@keyframes bt-ib-gleam{0%{translate:-62% 0;opacity:0}8%{opacity:1}86%{opacity:1}100%{translate:62% 0;opacity:0}}
@keyframes bt-ib-gleam-rim{0%,100%{opacity:0}28%{opacity:1}}
@media (prefers-reduced-motion:reduce){.bt-ib-page,.bt-ib-stage,.bt-ib-slot[data-entering],.bt-ib-ok,.bt-ib-ok svg,.bt-ib-empty[data-soft]{animation:none}.bt-ib-page .bt-ib-row[data-settled][data-tone=ok]>.bt-ib-detail .bt-q::before,.bt-ib-page .bt-ib-row[data-settled][data-tone=ok]>.bt-ib-detail .bt-q::after{animation:none;display:none}.bt-ib-pills-slot,.bt-ib-pill,.bt-ib-sec-slot,.bt-ib-sec-head-slot,.bt-ib-list,.bt-ib-slot,.bt-ib-row,.bt-ib-who,.bt-ib-page .bt-ib-detail .bt-q,.bt-ib-page .bt-ib-detail .bt-q-inline .bt-q,.bt-ib-page .bt-ib-detail .bt-q>*,.bt-ib-page .bt-ib-row[data-settled][data-tone=ok]>.bt-ib-detail .bt-q>*,.bt-ib-btn,.bt-ib-row.bt-ib-reply-row,.bt-ib-link,.bt-ib-sec-act,.bt-ib-go{transition:none}}
`
