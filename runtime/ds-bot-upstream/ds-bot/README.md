# ds-bot

The core [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH) plugin that powers DS Bot—turning DSH into a team of long-lived Bots with group chats, memory, tools, local agents, connectors, IM/mobile bridges, and a local API/MCP gateway. For product overview, install steps, and screenshots, see the [root README](../README.md).

Tested with DSH `0.2.2-rc.5` (Desktop app, DSH Desktop, and DSH Web).

- **Operations, diagnostics & recovery**: [Self-Maintenance & Operations Reference](../docs/self-maintenance.md) · bundled [`ds-bot-maintenance`](src/host/skills/ds-bot-maintenance/SKILL.md) skill
- **Extensions, plugins, connectors & MCP**: [Plugin & Extension Development Reference](../docs/plugin-development.md) · bundled [`ds-bot-plugin-dev`](src/host/skills/ds-bot-plugin-dev/SKILL.md) skill
- **Full user manual (bundled for Bots)**: [`ds-bot-manual`](src/host/skills/ds-bot-manual/SKILL.md)

## Package entry points & CLI

`ds-bot` exposes subpath plugins and libraries in `package.json`:

| Export / Bin | Purpose |
|---|---|
| `ds-bot` (`plugin.js` → `index.js`) | Main Bot team host plugin + client UI (`./client` → `client.js`) |
| `ds-bot/web-search` (`web-search.js`) | `auto` web-search provider (independent of Bot team code) |
| `ds-bot/web-fetch` (`web-fetch.js`) | `auto` tiered HTTP + isolated-browser web-fetch provider |
| `ds-bot/code-mode` (`code-mode.js`) | Opt-in experimental script execution sandbox (`config.codeMode.enabled: true`) |
| `ds-bot/plugin-sdk` (`src/host/plugins/sdk.js`) | SDK for external Bot plugins and custom browser providers (`./browser-provider`) |
| `ds-bot/deep-view/{core,react,fence-languages}` | Vendored Deep View blueprint engine used by `show_view` and desktop UI |
| `ds-bot` CLI (`bin/ds-bot-cli.mjs`) | `mcp` (stdio bridge), `send`, `bots`, `groups`, `run`, `event`, `health`, `doctor`, `repair-session` (`ds-bot-mcp` alias preserved) |

## Install & profile diagnostics

Full install instructions live in the [root README](../README.md#install). For local plugin development in a DSH checkout, add `ds-bot` to a profile's `package.json`:

```json
{
  "dependencies": { "ds-bot": "link:/path/to/ds-bot" },
  "dsh": { "profile": { "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "ds-bot"] } }
}
```

Run `pnpm install` in the profile folder, then start DSH (`pnpm -s dsh --profile web --no-open`). First launch creates a Main Bot named **Chief**.

### Profile doctor (`npx ds-bot doctor`)

If DSH was upgraded and DS Bot stays pending because a profile kept stale pins of official `@deepseek-ai/*` runtime/bundle packages, run the manual diagnostic/repair CLI (chats, settings, and credentials are never touched):

```sh
npx ds-bot doctor        # list pinned DSH packages incompatible with running DSH
npx ds-bot doctor --fix  # remove incompatible DSH pins and run pnpm install
```

If another plugin brings an incompatible transitive DSH dependency, the report prints `pnpm why @deepseek-ai/<package>` instead of removing it.

**Upgrading from legacy `dsh-bot`**: remove the legacy `dsh-bot` package from the profile before adding `ds-bot` (both use plugin id `bot`). Team data in `bot/` stays in place; browser settings, theme, and Bot colors migrate on first start.

## Configuration

All options are optional and live under the `bot` entry in the profile's `cordis.patch.yml`:

```yaml
- id: bot
  name: ds-bot
  config:
    workspace: /path/to/workspace     # default team workspace; default <home>/workspace
    home: /path/to/bot-data           # team data directory; default $DSH_HOME/bot
    mainName: Chief                   # initial Main Bot name (first run only)
    mainRole: Main Bot                # initial Main Bot role (first run only)
    checkRatio: 0.8                   # fraction of usable context window triggering context steward
    # checkTokens: 380000             # optional absolute token cap on the check line
    browser: true                     # force Bot browser panel on/off (default on in Desktop only)
    browserPlugin: bot-browser        # bot-browser (default) | readonly
    browserHeadless: false            # headless mode for Bot Browser
    # browserExecutablePath: ...      # explicit Chromium/Chrome/Edge path
    # playwrightUrl: ...              # optional remote Playwright server URL
    codeMode:
      enabled: false                  # opt-in code-mode script sandbox
    memory: true                      # false disables memory tools, sections, and panel
    memoryReview: true                # false disables post-turn automatic memory review
    diagnosticsFile: false            # keep diagnostics in memory only (default <home>/logs/diagnostics.jsonl)
    updateCheck: true                 # check npm/GitHub for newer ds-bot on window open
    # updateRegistry: https://...     # restrict npm update checks to one registry
    github: false                     # hide the built-in GitHub connector
```

**Plugin updates**: on window open, DS Bot checks npm (or GitHub Releases for `github:…#vX.Y.Z` installs) and offers in-place updates via the DSH plugin manager (never offered for `link:` checkouts). If `package.json` sets `dsBot.verifiedDsh` (and optional `dsBot.minBot`), the same update card can also offer the verified DSH version.

## Core technical contracts

### Roles, groups & Local API

- **Roles**: Only the user deletes Bots, changes Main Bot status, or changes Bot permission/agent presets. Main Bots create/update other Bots and manage groups; group admins manage their own group.
- **Groups**: In a Bot's group reply, `@Name` is display-only—Bots assign in-group work via `delegate_work` (and reach a group from outside via `post_to_group` with `intent: "request"`). Each member keeps a dedicated Session per group; multi-stage work runs under `group_goal` (`/goal`).
- **Local API & MCP**: Unified loopback gateway in `src/host/api/` (off by default, `127.0.0.1:17830`) serving `/v1/*` REST + SSE, Streamable HTTP MCP (`/mcp`), optional OpenAI-compatible `/compat/openai/v1/*`, and `ds-bot` CLI commands with scoped, hashed Bearer tokens.

### Models

Model Bots run on DSH's agent loop and model service; local-agent Bots delegate tools, model access, and context to an installed CLI; auxiliary calls (context steward, checkpoints, handoffs, memory review, image reading, side chats, `browser_task`) call the model service outside the agent loop; web search/fetch and DeepSeek OCR/TTS/ASR make direct service requests.

- Provider settings live in `cordis.patch.yml` (`llm-pi-ai`) and keys in `.credentials.yaml` or env vars, managed via **Settings → Models → Providers**.
- **Subscription plans (standalone desktop app)**: **ChatGPT Plan** (`openai-chatgpt`) and **SpaceXSI Plan** (`xai-plan`) sign in via OAuth and store credentials separately using OS-backed secure storage / `0600` token files.
- **Context window & check line**: Give every custom model an explicit `contextWindow`. Usable window = `contextWindow - maxTokens`; hard line = `95%` of usable window; steward check line = `checkRatio` (`0.8` default, optionally capped by `checkTokens`). If a model omits `contextWindow`, `llm-pi-ai` defaults to `128,000` (its `1,000,000` synthetic fallback is treated as unset), and the steward falls back to `DEFAULT_WINDOW = 128,000`.
- **DeepSeek services** (**Settings → Models → DeepSeek services**): With an official `https://api.deepseek.com` key configured in **Providers**, users can independently enable `read_document` OCR, DeepSeek TTS, and DeepSeek ASR (all off by default, billed to the user's key; proxy routes never receive the key). See [design](../docs/plans/2026-11-14-deepseek-services.md).

### Memory

Plain Markdown files (`MEMORY.md` + `[[topic]]` files) in [Agent Memory Repo](https://github.com/AgentMemoryRepo/agentmemoryrepo) format, across three scopes: Bot own memory, per-group memory, and team memory.

- **Tools & review**: `bot_remember`, `bot_forget`, `bot_recall`, plus automatic post-turn review (writes only user-stated facts in the user's language; refuses keys/passwords/IDs) and at-most-daily background tidy (reversibly logged in `journal.jsonl`).
- **Prompt caching**: Bot and team `MEMORY.md` freeze into the system prompt per conversation part; group `MEMORY.md` injects as a session-start snapshot; later updates and topic recalls inject as turn messages so provider prefix caches hold.
- **Limits**: `12,000` chars (group) / `8,000` (Bot) / `4,000` (team) for `MEMORY.md` (at most `2%` of usable context window), `300` chars per entry, `16,000` chars per topic; overflow archives to `earlier`. Deleted Bots/groups move to `memory/archive/`.

### Web search

`ds-bot/web-search` registers the `auto` search provider (`cordis.patch.yml` sets `searchProvider: auto`):

1. Respects any non-`auto` `searchProvider` configured in the profile.
2. Uses the asking conversation's own model route and key (Anthropic Messages, OpenAI Responses, Gemini, or declared `searchApis` on `https://` bases such as DeepSeek, Ollama, Kimi, Zhipu, MiMo), preserving provider `summary` extracts.
3. Falls back to keyless Bing/DuckDuckGo HTML search; fails explicitly if none succeed.

**Disabling `web-search-auto`**: turning off the `web-search-auto` row alone leaves `searchProvider: auto` dangling and causes `WEB_PROVIDER_CONFIGURED_MISSING`. Always override the `web` row's `searchProvider` too (restating `fetchProvider` because row config replaces the whole object):

```yaml
- id: web-search-auto
  name: ds-bot/web-search
  disabled: true
- id: web
  name: '@deepseek-ai/dsh-web'
  config:
    searchProvider: deepseek-official
    fetchProvider: auto
```

### Web fetch

`ds-bot/web-fetch` registers `fetchProvider: auto` in `cordis.patch.yml`, running in two stages:

1. Direct HTTP(S) fetch with charset decoding and SSRF-safe redirect checks (public origins cannot redirect to loopback, private, or link-local addresses).
2. Automatic fallback to an isolated, ephemeral browser (non-persistent Electron window in the desktop app, or headless `playwright-core` outside it) on WAF/anti-bot blocks (`403`/`406`/`429`/`503`/`52x`), empty SPA shells, or transport errors. User/Bot cookies are never touched and CAPTCHAs are never bypassed.

Switch providers in **Settings → Tools → Web search** or set `fetchProvider: http` in `cordis.patch.yml` if disabling `web-fetch-auto`.

### Bot browser

- **Built-in default**: **Bot Browser** (`builtin:bot-browser`) is enabled by default in **Settings → Plugins** (toggle off to fall back to read-only `read_browser` / `open_browser`). Per-Bot profiles live under `bot/browser-profiles/<botId>/`, with per-site action grants and cookie/localStorage import in **Settings → Tools → Browser** (desktop app only).
- **Read-only DOM reader (`read_browser`)**: converts visible DOM (open Shadow DOM + same-origin iframes up to depth 3) to Markdown with `[#n]` element refs, never reads password / credit-card / OTP fields, and caps reads at `400,000` chars, `150,000` nodes, `5,000` table rows, `3,000` controls, and `1.5s`.
- **Safety**: `http`/`https` only; blocks cloud metadata (`169.254.x.x`) and DSH's own ports; logins, CAPTCHAs, and payments hand control back via `browser_handoff`. DSH Web has no embedded browser panel.

### Secrets

`request_secret` renders an inline Deep View card in the Bot's private chat (never in groups); the Bot never sees the raw value.

- **Injection & masking**: exposed to Bot shells as `DSH_SECRET_<NAME>` and usable in MCP env/headers/URLs (`$DSH_SECRET_<NAME>`). Exact values (`>= 8` chars everywhere, `4–7` chars at word boundaries) are replaced with `[secret:<NAME>]` before saving tool outputs or sending to models.
- **Storage & encryption**: `<DSH_HOME>/bot/secrets.json` (mode `0600`, atomic write). Optional passphrase encryption (scrypt + AES-256-GCM) in **Settings → Tools → Secrets**, unlockable unattended via `DS_BOT_SECRETS_PASSPHRASE` or `DS_BOT_SECRETS_PASSPHRASE_FILE`.
- **External providers**: optional 1Password CLI (`op://`) resolution via `src/host/secret-providers/`.

## Data and backups

Team data lives in `config.home` (default `$DSH_HOME/bot`, i.e. `~/.dsh/bot/` on macOS/Linux, `%USERPROFILE%\.dsh\bot\` on Windows). Full file-by-file inventory lives in `src/host/storage-manifest.js` and [docs/self-maintenance.md](../docs/self-maintenance.md). Key files in `bot/`:

| Path | Content |
|---|---|
| `state.json` | Team roster, groups, preferences, open requests, recent message previews |
| `coordination.sqlite` | Durable SQLite coordination store for deliveries, handoffs, and run state |
| `state.lock` | Active host lock (`pid`, host, heartbeat); second DSH opens read-only (`bot/read-only`) until lock releases |
| `ledger/`, `handoff-results/`, `segment-notes/` | Append-only group ledgers (`group-<id>.jsonl`), long handoff payloads, and segment handoff notes |
| `chat-index.sqlite`, `usage.sqlite` | FTS5 chat search index and token usage DB (rebuildable from Sessions) |
| `memory/`, `avatars/`, `ocr.json` | Three-scope Markdown memory + `journal.jsonl`, content-addressed avatar library, OCR cache |
| `secrets.json`, `xai-plan.json` | Saved secrets (treat as passwords) and `0600` SpaceXSI OAuth tokens |
| `api-*.json`, `api-audit.jsonl` | Local API config, salted Bearer token hashes, usage, audit log, and runtime endpoint |
| `browser-profiles/`, `browser-downloads/` | Per-Bot browser profiles and downloads |
| `workspace`, `logs/diagnostics.jsonl` | Default team workspace and redacted rolling error log (`1 MB` rotation) |

Chats themselves live in `$DSH_HOME/sessions/` (with DSH profiles in `$DSH_HOME/profiles/` and workspaces in `$DSH_HOME/storages/`). Quit DSH completely and back up all of `$DSH_HOME` (`bot/`, `sessions/`, `storages/`).

## Development

Requires Node `24` (or `22.19+`), plus `pnpm` and a sibling `../deepseek-harness` checkout (or `DSH_HARNESS`) for the smoke/desktop test benches.

```sh
npm ci                                   # plugin deps + esbuild
npm ci --prefix ../link                  # required by build-link & tests
npm run harness                          # pinned DSH packages, jsdom, oxlint (dev/harness/package-lock.json)
npm run build                            # builds all 5 committed bundles (build-client.mjs + build-link.mjs)
npm test                                 # unit tests + bundle checks (npm run test:windows for --test-concurrency=2)
node scripts/build-client.mjs --check    # verify client.js, assets/deep-view-rich.js, office.js, release-notes-generated.js
node scripts/build-link.mjs --check      # verify link.js
npm run lint                             # oxlint
npm run test:browser                     # real Chromium browser tests (once: npx playwright-core install --only-shell chromium)
npm run check                            # full local pipeline (dev/check.sh: unit build lint smoke web desktop)
```

- **Generated artifacts**: `npm run build` outputs `client.js`, `assets/deep-view-rich.js`, `office.js`, `src/shared/release-notes-generated.js`, and `link.js`. Never edit them by hand.
- **Test benches**: `dev/bench.sh <name> <webPort> <mockPort> [start|stop|reset|status]` runs DSH Web + `dev/mock-llm.mjs` in `../.dsh-test-<name>/`. Smoke test: `CONTEXT_WINDOW=100000 CHECK_RATIO=0.45 dev/bench.sh smoke 3101 8801 reset && node dev/smoke.mjs smoke 3101`. Linux Desktop bench: `dev/desktop-linux/desktop.sh <name> start` (Xvfb). Use `SLOT=0..9` to isolate parallel benches and always stop benches when done.
- **Real-model tools**: `dev/steward-eval.mjs` (steward prompt evaluation), `dev/llm-tap.mjs` (request/cache pass-through logger), and `dev/ui-shots.mjs` (automated UI screenshots).

## Layout

| Path | Purpose |
|---|---|
| `plugin.js`, `index.js`, `src/host/` | Host entrypoint (`plugin.js` loads `index.js` and optional `code-mode.js`) and server modules: roster/store/storage-manifest/coordination-db, tools, turns/delivery/steer/handoffs/bot-tasks, groups/ledger/goals/tasks, parts/steward/session-pool/chat-index, memory/learning, capabilities/builtin-packs/plugins, connectors/secrets/secret-providers/approval-review, local-agents, browser/computer, im/phone/mobile/remote, `api/` (Local API + MCP + OpenAI compat), cloud-auth/chatgpt/xai-plan/deepseek-services/telemetry |
| `src/client/` | Browser UI: sidebar, chat/transcript-tail, canonical `ui/` carriers (`deep-view.js`, `island.js`, `dialog.js`, `slider.js`, `popover.js`, `layers.js`, `controls.js`), Settings console, themes/motion, 8-language `locales/`, Bot browser panel |
| `src/deep-view/`, `src/office/`, `src/shared/` | Vendored Deep View blueprint engine, Office document tooling & skills, shared constants/characters/release-notes |
| `web-search.js`, `web-fetch.js`, `code-mode.js`, `cordis.patch.yml`, `bin/` | Standalone search/fetch providers, code-mode sandbox plugin, default profile patch, and `ds-bot` CLI binaries |
| `client.js`, `assets/deep-view-rich.js`, `office.js`, `link.js`, `src/shared/release-notes-generated.js` | Committed build outputs generated by `npm run build` |
| `scripts/`, `test/`, `dev/` | Build/lint/architecture-guard scripts, unit & browser tests, mock model, benches, smoke test, `dev/characters.mjs` (builds `src/shared/characters.js`) |

## License

[Apache-2.0](LICENSE)
