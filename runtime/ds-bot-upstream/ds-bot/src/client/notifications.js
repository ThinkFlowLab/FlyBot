// The window that is not being looked at says so: a Bot replied, or a card waits on the
// user (#1504). The headless watcher and prefs store live in `notification-watcher.js`
// so cold-start overlays never pull `bot-settings.js` just for `Switch`.
import { createElement as h, useEffect, useState } from 'react'
import { Switch } from './bot-settings.js'
import { t } from './i18n.js'
import { NotificationWatcher, changeNotify, isMuted, toggleMuted, useNotifyPrefs } from './notification-watcher.js'

export { NotificationWatcher, changeNotify, isMuted, toggleMuted, useNotifyPrefs }

const bridge = () => (typeof window === 'undefined' ? undefined : window.dsBotApp)

export function NotificationsRow() {
  const prefs = useNotifyPrefs()
  const [permission, setPermission] = useState(undefined)
  useEffect(() => {
    let stopped = false
    void Promise.resolve(bridge()?.notifyStatus?.()).then((value) => { if (!stopped) setPermission(value) }).catch(() => {})
    return () => { stopped = true }
  }, [])
  const denied = permission === 'denied'
  return h('div', { className: 'bt-set-row' },
    h('div', { className: 'bt-set-copy' },
      h('span', null, t('Notifications')),
      h('span', { className: 'bt-set-hint' }, t('Tell me when a Bot answers while I am looking elsewhere.')),
      denied ? h('span', { className: 'bt-set-hint bt-danger', role: 'alert' }, t('System notifications are turned off for DS Bot. Unread marks still show them.')) : null),
    h('div', { className: 'bt-set-control' }, h(Switch, {
      label: t('Notifications'), on: prefs.enabled === true,
      onChange: next => changeNotify({ enabled: next }),
    })))
}
