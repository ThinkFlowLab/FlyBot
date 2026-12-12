import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chunkMarkdown, chunkTelegram, toPlain } from '../src/host/im/format.js'

// What Telegram is sent for a message that fits one chunk.
const toTelegramHtml = (markdown) => {
  const chunks = chunkTelegram(markdown)
  assert.equal(chunks.length, 1)
  return chunks[0].html
}

test('Markdown becomes Telegram HTML', () => {
  assert.equal(toTelegramHtml('**bold** and _ital_'), '<b>bold</b> and <i>ital</i>')
  assert.equal(toTelegramHtml('run `rm -rf` now'), 'run <code>rm -rf</code> now')
  assert.equal(toTelegramHtml('see [the docs](https://a.b/c)'), 'see <a href="https://a.b/c">the docs</a>')
  assert.equal(toTelegramHtml('a < b & c > d'), 'a &lt; b &amp; c &gt; d')
  const fenced = toTelegramHtml('before\n```js\nlet x = 1 < 2\n```\nafter')
  assert.equal(fenced, 'before\n<pre><code class="language-js">let x = 1 &lt; 2</code></pre>\nafter')
  assert.equal(toTelegramHtml('done ~~deal~~'), 'done <s>deal</s>')
})

test('a link whose destination holds balanced parentheses keeps the whole URL', () => {
  const markdown = 'See [the article](https://en.wikipedia.org/wiki/Foo_(bar)) for details.'
  assert.deepEqual(chunkTelegram(markdown), [{
    html: 'See <a href="https://en.wikipedia.org/wiki/Foo_(bar)">the article</a> for details.',
    text: 'See the article (https://en.wikipedia.org/wiki/Foo_(bar)) for details.',
  }])
  assert.equal(toPlain(markdown), 'See the article (https://en.wikipedia.org/wiki/Foo_(bar)) for details.')
})

test('Telegram escapes link destinations once in the quoted HTML attribute', () => {
  const url = 'https://example.com/?a=1&b=<x>&c="two"&literal=&amp;'
  const link = '[A & B](' + url + ')'
  assert.deepEqual(chunkTelegram(link), [{
    html: '<a href="https://example.com/?a=1&amp;b=&lt;x&gt;&amp;c=&quot;two&quot;&amp;literal=&amp;amp;">A &amp; B</a>',
    text: 'A & B (' + url + ')',
  }])
})

test('Telegram preserves headings and tables inside tilde and backtick code fences', () => {
  for (const [open, shorter, other, close] of [
    ['~~~sh', '~~', '   ```', '~~~'],
    ['```sh', '``', '~~~~', '```'],
  ]) {
    const code = ['# keep this comment', shorter, other, '| A | B |', '| --- | --- |', '| x | y |'].join('\n')
    const fenced = [open, code, close].join('\n')
    const markdown = fenced + '\n# Real heading'
    const isBacktick = open.startsWith('`')
    assert.deepEqual(chunkTelegram(markdown), [{
      html: isBacktick ? '<pre><code class="language-sh">' + code + '</code></pre>\n<b>Real heading</b>' : markdown,
      text: isBacktick ? code + '\nReal heading' : markdown,
    }])
    assert.equal(toPlain(fenced), isBacktick ? code : fenced)
  }
})

test('a tab after a closing backtick fence leaves later Telegram prose outside code', () => {
  const markdown = '```sh\n# keep this comment\n```\t\nAfter'
  assert.deepEqual(chunkTelegram(markdown), [{
    html: '<pre><code class="language-sh"># keep this comment</code></pre>\nAfter',
    text: '# keep this comment\nAfter',
  }])
})

test('an unclosed tilde fence keeps the comment literal like dev', () => {
  const markdown = '~~~sh\n# code comment'
  assert.deepEqual(chunkTelegram(markdown), [{ html: markdown, text: markdown }])
})
test('a fence whose info string holds a language and a title stays one code block', () => {
  const markdown = 'before\n```js title=demo.js\nlet x = a*b*c < 2\n```\nafter'
  assert.deepEqual(chunkTelegram(markdown), [{
    html: 'before\n<pre><code class="language-js">let x = a*b*c &lt; 2</code></pre>\nafter',
    text: 'before\nlet x = a*b*c < 2\nafter',
  }])
  assert.equal(toPlain(markdown), 'before\nlet x = a*b*c < 2\nafter')
})

test('Telegram leaves headings and tables inside indented backtick fences literal', () => {
  const comment = '   ```sh\n   # Literal shell comment\n   ``` '
  assert.deepEqual(chunkTelegram(comment), [{ html: comment, text: comment }])

  const table = '  ```\n  # Literal heading\n\n  | Key | Value |\n  | --- | --- |\n  | A | B |\n  ```'
  assert.deepEqual(chunkTelegram(table + '\n# Actual heading'), [{
    html: table.replace('\n\n', '\n') + '\n# Actual heading',
    text: table.replace('\n\n', '\n') + '\n# Actual heading',
  }])
})

test('a literal backtick fence disables formatting even across a dev code block', () => {
  const markdown = '   ```sh\n   # Literal comment\n```\t\n# Dev code\n```\n# Actual heading'
  assert.deepEqual(chunkTelegram(markdown), [{
    html: '   ```sh\n   # Literal comment\n<pre><code># Dev code</code></pre>\n# Actual heading',
    text: '   ```sh\n   # Literal comment\n# Dev code\n# Actual heading',
  }])
})

test('an unclosed indented backtick fence keeps a heading and table literal to EOF', () => {
  const comment = '  ```sh\n  # keep this comment'
  for (const markdown of [comment, comment + '\n  | A | B |\n  | --- | --- |\n  | x | y |']) {
    assert.deepEqual(chunkTelegram(markdown), [{ html: markdown, text: markdown }])
  }
})

test('a four-space fence inside a list keeps its headings and table literal', () => {
  const markdown = '- Item\n    ```sh\n  # Literal comment\n  | A | B |\n  | --- | --- |\n  | x | y |\n    ```'
  assert.deepEqual(chunkTelegram(markdown), [{ html: markdown, text: markdown }])
})

test('a triple-backtick line inside a four-backtick fence does not expose headings or tables', () => {
  const body = '# Literal comment\n| A | B |\n| --- | --- |\n| x | y |'
  const code = 'code\n```\n' + body
  const markdown = '````sh title=example.sh\n' + code + '\n`````'
  assert.deepEqual(chunkTelegram(markdown), [{
    html: '<pre><code class="language-sh">' + code + '</code></pre>',
    text: code,
  }])
  assert.equal(toPlain(markdown), code)
})

test('a standalone triple-backtick span cannot expose a later fence body', () => {
  const body = '# Literal comment\n| A | B |\n| --- | --- |\n| x | y |'
  const markdown = '```run```\n\n```\n' + body + '\n```\nAfter'
  assert.deepEqual(chunkTelegram(markdown), [{
    html: '<code>run</code>\n<pre><code>' + body + '</code></pre>\nAfter',
    text: 'run\n' + body + '\nAfter',
  }])
  assert.equal(toPlain(markdown), 'run\n' + body + '\nAfter')
})

test('a literal fence with pipes in its info is not a Telegram table row', () => {
  const fence = '  ```sh | label\n# Literal heading\n   ``` '
  const markdown = 'Key | Value\n--- | ---\na | b\n' + fence
  assert.deepEqual(chunkTelegram(markdown), [{
    html: '• <b>Key:</b> a\n• <b>Value:</b> b\n' + fence,
    text: '• Key: a\n• Value: b\n' + fence,
  }])
})

test('a closing code fence can have different indentation from its opener', () => {
  const markdown = '- Item\n  ~~~sh\n  # comment\n   ~~~\nAfter the list\n# Actual heading'
  assert.deepEqual(chunkTelegram(markdown), [{ html: markdown, text: markdown }])
})

test('Telegram leaves a four-space literal fence marker alone', () => {
  const markdown = '    ```\n\n# Actual heading'
  assert.deepEqual(chunkTelegram(markdown), [{
    html: '    ```\n# Actual heading',
    text: '    ```\n# Actual heading',
  }])
})

test('a four-space backtick marker inside a fence does not close it', () => {
  const code = 'code\n    ```\n# comment'
  assert.deepEqual(chunkTelegram('```\n' + code + '\n```\n# Actual heading'), [{
    html: '<pre><code>' + code + '</code></pre>\n<b>Actual heading</b>',
    text: code + '\nActual heading',
  }])
})

test('an unclosed indented fence leaves later Telegram headings and tables literal', () => {
  const item = '- Item\n  ```sh\n    # code comment'
  const markdown = item + '\n\n# Actual heading\n| A | B |\n| --- | --- |\n| x | y |'
  assert.deepEqual(chunkTelegram(markdown), [{
    html: markdown.replace('\n\n', '\n'),
    text: markdown.replace('\n\n', '\n'),
  }])
})

test('a fence after a list marker keeps its contents and later prose literal', () => {
  const item = '- ```sh\n  # Literal comment\n  | A | B |\n  | --- | --- |\n  | x | y |'
  assert.deepEqual(chunkTelegram(item + '\n\n# Actual heading'), [{
    html: item + '\n# Actual heading',
    text: item + '\n# Actual heading',
  }])
})

test('an unclosed flush-left backtick fence keeps shell wildcards literal', () => {
  const command = 'cat *.log *.txt'
  const markdown = '```sh\n' + command
  assert.deepEqual(chunkTelegram(markdown), [{
    html: '<pre><code class="language-sh">' + command + '</code></pre>',
    text: command,
  }])
  assert.equal(toPlain(markdown), command)
})

test('indented fences preserve code indentation', () => {
  const markdown = '  ```python\n  if ok:\n      run()\n  ```'
  assert.deepEqual(chunkTelegram(markdown), [{ html: markdown, text: markdown }])
})

test('list-like prose before an indented fence does not change its boundaries', () => {
  for (const before of ['- - -', 'Text\n2. Not a list start']) {
    const markdown = before + '\n   ~~~\n# code comment\n   ~~~'
    assert.deepEqual(chunkTelegram(markdown + '\n# Actual heading'), [{
      html: markdown + '\n# Actual heading',
      text: markdown + '\n# Actual heading',
    }])
  }
})

test('a thematic break before a backtick fence does not expose a flush-left comment', () => {
  const fence = '- - -\n  ```sh\n# Shell comment\n  ```'
  assert.deepEqual(chunkTelegram(fence + '\n# Actual heading'), [{
    html: fence + '\n# Actual heading',
    text: fence + '\n# Actual heading',
  }])
})

test('a thematic break before an unclosed backtick fence keeps its contents literal', () => {
  const markdown = '- - -\n  ```sh\n# Literal comment\n| A | B |\n| --- | --- |\n| x | y |'
  assert.deepEqual(chunkTelegram(markdown), [{ html: markdown, text: markdown }])
})

test('a fence in a list cannot expose the contents of a later independent fence', () => {
  for (const [item, marker] of [
    ['- Item', '```'],
    ['- Item', '~~~'],
    ['- First line\n  second line', '```'],
    ['- Parent\n  - Nested\n    continuation', '~~~'],
  ]) {
    const inside = item + '\n  ' + marker + 'sh\n  # unclosed'
    const outside = '  ' + marker + '\n  # Literal comment\n  | A | B |\n  | --- | --- |\n  | x | y |\n  ' + marker
    assert.deepEqual(chunkTelegram(inside + '\n\n# Actual heading\n\n' + outside), [{
      html: inside + '\n# Actual heading\n' + outside,
      text: inside + '\n# Actual heading\n' + outside,
    }])
  }
})

test('Telegram heading and table label code does not overlap bold or italic entities', () => {
  const markdown = '## **Run** *before `npm test` after*\n| `id` | Status |\n| --- | --- |\n| 1 | good |'
  assert.deepEqual(chunkTelegram(markdown), [{
    html: '<b>Run <i>before </i></b><code>npm test</code><b><i> after</i></b>\n• <code>id</code><b>:</b> 1\n• <b>Status:</b> good',
    text: 'Run before npm test after\n• id: 1\n• Status: good',
  }])
})

test('a heading and table label with linked code preserve clickable text', () => {
  const markdown = '## [`npm test`](https://a.b/run)\n| [`id`](https://a.b/id) | Status |\n| --- | --- |\n| 1 | good |'
  assert.deepEqual(chunkTelegram(markdown), [{
    html: '<b><a href="https://a.b/run">npm test</a></b>\n• <b><a href="https://a.b/id">id</a>:</b> 1\n• <b>Status:</b> good',
    text: 'npm test (https://a.b/run)\n• id (https://a.b/id): 1\n• Status: good',
  }])
})

test('a fence dedented from padded list content protects flush-left comments', () => {
  for (const item of ['-   Item', '-\tItem']) {
    const fence = item + '\n  ```sh\n# Literal comment\n| A | B |\n| --- | --- |\n| x | y |\n  ```'
    assert.deepEqual(chunkTelegram(fence + '\n# Actual heading'), [{
      html: fence + '\n# Actual heading',
      text: fence + '\n# Actual heading',
    }])
  }
})

test('a fence on an ordered list marker is kept literal after other Markdown blocks', () => {
  const fence = '2. ```sh\n   # Literal comment\n   | A | B |\n   | --- | --- |\n   | x | y |\n   ```'
  for (const [prefix, expected] of [
    ['Title\n===', { html: 'Title\n===', text: 'Title\n===' }],
    ['| Key | Value |\n| --- | --- |\n| a | b |', { html: '• <b>Key:</b> a\n• <b>Value:</b> b', text: '• Key: a\n• Value: b' }],
  ]) {
    assert.deepEqual(chunkTelegram(prefix + '\n' + fence), [{
      html: expected.html + '\n' + fence,
      text: expected.text + '\n' + fence,
    }])
  }
})

test('Telegram renders headings and Markdown tables as readable rows (#2173)', () => {
  const markdown = [
    '## Results ##',
    '',
    '| Bot | Status | Owner |',
    '| :--- | ---: | :---: |',
    '| **Alpha** | Ready & tested | Ann |',
    '| Beta | `Queued` | R&D \\| Ops |',
    '',
    '### Notes',
    'Ordinary prose with a | pipe.',
    '```',
    '# Literal heading',
    '| A | B |',
    '| --- | --- |',
    '| x | y |',
    '```',
  ].join('\n')
  assert.deepEqual(chunkTelegram(markdown), [{
    html: '<b>Results</b>\n• <b>Bot:</b> <b>Alpha</b>\n• <b>Status:</b> Ready &amp; tested\n• <b>Owner:</b> Ann\n\n'
      + '• <b>Bot:</b> Beta\n• <b>Status:</b> <code>Queued</code>\n• <b>Owner:</b> R&amp;D | Ops\n'
      + '<b>Notes</b>\nOrdinary prose with a | pipe.\n<pre><code># Literal heading\n| A | B |\n| --- | --- |\n| x | y |</code></pre>',
    text: 'Results\n• Bot: Alpha\n• Status: Ready & tested\n• Owner: Ann\n\n'
      + '• Bot: Beta\n• Status: Queued\n• Owner: R&D | Ops\n'
      + 'Notes\nOrdinary prose with a | pipe.\n# Literal heading\n| A | B |\n| --- | --- |\n| x | y |',
  }])
})

test('ordinary backtick code blocks do not disable Telegram formatting between them', () => {
  const markdown = '```sh\n# code\n```\n# Results\n| Key | Value |\n| --- | --- |\n| a | b |\n```\n# more code\n```'
  assert.deepEqual(chunkTelegram(markdown), [{
    html: '<pre><code class="language-sh"># code</code></pre>\n<b>Results</b>\n• <b>Key:</b> a\n• <b>Value:</b> b\n<pre><code># more code</code></pre>',
    text: '# code\nResults\n• Key: a\n• Value: b\n# more code',
  }])
})

test('a blockquote immediately after a Telegram table is not a table row', () => {
  const markdown = '| Key | Value |\n| --- | --- |\n| a | 1 |\n> a | b | c'
  assert.deepEqual(chunkTelegram(markdown), [{
    html: '• <b>Key:</b> a\n• <b>Value:</b> 1\n&gt; a | b | c',
    text: '• Key: a\n• Value: 1\n> a | b | c',
  }])
})

test('lists containing pipes end a Telegram table without losing text', () => {
  for (const item of ['- Use A | B | C after lunch', '+ Use A | B | C', '* Use A | B | C', '2. Use A | B | C', '2) Use A | B | C']) {
    const markdown = '| Key | Value |\n| --- | --- |\n| a | 1 |\n' + item
    assert.deepEqual(chunkTelegram(markdown), [{
      html: '• <b>Key:</b> a\n• <b>Value:</b> 1\n' + item,
      text: '• Key: a\n• Value: 1\n' + item,
    }])
  }
})

test('Telegram table cells keep pipes in inline code and escaped pipes', () => {
  const markdown = "| Key | Value |\n| --- | --- |\n| mode | `'auto' | 'manual'` |\n| owner | R&D \\| Ops |"
  assert.deepEqual(chunkTelegram(markdown), [{
    html: "• <b>Key:</b> mode\n• <b>Value:</b> <code>'auto' | 'manual'</code>\n\n• <b>Key:</b> owner\n• <b>Value:</b> R&amp;D | Ops",
    text: "• Key: mode\n• Value: 'auto' | 'manual'\n\n• Key: owner\n• Value: R&D | Ops",
  }])
})

test('lines with a different column count or missing border end a Telegram table', () => {
  const table = '| Key | Value |\n| --- | --- |\n| a | 1 |'
  for (const line of ['Use A | B | C in config.', '| a | b | c |', 'Use A | B in config.', '| Use A | B in config.', '| only one cell |']) {
    assert.deepEqual(chunkTelegram(table + '\n' + line), [{
      html: '• <b>Key:</b> a\n• <b>Value:</b> 1\n' + line,
      text: '• Key: a\n• Value: 1\n' + line,
    }])
  }
})

test('Telegram leaves underline-like lines unchanged after prose and lists', () => {
  for (const markdown of [
    'item\n---',
    '- Item\n---',
    '1. First item\n   wrapped line\n2. Next item\n---',
    'Release notes\n24. Follow-up\n===',
  ]) {
    assert.deepEqual(chunkTelegram(markdown), [{ html: markdown, text: markdown }])
  }
})

test('Telegram leaves an empty ATX heading as literal text', () => {
  assert.deepEqual(chunkTelegram('### ###'), [{ html: '### ###', text: '### ###' }])
})

test('an oversized Telegram heading stays literal with its inline code intact', () => {
  const markdown = '# Run `**keep**` ' + 'x'.repeat(4096)
  assert.deepEqual(chunkTelegram(markdown), [
    { html: '# Run <code>**keep**</code> ' + 'x'.repeat(4068), text: '# Run **keep** ' + 'x'.repeat(4068) },
    { html: 'x'.repeat(28), text: 'x'.repeat(28) },
  ])
})

test('Markdown emphasis leaves Telegram link destinations intact', () => {
  const module = 'https://example.invalid/pkg/__init__.py'
  const pattern = 'https://example.invalid/*cache*/~~old~~/_key_'
  const body = '**Open** [**Module**](' + module + ') then *compare* [pattern](' + pattern + ') with `read_file`.'
  assert.deepEqual(chunkTelegram(body), [{
    html: '<b>Open</b> <a href="' + module + '"><b>Module</b></a> then <i>compare</i> <a href="' + pattern + '">pattern</a> with <code>read_file</code>.',
    text: 'Open Module (' + module + ') then compare pattern (' + pattern + ') with read_file.',
  }])
  assert.equal(toPlain('[' + module + '](' + module + ')'), module)
})

test('Telegram preserves adjacent link destinations with numeric emphasis markers', () => {
  const report = 'https://example.invalid/report_2024_final.py'
  const log = 'https://example.invalid/log__2024__01.txt'
  const version = 'https://example.invalid/v*2*x'
  const input = `[Report](${report}) [Log](${log}) [Version](${version})`
  const text = `Report (${report}) Log (${log}) Version (${version})`
  assert.deepEqual(chunkTelegram(input), [{
    html: `<a href="${report}">Report</a> <a href="${log}">Log</a> <a href="${version}">Version</a>`,
    text,
  }])
  assert.equal(toPlain(input), text)
})

test('Telegram preserves the destination of a link labelled by bracketed code', () => {
  const destination = 'https://example.invalid/pkg/__init__.py?view=source&branch=dev'
  const href = 'https://example.invalid/pkg/__init__.py?view=source&amp;branch=dev'
  const input = '[`arr[0]`](' + destination + ')'
  const text = `arr[0] (${destination})`
  assert.deepEqual(chunkTelegram(input), [{ html: `<a href="${href}"><code>arr[0]</code></a>`, text }])
  assert.deepEqual(chunkTelegram(`# ${input}`), [{ html: `<b><a href="${href}">arr[0]</a></b>`, text }])
  assert.equal(toPlain(input), text)
})

test('literal separator text stays intact next to a Markdown link', () => {
  const destination = 'https://example.invalid/monthly'
  const label = 'Section\x01Overview'
  const input = `**${label}** [Report](${destination})`
  const text = `${label} Report (${destination})`
  assert.equal(toPlain(input), text)
  assert.equal(chunkTelegram(input)[0].text, text)
})

test('Markdown becomes plain text', () => {
  assert.equal(toPlain('**bold** `code` [site](https://a.b)'), 'bold code site (https://a.b)')
  assert.equal(toPlain('```\nlet x = 1\n```'), 'let x = 1')
})

test('plain text preserves the literal content of inline code spans', () => {
  const code = '**bold** __name__ *glob* _key_ ~~strike~~ [label](https://example.invalid)'
  assert.equal(toPlain('**Run `' + code + '` now**'), 'Run ' + code + ' now')
})

test('IM preserves literal backticks and emphasis markers inside multi-backtick code spans', () => {
  const cases = [
    ['``a ` b``', '<code>a ` b</code>', 'a ` b'],
    ['`` `**bold**` `` and `x`', '<code>`**bold**`</code> and <code>x</code>', '`**bold**` and x'],
    ['```a `` b```', '<code>a `` b</code>', 'a `` b'],
    ['````a ``` b````', '<code>a ``` b</code>', 'a ``` b'],
    ['See ```a `` b``` and [docs](https://example.invalid/wiki/Foo_(bar))',
      'See <code>a `` b</code> and <a href="https://example.invalid/wiki/Foo_(bar)">docs</a>',
      'See a `` b and docs (https://example.invalid/wiki/Foo_(bar))'],
    ['``  a ` b  ``', '<code> a ` b </code>', ' a ` b '],
    ['``   ``', '<code>   </code>', '   '],
    ['` a `', '<code> a </code>', ' a '],
  ]
  for (const [markdown, html, text] of cases) {
    assert.deepEqual(chunkTelegram(markdown), text.trim() === '' ? [] : [{ html, text }], markdown)
    assert.equal(toPlain(markdown), text, markdown)
  }
})

test('IM leaves unmatched backtick runs literal while rendering later matching spans', () => {
  const markdown = '``unclosed, then `**code**` and **bold**'
  const text = '``unclosed, then **code** and bold'
  assert.deepEqual(chunkTelegram(markdown), [{ html: '``unclosed, then <code>**code**</code> and <b>bold</b>', text }])
  assert.equal(toPlain(markdown), text)
})

test('IM does not open a code span at an escaped backtick', () => {
  const markdown = '\\`literal and `**code**`'
  const text = '\\`literal and **code**'
  assert.deepEqual(chunkTelegram(markdown), [{ html: '\\`literal and <code>**code**</code>', text }])
  assert.equal(toPlain(markdown), text)
})

test('long Telegram table cells stay literal and cut at whole entities and code points', () => {
  const value = '😀 & < '.repeat(500).trim()
  const header = 'Bot | Status\n--- | ---'
  const line = 'Alpha | ' + value
  const first = 'Alpha | ' + '😀 & < '.repeat(314) + '😀 '
  const second = line.slice(first.length)
  const escape = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  assert.deepEqual(chunkTelegram('## Results\n' + header + '\n' + line), [
    { html: '<b>Results</b>\n' + header, text: 'Results\n' + header },
    { html: escape(first), text: first },
    { html: escape(second), text: second },
  ])
})

test('Telegram closes and reopens inline code in an oversized table cell', () => {
  const value = 'cat *.log *.txt ' + 'x'.repeat(4200)
  const header = 'Command | Output\n--- | ---'
  const first = value.slice(0, 4077)
  const second = value.slice(4077)
  assert.deepEqual(chunkTelegram(header + '\nRun | `' + value + '`'), [
    { html: header, text: header },
    { html: 'Run | <code>' + first + '</code>', text: 'Run | ' + first },
    { html: '<code>' + second + '</code>', text: second },
  ])
})

test('Telegram converts a table only when all of its formatted rows fit together', () => {
  const header = 'A | B\n--- | ---'
  const cell = 'x'.repeat(2024)
  const row = 'a | ' + cell
  assert.deepEqual(chunkTelegram(header + '\n' + row), [{
    html: '• <b>A:</b> a\n• <b>B:</b> ' + cell,
    text: '• A: a\n• B: ' + cell,
  }])
  const table = header + '\n' + row + '\n' + row
  assert.deepEqual(chunkTelegram(table), [{ html: table, text: table }])
})

test('chunks stay under the limit and keep whole fences', () => {
  const fence = '```\n' + 'x'.repeat(200) + '\n```'
  const chunks = chunkTelegram(`start\n\n${fence}\n\nend`, 100)
  assert.ok(chunks.length > 1)
  const whole = chunks.find(chunk => chunk.html.includes('<pre><code>'))
  assert.ok(whole.html.length <= 100)
  // The 200-char fence cannot fit, so it is split into several fenced blocks.
  for (const chunk of chunks) assert.ok(chunk.html.length <= 100, chunk.html.length)
  // A fence that fits is not cut.
  const fits = chunkTelegram(`a\n\n${fence}`, 300)
  assert.equal(fits.length, 1)
  assert.ok(fits[0].html.includes('<pre><code>'))
})

test('Telegram gives each chunk of an oversized formatted line its own plain-text fallback', () => {
  const markdown = '- **Priority 1**: fix the reconnect loop in the relay when the phone sleeps. '.repeat(55).trim()
  const chunks = chunkTelegram(markdown)
  assert.equal(chunks.length, 2)
  for (const { html, text } of chunks) {
    assert.ok(text.length > 0)
    assert.ok(html.length <= 4096)
    assert.equal(html.replace(/<\/?b>/g, ''), text)
  }
  assert.equal(chunks.map(chunk => chunk.text).join(''), toPlain(markdown))
})

test('Telegram keeps a formatted link and its plain-text destination together across a cut', () => {
  const url = 'https://example.invalid/?a=1&b=2'
  const prefix = 'x'.repeat(80)
  const link = '[**Open**](' + url + ')'
  assert.deepEqual(chunkTelegram(prefix + ' ' + link + ' & done', 80), [
    { html: prefix, text: prefix },
    { html: ' <a href="https://example.invalid/?a=1&amp;b=2"><b>Open</b></a> &amp; done', text: ' Open (' + url + ') & done' },
  ])
})

test('Telegram preserves links when a formatted URL label matches its destination', () => {
  const prefix = 'x'.repeat(64)
  const url = 'https://x'
  const other = 'https://example.invalid/?a=1&b=2'
  const markdown = `${prefix} [**${url}**](${url}) [Other](${other})`
  assert.deepEqual(chunkTelegram(markdown, 64), [
    { html: prefix, text: prefix },
    { html: ` <a href="${url}"><b>${url}</b></a> `, text: ` ${url} (${url}) ` },
    { html: '<a href="https://example.invalid/?a=1&amp;b=2">Other</a>', text: `Other (${other})` },
  ])
})

test('Telegram falls back to escaped text when one inline link cannot fit', () => {
  const url = 'https://example.invalid/?id=' + 'x'.repeat(70) + '&done'
  const markdown = '[Open](' + url + ')'
  const chunks = chunkTelegram(markdown, 45)
  assert.ok(chunks.every(({ html, text }) => text !== '' && html.length <= 45 && html === text.replaceAll('&', '&amp;')))
  assert.equal(chunks.map(chunk => chunk.text).join(''), 'Open (' + url + ')')
})

test('an indivisible Telegram link does not remove surrounding formatting', () => {
  const url = 'https://example.invalid/' + 'x'.repeat(40)
  const markdown = `**Keep** [Open](${url}) **end**`
  const chunks = chunkTelegram(markdown, 40)
  assert.ok(chunks[0].html.startsWith('<b>Keep</b> '))
  assert.ok(chunks.at(-1).html.endsWith(' <b>end</b>'))
  assert.equal(chunks.map(chunk => chunk.text).join(''), toPlain(markdown))
})

test('Telegram merges only the whitespace that fits beside visible chunks', () => {
  const first = 'x'.repeat(20)
  assert.deepEqual(chunkTelegram(first + ' '.repeat(20) + 'next', 20), [
    { html: first, text: first },
    { html: ' '.repeat(16) + 'next', text: ' '.repeat(16) + 'next' },
  ])
  assert.deepEqual(chunkTelegram('**' + 'x'.repeat(26) + '   **\n\nnext', 20), [
    { html: '<b>' + 'x'.repeat(13) + '</b>', text: 'x'.repeat(13) },
    { html: '<b>' + 'x'.repeat(13) + '</b>', text: 'x'.repeat(13) },
    { html: '   next', text: '   next' },
  ])
  assert.deepEqual(chunkTelegram('~~' + ' '.repeat(12) + 'end~~', 5), [
    { html: '  end', text: '  end' },
  ])
  assert.deepEqual(chunkTelegram('```\n \n```'), [])
  assert.deepEqual(chunkTelegram('[ ](https://x)'), [
    { html: '  (https://x)', text: '  (https://x)' },
  ])
})

test('Telegram drops invisible-only chunks without changing joined emoji in visible text', () => {
  const invisible = ' \u200B\u200C\u200D\u2060\uFEFF\u2800\uFFFC\u{E0020}'
  for (const markdown of [invisible, '**' + invisible + '**', '```\n' + invisible + '\n```']) {
    assert.deepEqual(chunkTelegram(markdown), [])
  }
  const emoji = '👩\u200D💻'
  assert.deepEqual(chunkTelegram(emoji), [{ html: emoji, text: emoji }])
})

test('Telegram does not send leading whitespace as a separate chunk before a limit-sized link', () => {
  const url = 'https://example.invalid/'
  const html = `<a href="${url}">Open</a>`
  assert.deepEqual(chunkTelegram(` [Open](${url})`, html.length), [
    { html, text: ` Open (${url})` },
  ])
})

test('a split fence stays under the limit when its text HTML-escapes', () => {
  // "<" and "&" become 4 and 5 characters in the HTML payload, so a fence of them
  // is three times longer once rendered than the text it was measured on.
  const body = '<'.repeat(120) + '\n' + '&'.repeat(120) + '\n' + '>'.repeat(120)
  const chunks = chunkTelegram(`\`\`\`\n${body}\n\`\`\``, 200)
  assert.ok(chunks.length >= 3)
  for (const chunk of chunks) assert.ok(chunk.html.length <= 200, chunk.html.length)
  // Nothing is lost or repeated: the code arrives in order, cut only where it had to be.
  assert.equal(chunks.map(chunk => chunk.text).join('').replace(/\n/g, ''), body.replace(/\n/g, ''))
})

test('an oversized line is hard cut and stays under the limit', () => {
  const chunks = chunkTelegram('y'.repeat(9000), 4096)
  assert.equal(chunks.length, 3)
  for (const chunk of chunks) assert.ok(chunk.html.length <= 4096)
  assert.deepEqual(chunkTelegram('alpha beta!', 6), [
    { html: 'alpha ', text: 'alpha ' },
    { html: 'beta!', text: 'beta!' },
  ])
})

test('Telegram treats a grapheme across formatting or escaped code as one unit', () => {
  const mark = '\u030A'
  assert.deepEqual(chunkTelegram('**' + 'x'.repeat(13) + '**' + mark + 'next', 20), [
    { html: '<b>' + 'x'.repeat(12) + '</b>', text: 'x'.repeat(12) },
    { html: '<b>x</b>' + mark + 'next', text: 'x' + mark + 'next' },
  ])
  assert.deepEqual(chunkTelegram('```\n123<' + mark + 'next\n```', 31), [
    { html: '<pre><code>123</code></pre>', text: '123' },
    { html: '<pre><code>&lt;' + mark + 'ne</code></pre>', text: '<' + mark + 'ne' },
    { html: '<pre><code>xt</code></pre>', text: 'xt' },
  ])
})

test('Telegram retains a grapheme wider than the escaped chunk budget', () => {
  const text = '<' + '\u0301'.repeat(6)
  assert.deepEqual(chunkTelegram(text, 7), [{ html: '&lt;' + '\u0301'.repeat(6), text }])

  const oversized = 'x' + '\u0301'.repeat(4096)
  assert.deepEqual(chunkTelegram(oversized), [
    { html: oversized.slice(0, 4096), text: oversized.slice(0, 4096) },
    { html: oversized.slice(4096), text: oversized.slice(4096) },
  ])
})

test('an oversized line in a tilde fence preserves literal fences and aligned chunks', () => {
  const markdown = '~~~sh\necho `**keep**` ' + 'x'.repeat(4096) + '\n~~~'
  assert.deepEqual(chunkTelegram(markdown), [
    { html: '~~~sh', text: '~~~sh' },
    { html: 'echo <code>**keep**</code> ' + 'x'.repeat(4069), text: 'echo **keep** ' + 'x'.repeat(4069) },
    { html: 'x'.repeat(27) + '\n~~~', text: 'x'.repeat(27) + '\n~~~' },
  ])
})

test('chunkMarkdown drops blank lines at the start and end of a message', () => {
  assert.deepEqual(chunkMarkdown('\n\nbody\n\n', 4096), ['body'])
  assert.deepEqual(chunkMarkdown('\n\n \n\t\nbody\n\n  \n', 4096), ['body'])
  assert.deepEqual(chunkMarkdown('\r\n\r\nbody\r\n   \r\n', 4096), ['body'])
  // Full-width spaces on edge lines are dropped too, while many internal blank lines stay linear.
  assert.deepEqual(chunkMarkdown('\u3000\n\u3000\nbody\n\u3000\n', 4096), ['body'])
  const manyNewlines = `a${'\n'.repeat(30_000)}b`
  const started = performance.now()
  assert.deepEqual(chunkMarkdown(manyNewlines, 40_000), [manyNewlines])
  assert.ok(performance.now() - started < 200)
  // Blank lines inside the text and indentation of a content line stay as written.
  assert.deepEqual(chunkMarkdown('\n\none\n\ntwo\n\n', 4096), ['one\n\ntwo'])
  assert.deepEqual(chunkMarkdown('\n  indented\n\n', 4096), ['  indented'])
  assert.deepEqual(chunkMarkdown('\n\n```js\n\nlet x = 1\n\n```\n\n', 4096), ['```js\n\nlet x = 1\n\n```'])
})

test('chunkMarkdown sends nothing for a message that is only whitespace', () => {
  assert.deepEqual(chunkMarkdown('', 4096), [])
  assert.deepEqual(chunkMarkdown('\n\n   \n\t\n', 4096), [])
  assert.deepEqual(chunkMarkdown('   ', 4096), [])
})

test('chunkMarkdown trims the edges of a message cut into several chunks', () => {
  const body = 'a'.repeat(60)
  const chunks = chunkMarkdown(`\n\n${body}\n\n${body}\n\n`, 60)
  assert.deepEqual(chunks, [body, body])
  for (const chunk of chunks) assert.ok(Array.from(chunk).length <= 60)
})

test('chunkMarkdown keeps the indentation that starts a chunk', () => {
  // The cut dropped every leading space of the next chunk, so a line of an indented code
  // block arrived as prose and a nested list item became a top-level one. Only the
  // separator the cut landed on -- and the blank lines after it -- belong to the boundary.
  const intro = 'x'.repeat(90)
  const code = chunkMarkdown(`${intro}\n    const a = 1;\n    const b = 2;`, 100)
  assert.deepEqual(code, [intro, '    const a = 1;\n    const b = 2;'])
  const list = chunkMarkdown(`${intro}\n   - nested a\n   - nested b`, 100)
  assert.deepEqual(list, [intro, '   - nested a\n   - nested b'])
})

test('chunkMarkdown drops a CRLF blank run at a cut without eating the next indent', () => {
  // The cut landed on the first CRLF of a long blank run. Only LF runs were stripped, so
  // the next chunk started with CRLFs alone and the transport posted a blank message.
  const intro = 'x'.repeat(1990)
  const chunks = chunkMarkdown(intro + '\r\n'.repeat(1011) + 'next', 2000)
  assert.equal(chunks.length, 2)
  assert.deepEqual(chunks, [intro, 'next'])
  for (const chunk of chunks) assert.ok(chunk.trim().length > 0, 'a chunk must carry content')
  // An indented line after a CRLF run keeps its four spaces.
  const nested = chunkMarkdown(intro + '\r\n'.repeat(1011) + '    next', 2000)
  assert.deepEqual(nested, [intro, '    next'])
})

test('chunkMarkdown strips a whole space run when a soft wrap lands inside one line', () => {
  // The cut fell on the run of spaces between two words, not on a line break. Taking a
  // single space left six of them starting the next chunk, and CommonMark renders four
  // leading spaces as an indented code block, so the rest of the sentence changed shape.
  const chunks = chunkMarkdown(`${'a'.repeat(1998)}       ${'b'.repeat(10)}`, 2000)
  assert.equal(chunks.length, 2)
  assert.equal(chunks[1], 'b'.repeat(10))
})

test('chunkMarkdown never cuts an emoji in half', () => {
  // `limit` is counted in code points but the cut index was used as a UTF-16 offset, so
  // every astral character before it moved the cut one unit early -- onto the middle of
  // a surrogate pair. Each chunk then held half an emoji, which renders as nothing.
  const emoji = '\u{1F600}'.repeat(10)
  const chunks = chunkMarkdown(emoji, 5)
  assert.deepEqual(chunks, ['\u{1F600}'.repeat(5), '\u{1F600}'.repeat(5)])
  assert.equal(chunks.join(''), emoji)
  for (const chunk of chunks) {
    assert.ok(!/[\uD800-\uDBFF]$/.test(chunk), 'a chunk must not end on a lone high surrogate')
    assert.ok(!/^[\uDC00-\uDFFF]/.test(chunk), 'a chunk must not start on a lone low surrogate')
  }
})

test('chunkMarkdown keeps a mixed message whole when it fits', () => {
  const body = 'a\u{1F600}b'.repeat(20)
  const chunks = chunkMarkdown(body, 20)
  assert.equal(chunks.join(''), body)
  for (const chunk of chunks) assert.ok(Array.from(chunk).length <= 20)
})

test('chunkMarkdown caps UTF-16 units for a platform that counts them', () => {
  // Discord measures a message in UTF-16 units, so an emoji costs two and a chunk of
  // `limit` code points can still be rejected. The unit option measures the cut in the
  // platform's own count, which never ends on half a pair.
  const emoji = '\u{1F600}'.repeat(10)
  const chunks = chunkMarkdown(emoji, 5, { unit: 'utf16' })
  assert.equal(chunks.join(''), emoji)
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 5, `chunk of ${chunk.length} UTF-16 units exceeds the limit`)
    assert.ok(!/[\uD800-\uDBFF]$/.test(chunk), 'a chunk must not end on a lone high surrogate')
  }
})

test('chunkMarkdown prefers a separator in the second half of the budget', () => {
  // Two emoji put the cut four units into the string, so a halfway mark measured on that
  // index alone would call the newline early and cut mid-word instead.
  const body = '\u{1F600}\u{1F600}aaaaaa\nbbbbbbbbbb'
  const chunks = chunkMarkdown(body, 10)
  assert.equal(chunks[0], '\u{1F600}\u{1F600}aaaaaa')
  assert.equal(chunks.join('\n'), body)
})

test('chunkMarkdown measures the halfway separator in the unit the platform counts', () => {
  // 600 emoji are 600 code points but 1,200 UTF-16 units, so the newline sits at unit
  // 1,200: past half of Discord's 2,000-unit budget counted in units, but short of half
  // of it counted in code points. Measuring the mark in code points hid that newline and
  // the cut went through the link behind it.
  const label = 'a'.repeat(900)
  const link = `[${label}](https://example.com/x)`
  const body = `${'\u{1F600}'.repeat(600)}\n${link}${'b'.repeat(600)}`
  const chunks = chunkMarkdown(body, 2000, { unit: 'utf16' })
  assert.equal(chunks.length, 2)
  assert.equal(chunks[0], '\u{1F600}'.repeat(600))
  assert.ok(chunks[1].startsWith(link), 'the link is not cut in half')
  for (const chunk of chunks) assert.ok(chunk.length <= 2000, `chunk of ${chunk.length} units exceeds the limit`)
})

test('chunkMarkdown never posts a message that holds only blanks', () => {
  // Blank lines written with a full-width space do not match `[ \t]`, so they stayed at
  // the start of the next chunk and were cut again as a chunk of their own: a transport
  // that posts every chunk sends an empty message, and Discord rejects it. A cut that
  // leaves nothing but spaces behind reached the same place.
  const intro = 'x'.repeat(1990)
  const full = chunkMarkdown(`${intro}${'\u3000\n'.repeat(1011)}next`, 2000)
  assert.deepEqual(full, [`${intro}\u3000`, 'next'])
  const spaces = chunkMarkdown(`${'x'.repeat(1996)}${' '.repeat(10)}`, 2000)
  assert.equal(spaces.length, 1)
  assert.ok(spaces[0].trim().length > 0, 'a chunk must carry content')
  for (const chunk of [...full, ...spaces]) assert.ok(chunk.trim().length > 0)
})

test('chunkMarkdown drops a very long blank run line by line', () => {
  // The strip is a backward walk over whole lines rather than `(?:...)+$`: the expression
  // had to reconsider every split of the run, and a chunk that is nothing but blanks and
  // spaces made that quadratic in the length of the run.
  const body = `${'x'.repeat(2990)}${'\r\n'.repeat(30000)}next`
  assert.deepEqual(chunkMarkdown(body, 3000), ['x'.repeat(2990), 'next'])
  const blanks = chunkMarkdown(`${'x'.repeat(2990)}${'\n'.repeat(30000)}${' '.repeat(40)}next`, 3000)
  // The 40 spaces sit on the same line as the content, so they are that line's indent.
  assert.deepEqual(blanks, ['x'.repeat(2990), `${' '.repeat(40)}next`])
})
