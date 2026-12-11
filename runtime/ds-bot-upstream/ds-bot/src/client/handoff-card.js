import { createElement as h, useId, useState } from 'react'
import { GlobeIcon } from './icons.js'
import { t } from './i18n.js'
import { useDockHold } from './card-hold.js'
import { heldCardKey } from './sources.js'
import { CellEmpty } from './cell-empty.js'
import { DeepView } from './ui/deep-view.js'
import { useCardAction } from './ui/deep-view-blocks.js'

// -------------------------------------------------------------------------
// Browser handoff: a Bot's browser reached a step only the user can do (a sign-in,
// a payment, a captcha) and the Bot called browser_handoff. The call draws a card
// at its place in the chat, or above the composer when the chat does not draw it.
// Skip and I'm done answer the Bot; Take over opens the browser for the user and
// keeps the card up until one of the other two closes it. The card lives as long as
// the browser's hold carries its call id: the host clears the hold on an answer.

const titleOf = (reason) => {
  switch (reason) {
    case 'login': return t('Sign-in needed')
    case 'payment': return t('Payment needed')
    case 'captcha': return t('Verification needed')
    default: return t('Help needed in the browser')
  }
}

// The page's host is what the user needs to know where the step is; its title and
// content are the page's own and stay out of the card.
function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, '') } catch { return '' }
}

function useSiteHost(hooks, botId) {
  const tabId = hooks.useBrowserTabs?.(map => map[botId]?.active ?? null) ?? null
  const url = hooks.useBrowserPages?.(map => (tabId == null ? '' : map[tabId]?.url ?? '')) ?? ''
  return hostOf(url)
}

// The open handoff. Like a pending question it hides while its answer is on the way
// and comes back if the answer fails; the buttons are guarded so a double click
// answers once.
export function PendingHandoff({ sessionId, bot, hold, hooks, actions, inline }) {
  const [closed, setClosed] = useState(false)
  const titleId = useId()
  const keep = useDockHold(sessionId, 'handoff', hold.callId, actions, inline)
  const host = useSiteHost(hooks, bot.id)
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
  const answer = outcome => { void run(() => actions.browserGiveBack(bot.id, { callId: hold.callId, outcome }), true) }
  const takeOver = () => {
    void run(async () => {
      await actions.browserTakeover(bot.id)
      actions.openBrowser?.(bot.id)
    }, false)
  }
  return h(DeepView, {
    className: 'bt-handoff',
    titleId,
    hidden: closed,
    busy,
    onFocusCapture: keep,
    onPointerDownCapture: keep,
    title: titleOf(hold.reason),
    detail: hold.note || null,
    headMeta: [
      host ? h('div', { key: 'site', className: 'bt-handoff-site' }, h(GlobeIcon), h('span', null, host)) : null,
      taken ? h('div', { key: 'state', className: 'bt-handoff-state', role: 'status' },
        h('span', { className: 'bt-handoff-dot', 'aria-hidden': true }),
        t('You control this browser')) : null,
    ],
    buttons: [
      { key: 'skip', label: t('Skip'), variant: 'secondary', disabled: busy, onClick: () => answer('skip') },
      taken ? null : { key: 'takeover', label: t('Take over'), variant: 'secondary', disabled: busy, onClick: takeOver },
      { key: 'done', label: t("I'm done"), variant: 'primary', disabled: busy, onClick: () => answer('done') },
    ],
  })
}

// The browser_handoff call in the transcript. A component of its own so it can read
// the browser sources: ToolCell hands it the hooks.
export function HandoffCall({ sessionId, callId, roster, actions, heldCards, hooks }) {
  const bot = roster.byId[sessionId]
  const hold = hooks.useBrowserHolds?.(map => (bot ? map[bot.id] : undefined))
  // Answered, taken back, or never raised on this machine: no card, and no gap where it was.
  if (!bot || hold?.callId !== callId || !actions.browserGiveBack) return h(CellEmpty, { className: 'bt-q-gone' })
  if (heldCards?.[heldCardKey('handoff', callId)] > 0) return h(CellEmpty)
  return h('div', { className: 'bt-q-inline' }, h(PendingHandoff, { key: callId, sessionId, bot, hold, hooks, actions, inline: true }))
}

// A handoff whose call the transcript does not draw (a hidden turn, a history that is
// still loading) waits in the conversation tail. A card the user started on stays
// there until it closes.
export function HandoffTail({ ctx }) {
  const { sessionId, actions, use } = ctx
  const bot = use.roster(value => value.byId?.[sessionId])
  const hold = use.browserHolds(map => (bot ? map[bot.id] : undefined))
  const drawn = ctx.useDrawn(hold?.callId)
  const held = ctx.useHeld('handoff', hold?.callId)
  if (!bot || hold?.callId === undefined || !actions.browserGiveBack || (drawn && !held)) return null
  return h('div', { className: 'bt-q-inline' }, h(PendingHandoff, {
    key: JSON.stringify([sessionId, hold.callId]),
    sessionId,
    bot,
    hold,
    hooks: { useBrowserTabs: use.browserTabs, useBrowserPages: use.browserPages },
    actions,
    inline: false,
  }))
}

// The answered card the transcript keeps: the title and how it ended, read-only.
export function SettledHandoff({ handoff }) {
  const skipped = handoff.outcome === 'skipped'
  const returned = handoff.outcome === 'returned'
  const title = titleOf(handoff.reason)
  return h('div', { className: 'bt-q-inline' }, h(DeepView, {
    settled: true,
    title,
    dismissed: skipped,
    badge: skipped || returned ? h('span', { className: 'bt-q-badge' }, t(skipped ? 'Skipped' : 'Returned')) : null,
    checked: !skipped && !returned,
    checkedLabel: t('Done'),
  }))
}

export const HANDOFF_CSS = `
.bt-handoff .bt-q-detail{overflow-wrap:anywhere}
.bt-handoff-site{display:flex;align-items:center;gap:4px;min-width:0;margin-top:4px;font-size:12px;line-height:17px;color:var(--bt-ink-2)}
.bt-handoff-site svg{flex:none;width:12px;height:12px}
.bt-handoff-site span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-handoff-state{display:flex;align-items:center;gap:6px;margin-top:6px;font-size:13px;line-height:18px;color:var(--bt-ink-2)}
.bt-handoff-dot{flex:none;width:6px;height:6px;border-radius:50%;corner-shape:round;background:var(--bt-green)}
.bt-handoff .bt-q-foot{flex-wrap:wrap}
`
