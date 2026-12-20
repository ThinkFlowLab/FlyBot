import assert from 'node:assert/strict'
import { test } from 'node:test'
import { clip, createClock, escapeRegExp, estimateTokens, excerpt, isColor, normalize, splitRef, stripReasoning, textOf, unquote } from '../src/host/text.js'

test('textOf joins the text blocks only', () => {
  assert.equal(textOf([{ type: 'text', text: ' a ' }, { type: 'image' }, { type: 'text', text: 'b' }, { type: 'text', text: 3 }]), 'a \nb')
  assert.equal(textOf(undefined), '')
  assert.equal(textOf('plain'), '')
})

test('normalize and unquote', () => {
  assert.equal(normalize('  MiXed '), 'mixed')
  assert.equal(normalize(null), '')
  assert.equal(unquote(' 「项目组」 '), '项目组')
  assert.equal(unquote('"Team"'), 'Team')
  assert.equal(unquote(undefined), '')
})

test('splitRef splits at the first slash', () => {
  assert.deepEqual(splitRef('ollama/deepseek-v4-pro:0813'), { provider: 'ollama', model: 'deepseek-v4-pro:0813' })
  assert.deepEqual(splitRef('a/b/c'), { provider: 'a', model: 'b/c' })
  assert.equal(splitRef('/model'), undefined)
  assert.equal(splitRef('model'), undefined)
  assert.equal(splitRef(undefined), undefined)
})

test('isColor takes avatar inks, extra inks, and #rrggbb', () => {
  assert.equal(isColor('aurora'), true)
  assert.equal(isColor('charcoal'), true)
  assert.equal(isColor('#A0b1C2'), true)
  assert.equal(isColor('#abc'), false)
  assert.equal(isColor('pink'), false)
  assert.equal(isColor(undefined), false)
})

test('escapeRegExp makes a literal pattern', () => {
  const name = 'A.b*(c)?[d]'
  assert.equal(new RegExp(`^${escapeRegExp(name)}$`).test(name), true)
  assert.equal(new RegExp(`^${escapeRegExp(name)}$`).test('Axb*(c)?[d]'), false)
})

test('excerpt keeps the match in view', () => {
  assert.equal(excerpt('short', 'x'), 'short')
  const long = `${'a'.repeat(500)}needle${'b'.repeat(500)}`
  const cut = excerpt(long, 'needle', 200)
  assert.ok(cut.startsWith('…'))
  assert.ok(cut.endsWith('…'))
  assert.ok(cut.includes('needle'))
  assert.equal(excerpt(long, '', 10), `${'a'.repeat(10)}…`)
})

test('excerpt never cuts an astral character in half', () => {
  // An offset can land between the two halves of a pair. Slicing there put a lone
  // surrogate into the chat line, and every platform draws a replacement character.
  const whole = (value) => {
    for (let i = 0; i < value.length; i += 1) {
      const code = value.charCodeAt(i)
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = value.charCodeAt(i + 1)
        if (!(next >= 0xdc00 && next <= 0xdfff)) return false
        i += 1
      } else if (code >= 0xdc00 && code <= 0xdfff) return false
    }
    return true
  }

  const text = `${'a'.repeat(200)}${'\u{1F600}'.repeat(200)}`
  const cut = excerpt(text, '', 301)
  const cutBody = cut.slice(0, -1)
  assert.equal(cutBody.length, 300, 'one unit is given up, not the rest of the line')
  assert.ok(whole(cutBody), 'the cut ends on a character boundary')
  assert.ok(/[\u{1F600}]/u.test(cutBody), 'the emoji are still in the excerpt')

  // The window around a match starts on the low half just as easily.
  const around = `${'b'.repeat(121)}${'\u{1F600}'.repeat(80)}needle`
  const window = excerpt(around, 'needle', 200)
  const windowBody = window.slice(1, -1)
  assert.ok(windowBody.includes('needle'), 'the match stays in view')
  assert.ok(whole(windowBody), 'the window starts and ends on a character boundary')
})

test('estimateTokens counts CJK as one token and other text as a third', () => {
  assert.equal(estimateTokens(''), 0)
  assert.equal(estimateTokens('你好'), 2)
  assert.equal(estimateTokens('abc'), 2)
  // Summing 0.34 per character runs a hair over, so ceil may add one; it stays an upper bound.
  const tokens = estimateTokens('a'.repeat(100))
  assert.ok(tokens >= 34 && tokens <= 35, String(tokens))
})

test('clip cuts long text and says where the rest is', () => {
  assert.equal(clip('abc', 5, 'x'), 'abc')
  assert.equal(clip('abcdef', 3, 'see part 2'), 'abc… (cut; see part 2)')
})

test('createClock formats month, day, and 24-hour time', () => {
  const clock = createClock('UTC')
  assert.equal(clock(Date.UTC(2025, 9, 8, 14, 22)), '10-08 14:22')
  assert.equal(clock(Date.UTC(2025, 0, 2, 0, 5)), '01-02 00:05')
  assert.equal(clock(undefined), '?')
  assert.equal(clock(Number.NaN), '?')
})

// #2731: reasoning markup a gateway inlines into the text stream is stripped by a linear
// scanner — code (fenced or inline) shields it, everything else goes, and untouched text
// is returned byte for byte.
test('stripReasoning removes think markup and keeps the answer', () => {
  assert.equal(stripReasoning('<think>internal plan</think>\n\nThe answer is 42.'), 'The answer is 42.')
  assert.equal(stripReasoning('<think>only reasoning, no answer</think>'), '')
  assert.equal(stripReasoning('<thinking>alternate tag</thinking>\n\nAnswer.'), 'Answer.')
  assert.equal(stripReasoning('<think>cut off mid-reasoning never closed'), '')
  assert.equal(stripReasoning('<THINK>upper case</THINK>answer'), 'answer')
  assert.equal(stripReasoning('<think foo="bar">with attributes</think>answer'), 'answer')
  assert.equal(stripReasoning('<think>x</think >answer'), 'answer')
  assert.equal(stripReasoning('<think/>answer'), 'answer')
  assert.equal(stripReasoning('</think>dangling closer'), 'dangling closer')
  assert.equal(stripReasoning('plain text, nothing to strip'), 'plain text, nothing to strip')
  assert.equal(stripReasoning(''), '')
  assert.equal(stripReasoning(undefined), '')
})

test('stripReasoning joins words across a stripped span with one space', () => {
  assert.equal(stripReasoning('prefix <think>middle</think> suffix'), 'prefix suffix')
  assert.equal(stripReasoning('prefix<think>middle</think>suffix'), 'prefix suffix')
  assert.equal(stripReasoning('a <think>x</think> b <think>y</think> c'), 'a b c')
})

test('stripReasoning strips nested spans completely', () => {
  assert.equal(stripReasoning('<think>outer <think>inner</think> leaked outer</think>answer'), 'answer')
  assert.equal(stripReasoning('<think>outer <think>inner</think> leaked outer</think>'), '')
  assert.equal(stripReasoning(`${'<think>'.repeat(200)}deep${'</think>'.repeat(200)}answer`), 'answer')
})

test('stripReasoning keeps think tags inside inline code spans', () => {
  assert.equal(stripReasoning('We strip `<think>` tags.'), 'We strip `<think>` tags.')
  assert.equal(stripReasoning('``<think>shielded</think>`` after'), '``<think>shielded</think>`` after')
  // A span still open at the end of the text is literal text and shields nothing.
  assert.equal(stripReasoning('text `unclosed inline <think>stripped</think>'), 'text `unclosed inline')
  // Only a run of the exact same length closes a span.
  assert.equal(stripReasoning('``x` <think>stripped</think>'), '``x`')
  // A span cannot cross a blank line.
  assert.equal(stripReasoning('`open <think>in span\n\n` <think>stripped</think> end'), '`open')
})

test('stripReasoning keeps think tags inside fenced code blocks', () => {
  assert.equal(stripReasoning('Use it like this:\n\n```html\n<think>not reasoning, literal html</think>\n```\n\nDone.'), 'Use it like this:\n\n```html\n<think>not reasoning, literal html</think>\n```\n\nDone.')
  assert.equal(stripReasoning('~~~\n<think>tilde fence</think>\n~~~\nafter'), '~~~\n<think>tilde fence</think>\n~~~\nafter')
  // An indented fence (inside a Markdown list) is a fence.
  assert.equal(stripReasoning('  ```js\n<think>list indented</think>\n  ```\nafter'), '  ```js\n<think>list indented</think>\n  ```\nafter')
  // A closing fence may be longer than the opening one; it does not shield what follows.
  assert.equal(stripReasoning('```\n<think>in fence</think>\n````\nafter <think>real</think> done'), '```\n<think>in fence</think>\n````\nafter done')
  // An unclosed fence shields through the end of the text.
  assert.equal(stripReasoning('```\nnever closed fence\n<think>hidden</think>'), '```\nnever closed fence\n<think>hidden</think>')
})

test('stripReasoning never mutates text nothing was stripped from', () => {
  assert.equal(stripReasoning('  indented untouched  '), '  indented untouched  ')
  assert.equal(stripReasoning('x\n\n\ny'), 'x\n\n\ny')
  assert.equal(stripReasoning('```\na\n\n\nb\n```'), '```\na\n\n\nb\n```')
  assert.equal(stripReasoning('trailing newlines\n\n'), 'trailing newlines\n\n')
})

test('stripReasoning collapses blank lines only around stripped regions', () => {
  assert.equal(stripReasoning('before\n\n\n<think>x</think>\n\n\nafter'), 'before\n\nafter')
  assert.equal(stripReasoning('one\n\n<think>x</think>\n\ntwo'), 'one\n\ntwo')
  assert.equal(stripReasoning('one<think>x</think>\n\n\ntwo'), 'one\n\ntwo')
})

// R2/P1-1: a stray backtick or an unclosed fence INSIDE a reasoning span is not code —
// the single-pass scan ignores code syntax while depth > 0, so neither can shield the
// reasoning itself or a later <think> block from stripping.
test('stripReasoning ignores stray backticks and fences inside reasoning', () => {
  assert.equal(stripReasoning('<think>stray `tick</think> answer <think>LEAKED</think> `tick2'), 'answer `tick2')
  assert.equal(stripReasoning('<think>\n```\nunclosed\n</think>\nanswer\n<think>LEAKED</think>'), 'answer')
  // The mirror image: code outside reasoning still shields what is inside it.
  assert.equal(stripReasoning('`<think>in code</think>` <think>stripped</think> done'), '`<think>in code</think>` done')
})

// R2/P1-2: a CRLF line ending is not content — the trailing CR can neither keep a
// closing fence from matching nor leak the markup after the fence.
test('stripReasoning closes fenced blocks ending in CRLF', () => {
  assert.equal(stripReasoning('```\r\n<think>in fence</think>\r\n```\r\n<think>LEAKED</think>answer'), '```\r\n<think>in fence</think>\r\n```\nanswer')
  assert.equal(stripReasoning('```js\r\ncode\r\n```\r\nplain'), '```js\r\ncode\r\n```\r\nplain')
})

// R2/P1-3: a closed inline span is copied verbatim in one jump — runs inside it never
// close it early and never open spans of their own, so nested-looking markup stays literal.
test('stripReasoning copies nested-looking inline spans verbatim', () => {
  assert.equal(stripReasoning('`<think>literal</think> ``x`` `'), '`<think>literal</think> ``x`` `')
  assert.equal(stripReasoning('`a ``b`` c` <think>stripped</think> done'), '`a ``b`` c` done')
})

test('stripReasoning stays linear on adversarial input', () => {
  const measure = (input) => {
    const start = performance.now()
    const out = stripReasoning(input)
    return { ms: performance.now() - start, out }
  }
  // 150k unclosed inline backtick runs: no quadratic rescanning of would-be spans.
  const backticks = measure(`${'`a '.repeat(50_000)}<think>secret</think> tail`)
  assert.equal(backticks.out.includes('secret'), false)
  // 300k chars of whitespace-padded lines: indentation is consumed in one jump per line.
  const padded = measure(`${'x\n'.concat(' '.repeat(100), '\n').repeat(3_000)}<think>secret</think>`)
  assert.equal(padded.out.includes('secret'), false)
  // 200k angle brackets that are not tags: no per-bracket rescan for the closing '>'.
  const angles = measure(`${'x<'.repeat(100_000)}<think>secret</think>`)
  assert.equal(angles.out.includes('secret'), false)
  // R2/P1-4: 50k unclosed `</think ` tokens each ask for the closing '>'. The answer
  // is the same far-away '>' every time, so a per-token indexOf is quadratic; the
  // forward-only cursor answers every query after the first in O(1). Only the final
  // token parses (whitespace-only up to the one '>'), and it strips as a dangling closer.
  const closers = measure(`${'</think '.repeat(50_000)}>`)
  assert.equal(closers.out, `${'</think '.repeat(49_998)}</think`)
  assert.equal(closers.out.includes('>'), false)
  for (const { ms } of [backticks, padded, angles, closers]) assert.ok(ms < 250, `adversarial input took ${ms}ms`)
})
