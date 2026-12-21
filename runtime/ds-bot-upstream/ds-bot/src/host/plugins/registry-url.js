// Default plugin registry URL and offline fallback snapshot for DS Bot's plugin panel.
// The URL can be overridden via DS_BOT_PLUGIN_REGISTRY for self-hosted registries or testing.

export const DEFAULT_PLUGIN_REGISTRY_URL = 'https://raw.githubusercontent.com/Fei-Craft/ds-bot-plugins/main/registry.json'

export function defaultRegistryUrl(env = process.env) {
  const override = String(env?.DS_BOT_PLUGIN_REGISTRY ?? '').trim()
  return override || DEFAULT_PLUGIN_REGISTRY_URL
}

// Offline snapshot of curated plugins for the Plugins panel when offline or before
// the official registry has been fetched. Built-in Bot Browser ships out of the box,
// so no external Playwright/CDP MCP browser presets are bundled by default.
export const BUNDLED_PLUGIN_CATALOG = []
