// Reactive locale service for the desktop app's own interface, matching DSH's locale
// contract (`getLocale`, `register`, `bind`) while adding user language selection and
// persistence in `localStorage`. Kept free of React imports so non-React modules and
// host-side tests (`ds-bot/test/frontend-audit-regressions.test.js`) can import it directly.

import { pickPreferredLanguageTag, resolveLocale } from '../../src/locale-match.mjs'

export { pickPreferredLanguageTag, resolveLocale }

const fill = (text, params) => (params
  ? text.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match))
  : text)

export const LANGUAGE_STORAGE_KEY = 'ds-bot:language'

// Native labels stay in each language's own script so a user can always find theirs.
export const LANGUAGE_OPTIONS = [
  ['auto', null],
  ['en', 'English'],
  ['zh', '简体中文'],
  ['zh-TW', '繁體中文'],
  ['ja', '日本語'],
  ['ko', '한국어'],
  ['es', 'Español'],
  ['fr', 'Français'],
  ['de', 'Deutsch'],
]

const VALID_PREFERENCES = new Set(LANGUAGE_OPTIONS.map(([id]) => id))

function readStoredPreference(storage) {
  try {
    const raw = storage?.getItem?.(LANGUAGE_STORAGE_KEY)
    return VALID_PREFERENCES.has(raw) ? raw : 'auto'
  } catch {
    return 'auto'
  }
}

function writeStoredPreference(storage, pref) {
  try {
    if (pref === 'auto') storage?.removeItem?.(LANGUAGE_STORAGE_KEY)
    else storage?.setItem?.(LANGUAGE_STORAGE_KEY, pref)
  } catch { /* private or unavailable storage */ }
}

export function createLocale(tag, options = {}) {
  const storage = options.storage !== undefined ? options.storage : globalThis.localStorage
  const target = options.target !== undefined
    ? options.target
    : (typeof globalThis.window !== 'undefined' ? globalThis.window : null)
  const getSystemTag = typeof options.getSystemTag === 'function'
    ? options.getSystemTag
    : () => (typeof globalThis.navigator?.language === 'string' && globalThis.navigator.language !== ''
      ? globalThis.navigator.language
      : tag)
  const refreshSystemTag = typeof options.refreshSystemTag === 'function' ? options.refreshSystemTag : null
  let systemActive = resolveLocale(tag)
  let preference = readStoredPreference(storage)
  let active = preference === 'auto' ? systemActive : resolveLocale(preference)
  // Keep rendering in the previous loaded language while a newly chosen locale's
  // dictionary chunk is still fetching, avoiding a mid-session flash to English.
  let displayActive = active
  let revision = 0
  let refreshSeq = 0
  const dictionaries = new Map()
  // Nested map (`namespace -> Map<lowercaseLang, dict>`) matching DSH's locale contract
  // so `ds-bot/src/client/i18n.js` can supplement `ja`/`ko`/`es`/`fr`/`de`/`zh-TW` packs.
  const dicts = new Map()
  const listeners = new Set()

  const hasDictionaryFor = (lang) => {
    const lower = String(lang ?? '').toLowerCase()
    const dsBotDicts = dicts.get('ds-bot')
    if (dsBotDicts && dsBotDicts.size > 0) return dsBotDicts.has(lower)
    for (const nsMap of dicts.values()) {
      if (nsMap.has(lower)) return true
    }
    return false
  }

  const syncDocumentLang = () => {
    if (typeof document !== 'undefined' && document.documentElement) {
      document.documentElement.lang = displayActive
    }
  }

  const notify = () => {
    for (const listener of Array.from(listeners)) {
      try { listener({ active, preference }) } catch { /* listener error isolated */ }
    }
  }

  const applySystemTag = (rawTag) => {
    const nextSystem = resolveLocale(rawTag)
    if (nextSystem === systemActive) return
    systemActive = nextSystem
    if (preference !== 'auto' || systemActive === active) return
    active = systemActive
    if (active === 'en' || hasDictionaryFor(active)) {
      displayActive = active
    }
    revision += 1
    syncDocumentLang()
    notify()
  }

  const querySystemTag = () => {
    if (!refreshSystemTag) return
    const seq = ++refreshSeq
    void Promise.resolve(refreshSystemTag()).then((next) => {
      if (seq !== refreshSeq) return
      if (typeof next === 'string' && next.trim() !== '') applySystemTag(next)
    }).catch(() => {})
  }

  const onLanguageChange = () => {
    applySystemTag(getSystemTag())
    querySystemTag()
  }

  if (typeof target?.addEventListener === 'function') {
    target.addEventListener('languagechange', onLanguageChange)
  }

  return {
    dicts,
    getLocale: () => ({ active, preference }),
    getSnapshot: () => ({ active, preference, revision }),
    syncSystemTag(nextTag) {
      applySystemTag(nextTag !== undefined ? nextTag : getSystemTag())
      return { active, preference }
    },
    setLocale(nextPreference) {
      const clean = VALID_PREFERENCES.has(nextPreference) ? nextPreference : 'auto'
      if (clean === 'auto') systemActive = resolveLocale(getSystemTag())
      const nextActive = clean === 'auto' ? systemActive : resolveLocale(clean)
      const changed = clean !== preference || nextActive !== active
      if (changed) {
        preference = clean
        active = nextActive
        if (nextActive === 'en' || hasDictionaryFor(nextActive)) {
          displayActive = nextActive
        }
        revision += 1
        writeStoredPreference(storage, preference)
        syncDocumentLang()
        notify()
      }
      if (clean === 'auto') querySystemTag()
      return { active, preference }
    },
    subscribe(listener) {
      if (typeof listener !== 'function') return () => {}
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    register(namespace, language, dictionary) {
      const key = `${namespace}:${language}`
      const langLower = String(language).toLowerCase()
      const prev = dictionaries.get(key)
      dictionaries.set(key, dictionary)
      let nsMap = dicts.get(namespace)
      if (!nsMap) {
        nsMap = new Map()
        dicts.set(namespace, nsMap)
      }
      nsMap.set(langLower, dictionary)
      if (resolveLocale(language) === active && (prev !== dictionary || displayActive !== active)) {
        if (namespace === 'ds-bot' || active === 'en' || hasDictionaryFor(active)) {
          displayActive = active
        }
        revision += 1
        syncDocumentLang()
        notify()
      }
      return () => {
        dictionaries.delete(key)
        if (nsMap.get(langLower) === dictionary) {
          nsMap.delete(langLower)
          if (nsMap.size === 0 && dicts.get(namespace) === nsMap) dicts.delete(namespace)
        }
      }
    },
    bind: namespace => (key, params) => {
      const nsMap = dicts.get(namespace)
      const text = nsMap?.get(displayActive.toLowerCase())?.[key]
        ?? dictionaries.get(`${namespace}:${displayActive}`)?.[key]
        ?? (namespace !== 'ds-bot' ? nsMap?.get('en')?.[key] : undefined)
        ?? key
      return fill(text, params)
    },
    dispose() {
      refreshSeq += 1
      if (typeof target?.removeEventListener === 'function') {
        target.removeEventListener('languagechange', onLanguageChange)
      }
    },
  }
}

// Built-in Agent preset display copy registered under DSH's `settings.agentPreset`
// namespace so `ds-bot/src/client/agent-preset.js` (CreateBot, BotSettingsForm) resolves
// localized names and descriptions across English, Chinese, and supplemented locales.
export const BUILTIN_AGENT_PRESET_DICTS = {
  en: {
    presetStandardName: 'Standard mode',
    presetStandardDescription: 'Work with code, files, and information. Suitable for most tasks, with search, editing, terminal commands, and other tools available as needed.',
    presetPtcName: 'PTC mode',
    presetPtcDescription: 'Includes all Standard mode capabilities. Better suited to tasks that call tools in batches and then filter, organize, deduplicate, count, or summarize the results.',
    presetMinimalName: 'Minimal mode',
    presetMinimalDescription: 'The agent uses a terminal and image reading, with context compaction. Useful for testing and comparing its basic performance.',
    presetCordisName: 'Creator mode',
    presetCordisDescription: 'Customize the engine through conversation. Write host plugins, tools, or custom modes; use Appearance or ui-plugins for desktop themes and UI.',
  },
  zh: {
    presetStandardName: '标准模式',
    presetStandardDescription: '处理代码、文件和资料，适合大多数任务。Agent 会按需使用检索、编辑和终端等工具。',
    presetPtcName: 'PTC 模式',
    presetPtcDescription: '包含标准模式的所有能力，更适合批量调用工具，并对结果进行筛选、整理、去重、统计或汇总的任务。',
    presetMinimalName: '极简模式',
    presetMinimalDescription: 'Agent 使用终端和图片读取工具，并支持上下文压缩，适合测试和对比其基础表现。',
    presetCordisName: '创造模式',
    presetCordisDescription: '用对话定制 DSH：让 Agent 编写插件，添加新功能或界面；也能组合工具和提示词，创建自己的模式。',
  },
}

export function registerBuiltinPresetLocales(locale) {
  if (!locale || typeof locale.register !== 'function') return () => {}
  const offs = [
    locale.register('settings.agentPreset', 'en', BUILTIN_AGENT_PRESET_DICTS.en),
    locale.register('settings.agentPreset', 'zh', BUILTIN_AGENT_PRESET_DICTS.zh),
  ]
  return () => { for (const off of offs) if (typeof off === 'function') off() }
}

let appLocaleService = null

export function setAppLocaleService(service) {
  appLocaleService = service
}

export function getAppLocale() {
  return appLocaleService
}
