// The code boundaries used by host consumers that read Markdown prose.
// Keep the original characters, including delimiters and line endings.
export function* inlineCodeRanges(text, start = 0, end = text.length) {
  const paragraph = text.slice(start, end)
  const runs = Array.from(paragraph.matchAll(/`+/g), match => ({
    start: match.index,
    end: match.index + match[0].length,
    close: undefined,
  }))
  const nextByWidth = new Map()

  // Index the next matching run once, so many unmatched openers never rescan
  // the rest of the paragraph. A backslash only escapes an opening backtick.
  for (let i = runs.length - 1; i >= 0; i -= 1) {
    const run = runs[i]
    let slash = run.start
    while (slash > 0 && paragraph[slash - 1] === '\\') slash -= 1
    const escaped = (run.start - slash) % 2
    const width = run.end - run.start
    if (width > escaped) run.close = nextByWidth.get(width - escaped)
    nextByWidth.set(width, i)
    run.start += escaped
  }

  for (let i = 0; i < runs.length; i += 1) {
    const { start: open, close } = runs[i]
    if (close === undefined) continue
    yield [start + open, start + runs[close].end]
    i = close
  }
}

// Tabs advance to the next multiple of four columns.
function column(whitespace, start = 0) {
  let col = start
  for (const char of whitespace) col = char === '\t' ? col + 4 - col % 4 : col + 1
  return col
}

function listItem(body) {
  const match = /^([ \t]*)([-+*]|\d{1,9}[.)])([ \t]*)(.?)/.exec(body)
  if (!match || (match[3] === '' && match[4] !== '')) return undefined
  const markerEnd = column(match[1]) + match[2].length
  const gap = column(match[3], markerEnd) - markerEnd
  const empty = match[4] === ''
  return {
    // Past four spaces the text is indented code inside the item, whose content
    // then starts one column after the marker.
    content: markerEnd + (empty || gap > 4 ? 1 : gap),
    empty,
    // Only these can interrupt a paragraph that is still open in the same item.
    interrupts: !empty && /^(?:[-+*]|1[.)])$/.test(match[2]),
  }
}

function* codeRanges(text) {
  let paragraph = 0
  let atBlockStart = true
  let fence
  let indent
  // The content column of each open list item, outermost first.
  let items = []
  for (const { 0: line, 1: body, index } of text.matchAll(/([^\r\n]*)(?:\r\n|\r|\n|$)/g)) {
    if (line === '') break
    const end = index + line.length
    const marker = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)/.exec(body)
    if (fence !== undefined) {
      if (marker && marker[1][0] === fence.marker[0] && marker[1].length >= fence.marker.length
        && /^[ \t]*$/.test(marker[2])) {
        yield [fence.start, end]
        fence = undefined
        paragraph = end
        atBlockStart = true
      }
      continue
    }

    const blank = /^[ \t]*$/.test(body)
    const indented = /^(?: {4}| {0,3}\t)/.test(body)
    if (indent !== undefined) {
      // Blank lines can continue a block without extending its last content line.
      if (blank) continue
      if (indented) {
        indent.end = index + body.length
        continue
      }
      yield [indent.start, indent.end]
      indent = undefined
      paragraph = index
      atBlockStart = true
    }

    // Items whose content this line's indent reaches stay open around it.
    const at = column(/^[ \t]*/.exec(body)[0])
    const inside = items.filter(content => content <= at)
    const base = inside.at(-1) ?? 0
    const item = listItem(body)

    // A fence may interrupt prose. Four spaces at a block start make
    // an indented code block, even when the line contains fence markers.
    if (marker && (marker[1][0] === '~' || !marker[2].includes('`'))) {
      yield* inlineCodeRanges(text, paragraph, index)
      fence = { start: index, marker: marker[1] }
      items = inside
    } else if (blank) {
      yield* inlineCodeRanges(text, paragraph, index)
      paragraph = end
      atBlockStart = true
    } else if (atBlockStart && at - base >= 4) {
      indent = { start: index, end: index + body.length }
      items = inside
    } else if (/^ {0,3}(?:#{1,6}(?:[ \t]|$)|([-*_])(?:[ \t]*\1){2,}[ \t]*$)/.test(body)
      || (!atBlockStart && inside.length === items.length && /^ {0,3}(?:=+|-+)[ \t]*$/.test(body))) {
      // A heading, thematic break or setext underline is a whole block,
      // so a stray backtick on either side cannot pair across it.
      yield* inlineCodeRanges(text, paragraph, index)
      yield* inlineCodeRanges(text, index, end)
      paragraph = end
      atBlockStart = true
      items = inside
    } else if (item && at - base < 4
      && (atBlockStart || inside.length < items.length || item.interrupts)) {
      // An open paragraph continues through any other marker line, as the chat
      // renders it. A code span still crosses lines inside one item.
      yield* inlineCodeRanges(text, paragraph, index)
      paragraph = index
      // An empty item holds no paragraph for the next line to continue.
      atBlockStart = item.empty
      items = [...inside, item.content]
    } else {
      // Lazy continuation keeps the items open; a new paragraph closes those it is outside.
      if (atBlockStart) items = inside
      atBlockStart = false
    }
  }
  if (fence !== undefined) yield [fence.start, text.length]
  else if (indent !== undefined) yield [indent.start, indent.end]
  else yield* inlineCodeRanges(text, paragraph, text.length)
}

// Like a split with a capture group: even entries are prose, odd entries code.
export function splitMarkdownCode(text) {
  const parts = []
  let start = 0
  for (const [open, close] of codeRanges(text)) {
    parts.push(text.slice(start, open), text.slice(open, close))
    start = close
  }
  parts.push(text.slice(start))
  return parts
}
