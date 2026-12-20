import { parse } from 'micromark'
import { SKIP, visit } from 'unist-util-visit'

const URL_BOUNDARIES = '`"（）、，。：；！？《》【】「」『』“”‘’〈〉〔〕〖〗［］｛｝＂＇｀〝〟〘〙〚〛'
const boundaryCodes = new Set(Array.from(URL_BOUNDARIES, char => char.charCodeAt(0)))
// A following lexical link can leave its preceding `](` at the end of the text node.
const boundedUrl = new RegExp('(?<![^\\p{P}\\p{S}\\s])(?:https?://|www\\.)[^\\s' + URL_BOUNDARIES + ']*(?=[' + URL_BOUNDARIES + ']|(?<=\\]\\()$)', 'giu')
const urlConstructNames = new Set(['protocolAutolink', 'wwwAutolink'])
const urlCodes = [72, 104, 87, 119] // H, h, W, w

// Give only GFM's URL states a whitespace view of each boundary. Their lookahead
// checks then discard ASCII trailing punctuation as usual. The Markdown cursor,
// token offsets and the next construct still see the original input.
const boundedPartials = new WeakMap()

function boundedPartial(construct) {
  let bounded = boundedPartials.get(construct)
  if (bounded) return bounded

  bounded = {
    ...construct,
    tokenize(effects, ok, nok) {
      let originalCode
      let state
      let handedOff = false

      function run(code) {
        originalCode = code
        handedOff = false
        state = state(boundaryCodes.has(code) ? 32 : code)
        return handedOff ? state : run
      }

      // Checks and attempts hand control back with micromark's real cursor.
      const handOff = next => () => {
        handedOff = true
        return next(originalCode)
      }
      const resume = next => code => {
        state = next
        return run(code)
      }
      const nested = method => (child, yes, no) =>
        handOff(effects[method](boundedPartial(child), resume(yes), resume(no)))

      state = construct.tokenize.call(this, {
        ...effects,
        attempt: nested('attempt'),
        check: nested('check'),
      }, handOff(ok), handOff(nok))
      return run
    },
  }
  boundedPartials.set(construct, bounded)
  return bounded
}

function withUrlBoundaries(construct) {
  return {
    ...construct,
    tokenize(effects, ok, nok) {
      const nested = method => (child, yes, no) => effects[method](boundedPartial(child), yes, no)
      return construct.tokenize.call(this, {
        ...effects,
        attempt: nested('attempt'),
        check: nested('check'),
      }, ok, nok)
    },
  }
}

// The AST already contains decoded text. Only the URL constructs should run here.
const decodedTextSyntax = {
  disable: {
    null: [
      'characterEscape', 'characterReference', 'attention', 'codeText', 'autolink',
      'htmlText', 'labelStartImage', 'labelStartLink', 'labelEnd', 'hardBreakEscape',
    ],
  },
}

function withBoundedFallback(extension, parser) {
  if (Array.isArray(extension)) {
    const children = extension.map(child => withBoundedFallback(child, parser))
    return children.some((child, index) => child !== extension[index]) ? children : extension
  }
  if (!extension?.enter?.literalAutolink || !extension.transforms) return extension
  return {
    ...extension,
    transforms: extension.transforms.map(transform => tree => {
      // Character references and escapes can reveal a URL only after tokenization.
      // Resolve boundary-sensitive URLs in decoded text before the GFM fallback.
      // Reuse the URL tokenizer so its ASCII trail rules apply here too.
      visit(tree, (node, index, parent) => {
        if (node.type === 'link' || node.type === 'linkReference') return SKIP
        if (node.type !== 'text') return
        if (!/(?:https?:\/\/|www\.)/i.test(node.value)) return

        const pieces = []
        let start = 0
        const re = new RegExp(boundedUrl)
        for (let match; (match = re.exec(node.value)) !== null;) {
          const events = parser.text().write([match[0], null])
          const event = events.find(([phase, token]) => phase === 'exit' && token.type === 'literalAutolink')
          if (!event || event[1].start.offset !== 0 || event[1].end.offset <= 0) {
            re.lastIndex = match.index + 1
            continue
          }
          const value = match[0].slice(0, event[1].end.offset)
          if (start < match.index) pieces.push({ type: 'text', value: node.value.slice(start, match.index) })
          pieces.push({
            type: 'link',
            title: null,
            url: /^www\./i.test(value) ? 'http://' + value : value,
            children: [{ type: 'text', value }],
          })
          start = match.index + value.length
          // Revisit any remainder after a URL that ended before the regex match.
          re.lastIndex = start
        }
        if (pieces.length === 0) return

        if (start < node.value.length) pieces.push({ type: 'text', value: node.value.slice(start) })
        parent.children.splice(index, 1, ...pieces)
        return index + pieces.length
      })
      return transform(tree)
    }),
  }
}

export function remarkCjkAutolink() {
  // Replace GFM's registered copies while leaving other extensions intact.
  const data = this.data()
  const syntaxIndex = data.micromarkExtensions?.findIndex(extension =>
    urlCodes.some(code => [extension.text?.[code]].flat().some(item => urlConstructNames.has(item?.name))))
  if (!(syntaxIndex >= 0)) return
  const syntax = data.micromarkExtensions[syntaxIndex]
  const text = { ...syntax.text }
  const urlText = {}
  for (const code of urlCodes) {
    if (!text[code]) continue
    text[code] = [text[code]].flat().map(construct => {
      if (!urlConstructNames.has(construct?.name)) return construct
      return urlText[code] = withUrlBoundaries(construct)
    })
  }
  data.micromarkExtensions = data.micromarkExtensions.with(syntaxIndex, { ...syntax, text })

  const parser = parse({ extensions: [{ text: urlText }, decodedTextSyntax] })
  data.fromMarkdownExtensions = data.fromMarkdownExtensions?.map(extension => withBoundedFallback(extension, parser))
}
