import { Fragment, createElement as h, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { noteClientError } from '../../../ds-bot/src/client/diagnostics.js'
import { ensureLocale, installLocale } from '../../../ds-bot/src/client/i18n.js'
import { readSavedPrefs } from '../../../ds-bot/src/client/team-core/store.js'
import { readAppearance } from '../../../ds-bot/src/shared/appearance.js'
import { createLocale, registerBuiltinPresetLocales, setAppLocaleService } from './locale.js'
import { App } from './app.js'
import { openSessionFollow } from './api.js'
import { startInitialStatePrefetch } from './boot-prefetch.js'
import { ChatErrorBoundary } from './error-boundary.js'
import { registerMathStyleLoader } from './math-render.js'
import { paintMode } from './mode.js'
import { pluginRuntime, setExternalServicePreparer } from './plugin-runtime.js'
import { loadEngineSettingsBridgeChunk } from './settings-entry-lazy.js'
import { installShortInputSpellcheck } from './desktop-native.js'
import { slots } from './slots.js'
import { createTeam } from './team.js'
import './app.css'
import './composer-classic.css'
import './message-parity.css'
import 'virtual:ds-bot-eager.css'

registerMathStyleLoader(() => import('katex/dist/katex.min.css'))

// Keep liveSystemTag empty until main-process IPC reports an OS language so browser
// `navigator.language` updates on `languagechange` are never shadowed when IPC is absent.
let liveSystemTag = ''
const refreshSystemTag = typeof globalThis.dsBotApp?.systemLanguage === 'function'
  ? () => Promise.resolve(globalThis.dsBotApp.systemLanguage()).then((tag) => {
    if (typeof tag === 'string' && tag.trim() !== '') liveSystemTag = tag
    return tag
  }).catch(() => undefined)
  : null
const appLocale = createLocale(navigator.language, {
  getSystemTag: () => liveSystemTag || navigator.language,
  refreshSystemTag,
})
globalThis.dsBotApp?.onSystemLanguage?.((tag) => {
  if (typeof tag !== 'string' || tag.trim() === '') return
  liveSystemTag = tag
  appLocale.syncSystemTag(tag)
})
setAppLocaleService(appLocale)
registerBuiltinPresetLocales(appLocale)
installLocale(appLocale, {
  onError: (_lang, err) => { noteClientError('i18n-load', err) },
})

// Start prefetching both the active locale pack and the initial team `state` (plus its
// opening DM session stream) immediately at T=0 so network/chunk I/O overlaps with IPC,
// plugin setup, and initial React mount.
const guessedLang = appLocale.getLocale().active
startInitialStatePrefetch(guessedLang, openSessionFollow)
const guessedLocaleLoad = ensureLocale(guessedLang).catch((err) => {
  console.error(`ds-bot: failed to load initial locale "${guessedLang}"`, err)
  noteClientError('i18n-load', err)
})

pluginRuntime.provide('slots', slots)
pluginRuntime.provide('locale', appLocale)
pluginRuntime.provide('react', Object.freeze({ createElement: h, Fragment, useState, useEffect, useLayoutEffect, useMemo, useCallback, useRef, useSyncExternalStore }))
pluginRuntime.use({
  id: 'ds-bot.builtin-tool-views',
  name: 'Built-in tool views',
  pages: ['classic-chat'],
  load: async () => {
    const mod = await import('./builtin-tool-views.js')
    return { apply: () => mod.registerBuiltinToolViews(slots) }
  },
})
pluginRuntime.use({
  id: 'ds-bot.classic-plan-view',
  name: 'Classic plan card',
  pages: ['classic-chat'],
  load: async () => {
    const mod = await import('./classic-plan-view.js')
    return { apply: () => mod.registerClassicPlanView(slots) }
  },
})
pluginRuntime.use({
  id: 'ds-bot.engine-settings',
  name: 'Engine settings',
  pages: ['settings'],
  load: async ({ attempt = 0 } = {}) => {
    const mod = await loadEngineSettingsBridgeChunk(attempt)
    return { apply: ctx => mod.applyEngineSettingsPlugin(ctx) }
  },
})
globalThis.dsBotPlugins = pluginRuntime
document.documentElement.lang = guessedLang
// Mark desktop runtime so shared DS Bot views skip DSH plugin-only document.body style writes.
document.documentElement.dataset.dsbDesktop = ''
installShortInputSpellcheck(document)
// macOS puts the window buttons at the band's left end, over the sidebar (app.css).
if (/mac/iu.test(navigator.userAgentData?.platform ?? navigator.platform)) document.documentElement.dataset.mac = ''

// Light or dark before the team arrives; then the team's choice (mode.js).
paintMode(readAppearance(readSavedPrefs()?.appearance).mode)

const root = createRoot(document.getElementById('root'))
const INITIAL_SYSTEM_LANG_WAIT_MS = 150
const INITIAL_LOCALE_WAIT_MS = 800
const onPluginsChange = ({ action } = {}) => import('./ui-plugin-loader.js')
  .then(async (mod) => {
    const meta = action === 'pluginsRetry'
      ? await mod.reloadExternalUiPlugins?.(pluginRuntime)
      : await mod.syncExternalUiPlugins?.(pluginRuntime)
    if (typeof meta?.error === 'string' && meta.error.trim() !== '') {
      noteClientError('ui-plugin-loader', new Error(meta.error))
    }
  })
  .catch((err) => {
    console.error('ds-bot: failed to sync external UI plugins', err)
    noteClientError('ui-plugin-loader', err)
  })
const initialSystemLanguage = refreshSystemTag
  ? (() => {
    let timer = null
    return Promise.race([
      refreshSystemTag().then((tag) => {
        if (typeof tag === 'string' && tag.trim() !== '') appLocale.syncSystemTag(tag)
      }),
      new Promise((resolve) => { timer = setTimeout(resolve, INITIAL_SYSTEM_LANG_WAIT_MS) }),
    ]).finally(() => { if (timer !== null) clearTimeout(timer) })
  })()
  : Promise.resolve()

void initialSystemLanguage.then(async () => {
  const initialLang = appLocale.getLocale().active
  let localeTimer = null
  const initialLoad = initialLang === guessedLang
    ? guessedLocaleLoad
    : ensureLocale(initialLang).catch((err) => {
      console.error(`ds-bot: failed to load initial locale "${initialLang}"`, err)
      noteClientError('i18n-load', err)
    })
  await Promise.race([
    initialLoad,
    new Promise((resolve) => { localeTimer = setTimeout(resolve, INITIAL_LOCALE_WAIT_MS) }),
  ]).finally(() => { if (localeTimer !== null) clearTimeout(localeTimer) })
  // Start the team store immediately before first render (without blocking FCP) so
  // already-prefetched state and session streams connect without waiting for post-paint useEffect.
  const team = createTeam({ onPluginsChange })
  let prestartedStop = team.start()
  const safetyTimer = setTimeout(() => {
    if (prestartedStop) {
      const stop = prestartedStop
      prestartedStop = null
      stop()
    }
  }, 5_000)
  return {
    team,
    takeStop() {
      clearTimeout(safetyTimer)
      const stop = prestartedStop
      prestartedStop = null
      return stop
    },
  }
}).catch((err) => {
  console.error('ds-bot: boot setup failed', err)
  noteClientError('boot-setup', err)
  return null
}).then((initialTeam) => {
  initialTeam ??= { team: createTeam({ onPluginsChange }) }
  const targetTeam = initialTeam.team
  let dshServicesReady = null
  setExternalServicePreparer(pluginRuntime, () => {
    dshServicesReady ??= import('./dsh-session-services.js').then(({ createDshSessionServices }) => {
      const { uiSession, sessions, workspaces } = targetTeam.attachDshSessionServices(createDshSessionServices)
      pluginRuntime.provide('uiSession', uiSession)
      pluginRuntime.provide('sessions', sessions)
      pluginRuntime.provide('workspaces', workspaces)
    }).catch((err) => {
      dshServicesReady = null
      throw err
    })
    return dshServicesReady
  })
  document.documentElement.lang = appLocale.getLocale().active
  root.render(h(ChatErrorBoundary, { name: 'app', variant: 'pane' }, h(App, { initialTeam })))
  // Defer post-paint helpers past first render so their chunks stay out of eager JS.
  // Fall back to setTimeout when hidden because requestAnimationFrame pauses in background windows.
  const runDeferredBoot = () => {
    void import('../../../ds-bot/src/client/motion-rest.js')
      .then(mod => mod.installMotionRest())
      .catch((err) => {
        console.error('ds-bot: failed to install motion rest', err)
        noteClientError('motion-rest', err)
      })
    void import('./ui-plugin-loader.js')
      .then(mod => mod.loadExternalUiPlugins(pluginRuntime))
      .catch((err) => {
        console.error('ds-bot: failed to load external UI plugins', err)
        noteClientError('ui-plugin-loader', err)
      })
  }
  if (!document.hidden && typeof requestAnimationFrame === 'function') requestAnimationFrame(runDeferredBoot)
  else setTimeout(runDeferredBoot, 0)
})
