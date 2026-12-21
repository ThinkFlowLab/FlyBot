# Desktop Side Apps, UI Plugins, Themes & Host SDK

Use this reference when a user asks you to build a **Side App** (right-hand sidebar panel tab), a Desktop UI plugin, a custom color theme, or a host-side native DS Bot plugin (`ds-bot/plugin-sdk`). For full human-oriented walkthroughs, see `docs/plugin-guide.md` / `docs/plugin-guide.zh.md` and `docs/design/ui-standard.md`.

## 1. Side App Architecture & Public Boundaries

DS Bot Desktop renders a single unified right-hand panel (`BotPanel`) whose tab strip (`PanelStrip`) holds Bot details, browser tabs, side chats, workspace files/terminal, built-in file apps (Canvas/Reader), and third-party Side App tabs.

- **Public third-party API:** Register on slot **`sidebar.right.pane.tab`** via `app/ui/src/plugin-runtime.js`. Desktop automatically bridges registered entries via `app/ui/src/lazy-client/right-plugin-bridge.js` into `plugin:<id>`, adds them to the right panel's `+` menu, opens closable tabs, and wraps each view in `SlotErrorBoundary` (isolated crashes + Retry).
- **Do NOT import internal `ds-bot/src/client/side-apps.js`:** It is not exported in `ds-bot/package.json#exports`. Reserved IDs (`details`, `browser`, `side`, `workspace`, `canvas`, `reader`) cannot be overwritten.
- **Layout constraints:** The panel always leaves at least `420px` for the chat column (`SIDE_MIN_CHAT = 420`) and switches to full-width overlay on narrow viewports. Optional `meta.width` (`{ min, initial, max }`) sets preferred width bounds.

## 2. Packaging & Discovery Paths (`app/engine/ui-plugins.js`)

The desktop engine serves UI plugins via `/api/ui-plugins/manifest` and `/api/ui-plugins/files/<id>/...` from three sources:

1. **Local drop-in folder (`<DSH_HOME>/ui-plugins/<slug>/`) — fastest for user-requested custom apps:**
   - Contains `manifest.json` (or `package.json`) + `.js`/`.mjs` ESM entry (and/or `theme`).
   - `manifest.json` fields: `id` (slug matching `/^[a-z0-9][a-z0-9._-]{0,63}$/i`, runtime ID becomes `local:<id>`), `name`, `version`, `entry` (relative `.js`/`.mjs` inside the plugin folder; no traversal or escaping symlinks), `pages` (optional lazy page triggers), `inject` (service names, e.g. `["react"]`), `theme` (inline object or relative `.json`).
   - **Authoring & Consent Rule:** Author/develop the plugin cleanly under `<workspace>/plugins/<slug>/` first; only copy or write into `<DSH_HOME>/ui-plugins/<slug>/` when the user explicitly asks to install it there. Local ESM code plugins **fail closed** behind content hashing, kill-list checks, and explicit user approval in **Settings → Plugins** (`<botHome>/ui-plugin-consent.json`). Never edit `ui-plugin-consent.json` directly. Every file edit changes `contentHash` and requires user re-approval before hot reload.
   - Allowed static file extensions: `.js`, `.mjs`, `.css`, `.json`, `.svg`, `.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, `.woff`, `.woff2`, `.ttf`.
2. **npm / DSH Profile Bundle with `dsBot.ui` — best for full-stack Host + Side App packages:**
   - Declare `"dsBot": { "ui": { "name": "...", "entry": "./ui/side-app.js", "inject": ["react"], "pages": [] } }` (or shorthand `"dsBot": { "ui": "./ui/side-app.js" }`) alongside `"main": "./host.js"` in `package.json`.
3. **Standard DSH Web `dsh.client` bundle:**
   - Packages declaring `"dsh": { "client": { "platform": "web" } }` and `"exports": { "./client": "./client.js" }` are lazy-loaded automatically via `app/ui/src/dsh-client-bridge.js`, which maps `--dsw-*` tokens to `--bt-*` and provides a Cordis-compatible `dshCtx`.

## 3. UI Runtime `apply(ctx)` & `sidebar.right.pane.tab` Contract

Export `apply(ctx)` (named or default export; sync or async; may return a cleanup function). All registrations via `ctx` auto-dispose on unload/error/reload:

- `ctx.id`, `ctx.retryCount`
- `ctx.get(name)` / `ctx.has(name)` / `ctx.provide(name, value)`:
  - Built-in services: `'react'` (`createElement`, `Fragment`, `useState`, `useEffect`, `useLayoutEffect`, `useMemo`, `useCallback`, `useRef`, `useSyncExternalStore`), `'slots'`, `'locale'`, plus lazily prepared `'uiSession'`, `'sessions'`, `'workspaces'`.
  - **Never bundle a second copy of React** — always use `ctx.get('react')`.
- `ctx.slot(spec, Component)` / `ctx.slots.register(spec, Component)` / `ctx.slots.inject(name, cb)`
- `ctx.style(cssText)`: Offline CSSOM-sanitized (strips `@import` and remote `url(...)` loads), mounted via `document.adoptedStyleSheets`, auto-removed on dispose.
- `ctx.theme(id, themeDef)`, `ctx.shape(id, shapeDef)`, `ctx.effect(fn)`

### Side App Registration & Props

```js
ctx.slot({
  name: 'sidebar.right.pane.tab',
  id: 'my-app', // becomes panel tab id "plugin:my-app"
  meta: {
    label: 'My App',          // string or () => string
    icon: MySvgIconComponent, // optional 14-16px SVG using stroke="currentColor"
    width: { min: 320, initial: 440, max: 800 },
    teamOnly: false,          // true hides tab in Classic Agent mode
  },
}, MyAppPane)
```

`WorkspacePaneBody` passes 5 props to `MyAppPane`:
- `sessionId` (`string | null`): active DM, group, or Classic session ID.
- `team` (`object`): live team snapshot (`roster`, Bots, rooms).
- `actions` (`object`): DS Bot client actions (`openFile`, `openFiles`, `openBrowser`, `browserOpenUrl`, `reportError`, etc.).
- `visible` (`boolean`): `true` only when the right panel is open and this plugin tab is selected (`WorkspacePaneBody` currently passes `panelVisible && activeTab === 'plugin:<id>'` to both `visible` and `active`).
- `active` (`boolean`): whether this plugin tab is currently visible and selected (currently identical to `visible`).

**Mandatory component practices:**
- Gate timers, polling, and heavy work on `visible && active`. Both are the same boolean today, and both become `false` when another right-panel tab is selected. The pane stays mounted while hidden, so do not treat a `false` → `true` edge as a fresh mount or reload unsaved input.
- Abort stale async requests with `AbortController` when `sessionId` changes.
- Style exclusively with `--bt-*` tokens (`--bt-main`, `--bt-sidebar`, `--bt-card`, `--bt-ink`, `--bt-ink-2`, `--bt-ink-3`, `--bt-line`, `--bt-line-2`, `--bt-hover`, `--bt-active`, `--bt-accent`, `--bt-accent-ink`, `--bt-danger`, `--bt-green`, `--bt-font`, `--bt-mono`) so both light/dark modes and custom themes work cleanly.
- Call same-origin host endpoints via relative `fetch('/api/...')` so the authenticated session cookie applies automatically.

## 4. Zero-Build Side App Starter Template

`<workspace>/plugins/<slug>/manifest.json`:

```json
{
  "id": "my-side-app",
  "name": "My Side App",
  "version": "0.1.0",
  "entry": "./index.js",
  "inject": ["react"]
}
```

`<workspace>/plugins/<slug>/index.js`:

```js
const STYLE = `
.msa-root { display: flex; flex-direction: column; gap: 12px; height: 100%; padding: 16px; box-sizing: border-box; overflow: auto; color: var(--bt-ink); font-family: var(--bt-font); font-size: 13px; }
.msa-card { padding: 12px 14px; border-radius: 12px; background: var(--bt-card); border: 1px solid var(--bt-line); }
`

export function apply(ctx) {
  const React = ctx.get('react')
  const h = React.createElement
  ctx.style(STYLE)

  function AppIcon() {
    return h('svg', { width: 14, height: 14, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, 'aria-hidden': true },
      h('rect', { x: 3, y: 4, width: 14, height: 12, rx: 2.5 }),
      h('path', { d: 'M7 9h6M7 12h4' }))
  }

  function AppPane({ sessionId, visible, active }) {
    React.useEffect(() => {
      if (!visible || !active) return undefined
      return undefined
    }, [sessionId, visible, active])

    return h('div', { className: 'msa-root' },
      h('div', { className: 'msa-card' }, `Session: ${sessionId || '(none)'}`))
  }

  ctx.slot({
    name: 'sidebar.right.pane.tab',
    id: 'my-side-app',
    meta: { label: 'My Side App', icon: AppIcon, width: { min: 320, initial: 420, max: 760 }, teamOnly: false },
  }, AppPane)
}
```

## 5. Other Desktop UI Slots & Zero-JS Theme Plugins

All 15 host slots (`app/ui/src/slots.js`):
- Session-scoped: `sidebar.right.pane.tab` (keyed), `tool.call.toolview` (keyed), `conversation.chat.node` (keyed), `conversation.chat.markdown.fence` (hoc), `conversation.input.right` (list).
- Root-scoped: `settings.section`, `settings.section.icon`, `settings.general.item`, `settings.action`, `shell.overlay`, `sidebar.panellist`, `sidebar.entry`, `sidebar.footer.action` (all list); `sidebar.settings` (single); `main` (keyed).

**Pure JSON theme plugin** (no JS, no code consent needed): put `theme` in `manifest.json` with `id`, `label`, `light` and `dark` maps containing all 8 `#rrggbb` keys (`bg`, `sidebar`, `bubble`, `card`, `text`, `user`, `userText`, `accent`), plus optional `css` (max 64 KB, offline CSSOM-sanitized).

## 6. Host Native Plugins (`ds-bot/plugin-sdk`)

When a Side App also needs backend tools, prompts, team delivery, or an exclusive team slot (such as `browser`), pair it with a host module importing `defineBotPlugin` or `defineBrowserProvider` from `'ds-bot/plugin-sdk'` (alias `'ds-bot/browser-provider'`):

- Wait for `dsBotPlugins` (or `dsBotBrowser` for browser providers) via `ctx.inject(['dsBotPlugins'], (c) => ...)` — never export `inject = { optional: [...] }` (invalid in Cordis v4) — and register the descriptor via `registerPlugin(descriptor)` (or `registerProvider(descriptor)` for browsers).
- `mount(host)` provides: `host.ctx`, `host.rt`, `host.defineTool(spec)`, `host.registerTool(def)` (cannot override core DS Bot tools), `host.unregisterTool(name)`, `host.addSystemPrompt(text)`, `host.onDispose(fn)`, `host.pluginDataDir(botId?)`, `host.resolveSessionContext(execOrSessionId)`, and `host.deliver({ text, botId | roomId | sessionId, mode?, silent?, requestId? })` (confined strictly to sessions owned by the current Bot team).
- Security gates: execution tiers (`data`, `declarative`, `sandboxed-ui`, `trusted-worker`; DSH code bundles must use `trusted-worker`), consent fingerprints, kill-list circuit breaker, and scrubbed child env (`$DSH_SECRET_<NAME>` only).
