// Lazily bridges RIGHT_PANE_TAB_SLOT plugin entries into the unified Side App registry
// so built-in views and plugin sidebar tabs share one contract without cold-start cost.
import { registerSideApp } from '../../../../ds-bot/src/client/side-apps.js'

export function syncPluginSideApps(entries) {
  const disposers = []
  for (const entry of entries) {
    if (!entry || typeof entry.id !== 'string' || entry.id === '') continue
    try {
      disposers.push(registerSideApp({
        id: `plugin:${entry.id}`,
        pluginId: entry.pluginId ?? entry.meta?.pluginId ?? undefined,
        label: entry.meta?.label ?? entry.id,
        icon: entry.meta?.icon,
        width: entry.meta?.width,
        ...(entry.meta?.teamOnly === true ? { teamOnly: true } : {}),
        source: 'plugin',
      }))
    } catch { /* ignore invalid or colliding plugin sidebar specs */ }
  }
  return () => { for (const dispose of disposers) dispose() }
}
