// Desktop-only lazy wrapper for code-highlight.js: keeps highlight.js language table
// and HTML token parser out of the cold-start bundle until a fenced code block renders.
import { useEffect, useMemo, useState } from 'react'
import { createChunkLoader } from '../retryable-lazy.js'

const loadCodeHighlightChunk = createChunkLoader(
  () => import('../code-highlight.js'),
  /\/code-highlight(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

let cachedMod = null
let inflightMod = null

function loadCodeHighlight() {
  if (cachedMod) return Promise.resolve(cachedMod)
  if (!inflightMod) {
    inflightMod = loadCodeHighlightChunk(0)
      .catch(() => loadCodeHighlightChunk(1))
      .then((mod) => {
        cachedMod = mod
        return mod
      })
      .finally(() => { inflightMod = null })
  }
  return inflightMod
}

export function renderHighlightedBlock(html) {
  return cachedMod ? cachedMod.renderHighlightedBlock(html) : null
}

export function useHighlightedCode(code, rawLang) {
  const raw = typeof rawLang === 'string' ? rawLang.trim().toLowerCase() : ''
  const active = Boolean(
    typeof code === 'string'
    && code !== ''
    && code.length <= 200_000
    && raw !== ''
    && raw !== 'text'
    && raw !== 'txt'
    && raw !== 'plain'
    && raw !== 'plaintext',
  )
  const [mod, setMod] = useState(() => cachedMod)
  const [, setTick] = useState(0)
  const canonical = mod && active ? mod.normalizeLanguage(raw) : ''
  const ready = Boolean(mod && canonical !== '' && canonical !== 'plaintext' && mod.isLanguageLoaded(canonical))

  useEffect(() => {
    if (!active) return undefined
    let alive = true
    if (!mod) {
      void loadCodeHighlight().then((resolved) => {
        if (alive) setMod(resolved)
      }).catch(() => {})
      return () => { alive = false }
    }
    if (ready) return undefined
    const norm = mod.normalizeLanguage(raw)
    if (norm === '' || norm === 'plaintext') return undefined
    void mod.ensureLanguage(norm).then((ok) => {
      if (alive && ok) setTick(n => n + 1)
    })
    return () => { alive = false }
  }, [active, raw, mod, ready])

  return useMemo(
    () => (ready ? mod.highlightSync(code, canonical) : null),
    [ready, mod, code, canonical],
  )
}
