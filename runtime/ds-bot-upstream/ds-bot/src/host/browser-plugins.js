// The whole team uses one active browser plugin in the `browser` slot.
// Built-in Bot Browser (default), Read-only Browser, and third-party providers
// all mount through DS Bot's unified plugin runtime, with per-Bot isolated profiles,
// desktop CDP pane integration, write-action pre-grants, and handoff cards.
import { isAbsolute, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { checkLocalBrowserAvailable } from './browser/executable.js'
import { mountBrowserPlugin } from './browser/mount.js'
import { sessionComplete } from './browser/session-model.js'
import * as refs from './browser/refs.js'

export const DEFAULT_BROWSER_PLUGIN_ID = 'builtin:bot-browser'
export const browserPlugins = { 'bot-browser': refs }

const LEGACY_BROWSER_CONFIG_ALIASES = new Set(['bot-browser', 'refs', 'script', 'task'])

export function appBrowserEndpoint(botId, downloadRoots, ipc = process) {
  if (typeof ipc?.send !== 'function' || typeof ipc?.on !== 'function' || typeof ipc?.off !== 'function') {
    throw new Error('The app browser relay is unavailable.')
  }
  const id = randomUUID()
  return new Promise((resolve, reject) => {
    let settled = false
    const cleanup = () => {
      clearTimeout(timeout)
      ipc.off('message', receive)
    }
    const timeout = setTimeout(() => {
      if (settled) return
      settled = true
      ipc.off('message', receive)
      reject(new Error('The app browser relay did not respond.'))
    }, 10_000)
    const receive = message => {
      if (settled) return
      if (message?.type !== 'ds-bot:browser-endpoint-response' || message.id !== id) return
      settled = true
      cleanup()
      if (typeof message.url === 'string') resolve(message.url)
      else reject(new Error(message.error || 'The app browser relay is unavailable.'))
    }
    ipc.on('message', receive)
    try {
      ipc.send({ type: 'ds-bot:browser-endpoint', id, botId, downloadRoots }, error => {
        if (error) receive({ type: 'ds-bot:browser-endpoint-response', id, error: error.message })
      })
    } catch (error) {
      if (!settled) {
        settled = true
        cleanup()
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    }
  })
}

// Standalone DS Bot injects `DS_BOT_APP=1` and a parent-child Node IPC channel that
// serves sidebar CDP endpoints (`ds-bot:browser-endpoint`). DSH Desktop plugin mode
// lacks that relay, so interactive Playwright backends launch an independent Chromium.
export function canControlAppPane({ env = process.env, ipc = process } = {}) {
  return env?.DS_BOT_APP === '1' && typeof ipc?.send === 'function'
}

export function hostCanControlAppPane(rt) {
  const cfg = rt?.config
  return canControlAppPane({
    env: cfg?.browserPaneEnv !== undefined ? cfg.browserPaneEnv : process.env,
    ipc: cfg?.browserPaneIpc !== undefined ? cfg.browserPaneIpc : process,
  })
}

const GRANT_KINDS = new Set(['post', 'upload', 'download', 'delete'])

export function defaultBrowserHeadless(platform, env = process.env) {
  return platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY
}

function optionalNumber(config, key) {
  const value = config[key]
  if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value) || value <= 0)) throw new TypeError(`${key} must be a positive number`)
  return value
}

function optionalString(config, key) {
  const value = config[key]
  if (value !== undefined && typeof value !== 'string') throw new TypeError(`${key} must be a string`)
  return value
}

function grantAllows(bot, action) {
  return (Array.isArray(bot.browserGrants) ? bot.browserGrants : []).some(grant => {
    if (!grant || typeof grant.site !== 'string' || !Array.isArray(grant.kinds)) return false
    if (grant.until !== undefined
      && (typeof grant.until !== 'number' || !Number.isFinite(grant.until) || grant.until <= Date.now())) return false
    const site = grant.site.toLowerCase()
    const host = action.host.toLowerCase()
    const siteMatches = site === '*' || host === site || host.endsWith(`.${site}`)
    return GRANT_KINDS.has(action.kind) && siteMatches && (grant.kinds.includes('*') || grant.kinds.includes(action.kind))
  })
}

// A handoff card answers into the Bot's own chat. A group turn has no card, so its
// hold keeps no call and the browser panel clears it without telling the Bot. The part
// that raised it is kept too, so the answer comes back to that thread, not to the
// foreground chat the user happens to be reading.
export function handoffHold(rt, botId, { sessionId, callId, rootCallId, ...hold }) {
  const own = sessionId !== undefined && rt.chatOwners.get(sessionId) === botId && !rt.taskOwners?.has(sessionId)
  return own && callId !== undefined
    ? {
        ...hold,
        callId,
        ...(typeof rootCallId === 'string' && rootCallId !== '' && rootCallId !== callId ? { rootCallId } : {}),
        sessionId,
      }
    : hold
}

async function authorizeBrowserAction(rt, exec, botId, action) {
  await rt.load()
  const bot = rt.botOf(botId)
  if (bot === undefined) throw new Error('Unknown Bot')
  if (action.kind === 'payment') {
    throw new Error(`This looks like a payment ("${action.label}" on ${action.host}). The user makes payments themselves: call browser_handoff with reason "payment" and stop. Nothing was done.`)
  }
  const verbs = {
    post: { en: 'post', zh: '发布内容' },
    upload: { en: 'upload files', zh: '上传文件' },
    download: { en: 'download a file', zh: '下载文件' },
    delete: { en: 'delete something', zh: '删除内容' },
  }
  if (GRANT_KINDS.has(action.kind) && rt.inScheduledCheck?.()) {
    throw new Error(`Scheduled check scripts are read-only and cannot ${verbs[action.kind].en} on ${action.host}. Nothing was done.`)
  }
  if (!GRANT_KINDS.has(action.kind) || grantAllows(bot, action)) return
  if (exec.signal?.aborted) throw new Error('The approval was cancelled. Nothing was done.')

  const approval = rt.ctx.get?.('approval')
  const agent = exec.agent
  if (approval === undefined || agent?.session === undefined) {
    throw new Error(`This action needs the user's approval, and there is no way to ask here, so nothing was done.`)
  }
  const verb = verbs[action.kind]
  const reason = `Let ${bot.name} ${verb.en} on ${action.host}: "${action.label}"?`
  const displayReason = {
    en: reason,
    zh: `允许${bot.name}在 ${action.host} 上${verb.zh}“${action.label}”吗？`,
  }
  let outcome
  try {
    outcome = await (rt.requestActionApproval ?? (request => approval.request(request)))({
      agent,
      toolName: exec.name,
      ...(exec.callId !== undefined ? { callId: exec.callId } : {}),
      reason,
      displayReason,
      ...(exec.signal ? { signal: exec.signal } : {}),
    }, { kind: 'browser', action })
  } catch {
    throw new Error('The approval service was unavailable. Nothing was done.')
  }
  if (outcome === 'allowed-once') return
  if (outcome === 'rejected') {
    throw new Error(`The action "${action.label}" on ${action.host} was not approved (either the user declined it or approval prompts are disabled in this session). Do not try this action again unless the user asks. Nothing was done.`)
  }
  if (outcome === 'cancelled') throw new Error('The approval was cancelled. Nothing was done.')
  throw new Error('The approval could not be obtained. Nothing was done.')
}

const BOT_BROWSER_META = {
  name: 'Bot Browser',
  description: 'Built-in browser for Bots to open pages, click, fill forms, and take screenshots, with per-Bot profiles and safety approvals.',
  locales: {
    zh: {
      name: 'Bot Browser',
      description: '内置浏览器：让 Bot 打开网页、点击、填表与截图，支持每 Bot 独立登录态与安全预授权。',
    },
  },
}

export function install(rt) {
  const rawName = typeof rt.config.browserPlugin === 'string'
    ? rt.config.browserPlugin.trim()
    : rt.config.browserPlugin
  const hasConfigName = rawName !== undefined && rawName !== null && rawName !== false && rawName !== ''
  const injected = rt.config.browserPluginApi
  if (hasConfigName && !injected && rawName !== 'readonly' && !LEGACY_BROWSER_CONFIG_ALIASES.has(rawName)) {
    throw new Error(`Unknown browser plugin "${rawName}". Choose bot-browser or readonly.`)
  }
  const playwrightUrl = optionalString(rt.config, 'playwrightUrl')
  const executablePath = optionalString(rt.config, 'browserExecutablePath')
  const downloadGraceMs = optionalNumber(rt.config, 'browserDownloadGraceMs')
  const headless = typeof rt.config.browserHeadless === 'boolean'
    ? rt.config.browserHeadless
    : defaultBrowserHeadless(process.platform)
  const profileRoot = join(rt.home, 'browser-profiles')
  const downloadRoot = join(rt.home, 'browser-downloads')

  async function downloadRoots(botId) {
    await rt.load()
    const team = rt.teamFolder()
    const requested = rt.workDirOf({ botId })
    const working = requested !== undefined && await rt.isFolder(requested) ? requested : team
    return [...new Set([working, team].filter(root => typeof root === 'string' && isAbsolute(root)))]
  }
  async function uploadRoots(botId) {
    const roots = await downloadRoots(botId)
    return [...new Set([...roots, join(downloadRoot, botId)])]
  }
  async function keyOf(exec) {
    await rt.load()
    const id = rt.selfOf(exec.agent?.session?.header?.id ?? exec.agent?.id)
    if (id === undefined || rt.botOf(id) === undefined) return undefined
    return id
  }

  let activeMounted = null
  rt.browserFrame = undefined
  // Invoked from time-context.js's agent/pre-step hook so parts.js stays the outermost
  // pre-step middleware even when Bot Browser is mounted at startup.
  const preStepHooks = new Set()
  const dispatchBrowserPreStep = async payload => {
    for (const fn of Array.from(preStepHooks)) await fn(payload)
  }
  rt.browserPreStep = undefined
  const paneIpc = rt.config.browserPaneIpc !== undefined ? rt.config.browserPaneIpc : process
  const controlsAppPane = hostCanControlAppPane(rt)
  const cdpConnect = controlsAppPane
    ? (paneIpc === process ? appBrowserEndpoint : (botId, roots) => appBrowserEndpoint(botId, roots, paneIpc))
    : undefined

  function mountToolsWithHost(host, { toolDefs, openSession }) {
    const mounted = {}
    mountBrowserPlugin(rt.ctx, {
      api: mounted,
      toolDefs,
      register: tool => host.registerTool(tool),
      defineTool,
      profileRoot,
      downloadRoot,
      downloadRoots,
      uploadRoots,
      headless,
      playwrightUrl,
      executablePath,
      downloadGraceMs,
      connect: cdpConnect,
      getHold: botId => rt.browserChannel?.holdOf(botId) ?? null,
      onHold: (botId, hold) => rt.browserChannel?.setHold(botId, hold && handoffHold(rt, botId, hold)),
      subscribeHolds: listener => rt.browserChannel?.subscribeHolds?.(listener),
      onPreStep: fn => {
        preStepHooks.add(fn)
        rt.browserPreStep = dispatchBrowserPreStep
        return () => {
          preStepHooks.delete(fn)
          if (preStepHooks.size === 0) rt.browserPreStep = undefined
        }
      },
      authorize: (exec, botId, action) => authorizeBrowserAction(rt, exec, botId, action),
      completeFor: rt.config.browserComplete
        ? () => rt.config.browserComplete
        : exec => sessionComplete(rt.ctx, exec, rt),
      keyOf,
      ...(openSession ? { openSession } : {}),
    })
    activeMounted = mounted
    rt.browserFrame = botId => mounted.frame?.(botId)
    return {
      drop: botId => mounted.drop?.(botId),
      frame: botId => mounted.frame?.(botId),
      dispose: async () => {
        if (activeMounted === mounted) {
          activeMounted = null
          rt.browserFrame = undefined
        }
        await mounted.dispose?.()
      },
    }
  }

  // Provide the browser slot host context so third-party `defineBrowserProvider` plugins
  // can reuse DS Bot's per-Bot profiles, desktop CDP pane, grants, and handoff cards.
  rt.plugins?.registerSlotContext?.('browser', (_rt, _desc, host) => ({
    profileRoot,
    profileDir: botId => join(profileRoot, String(botId)),
    downloadRoot,
    downloadRoots,
    uploadRoots,
    headless,
    playwrightUrl,
    executablePath,
    downloadGraceMs,
    resolveBotId: keyOf,
    connectCdp: cdpConnect,
    getHold: botId => rt.browserChannel?.holdOf(botId) ?? null,
    onHold: (botId, hold) => rt.browserChannel?.setHold(botId, hold && handoffHold(rt, botId, hold)),
    subscribeHolds: listener => rt.browserChannel?.subscribeHolds?.(listener),
    authorize: (exec, botId, action) => authorizeBrowserAction(rt, exec, botId, action),
    completeFor: rt.config.browserComplete
      ? () => rt.config.browserComplete
      : exec => sessionComplete(rt.ctx, exec, rt),
    mountBrowserTools: ({ toolDefs, openSession }) => mountToolsWithHost(host, { toolDefs, openSession }),
  }))

  // Register built-in browser plugins into the unified `browser` slot.
  // Bot Browser is registered first as the default built-in browser control plugin.
  const botBrowserDefs = refs.tools ?? refs.toolDefs ?? []
  rt.plugins?.registerBuiltin?.({
    id: DEFAULT_BROWSER_PLUGIN_ID,
    name: BOT_BROWSER_META.name,
    description: BOT_BROWSER_META.description,
    category: 'browser',
    slot: 'browser',
    supportsGrants: true,
    controlsPane: controlsAppPane,
    toolPrefixes: botBrowserDefs.map(t => t.name),
    locales: BOT_BROWSER_META.locales,
    mount(host) {
      if (!controlsAppPane && !playwrightUrl) {
        const check = checkLocalBrowserAvailable({ executablePath, headless })
        if (!check.ok) throw Object.assign(new Error(check.reason), { code: 'browser/unavailable' })
      }
      return mountToolsWithHost(host, { toolDefs: botBrowserDefs })
    },
  })

  rt.plugins?.registerBuiltin?.({
    id: 'builtin:readonly',
    name: 'Read-only Browser',
    description: 'Bots can read the page you have open (title, URL, visible text) via read_browser, without clicking or typing.',
    category: 'browser',
    slot: 'browser',
    supportsGrants: false,
    controlsPane: false,
    toolPrefixes: ['read_browser', 'open_browser'],
    locales: {
      zh: {
        name: '只读浏览器',
        description: '只读模式：Bot 只能通过 read_browser 读取你打开的页面内容，不会点击或输入。',
      },
    },
    mount() {
      activeMounted = null
      return { dispose: () => {} }
    },
  })

  // Test/config injected browserPluginApi: mount synchronously so existing tests that
  // read `rt.teamTools` immediately after `createRuntime()` continue to pass.
  if (injected) {
    const defs = injected.tools ?? injected.toolDefs ?? []
    rt.plugins?.registerBuiltin?.({
      id: 'builtin:injected',
      name: 'Injected Browser',
      description: 'Browser plugin provided via runtime configuration.',
      category: 'browser',
      slot: 'browser',
      supportsGrants: true,
      controlsPane: controlsAppPane,
      toolPrefixes: defs.map(t => t.name),
      mount(host) {
        return mountToolsWithHost(host, { toolDefs: defs })
      },
    })
  }

  // Synchronously pre-mount built-in browser slot targets (default Bot Browser, explicit
  // readonly, or injected browserPluginApi) when state is ready so callers inspecting
  // `rt.teamTools` immediately after `createRuntime()` see the tools at once.
  const savedTarget = rt.plugins?.desiredSlotTarget?.('browser')
  let premounted = false
  if (typeof savedTarget === 'string' && savedTarget.startsWith('builtin:')) {
    premounted = rt.plugins.mountBuiltinSlotSync?.('browser', savedTarget) === true
  }
  // A built-in target has everything it needs right here, so a slot-only reconcile brings it back.
  // A `dsh:`/`mcp:` target needs the bundle catalog a full pass refreshes: reconciling it alone
  // would read the empty cold-start cache, call an installed bundle unavailable and fall back. That
  // case belongs to the full store sync (#2730 / #2787), which this change leaves alone.
  if (!premounted && typeof savedTarget === 'string' && savedTarget.startsWith('builtin:')) {
    // The store sync that would have done this fires while `plugins` is still installing (`memory`
    // installs first and loads the store), so it is gone by now.
    const reconciled = rt.plugins?.reconcileSlot?.('browser')
    if (reconciled !== undefined) {
      void reconciled.catch(error => rt.warn?.('ds-bot: the browser slot did not come back as saved: %s', error))
    }
  }

  // A deleted Bot leaves no browser state behind: close its session and drop the profile dir.
  if (typeof rt.deleteBot === 'function') {
    const originalDelete = rt.deleteBot.bind(rt)
    rt.deleteBot = async (id) => {
      const result = await originalDelete(id)
      const activeHandle = rt.plugins?.getActiveMount?.('slot:browser')?.handle
      if (typeof activeHandle?.drop === 'function') {
        await activeHandle.drop(id).catch(() => {})
      } else if (typeof activeMounted?.drop === 'function') {
        await activeMounted.drop(id).catch(() => {})
      } else {
        await rm(join(profileRoot, String(id)), { recursive: true, force: true }).catch(() => {})
      }
      return result
    }
  }
}
