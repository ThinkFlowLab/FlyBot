import { createElement as h } from 'react'
import { ViewMenuList as CoreViewMenuList, WidgetView as CoreWidgetView, ViewUi, WidgetCard } from 'deep-view/react'
import { MarkdownText } from './dsh-primitives.js'
import { t } from './i18n.js'

// The core components draw with the host's labels: the submit keeps ds-bot's
// wording, the rest resolve through ds-bot's dictionary.
const viewT = (key, params) => (key === 'Send' ? t('Send to Bot') : t(key, params))
const VIEW_UI = { t: viewT, Markdown: MarkdownText }

// The show_view card, for request cards (connector, mail) and card fallbacks to draw on.
export const ViewCard = props => h(ViewUi.Provider, { value: VIEW_UI }, h(WidgetCard, props))

const withUi = Component => props => h(ViewUi.Provider, { value: VIEW_UI }, h(Component, props))

// Direct renders (tests, history) still see ds-bot's labels.
export const WidgetView = withUi(CoreWidgetView)
export const ViewMenuList = withUi(CoreViewMenuList)
