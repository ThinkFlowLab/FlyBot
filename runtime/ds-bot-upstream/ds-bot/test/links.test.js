import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { absoluteLinks, fileLinks } from '../src/host/links.js'

const folder = resolve('/work/group folder')
// The path DSH opens for a link, as its chat decodes the destination.
const opened = text => decodeURIComponent(/\]\(([^)#]+)/.exec(text)[1])
const full = path => resolve(folder, path).replace(/\\/g, '/')

test('a relative file link names the file in the folder it was written in', () => {
  assert.equal(opened(absoluteLinks('See [a.txt](sub/a.txt).', folder)), full('sub/a.txt'))
  assert.equal(opened(absoluteLinks('[up](../notes.md)', folder)), full('../notes.md'))
  // A line range and an image keep their form.
  assert.match(absoluteLinks('[main](src/main.js#L12-L20)', folder), /#L12-L20\)$/)
  assert.equal(opened(absoluteLinks('![chart](out/chart.png)', folder)), full('out/chart.png'))
})

test('a name with # or ? still resolves after the link is made absolute', () => {
  // A destination encodes both, because `fileTarget` ends the path at either one.
  const text = absoluteLinks('[out](report%232.md) and [q](why%3F.txt)', folder)
  assert.deepEqual(fileLinks(text), [full('report#2.md'), full('why?.txt')])
  // The line range is added after the path is encoded, so it stays a fragment.
  assert.deepEqual(fileLinks(absoluteLinks('[main](src/main.js#L12-L20)', folder)), [full('src/main.js')])
})

test('a path with spaces, parentheses or a percent sign opens as written', () => {
  assert.equal(opened(absoluteLinks('[r](<my report (v2).md>)', folder)), full('my report (v2).md'))
  assert.equal(opened(absoluteLinks('[r](100%25.txt)', folder)), full('100%.txt'))
})

test('absolute paths, web links, anchors and code are left as they are', () => {
  const kept = [
    '[a](/srv/a.txt)',
    '[a](C:/work/a.txt)',
    '[site](https://example.com/a)',
    '[mail](mailto:a@example.com)',
    '[top](#intro)',
    '[q](a.txt?raw=1)',
    '[home](~/a.txt)',
    'Write `[a](sub/a.txt)` for a link.',
    '```\n[a](sub/a.txt)\n```',
    'No link here.',
  ]
  for (const text of kept) assert.equal(absoluteLinks(text, folder), text)
  assert.equal(absoluteLinks('[a](sub/a.txt)', undefined), '[a](sub/a.txt)')
})

test('only the links outside code change', () => {
  const text = 'Use `[x](x.md)` like [y](y.md).'
  assert.equal(absoluteLinks(text, folder), `Use \`[x](x.md)\` like [y](${full('y.md').replace(/ /g, '%20')}).`)
})

test('multi-backtick spans preserve code and keep real links writable and idempotent', () => {
  for (const code of [
    'Quoted ``（`fix(local-agents)`` followed by `[example](demo.md)`',
    'Quoted ``one `a` and [example](demo.md)``',
    'Quoted ```a`b [example](demo.md)```',
    'Quoted ```` [example](demo.md) ``` ````',
    '```invalid`info [example](demo.md)```',
    'Quoted ``first line\n[example](demo.md)``',
    'Quoted ``first line\r\n[example](demo.md)``',
    'Quoted ``first line\r[example](demo.md)``',
    'Quoted `first line\n[example](demo.md)`',
    'Quoted `[example](demo.md)\\`',
    'Quoted \\``[example](demo.md)`',
  ]) {
    const text = code + ' See [source](docs/x.md#L1-L2) and ![figure](a.png).'
    const expected = code + ` See [source](${full('docs/x.md').replaceAll(' ', '%20')}#L1-L2) and ![figure](${full('a.png').replaceAll(' ', '%20')}).`
    assert.equal(absoluteLinks(text, folder), expected, code)
    assert.equal(absoluteLinks(expected, folder), expected, code)
    assert.deepEqual(fileLinks(text), ['docs/x.md', 'a.png'], code)
  }
})

test('fences honor line boundaries, marker, info string, and opener length', () => {
  for (const code of [
    '   ````md\n```\n[example](demo.md)\n~~~\n[example](other.md)\n  `````\t',
    ' ~~~~example `info`\r\n~~~\r\n[example](demo.md)\r\n~~~~ extra\r\n[example](other.md)\r\n ~~~~',
    '````\n    ````\n[example](demo.md)\n````',
  ]) {
    const text = code + '\n[outside](real.md)'
    assert.deepEqual(fileLinks(text), ['real.md'], code)
    assert.ok(absoluteLinks(text, folder).startsWith(code + '\n'), code)
  }
  for (const code of ['````md\n```\n[example](demo.md)', '~~~\n[example](demo.md)']) {
    assert.deepEqual(fileLinks(code), [])
    assert.equal(absoluteLinks(code, folder), code)
  }
})

test('unmatched runs stay literal and cannot swallow later paragraphs or real links', () => {
  for (const text of [
    'Unclosed `` followed by `[example](demo.md)` and [real](real.md).',
    'Unclosed ``` followed by `[example](demo.md)` and [real](real.md).',
    'Unclosed `` then\n\t\r\n[real](real.md) followed by ``.',
    'Unclosed ` then\r\r[real](real.md) followed by `.',
    'Escaped \\`[real](real.md)`.',
    'A prose tilde run ~~~ then [real](real.md).',
  ]) assert.deepEqual(fileLinks(text), ['real.md'], text)
})

test('indented code examples stay literal and real links after them still resolve', () => {
  const rewritten = `[real](${full('real.md').replaceAll(' ', '%20')})`
  for (const code of [
    '    [example](demo.md)',
    'Intro\n\n\t[example](demo.md)',
    '```txt\nfenced\n```\n   \t[example](demo.md)',
    '    [example](demo.md)\n\n    [second](also-demo.md)',
    '    ```\n    [example](demo.md)',
  ]) {
    for (const suffix of ['\n[real](real.md)', '\n \t\n[real](real.md)']) {
      const text = code + suffix
      assert.equal(absoluteLinks(text, folder), code + suffix.replace('[real](real.md)', rewritten), text)
      assert.deepEqual(fileLinks(text), ['real.md'], text)
    }
    const end = code + '\n\t\n'
    assert.equal(absoluteLinks(end, folder), end)
    assert.deepEqual(fileLinks(end), [])
  }

  const continuation = 'Intro\n    [real](real.md)'
  assert.equal(absoluteLinks(continuation, folder), 'Intro\n    ' + rewritten)
  assert.deepEqual(fileLinks(continuation), ['real.md'])
})

test('a stray backtick in one list item does not swallow links in the next item', () => {
  const text = '1. Press the ` key to open the console.\n2. Read [setup](docs/setup.md) and run `npm test`.'
  assert.deepEqual(fileLinks(text), ['docs/setup.md'])
  // Build the expected absolute target the same cross-platform way the other
  // tests do: a hard-coded POSIX regex never matches a Windows drive letter.
  assert.equal(absoluteLinks(text, folder), `1. Press the \` key to open the console.\n2. Read [setup](${full('docs/setup.md').replaceAll(' ', '%20')}) and run \`npm test\`.`)
})

test('a stray backtick in a heading does not swallow links in the next block', () => {
  assert.deepEqual(fileLinks('# Using `\nSee [notes](notes.md) and `x`.'), ['notes.md'])
})

test('a stray backtick cannot pair across a thematic break, setext underline or nested item', () => {
  for (const text of [
    'Press `\n---\nSee [real](real.md) and `x`.',
    'Press `\n* * *\nSee [real](real.md) and `x`.',
    'Title with `\n===\nSee [real](real.md) and `x`.',
    '- a\n  - b\n    - press ` key\n    - read [real](real.md) and `x`',
  ]) assert.deepEqual(fileLinks(text), ['real.md'], text)
  assert.deepEqual(fileLinks('- Quoted ``first\n  [example](demo.md)``'), [])
})

// The chat renders these marker lines as paragraph text, so a code span still crosses them.
test('a marker line that cannot interrupt a paragraph keeps the code span open', () => {
  for (const text of [
    'Text with `stray\n2. [example](demo.md) and `x',
    'Text with `stray\n    - [example](demo.md) and `x',
    'Text with `stray\n\t- [example](demo.md) and `x',
    'Text with `stray\n1.\n[example](demo.md) and `x',
    'Note `count is\n14. Next [example](demo.md)` and `x`.',
    // Inside an item, a nested list must start at 1 and sit under four columns deeper.
    '- a `stray\n  2. [example](demo.md) and `x',
    '- a `stray\n      - [example](demo.md) and `x',
    '1. a `stray\n   2. [example](demo.md) and `x',
    // A paragraph after the list has ended is no longer inside an item.
    '1. a\n\nText `stray\n2. [example](demo.md) and `x',
    '- a\n# h\nText `stray\n2. [example](demo.md) and `x',
  ]) assert.deepEqual(fileLinks(text), [], text)
  assert.deepEqual(fileLinks('Compare ``\n    - foo\n`` with [real](real.md) and ``bar``.'), ['real.md'])
})

test('items of an open list still end the code span at any start number', () => {
  for (const text of [
    '1. a `stray\n14. [real](real.md) and `x',
    '- a `stray\nlazy\n- [real](real.md) and `x',
    '- a\n- b `stray\nText\n2. [real](real.md) and `x',
    '- a `stray\n  1. [real](real.md) and `x',
    '- a `stray\n\t- [real](real.md) and `x',
    'Text with `stray\n   - [real](real.md) and `x',
  ]) assert.deepEqual(fileLinks(text), ['real.md'], text)
})

test('indented code right after a heading or break stays literal', () => {
  for (const text of [
    '# Example\n    press ` key\nSee [real](real.md) and `x`.',
    '---\n    press ` key\nSee [real](real.md) and `x`.',
    'Title\n===\n    press ` key\nSee [real](real.md) and `x`.',
  ]) assert.deepEqual(fileLinks(text), ['real.md'], text)
  // Inside an item, four more columns are its content, not code.
  assert.deepEqual(fileLinks('- a\n\n    more [real](real.md)'), ['real.md'])
  // An underline outside the item is paragraph text, not a setext heading.
  assert.deepEqual(fileLinks('- a `stray\n===\nlazy [example](demo.md) `'), [])
})
