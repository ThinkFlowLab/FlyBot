// Pure zero-dependency composer trigger parsing, text replacement, and slash-alias matching.
// Kept separate from `composer-menus.js` so Desktop cold start does not eagerly bundle the
// full menu builder, command catalog, or `@mention` / `/command` popover UI.

export const BUILTIN_COMMAND_ALIASES = Object.freeze({
  goal: Object.freeze(['目标']),
  plan: Object.freeze(['计划']),
  feedback: Object.freeze(['反馈']),
  compact: Object.freeze(['压缩']),
  permission: Object.freeze(['权限']),
  export: Object.freeze(['导出']),
})

export function aliasesOfCommand(cmd) {
  if (!cmd || typeof cmd !== 'object') return []
  const out = new Set()
  if (Array.isArray(cmd.aliases)) {
    for (const alias of cmd.aliases) {
      if (typeof alias === 'string' && alias.trim() !== '') out.add(alias.trim())
    }
  }
  const canonical = typeof cmd.name === 'string' ? cmd.name.toLowerCase() : ''
  if (Object.hasOwn(BUILTIN_COMMAND_ALIASES, canonical)) {
    for (const alias of BUILTIN_COMMAND_ALIASES[canonical]) out.add(alias)
  }
  return [...out]
}

/**
 * Resolves a typed slash-command token (ASCII or localized alias like `计划`, `压缩`, `目标`)
 * to its registered Classic host command descriptor.
 */
export function resolveClassicCommand(token, commands) {
  const raw = String(token ?? '').trim()
  if (raw === '' || !Array.isArray(commands)) return undefined
  const lower = raw.toLowerCase()
  const exact = commands.find(cmd => typeof cmd?.name === 'string' && cmd.name.toLowerCase() === lower)
  if (exact) return exact
  return commands.find(cmd => aliasesOfCommand(cmd).some(alias => alias.toLowerCase() === lower))
}

/**
 * Formats a workspace file or directory candidate as DSH `@file` / `@"path with spaces"` prompt text.
 * Directories keep a trailing `/` (and open quote when quoted) so completion can keep descending.
 */
export function formatClassicFileMention(candidate, preserveQuote = false, { closeDirectory = false } = {}) {
  if (!candidate || typeof candidate.path !== 'string' || candidate.path === '') return ''
  const path = candidate.kind === 'directory' ? `${candidate.path.replace(/\/+$/, '')}/` : candidate.path
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f-\x9f"]/.test(path)) return ''
  const quoted = preserveQuote || /\s/.test(path)
  if (!quoted) return closeDirectory && candidate.kind === 'directory' ? `@${path} ` : `@${path}`
  if (candidate.kind === 'directory') return closeDirectory ? `@"${path}" ` : `@"${path}`
  return `@"${path}"`
}

/**
 * Inspects the composer draft up to `caret` for an active `@` mention or leading `/` command.
 * The query stays bounded by `caret`, while `end` extends through the rest of the token so
 * completing mid-token replaces the whole token cleanly without leaving trailing fragments.
 * When `fileMentions` is true (Classic Agent sessions), `@` also supports paths with slashes/dots
 * and `@"quoted paths`.
 * @param {string} text
 * @param {number} caret
 * @param {{ fileMentions?: boolean }} [options]
 * @returns {{ kind: 'mention' | 'command', start: number, end: number, query: string, quoted?: boolean } | null}
 */
export function activeComposerTrigger(text, caret, { fileMentions = false } = {}) {
  if (typeof text !== 'string') return null
  const pos = Number.isInteger(caret) ? Math.max(0, Math.min(caret, text.length)) : text.length
  const before = text.slice(0, pos)

  // Leading `/` command: only when the entire prefix before caret is `/<token>` with no spaces.
  if (before.startsWith('/')) {
    const body = before.slice(1)
    if (!/\s/.test(body)) {
      let end = pos
      const tokenChar = fileMentions ? /[^\s]/ : /[\p{L}\p{N}_-]/u
      while (end < text.length && tokenChar.test(text[end])) end += 1
      return { kind: 'command', start: 0, end, query: body }
    }
  }

  if (fileMentions) {
    const quotedMatch = /(?:^|\s)(@"([^"]*))$/u.exec(before)
    if (quotedMatch?.[1] !== undefined && quotedMatch[2] !== undefined) {
      const start = pos - quotedMatch[1].length
      let end = pos
      const closeQuote = text.indexOf('"', pos)
      // Extend through the matching closing quote on the same line only when the remainder of the
      // line has an odd number of quotes (meaning this `@"` actually has a closing quote rather
      // than being unclosed before later balanced prose like `and explain "hello"`).
      if (closeQuote >= pos) {
        const between = text.slice(pos, closeQuote)
        const rest = text.slice(pos)
        const nlIdx = rest.search(/[\r\n]/)
        const restOfLine = nlIdx >= 0 ? rest.slice(0, nlIdx) : rest
        const remainingQuotes = (restOfLine.match(/"/g) ?? []).length
        if (remainingQuotes % 2 === 1 && !/[\r\n]/.test(between) && !text.slice(pos, closeQuote + 1).includes('@"')) {
          end = closeQuote + 1
        }
      }
      return { kind: 'mention', start, end, query: quotedMatch[2], quoted: true }
    }
  }

  // `@query` preceded by start-of-input or whitespace; no whitespace or second `@` inside query.
  const atIndex = before.lastIndexOf('@')
  if (atIndex >= 0) {
    const prev = atIndex === 0 ? '' : before[atIndex - 1]
    if (atIndex === 0 || /\s/.test(prev)) {
      const query = before.slice(atIndex + 1)
      if (!/[\s@]/.test(query)) {
        let end = pos
        const tailChar = fileMentions ? /[\p{L}\p{N}_./-]/u : /[\p{L}\p{N}_-]/u
        while (end < text.length && tailChar.test(text[end])) end += 1
        return { kind: 'mention', start: atIndex, end, query }
      }
    }
  }
  return null
}

/**
 * Replaces `[trigger.start, trigger.end]` in `text` with `replacement` and returns the new text and caret.
 * Collapses a duplicate space when `replacement` already ends with a space before an existing space.
 * @param {string} text
 * @param {{ start: number, end: number }} trigger
 * @param {string} replacement
 * @returns {{ text: string, caret: number }}
 */
export function applyTriggerText(text, trigger, replacement) {
  const source = typeof text === 'string' ? text : ''
  const start = Math.max(0, Math.min(trigger?.start ?? source.length, source.length))
  const end = Math.max(start, Math.min(trigger?.end ?? start, source.length))
  const tailStart = replacement.endsWith(' ') && source[end] === ' ' ? end + 1 : end
  const next = source.slice(0, start) + replacement + source.slice(tailStart)
  return { text: next, caret: start + replacement.length }
}
