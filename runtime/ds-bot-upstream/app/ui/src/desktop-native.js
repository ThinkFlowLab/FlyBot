// Desktop-only renderer polish helpers (loaded from `app/ui/src/main.js`).
const SHORT_INPUT_TYPES = new Set(['text', 'search', 'url', 'email'])

/**
 * Turn off Chromium spellcheck red underlines on single-line inputs (names,
 * search boxes, URLs, IDs, settings fields) unless the input explicitly declares
 * a `spellcheck` attribute. Multi-line `<textarea>` and contenteditable fields
 * keep OS spellcheck untouched.
 */
export function applyShortInputSpellcheck(element) {
  if (!element || element.tagName !== 'INPUT') return false
  if (typeof element.hasAttribute !== 'function' || element.hasAttribute('spellcheck')) return false
  const type = String(element.type || 'text').toLowerCase()
  if (!SHORT_INPUT_TYPES.has(type)) return false
  element.spellcheck = false
  return true
}

export function installShortInputSpellcheck(doc = globalThis.document) {
  if (!doc || typeof doc.addEventListener !== 'function') return () => {}
  const onFocusIn = (event) => {
    const target = typeof event?.composedPath === 'function'
      ? (event.composedPath()[0] ?? event.target)
      : event?.target
    applyShortInputSpellcheck(target)
  }
  doc.addEventListener('focusin', onFocusIn, true)
  return () => {
    doc.removeEventListener('focusin', onFocusIn, true)
  }
}
