// Canonical Markdown fence language identifiers for Deep View 0.4.0.
// Zero external dependencies so desktop/mobile cold-start code can import this
// directly without pulling the Deep View engine or parser dependencies eagerly.
export const DEEP_VIEW_FENCE_LANGUAGES = [
  'deepui',
  'deep-ui',
  'deep_ui',
  'deepview',
  'deep-view',
  'deep_view',
  'deepui-lang',
]

export const DEEP_VIEW_HTML_FENCE_LANGUAGES = [
  'deepui-html',
]

export function isDeepViewFenceLanguage(language) {
  return /^deep[-_\s]*(?:ui|view)(?:[-_\s]?lang)?(?:\s|$)/i.test(String(language ?? '').trim())
}

export function isDeepViewHtmlFenceLanguage(language) {
  return DEEP_VIEW_HTML_FENCE_LANGUAGES.includes(String(language ?? '').trim().toLowerCase())
}
