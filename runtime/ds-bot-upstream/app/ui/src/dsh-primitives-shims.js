// Minimal zero-dependency build shims for optional dev-only packages referenced inside
// `@deepseek-ai/dsh-client-ui-primitives` (which is loaded ONLY lazily inside the
// `dsh-client-bridge` chunk when a third-party DSH Web plugin is enabled).

export default function clsx(...inputs) {
  let out = ''
  const append = (val) => {
    if (!val) return
    if (typeof val === 'string' || typeof val === 'number') {
      if (out) out += ' '
      out += String(val)
    } else if (Array.isArray(val)) {
      for (const item of val) append(item)
    } else if (typeof val === 'object') {
      for (const [key, on] of Object.entries(val)) {
        if (on) {
          if (out) out += ' '
          out += key
        }
      }
    }
  }
  for (const item of inputs) append(item)
  return out
}

const ANSI_ESCAPE_RE = /\u001b\[[0-?]*[ -/]*[@-~]/g

export const Anser = {
  ansiToJson(text) {
    const clean = String(text ?? '').replace(ANSI_ESCAPE_RE, '')
    if (clean === '') return []
    return [{
      content: clean,
      fg: null,
      bg: null,
      fg_truecolor: null,
      bg_truecolor: null,
      decorations: [],
      was_processed: false,
      isEmpty: () => false,
    }]
  },
}

export function createCssVariablesTheme(opts = {}) {
  return { name: opts.name ?? 'css-variables' }
}

export function defaultJavaScriptRegexConstructor(pattern, flags) {
  return new RegExp(pattern, flags)
}

export function createJavaScriptRegexEngine() {
  return {}
}

export function createHighlighterCoreSync() {
  const tokenizeLines = (code) => String(code ?? '').split('\n').map(line => (line === '' ? [] : [{ content: line }]))
  return {
    codeToTokens: (code) => ({ tokens: tokenizeLines(code) }),
    codeToTokensBase: (code) => tokenizeLines(code),
    getLastGrammarState: () => undefined,
    getLoadedLanguages: () => [],
  }
}

const EMPTY_BRAND_ICON = Object.freeze({ title: '', slug: '', hex: '888888', path: '' })

export const siAliexpress = EMPTY_BRAND_ICON
export const siApple = EMPTY_BRAND_ICON
export const siBaidu = EMPTY_BRAND_ICON
export const siBilibili = EMPTY_BRAND_ICON
export const siCsdn = EMPTY_BRAND_ICON
export const siDuckduckgo = EMPTY_BRAND_ICON
export const siEbay = EMPTY_BRAND_ICON
export const siFacebook = EMPTY_BRAND_ICON
export const siGithub = EMPTY_BRAND_ICON
export const siGitlab = EMPTY_BRAND_ICON
export const siGoogle = EMPTY_BRAND_ICON
export const siInstagram = EMPTY_BRAND_ICON
export const siJuejin = EMPTY_BRAND_ICON
export const siMdnwebdocs = EMPTY_BRAND_ICON
export const siNetflix = EMPTY_BRAND_ICON
export const siNpm = EMPTY_BRAND_ICON
export const siPypi = EMPTY_BRAND_ICON
export const siQq = EMPTY_BRAND_ICON
export const siQuora = EMPTY_BRAND_ICON
export const siReddit = EMPTY_BRAND_ICON
export const siSinaweibo = EMPTY_BRAND_ICON
export const siSpotify = EMPTY_BRAND_ICON
export const siStackoverflow = EMPTY_BRAND_ICON
export const siTaobao = EMPTY_BRAND_ICON
export const siTelegram = EMPTY_BRAND_ICON
export const siTiktok = EMPTY_BRAND_ICON
export const siV2ex = EMPTY_BRAND_ICON
export const siWechat = EMPTY_BRAND_ICON
export const siWhatsapp = EMPTY_BRAND_ICON
export const siWikipedia = EMPTY_BRAND_ICON
export const siX = EMPTY_BRAND_ICON
export const siYcombinator = EMPTY_BRAND_ICON
export const siYoutube = EMPTY_BRAND_ICON
export const siZhihu = EMPTY_BRAND_ICON
