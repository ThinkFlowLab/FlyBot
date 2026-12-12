import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const bundle = await build({
  entryPoints: [fileURLToPath(new URL('../src/client/fold.js', import.meta.url))],
  bundle: true, format: 'cjs', platform: 'node', write: false,
  external: ['react'],
})
// Hooks keep their state between renders, so a click and the render after it can be followed.
let slots = []
let at = 0
const react = {
  Fragment: 'fragment',
  createContext: (initial) => { const ctx = { value: initial }; ctx.Provider = ({ value, children }) => { ctx.value = value; return children }; return ctx },
  useContext: ctx => ctx.value,
  useCallback: fn => fn,
  useId: () => 'dv-id',
  useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
  useState: (initial) => {
    const index = at++
    if (!(index in slots)) slots[index] = initial
    return [slots[index], (value) => { slots[index] = value }]
  },
  useMemo: compute => compute(),
}
const module = { exports: {} }
runInNewContext(bundle.outputFiles[0].text, {
  module, exports: module.exports,
  require: (name) => {
    if (name !== 'react') throw new Error(`no platform module ${name}`)
    return react
  },
})
const { FOLD_AT, FOLD_HUGE, foldView, stripLongNote, useFold, visibleCharCount } = module.exports
// The text a folded message shows before it is opened; null when it does not fold.
const foldPreview = (...args) => foldView(...args)?.head ?? null
const render = (text, options) => { at = 0; return useFold(text, options) }
const fresh = () => { slots = [] }
const buttons = node => (node === null || typeof node !== 'object' ? [] : [...(node.type === 'button' ? [node] : []), ...node.children.flatMap(buttons)])
const words = node => (node === null || typeof node !== 'object' ? String(node ?? '') : node.children.map(words).join(''))
const lines = count => Array.from({ length: count }, (_, index) => `line ${index + 1}`).join('\n')

test('expanding an attachment switches to mention offsets for the original text', async () => {
  fresh()
  const preview = '@Writer preview'
  const text = 'literal tag\n@Writer ' + 'x'.repeat(2000)
  const options = {
    mentionRefs: [{ start: 0, end: 7, botId: 'writer' }],
    whole: {
      length: text.length, load: async () => ({ text, whole: true }),
      mentionRefs: [{ start: 12, end: 19, botId: 'writer' }],
    },
  }
  const folded = render(preview, options)
  assert.equal(folded.shownMentionRefs[0].start, 0)
  await buttons(folded.control)[0].props.onClick()
  const expanded = render(preview, options)
  assert.equal(expanded.shown, text)
  assert.deepEqual(expanded.shownMentionRefs, options.whole.mentionRefs)
})

test('a text folds past 1,500 characters or 25 lines, and shows its first ten lines', () => {
  assert.equal(foldPreview('x'.repeat(1500)), null)
  assert.equal(foldPreview(lines(25)), null)
  assert.equal(foldPreview(lines(26)), lines(10))
  assert.equal(foldPreview('x'.repeat(1501)), 'x'.repeat(600))
  // Within the ten lines the preview ends at a line end, at most 600 characters in.
  const wide = Array.from({ length: 20 }, () => 'y'.repeat(100)).join('\n')
  assert.equal(foldPreview(wide), Array.from({ length: 5 }, () => 'y'.repeat(100)).join('\n'))
  // A character outside the BMP is not cut in half.
  assert.equal(foldPreview(`${'x'.repeat(599)}😀${'x'.repeat(1000)}`), 'x'.repeat(599))
})

test('the preview closes a code fence it cuts open, in Markdown only', () => {
  // A fence the cut opened loses its language tag, so a downstream renderer
  // (dsh-ui cards) does not claim a half message.
  const code = `Here:\n\`\`\`js\n${lines(30)}\n\`\`\``
  assert.equal(foldPreview(code), `Here:\n\`\`\`\n${lines(8)}\n\`\`\``)
  assert.equal(foldPreview(code, FOLD_AT, false), `Here:\n\`\`\`js\n${lines(8)}`)
  const tilde = `~~~~\n\`\`\`\n${lines(30)}`
  assert.equal(foldPreview(tilde), `~~~~\n\`\`\`\n${lines(8)}\n~~~~`)
  const closed = `\`\`\`\na\n\`\`\`\n${lines(30)}`
  assert.equal(foldPreview(closed), `\`\`\`\na\n\`\`\`\n${lines(7)}`)
})

// #520: a card message is the fence marker, then one very long line — the
// newline cut left an empty fence, so no preview and nothing on open either.
test('a long message that opens with a card fence still previews its start', () => {
  const card = `\`\`\`dsh-ui\n${'x'.repeat(2000)}`
  const preview = foldPreview(card)
  assert.equal(preview, `\`\`\`\n${'x'.repeat(590)}\n\`\`\``)
})

// #2665: a complete (closed) dsh-ui fence card in a group chat stays unfolded
// up to FOLD_HUGE so the Markdown fence renderer can render it instead of
// turning it into a truncated raw JSON preview.
test('a complete closed dsh-ui card stays unfolded in useFold under FOLD_AT while unclosed cards still fold', () => {
  fresh()
  const jsonLines = Array.from({ length: 32 }, (_, i) => `  "field_${i}": "value_${i}"`).join(',\n')
  const completeCard = `Here is the summary:\n\n\`\`\`dsh-ui\n{\n${jsonLines}\n}\n\`\`\``
  const completeResult = render(completeCard, { limit: FOLD_AT, markdown: true })
  assert.equal(completeResult.folded, undefined)
  assert.equal(completeResult.control, null)
  assert.equal(completeResult.shown, completeCard)

  fresh()
  const unclosedCard = `\`\`\`dsh-ui\n{\n${jsonLines}`
  const unclosedResult = render(unclosedCard, { limit: FOLD_AT, markdown: true })
  assert.equal(unclosedResult.folded, true)
  assert.ok(unclosedResult.control)
})

// Leading blank lines are not part of the preview; an all-blank message does
// not fold at all.
test('the preview starts at the first visible character', () => {
  assert.equal(foldPreview(`\n\n\n${'x'.repeat(1500)}`), 'x'.repeat(600))
  assert.equal(foldPreview(`${' '.repeat(2000)}\n${'\n'.repeat(30)}`), null)
})

test('a Bot reply in its own chat folds only past 20,000 characters', () => {
  assert.equal(foldPreview(lines(500).slice(0, 5000), FOLD_HUGE), null)
  assert.equal(foldPreview('z'.repeat(20_001), FOLD_HUGE), 'z'.repeat(600))
})

test('the note for the model at the start of a long message stays out of the chat', () => {
  const plain = '[A long message: 25007 characters. Its start is below; all of it is in the attached file. Read the file before you act on it.]\nHello'
  const wide = '[A long message: 25017 characters. Its start is below; all of it is in the attached file. Read the file before you act on it. Some lines are longer than the 2000 characters the read tool shows of a line; read those with a shell command.]\nHello'
  assert.equal(stripLongNote(plain), 'Hello')
  assert.equal(stripLongNote(wide), 'Hello')
  assert.equal(stripLongNote('[A long message is coming]\nHello'), '[A long message is coming]\nHello')
})

test('a long text opens and closes in place; a short one has no control', async () => {
  fresh()
  // Values from the bundle's realm compare by content only.
  assert.deepEqual(JSON.parse(JSON.stringify(render('short'))), { shown: 'short', control: null })
  fresh()
  const text = lines(40)
  const folded = render(text)
  assert.equal(folded.folded, true)
  assert.equal(folded.shown, lines(10))
  const [show] = buttons(folded.control)
  assert.equal(words(show), `Show all · ${text.length} characters`)
  await show.props.onClick()
  const open = render(text)
  assert.equal(open.shown, text)
  assert.equal(open.folded, undefined)
  const [less] = buttons(open.control)
  assert.equal(words(less), 'Show less')
  less.props.onClick()
  assert.equal(render(text).shown, lines(10))
})

test('a message kept only in part is read whole on request, and says when it is still cut', async () => {
  fresh()
  const start = 'x'.repeat(2000)
  let reads = 0
  const whole = { length: 30_000, load: async () => { reads += 1; return { text: 'x'.repeat(30_000), whole: true } } }
  const folded = render(start, { whole })
  assert.equal(folded.shown, 'x'.repeat(600), 'the start shows as any preview does')
  assert.equal(words(buttons(folded.control)[0]), 'Show all · 30,000 characters')
  await buttons(folded.control)[0].props.onClick()
  assert.equal(render(start, { whole }).shown.length, 30_000)
  assert.deepEqual(buttons(render(start, { whole }).control).map(words), ['Show less'])
  // Closed and opened again, it is not read twice.
  buttons(render(start, { whole }).control)[0].props.onClick()
  await buttons(render(start, { whole }).control)[0].props.onClick()
  assert.equal(reads, 1)

  fresh()
  const short = 'a short start'
  let partialReads = 0
  const partly = { length: 300_000, load: async () => { partialReads++; return { text: 'y'.repeat(200_000), whole: false } } }
  assert.equal(render(short, { whole: partly }).folded, true, 'a cut message folds even when its start is short')
  assert.equal(render(short, { whole: partly }).shown, short)
  await buttons(render(short, { whole: partly }).control)[0].props.onClick()
  assert.match(words(render(short, { whole: partly }).control), /^Showing the first 200,000 characters/)
  buttons(render(short, { whole: partly }).control)[0].props.onClick()
  await buttons(render(short, { whole: partly }).control)[0].props.onClick()
  assert.equal(partialReads, 1)

  fresh()
  const lost = { length: 300_000, load: async () => undefined }
  await buttons(render(short, { whole: lost }).control)[0].props.onClick()
  assert.equal(render(short, { whole: lost }).shown, short)
  assert.match(words(render(short, { whole: lost }).control), /^Only the start of this message is kept here/)
})

// #718: the copy of a code block the preview cut must reach the whole block.
test('a folded preview also yields the whole code block it cut', () => {
  const inner = lines(30)
  const view = foldView(`Here:\n\`\`\`js\n${inner}\n\`\`\`\nafter`)
  assert.equal(view.head, `Here:\n\`\`\`\n${lines(8)}\n\`\`\``)
  assert.equal(view.code, inner)
  // The markdown before the block, and the part of the block the preview keeps:
  // the half block is drawn by DS Bot, so the host's copy control never sees it.
  assert.equal(view.prose, 'Here:')
  assert.equal(view.codeHead, lines(8))
  // A block that never closes yields to the end of the text.
  assert.equal(foldView(`\`\`\`js\n${inner}`).code, inner)
  // No fence is cut: nothing extra to copy.
  assert.equal(foldView(lines(30)).code, undefined)
  const closed = foldView(`\`\`\`\na\n\`\`\`\n${lines(30)}`)
  assert.equal(closed.code, undefined)
  // The folded state hands the code to the caller; a cut message cannot.
  fresh()
  const folded = render(`Here:\n\`\`\`js\n${inner}\n\`\`\``, {})
  assert.equal(folded.code, inner)
  assert.equal(folded.shown, 'Here:')
  assert.equal(folded.codeHead, lines(8))
  fresh()
  assert.equal(render('short', { whole: { length: 300_000 } }).code, undefined)
})

// #718: a close is bare — a marker line with an info string inside a block is
// content — and an indented fence's indent is not part of the block's code.
test('the copied block follows Markdown fence rules', () => {
  const inner = `${lines(15)}\n\`\`\`literal\n${lines(15)}`
  assert.equal(foldView(`\`\`\`js\n${inner}\n\`\`\`\nafter`).code, inner)
  // Indent the opening fence up to three spaces: the same indent leaves the code.
  const padded = lines(30).split('\n').map(line => `  ${line}`).join('\n')
  assert.equal(foldView(`  \`\`\`\n${padded}\n  \`\`\``).code, lines(30))
  // A close padded with trailing spaces still closes; a longer marker does too.
  assert.equal(foldView(`\`\`\`\n${lines(30)}\n\`\`\`  \nafter`).code, lines(30))
  assert.equal(foldView(`\`\`\`\n${lines(30)}\n\`\`\`\`\nafter`).code, lines(30))
})

test('a streaming text never folds', () => {
  fresh()
  assert.equal(render(lines(40), { live: true }).control, null)
})


test('an attached code block loads whole on copy and expansion reuses it', async () => {
  const text = '```js\n' + lines(4000) + '\n```'
  const head = text.slice(0, 1000)
  let loads = 0
  const whole = { length: text.length, load: async () => { loads++; return { text, whole: true } } }
  fresh()
  const folded = render(head, { whole })
  assert.equal(folded.shown, '')
  assert.equal(typeof folded.code, 'function')
  assert.equal(await folded.code(), lines(4000))
  assert.equal(loads, 1)
  const ready = render(head, { whole })
  await buttons(ready.control)[0].props.onClick()
  assert.equal(render(head, { whole }).shown, text)
  assert.equal(loads, 1)
})

test('copying an attachment refuses an incomplete read', async () => {
  const head = '```js\n' + lines(40)
  fresh()
  const folded = render(head, { whole: { length: 40000, load: async () => ({ text: head, whole: false }) } })
  await assert.rejects(folded.code(), /whole code block/)
  fresh()
  const failed = render(head, { whole: { length: 40000, load: async () => { throw new Error('read failed') } } })
  await assert.rejects(failed.code(), /whole code block/)
})

test('folded Markdown replies count visible rendered characters instead of raw markup syntax', () => {
  const mdLines = [
    '### 安全风险',
    '- **自动写规则风险**：`correct` 可能把一次性偏好误固化成全局规则。',
    '- **扫描范围风险**：`plugin_manager` 和 `repo-wide` 遵守 [边界文档](https://example.com/docs_(v2))。',
    '- **表达式保留**：2 * 3 * 4 和 `**code_stays_literal**` 以及 **包含 `inline_code` 的粗体**。',
    '| 列 A | 列 B |',
    '| --- | --- |',
    '| **值 1** | `a | b` |',
    '```js',
    'const x = "**not_stripped**";',
    '```',
    ...Array.from({ length: 24 }, (_, i) => `- **条目 ${i + 1}**：检查 \`item_${i + 1}\` 的状态`),
  ]
  const rawMd = mdLines.join('\n')
  const expectedPlain = [
    '安全风险',
    '自动写规则风险：correct 可能把一次性偏好误固化成全局规则。',
    '扫描范围风险：plugin_manager 和 repo-wide 遵守 边界文档。',
    '表达式保留：2 * 3 * 4 和 **code_stays_literal** 以及 包含 inline_code 的粗体。',
    '列 A 列 B',
    '值 1 a | b',
    'const x = "**not_stripped**";',
    ...Array.from({ length: 24 }, (_, i) => `条目 ${i + 1}：检查 item_${i + 1} 的状态`),
  ].join('\n')
  assert.ok(rawMd.length > expectedPlain.length + 250)
  assert.equal(visibleCharCount(rawMd, { markdown: true }), expectedPlain.length)
  fresh()
  const folded = render(rawMd, { markdown: true })
  assert.equal(words(buttons(folded.control)[0]), `Show all · ${expectedPlain.length.toLocaleString()} characters`)

  // Plain text messages (markdown: false) keep syntax literally but count code points and normalize CRLF.
  const plainWithEmoji = Array.from({ length: 30 }, () => '**hello** 😀').join('\r\n')
  const expectedPlainCount = Array.from(plainWithEmoji.replace(/\r\n/g, '\n')).length
  assert.equal(visibleCharCount(plainWithEmoji, { markdown: false }), expectedPlainCount)
  fresh()
  const foldedPlain = render(plainWithEmoji, { markdown: false })
  assert.equal(words(buttons(foldedPlain.control)[0]), `Show all · ${expectedPlainCount.toLocaleString()} characters`)

  // Cut messages prefer whole.displayLength when provided and fall back to whole.length.
  fresh()
  const cutWithDisplay = render('a short start', { whole: { length: 4144, displayLength: 3758, load: async () => ({ text: 'x', whole: true }) } })
  assert.equal(words(buttons(cutWithDisplay.control)[0]), 'Show all · 3,758 characters')
})

test('visibleCharCount handles backslash escapes, CJK intraword underscores, and 200k adversarial single lines in linear time', () => {
  assert.equal(visibleCharCount('\\*not\\* \\_x\\_ \\*\\*a\\*\\* \\[link\\](url)', { markdown: true }), '*not* _x_ **a** [link](url)'.length)
  assert.equal(visibleCharCount('`C:\\path\\` and \\`not code\\`', { markdown: true }), 'C:\\path\\ and `not code`'.length)
  assert.equal(visibleCharCount('中文_强调_中文 与 _真正强调_', { markdown: true }), '中文_强调_中文 与 真正强调'.length)

  const deepNested = '['.repeat(50_000) + 'x' + '](u)'.repeat(50_000)
  const cases = [
    '['.repeat(200_000),
    '[a]('.repeat(50_000),
    '['.repeat(100_000) + ']'.repeat(100_000) + '()',
    deepNested,
    '**b '.repeat(50_000),
    '~~b '.repeat(50_000),
    '`a ``b ```c '.repeat(15_000),
  ]
  for (const sample of cases) {
    const start = performance.now()
    const count = visibleCharCount(sample, { markdown: true })
    const elapsed = performance.now() - start
    assert.ok(Number.isInteger(count) && count >= 0)
    assert.ok(elapsed < 500, `adversarial input (${sample.slice(0, 12)}...) took ${elapsed.toFixed(1)}ms, expected < 500ms`)
  }
  assert.equal(visibleCharCount(deepNested, { markdown: true }), 1)
})
