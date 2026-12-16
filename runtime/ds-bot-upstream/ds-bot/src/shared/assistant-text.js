// A model can leak the closing tags of its DSML tool-call format into visible text.
// Some providers escape the format name with fullwidth bars (`</｜｜DSML｜｜ invoke>`),
// so both that spelling and the plain `</DSML invoke>` one are matched.
const DSML_NAME = '(?:\\uFF5C\\uFF5C)?DSML(?:\\uFF5C\\uFF5C)?'
const DSML_CLOSING_TAG = new RegExp(`<\\/\\s*${DSML_NAME}\\s+(?:invoke|calls)\\s*>`, 'i')
const DSML_EDGE_TOP = new RegExp(`^(?:[ \\t]*<\\/\\s*${DSML_NAME}\\s+(?:invoke|calls)\\s*>[ \\t]*(?:\\r?\\n|$))+`, 'i')
const DSML_EDGE_END = new RegExp(`(?:\\r?\\n[ \\t]*<\\/\\s*${DSML_NAME}\\s+(?:invoke|calls)\\s*>[ \\t]*)+$`, 'i')
const DSML_TAG_LINE = new RegExp(`\\r?\\n[ \\t]*<\\/\\s*${DSML_NAME}\\s+(?:invoke|calls)\\s*>[ \\t]*(?=\\r?\\n)`, 'gi')
const DSML_TAG_INLINE = new RegExp(`[ \\t]*<\\/\\s*${DSML_NAME}\\s+(?:invoke|calls)\\s*>[ \\t]*`, 'gi')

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
