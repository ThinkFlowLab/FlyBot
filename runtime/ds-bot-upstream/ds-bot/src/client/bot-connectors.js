// Kept apart from connectors.js so the Bot settings form can show it without loading
// the connector pages (widget cells, primitives) into the lazily loaded Settings shell.
import { createElement as h } from 'react'
import { isLocalRoute } from './agent-routes.js'
import { SwitchRow } from './ui/controls.js'
import { t } from './i18n.js'

// Local CLI routes only receive DS Bot's bridged team tools (including Mailbox),
// not DSH-mounted MCP connectors (`mcp__<id>__*`).
export const isLocalAgentBot = bot => (typeof bot?.engine === 'string' && bot.engine !== '' && bot.engine !== 'dsh')
  || isLocalRoute(bot?.model ?? bot?.appliedModel)

// Bot details → Connectors: one switch per connected connector (default on).
// With `Card`, the rows sit in a Bot settings card instead of a drawer section.
export function BotConnectors({ bot, roster, actions, run, Card, disabled = false }) {
  const data = roster?.connectors
  const list = (data?.connectors ?? []).filter(c => c.state === 'ready')
  const mailOn = (data?.mail?.accounts ?? []).length > 0
  if (list.length === 0 && !mailOn) return null
  const local = isLocalAgentBot(bot)
  const mailRow = mailOn ? [{ id: 'mail', name: t('Mailbox'), offFor: (data.mail?.offFor ?? []) }] : []
  const switchFor = (connector, { blocked = false } = {}) => {
    const off = blocked || (connector.offFor ?? []).includes(bot.id)
    const rowDisabled = disabled || blocked
    return h(SwitchRow, {
      key: connector.id,
      label: connector.name,
      on: !off,
      disabled: rowDisabled,
      onChange: (checked) => {
        if (rowDisabled) return
        const next = checked ? (connector.offFor ?? []).filter(id => id !== bot.id) : [...(connector.offFor ?? []), bot.id]
        void run(actions.connectorSet(connector.id, { offFor: next }))
      },
    })
  }
  const localNote = local && list.length > 0
    ? t('MCP connectors do not reach local agents. Local agents use their own integrations.')
    : null
  const note = localNote
    ? (Card
        ? h('div', { key: 'local-note', className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, localNote))
        : h('div', { key: 'local-note', className: 'bt-note' }, localNote))
    : null
  const content = local
    ? [
        ...mailRow.map(connector => switchFor(connector)),
        ...(note ? [note] : []),
        ...list.map(connector => switchFor(connector, { blocked: true })),
      ]
    : [...list, ...mailRow].map(connector => switchFor(connector))
  if (Card) return h(Card, { title: t('Connectors') }, content)
  return h('div', { className: 'bt-drawer-model' },
    h('div', { key: 't', className: 'bt-section-title' }, t('Connectors')),
    content)
}
