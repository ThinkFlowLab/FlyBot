const DSML_CLOSING_TAG = /<\/DSML\s+(?:invoke|calls)\s*>/i
const DSML_EDGE_TOP = /^(?:[ \t]*<\/DSML\s+(?:invoke|calls)\s*>[ \t]*(?:\r?\n|$))+/i
const DSML_EDGE_END = /(?:\r?\n[ \t]*<\/DSML\s+(?:invoke|calls)\s*>[ \t]*)+$/i
const DSML_TAG_LINE = /\r?\n[ \t]*<\/DSML\s+(?:invoke|calls)\s*>[ \t]*(?=\r?\n)/gi
const DSML_TAG_INLINE = /[ \t]*<\/DSML\s+(?:invoke|calls)\s*>[ \t]*/gi

export const stripLongNote = text => (typeof text === 'string'
  ? text.replace(/^\[A long message: \d+ characters\.[^\]\n]*\]\n/, '')
  : '')

export const stripToolCallTags = (text) => {
  const value = String(text ?? '')
  if (!DSML_CLOSING_TAG.test(value)) return value
  return value
    .replace(DSML_EDGE_TOP, '')
    .replace(DSML_EDGE_END, '')
    .replace(DSML_TAG_LINE, '')
    .replace(DSML_TAG_INLINE, (match, offset, whole) => {
      const before = offset > 0 ? whole[offset - 1] : ''
      const after = whole[offset + match.length] ?? ''
      return before && after && !/\s/.test(before) && !/\s/.test(after) ? ' ' : ''
    })
}
