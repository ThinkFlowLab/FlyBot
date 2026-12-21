// Minimal syntax parser for `/new-part` (and Chinese aliases) kept separate from the full
// command model so eager desktop composer code does not pull group mention/formatting logic
// into the initial bundle.
export const NEW_PART_ALIASES = Object.freeze(['换段', '新的一段', '换到新的一段'])

// Parses a leading `/new-part` (or localized alias) command line, or null when unrelated.
// `/new-partner` is ordinary text.
export function parseNewPartLine(line) {
  const trimmed = String(line ?? '').trim()
  if (!trimmed.startsWith('/')) return null
  const gap = trimmed.search(/\s/)
  const token = gap === -1 ? trimmed : trimmed.slice(0, gap)
  const rawName = token.slice(1)
  if (rawName === '') return null
  const lower = rawName.toLowerCase()
  const isCanonical = lower === 'new-part'
  const isAlias = !isCanonical && NEW_PART_ALIASES.some(alias => alias.toLowerCase() === lower)
  if (!isCanonical && !isAlias) return null
  const args = gap === -1 ? '' : trimmed.slice(gap + 1)
  return { token, args, bare: args.trim() === '', isAlias }
}
