import assert from 'node:assert/strict'
import { createDecipheriv } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, win32 } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { extractLocalMarkdownFiles, extractLocalMarkdownImages, prepareOutboundReply } from '../src/host/im/outbound-images.js'
import { adapters } from '../src/host/im/platforms/index.js'
import feishu from '../src/host/im/platforms/feishu.js'
import weixin from '../src/host/im/platforms/weixin.js'
import telegram from '../src/host/im/platforms/telegram.js'
import discord from '../src/host/im/platforms/discord.js'
import slack from '../src/host/im/platforms/slack.js'
import dingtalk from '../src/host/im/platforms/dingtalk.js'
import qq from '../src/host/im/platforms/qq.js'
import { fakeContext } from './fake-ctx.js'
import { fakeWsServer } from './fake-ws.js'

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52])
const PNG_B = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03, 0x04])

const until = async (fn, tries = 80) => {
  for (let at = 0; at < tries; at += 1) {
    const value = await fn()
    if (value !== undefined && value !== false) return value
    await new Promise(done => setTimeout(done, 25))
  }
  return undefined
}

test('extractLocalMarkdownImages handles CRLF fences, indented code, quoted fences, escaped destinations, and skips remote URLs (#1761)', () => {
  const md = [
    'Here is the shot:',
    '![Shot 1](./output/shot.png "title")',
    '![Paren](./output/paren.png (my caption))',
    '![Escaped](./output/plot\\(1\\).png)',
    '![Win](C:\\Users\\_team\\chart.png)',
    '![With spaces](<./my charts/plot (1).png>)',
    '![Remote](https://example.com/a.png)',
    '![Data](data:image/png;base64,AAAA)',
    '```code``` ![AfterInline](./inline-ok.png)',
    '``a ``` b`` ![AfterDouble](./double-ok.png)',
    'Inline example: `![Code](./ignored.png)`',
    '',
    '    ![IndentedCode](./indented-ignored.png)',
    '\t![TabCode](./tab-ignored.png)',
    '',
    '> ~~~md',
    '> ![QuotedFence](./quoted-ignored.png)',
    '> ~~~',
    '> ![AfterQuotedFence](./after-quoted.png)',
    '```md',
    '![Fence](./also-ignored.png)',
    '```',
    '![AfterCrlfFence](./after-crlf.png)',
    '![FileUrl](file:///tmp/demo.jpg)',
  ].join('\r\n')
  const links = extractLocalMarkdownImages(md)
  assert.deepEqual(links.map(item => [item.alt, item.path]), [
    ['Shot 1', './output/shot.png'],
    ['Paren', './output/paren.png'],
    ['Escaped', './output/plot(1).png'],
    ['Win', 'C:\\Users\\_team\\chart.png'],
    ['With spaces', './my charts/plot (1).png'],
    ['AfterInline', './inline-ok.png'],
    ['AfterDouble', './double-ok.png'],
    ['AfterQuotedFence', './after-quoted.png'],
    ['AfterCrlfFence', './after-crlf.png'],
    ['FileUrl', 'file:///tmp/demo.jpg'],
  ])
})

test('extractLocalMarkdownFiles finds deliverable local documents but skips images, remote links, code, and line anchors (#2488)', () => {
  const md = [
    '[Report](<./out/report final.pdf>)',
    '[Sheet](./data.xlsx)',
    '[Readme](./README.md)',
    '[Package](./package.json)',
    '![Image](./plot.png)',
    '[Remote](https://example.com/report.pdf)',
    '[CodeRef](./src/index.js#L12)',
    '`[Inline](./inline.pdf)`',
    '',
    '```md',
    '[Fenced](./fenced.pdf)',
    '```',
  ].join('\n')
  assert.deepEqual(extractLocalMarkdownFiles(md).map(link => [link.alt, link.path]), [
    ['Report', './out/report final.pdf'],
    ['Sheet', './data.xlsx'],
    ['Readme', './README.md'],
  ])
})

test('extractLocalMarkdownImages and files treat mixed and percent-encoded UNC targets as remote', () => {
  const imageMd = [
    String.raw`![MixA](\\/attacker\\share\\a.png)`,
    String.raw`![MixB](/\attacker\share\a.png)`,
    String.raw`![Encoded](%5C%5Cattacker%5Cshare%5Ca.png)`,
    String.raw`![FileEncodedQuery](file://%5C%5Cevil/share/a.png?bad=%ZZ)`,
    String.raw`![PlainQuery](//evil/share/a.png?bad=%ZZ)`,
    String.raw`![MixedHash](\\%5Cevil\share\a.png#bad=%ZZ)`,
  ].join('\n')
  assert.deepEqual(extractLocalMarkdownImages(imageMd), [])
  const fileMd = [
    String.raw`[MixA](\\/attacker\\share\\a.pdf)`,
    String.raw`[MixB](/\attacker\share\a.pdf)`,
    String.raw`[Encoded](%5C%5Cattacker%5Cshare%5Ca.pdf)`,
    String.raw`[FileEncodedQuery](file://%5C%5Cevil/share/a.pdf?bad=%ZZ)`,
    String.raw`[PlainQuery](//evil/share/a.pdf?bad=%ZZ)`,
    String.raw`[MixedHash](\\%5Cevil\share\a.pdf#bad=%ZZ)`,
  ].join('\n')
  assert.deepEqual(extractLocalMarkdownFiles(fileMd), [])
})

test('prepareOutboundReply extracts local files and keeps failures visible (#2488)', async () => {
  const pdf = Buffer.from('%PDF-1.4 test')
  const prepared = await prepareOutboundReply('Done [Report](./report.pdf) and [Missing](./missing.pdf)', {
    resolveFile: async path => (path === './report.pdf'
      ? { name: 'report.pdf', mime: 'application/pdf', bytes: pdf.toString('base64') }
      : Promise.reject(new Error('File outside workspace'))),
  })
  assert.equal(prepared.text, 'Done Report and [File unavailable: Missing]')
  assert.equal(prepared.files.length, 1)
  assert.equal(prepared.files[0].name, 'report.pdf')
  assert.deepEqual(prepared.files[0].data, pdf)
  assert.deepEqual(prepared.failed.map(item => [item.kind, item.path, item.reason]), [['file', './missing.pdf', 'File outside workspace']])
})

test('prepareOutboundReply caps the file count and their aggregate bytes in one reply', async () => {
  const many = await prepareOutboundReply(
    Array.from({ length: 11 }, (_, index) => `[F${index}](./f${index}.pdf)`).join(' '),
    { resolveFile: async path => ({ name: path.slice(2), mime: 'application/pdf', bytes: Buffer.from('x') }) },
  )
  assert.equal(many.files.length, 10)
  assert.equal(many.failed.length, 1)
  assert.match(many.failed[0].reason, /Too many files/)

  const big = Buffer.alloc(11 * 1024 * 1024, 1)
  const wide = await prepareOutboundReply('[A](./a.pdf) [B](./b.pdf)', {
    resolveFile: async path => ({ name: path.slice(2), mime: 'application/pdf', bytes: big }),
  })
  assert.equal(wide.files.length, 1)
  assert.equal(wide.failed.length, 1)
  assert.match(wide.failed[0].reason, /total limit/)
})

test('prepareOutboundReply drops the nested thumbnail span in an image-linked file without corrupting following text', async () => {
  const pdf = Buffer.from('%PDF-1.4 nested')
  const prepared = await prepareOutboundReply('[![Preview](./thumb.png)](./report.pdf) Please review this carefully.', {
    resolveImage: async () => ({ mime: 'image/png', bytes: PNG.toString('base64') }),
    resolveFile: async () => ({ name: 'report.pdf', mime: 'application/pdf', bytes: pdf }),
  })
  assert.equal(prepared.images.length, 0)
  assert.equal(prepared.files.length, 1)
  assert.equal(prepared.files[0].name, 'report.pdf')
  assert.ok(prepared.text.endsWith('Please review this carefully.'), prepared.text)
})

test('extractLocalMarkdownImages preserves Windows home-relative destinations (#2405)', () => {
  const path = win32.join('~', '.gemini', 'antigravity-cli', 'brain', '_turn', 'plot.png')
  assert.deepEqual(extractLocalMarkdownImages(`![Plot](<${path}>)`).map(link => link.path), [path])
})

test('extractLocalMarkdownImages decodes escaped punctuation in Windows home-relative image names (#2405)', () => {
  const paths = [
    win32.join('~', '1pics', 'plot(1).png'),
    win32.join('~', 'pics', '-archive', '_x', '.cache', 'plot (1).png'),
  ]
  for (const path of paths) {
    const escaped = path.replace(/[() ]/g, char => '\\' + char)
    assert.deepEqual(extractLocalMarkdownImages(`![Plot](${escaped})`).map(link => link.path), [path])
  }
})

test('extractLocalMarkdownImages preserves loose/nested list images and respects fence quote depth (#1761)', () => {
  const md = [
    '- Chart:',
    '',
    '    ![LooseBullet](./loose-bullet.png)',
    '',
    '      ![ListIndentedCode](./list-code-ignored.png)',
    '',
    '1. Step:',
    '',
    '    ![LooseOrdered](./loose-ordered.png)',
    '',
    '- Outer',
    '  - Inner',
    '',
    '      ![NestedList](./nested-list.png)',
    '',
    '        ![NestedCode](./nested-code-ignored.png)',
    '',
    '- Fenced inside list:',
    '  ```md',
    '  ![ListFence](./list-fence-ignored.png)',
    '  ```',
    '  ![AfterListFence](./after-list-fence.png)',
    '',
    '10. Outer',
    '    - Inner A',
    '    - Inner B',
    '    ```md',
    '    ![DeepFence](./deep-fence-ignored.png)',
    '    ```',
    '    ![AfterDeepFence](./after-deep-fence.png)',
    '',
    'Paragraph after list.',
    '',
    '    ![TopIndentedCode](./top-code-ignored.png)',
    '',
    '```markdown',
    '> ```',
    '![UnquotedExample](./unquoted-example-ignored.png)',
    '```',
    '![UnquotedActual](./unquoted-actual.png)',
    '',
    '> ```markdown',
    '> > ```',
    '> ![QuotedExample](./quoted-example-ignored.png)',
    '> ```',
    '> ![QuotedActual](./quoted-actual.png)',
    '',
    '> ```md',
    '> ![UnclosedQuoteFence](./unclosed-q-ignored.png)',
    '![AfterQuoteExit](./after-q-exit.png)',
  ].join('\n')
  const links = extractLocalMarkdownImages(md)
  assert.deepEqual(links.map(item => [item.alt, item.path]), [
    ['LooseBullet', './loose-bullet.png'],
    ['LooseOrdered', './loose-ordered.png'],
    ['NestedList', './nested-list.png'],
    ['AfterListFence', './after-list-fence.png'],
    ['AfterDeepFence', './after-deep-fence.png'],
    ['UnquotedActual', './unquoted-actual.png'],
    ['QuotedActual', './quoted-actual.png'],
    ['AfterQuoteExit', './after-q-exit.png'],
  ])
})

test('extractLocalMarkdownImages closes list containers interrupted by blockquotes while preserving list-nested blockquotes (#1761)', () => {
  const md = [
    '- item',
    '',
    '> quote',
    '',
    '    ![AfterTopQuote](./after-top-quote-ignored.png)',
    '',
    '- item without blank',
    '> quote interrupts list',
    '',
    '    ![AfterNoBlankQuote](./after-noblank-quote-ignored.png)',
    '',
    '- item with nested quote',
    '',
    '  > nested quote',
    '',
    '    ![InListAfterNestedQuote](./in-list-after-nested-quote.png)',
    '',
    '      ![CodeInListAfterNestedQuote](./code-in-list-ignored.png)',
    '',
    '> - quoted item',
    '>',
    '> > outer quote interrupts inner list',
    '>',
    '>     ![CodeInOuterQuote](./code-in-outer-quote-ignored.png)',
    '',
    '> - quoted item with nested quote',
    '>',
    '>   > nested quote inside quoted list',
    '>',
    '>     ![ImgInQuotedList](./img-in-quoted-list.png)',
    '',
    '- list with fenced nested quote',
    '  > ```md',
    '  > ![InNestedQuoteFence](./nested-q-fence-ignored.png)',
    '    ![AfterNestedQuoteExit](./after-nested-q-exit.png)',
  ].join('\n')
  const links = extractLocalMarkdownImages(md)
  assert.deepEqual(links.map(item => [item.alt, item.path]), [
    ['InListAfterNestedQuote', './in-list-after-nested-quote.png'],
    ['ImgInQuotedList', './img-in-quoted-list.png'],
    ['AfterNestedQuoteExit', './after-nested-q-exit.png'],
  ])
})

test('extractLocalMarkdownImages follows CommonMark paragraph-interruption rules for ordered lists and Setext underlines (#1761)', () => {
  const md = [
    'See version',
    '2. foo ![InlineAfterTwoDot](./inline-after-2dot.png)',
    '',
    '    ![CodeAfterTwoDot](./after-2dot-ignored.png)',
    '',
    'Heading with dash',
    '-',
    '',
    '    ![CodeAfterDashSetext](./after-dash-setext-ignored.png)',
    '',
    'Heading with dashes',
    '---',
    '    ![CodeDirectAfterSetext](./after-direct-setext-ignored.png)',
    '',
    'Heading with equals',
    '===',
    '    ![CodeAfterEqSetext](./after-eq-setext-ignored.png)',
    '',
    'Paragraph before empty markers',
    '*',
    '',
    '    ![CodeAfterEmptyStar](./after-empty-star-ignored.png)',
    '',
    'Paragraph before empty ordered',
    '1.',
    '',
    '    ![CodeAfterEmptyOne](./after-empty-one-ignored.png)',
    '',
    'Paragraph interrupted by 1.',
    '1. First item',
    '2. Second item',
    '',
    '    ![InSiblingTwoDot](./in-sibling-2dot.png)',
    '',
    '-',
    '  ![InEmptyBullet](./in-empty-bullet.png)',
    '',
    '-',
    '',
    '    ![CodeAfterTwoBlankBullet](./after-two-blank-bullet-ignored.png)',
  ].join('\n')
  const links = extractLocalMarkdownImages(md)
  assert.deepEqual(links.map(item => [item.alt, item.path]), [
    ['InlineAfterTwoDot', './inline-after-2dot.png'],
    ['InSiblingTwoDot', './in-sibling-2dot.png'],
    ['InEmptyBullet', './in-empty-bullet.png'],
  ])
})

test('extractLocalMarkdownImages bounds inline code spans to a single block while allowing same-paragraph wraps (#1761)', async () => {
  const md = [
    'Paragraph one with stray ` backtick',
    '',
    '![BetweenStrays](./between-strays.png)',
    '   ',
    'Paragraph three with stray ` backtick',
    '',
    '> Quote para with stray ` backtick',
    '>',
    '> ![InQuoteBetween](./in-quote-between.png)',
    '>',
    '> Quote para three with ` backtick',
    '',
    '# Heading with stray ` backtick',
    '![AfterHeadingStray](./after-heading-stray.png)',
    'Footer with stray ` backtick',
    '',
    'Para with stray ` backtick',
    '- ![InListAfterStray](./in-list-after-stray.png)',
    '- item with stray ` backtick',
    '',
    'Wrapped `inline',
    '![IgnoredInMultilineCode](./multiline-code-ignored.png)',
    'code` and ![AfterMultilineCode](./after-multiline-code.png)',
    '',
    '> Wrapped `inline',
    '> ![IgnoredInQuoteMultiline](./q-multiline-ignored.png)',
    '> code` and ![AfterQuoteMultiline](./after-q-multiline.png)',
  ].join('\r\n')
  const links = extractLocalMarkdownImages(md)
  assert.deepEqual(links.map(item => [item.alt, item.path]), [
    ['BetweenStrays', './between-strays.png'],
    ['InQuoteBetween', './in-quote-between.png'],
    ['AfterHeadingStray', './after-heading-stray.png'],
    ['InListAfterStray', './in-list-after-stray.png'],
    ['AfterMultilineCode', './after-multiline-code.png'],
    ['AfterQuoteMultiline', './after-q-multiline.png'],
  ])

  // Verify exact source-offset rewriting through prepareOutboundReply on CRLF + multi-line block.
  const out = await prepareOutboundReply(
    'Stray ` tick\r\n\r\n> Keep ![Shot](./shot.png) here\r\n\r\nAnother ` tick',
    { resolveImage: async () => ({ mime: 'image/png', bytes: PNG.toString('base64') }) },
  )
  assert.equal(out.images.length, 1)
  assert.equal(out.images[0].name, 'shot.png')
  assert.equal(out.text, 'Stray ` tick\n\n> Keep  here\n\nAnother ` tick')
})

test('prepareOutboundReply deduplicates repeated paths and surfaces unavailable/unsupported images (#1761)', async () => {
  let calls = 0
  const out = await prepareOutboundReply(
    'First:\n![A](./a.png)\nAgain:\n![A2](./a.png)\nBad:\n![Secret](../secret.png)\nVector:\n![Logo](./logo.svg)',
    {
      resolveImage: async (path) => {
        calls += 1
        if (path === './a.png') return { mime: 'image/png', bytes: PNG.toString('base64') }
        if (path === './logo.svg') return { mime: 'image/svg+xml', bytes: Buffer.from('<svg/>').toString('base64') }
        throw new Error('Image outside workspace')
      },
    },
  )
  assert.equal(calls, 3, 'duplicate ./a.png resolved once')
  assert.equal(out.images.length, 1)
  assert.equal(out.images[0].name, 'a.png')
  assert.deepEqual(out.images[0].data, PNG)
  assert.equal(out.failed.length, 2)
  assert.match(out.text, /\[Image unavailable: Secret\]/)
  assert.match(out.text, /\[Image unavailable: Logo\]/)
  assert.ok(!out.text.includes('./a.png'))
})

test('IM outbound delivers private and group workspace images, blocks traversal/mixed-source, and retries partial failures without duplicates (#1761)', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-im-outimg-'))
  const home = join(root, 'data')
  const workspace = join(root, 'workspace')
  const writerDir = join(root, 'writer-work')
  const outside = join(root, 'outside')
  mkdirSync(home, { recursive: true })
  mkdirSync(join(workspace, 'output'), { recursive: true })
  mkdirSync(writerDir, { recursive: true })
  mkdirSync(outside, { recursive: true })
  writeFileSync(join(workspace, 'output', 'a.png'), PNG)
  writeFileSync(join(workspace, 'output', 'b.png'), PNG_B)
  // Put an older same-named plot.png in the team workspace to verify group member
  // Writer's own workDir takes precedence over the team folder on filename collision.
  writeFileSync(join(workspace, 'plot.png'), PNG_B)
  writeFileSync(join(writerDir, 'plot.png'), PNG)
  writeFileSync(join(outside, 'secret.png'), PNG)
  writeFileSync(join(home, 'internal.png'), PNG)

  const seed = {
    version: 1,
    mainBotIds: ['a'],
    bots: {
      a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', workDir: workspace, createdAt: 1 },
      b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', workDir: writerDir, createdAt: 2 },
    },
    rooms: { r1: { id: 'r1', name: 'Ops', members: ['a', 'b'], mode: 'everyone', admin: 'a', named: true, log: [], seq: 0 } },
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    prefs: { workspace },
    revision: 0,
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed))

  const events = []
  const imageFails = []
  const fake = {
    id: 'feishu',
    handlers: null,
    async check() { return { account: { id: 'fs1', name: 'FSBot' } } },
    connect(_fields, _env, handlers) {
      fake.handlers = handlers
      handlers.onStatus({ state: 'ready', account: { id: 'fs1', name: 'FSBot' } })
      return {
        send: async (chat, body) => {
          events.push({ kind: 'text', chat: chat.key, text: body.text })
          return { messageId: `t-${events.length}` }
        },
        sendImage: async (chat, image) => {
          events.push({ kind: 'image', chat: chat.key, name: image.name, mediaType: image.mediaType, bytes: image.data })
          const next = imageFails.shift()
          if (next !== undefined) throw next
          return { messageId: `i-${events.length}` }
        },
        sendFile: async (chat, file) => {
          events.push({ kind: 'file', chat: chat.key, name: file.name, mediaType: file.mediaType, bytes: file.data })
          return { messageId: `f-${events.length}` }
        },
        stop: () => {},
      }
    },
  }

  const realFeishu = adapters.feishu
  adapters.feishu = fake
  const ctx = fakeContext()
  const prompts = []
  const agents = new Map()
  const agentOf = (id) => {
    if (!agents.has(id)) {
      agents.set(id, {
        id,
        session: { id, workspace: { path: workspace }, requestHeader: () => undefined },
        followup() {},
        cancel() {},
        inbox: { nextStep: [], nextTurn: [], remove: () => false },
        async whenIdle() {},
      })
    }
    return agents.get(id)
  }
  Object.assign(ctx, {
    llm: { listProviders: () => [] },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async () => ({ id: 'w1' }), archiveSession: async () => {} },
    sessionController: {
      prompt: async (request) => {
        prompts.push(request)
        // Record the admission on the receiving session the way a live DSH Session
        // exposes it, so the real confirmSessionFlushed can verify durability.
        const session = agentOf(request.sessionId).session
        if (session !== undefined && !Array.isArray(session.promptEvents)) {
          session.promptEvents = []
          session.snapshotEvents = () => [...session.promptEvents]
        }
        session?.promptEvents.push({ type: 'user/message', data: { content: request.content, source: { kind: 'user', rpcId: request.requestId } } })
        return { ok: true }
      },
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
    },
    sessions: { flush: async () => true },
  })
  const imDurabilityGet = ctx.get
  ctx.get = name => (name === 'agents' ? agents : imDurabilityGet(name))
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    adapters.feishu = realFeishu
    await ctx.dispose()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })

  await rt.load()
  const conn = await rt.imEndpoint('im-add', { platform: 'feishu', botId: 'a', fields: { appId: 'cli_a1', appSecret: 'secret-1234' } })
  // Pair direct chat and bind a group chat.
  await fake.handlers.onMessage({ chat: { key: 'c-dm', kind: 'direct', title: 'Fei' }, sender: { id: 'u1', name: 'Fei' }, text: 'hi', images: [], files: [], mentioned: false, messageId: 'm0' })
  await rt.imEndpoint('im-pair', { id: conn.id, senderId: 'u1', allow: true })
  await fake.handlers.onMessage({ chat: { key: 'c-grp', kind: 'group', title: 'Ops' }, sender: { id: 'u1', name: 'Fei' }, text: 'bind', images: [], files: [], mentioned: true, messageId: 'm1' })
  await rt.imEndpoint('im-chat', { id: conn.id, chatKey: 'c-grp', target: { roomId: 'r1' } })
  events.length = 0

  const emitEvent = (sessionId, type, data) => {
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id: sessionId }, { type, data, time: Date.now() })
    }
  }

  // 1. Private IM turn: text + 2 workspace images + blocked outside path + follow-up text;
  //    2nd image fails permanently so we verify partial retry via im-retry does not duplicate text or 1st image.
  await fake.handlers.onMessage({ chat: { key: 'c-dm', kind: 'direct', title: 'Fei' }, sender: { id: 'u1', name: 'Fei' }, text: 'make charts', images: [], files: [], mentioned: false, messageId: 'm2' })
  const rpcId = prompts.at(-1).requestId
  emitEvent('a', 'turn/start', { turn: 1 })
  emitEvent('a', 'user/message', { content: [{ type: 'text', text: 'make charts' }], source: { rpcId } })
  // Fail the 2nd image with a permanent error so it lands in failedSends for im-retry.
  imageFails.push(undefined, Object.assign(new Error('upload rejected'), { permanent: true }))
  emitEvent('a', 'assistant/message', {
    message: {
      content: [{
        type: 'text',
        text: 'Done!\n![A](./output/a.png)\n![B](./output/b.png)\n![Leak](../outside/secret.png)\n![Data](../data/internal.png)',
      }],
    },
  })
  emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'Follow-up note' }] } })
  await until(() => events.filter(e => e.chat === 'c-dm').length === 4)
  assert.deepEqual(events.map(e => [e.kind, e.kind === 'text' ? e.text : e.name]), [
    ['text', 'Done!\n\n[Image unavailable: Leak]\n[Image unavailable: Data]'],
    ['image', 'a.png'],
    ['image', 'b.png'],
    ['text', 'Follow-up note'],
  ])
  assert.deepEqual(events[1].bytes, PNG)
  // Retry failed send via im-retry: ONLY b.png is re-sent, never the text or a.png!
  await rt.imEndpoint('im-retry', { id: conn.id })
  await until(() => events.filter(e => e.chat === 'c-dm').length === 5)
  assert.deepEqual(events.slice(4).map(e => [e.kind, e.name]), [['image', 'b.png']])

  // 2. Mixed-source (non-IM) turn on the same Bot must NOT send text or images to IM.
  events.length = 0
  emitEvent('a', 'turn/end', { turn: 1 })
  emitEvent('a', 'turn/start', { turn: 2 })
  emitEvent('a', 'user/message', { content: [{ type: 'text', text: 'local web prompt' }], source: { kind: 'web' } })
  emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: '![A](./output/a.png)' }] } })
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(events.length, 0, 'non-IM turn sends no media or text to IM')

  // 3. Group IM turn: first-line ~~~ fence stays intact (not broken by **Writer**: prefix)
  //    and Writer's relative ./plot.png resolves in Writer's own workDir!
  await fake.handlers.onMessage({ chat: { key: 'c-grp', kind: 'group', title: 'Ops' }, sender: { id: 'u1', name: 'Fei' }, text: 'plot it', images: [], files: [], mentioned: true, messageId: 'm3' })
  const grpRpc = prompts.at(-1).requestId
  emitEvent('r1', 'turn/start', { turn: 1 })
  emitEvent('r1', 'user/message', { content: [{ type: 'text', text: 'plot it' }], source: { rpcId: grpRpc } })
  rt.logRoom(rt.roomOf('r1'), { who: 'Writer', botId: 'b', text: '~~~md\n![Fake](./ignored.png)\n~~~\n![Plot](./plot.png)' })
  await until(() => events.filter(e => e.chat === 'c-grp').length === 2)
  assert.deepEqual(events.map(e => [e.kind, e.kind === 'text' ? e.text : e.name]), [
    ['text', '**Writer**: ~~~md\n![Fake](./ignored.png)\n~~~'],
    ['image', 'plot.png'],
  ])
  assert.deepEqual(events[1].bytes, PNG)

  // Antigravity's group reply can attach its generated image outside the workspace.
  events.length = 0
  const artifactDir = join(root, '.gemini', 'antigravity-cli', 'brain', 'turn')
  mkdirSync(artifactDir, { recursive: true })
  writeFileSync(join(artifactDir, 'generated.png'), PNG)
  const homeKey = process.platform === 'win32' ? 'USERPROFILE' : 'HOME'
  const previousHome = process.env[homeKey]
  process.env[homeKey] = root
  t.after(() => {
    if (previousHome === undefined) delete process.env[homeKey]
    else process.env[homeKey] = previousHome
  })
  rt.state.bots.b.model = 'local-antigravity/default'
  rt.logRoom(rt.roomOf('r1'), { who: 'Writer', botId: 'b', text: 'Generated ![Plot](~/.gemini/antigravity-cli/brain/turn/generated.png)' })
  await until(() => events.filter(e => e.chat === 'c-grp').length === 2)
  assert.deepEqual(events.map(e => [e.kind, e.kind === 'text' ? e.text : e.name]), [
    ['text', '**Writer**: Generated'],
    ['image', 'generated.png'],
  ])
  assert.deepEqual(events[1].bytes, PNG)

  events.length = 0
  const homeLink = '~\\' + join('.gemini', 'antigravity-cli', 'brain', 'turn', 'generated.png')
  rt.logRoom(rt.roomOf('r1'), { who: 'Writer', botId: 'b', text: `Generated ![Plot](<${homeLink}>)` })
  await until(() => events.filter(e => e.chat === 'c-grp').length === 2)
  assert.deepEqual(events.map(e => [e.kind, e.kind === 'text' ? e.text : e.name]), [
    ['text', '**Writer**: Generated'],
    ['image', 'generated.png'],
  ])
  assert.deepEqual(events[1].bytes, PNG)

  // 4. Approved extra folders deliver generated documents; private-Bot folders and
  // sensitive data directories stay closed even when linked from Markdown.
  events.length = 0
  const extraDir = join(root, 'approved-extra')
  const privateDir = join(workspace, 'private-bot')
  const sensitiveDir = join(root, '.ds-bot')
  mkdirSync(extraDir, { recursive: true })
  mkdirSync(privateDir, { recursive: true })
  mkdirSync(sensitiveDir, { recursive: true })
  writeFileSync(join(extraDir, 'report.pdf'), Buffer.from('%PDF-1.4 approved'))
  writeFileSync(join(extraDir, 'extra.png'), PNG)
  writeFileSync(join(privateDir, 'secret.pdf'), Buffer.from('%PDF-1.4 private'))
  writeFileSync(join(sensitiveDir, 'secret.pdf'), Buffer.from('%PDF-1.4 data'))
  rt.state.bots.a.extraDirs = [realpathSync(extraDir)]
  rt.state.bots.privatebot = { id: 'privatebot', name: 'Closed', role: 'Secret', sessionId: 'privatebot', workDir: privateDir, private: true, createdAt: 3 }
  const warnings = []
  const originalWarn = rt.warn
  rt.warn = (...args) => warnings.push(args)
  t.after(() => { rt.warn = originalWarn })

  await fake.handlers.onMessage({ chat: { key: 'c-dm', kind: 'direct', title: 'Fei' }, sender: { id: 'u1', name: 'Fei' }, text: 'send pdf', images: [], files: [], mentioned: false, messageId: 'm5' })
  const pdfRpc = prompts.at(-1).requestId
  emitEvent('a', 'turn/start', { turn: 4 })
  emitEvent('a', 'user/message', { content: [{ type: 'text', text: 'send pdf' }], source: { rpcId: pdfRpc } })
  emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: `Done [Report](<${join(extraDir, 'report.pdf')}>) ![Extra](<${join(extraDir, 'extra.png')}>)` }] } })
  emitEvent('a', 'turn/end', { turn: 4 })
  await until(() => events.filter(e => e.chat === 'c-dm').length === 3)
  assert.deepEqual(events.map(e => [e.kind, e.kind === 'text' ? e.text : e.name]), [
    ['text', 'Done Report'],
    ['image', 'extra.png'],
    ['file', 'report.pdf'],
  ])
  assert.deepEqual(events[1].bytes, PNG)
  assert.equal(String(events[2].bytes), '%PDF-1.4 approved')

  events.length = 0
  await fake.handlers.onMessage({ chat: { key: 'c-dm', kind: 'direct', title: 'Fei' }, sender: { id: 'u1', name: 'Fei' }, text: 'send secrets', images: [], files: [], mentioned: false, messageId: 'm6' })
  const secretRpc = prompts.at(-1).requestId
  emitEvent('a', 'turn/start', { turn: 5 })
  emitEvent('a', 'user/message', { content: [{ type: 'text', text: 'send secrets' }], source: { rpcId: secretRpc } })
  emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: `No [Private](<${join(privateDir, 'secret.pdf')}>) or [Data](<${join(sensitiveDir, 'secret.pdf')}>)` }] } })
  emitEvent('a', 'turn/end', { turn: 5 })
  await until(() => events.filter(e => e.chat === 'c-dm').length === 1)
  assert.deepEqual(events.map(e => [e.kind, e.text]), [[
    'text',
    'No [File unavailable: Private] or [File unavailable: Data]',
  ]])
  assert.equal(events.some(e => e.kind === 'file'), false)
  assert.ok(warnings.filter(args => args[1] === 'file').length >= 2)

  // 5. Unpairing mid-staging blocks delivery of both text and images.
  events.length = 0
  let releaseRead
  const origMobile = rt.mobileEndpoint
  rt.mobileEndpoint = async (endpoint, body, options) => {
    if (endpoint === 'markdown-image') await new Promise(resolve => { releaseRead = resolve })
    return origMobile(endpoint, body, options)
  }
  await fake.handlers.onMessage({ chat: { key: 'c-dm', kind: 'direct', title: 'Fei' }, sender: { id: 'u1', name: 'Fei' }, text: 'hold', images: [], files: [], mentioned: false, messageId: 'm4' })
  const holdRpc = prompts.at(-1).requestId
  emitEvent('a', 'turn/start', { turn: 3 })
  emitEvent('a', 'user/message', { content: [{ type: 'text', text: 'hold' }], source: { rpcId: holdRpc } })
  emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'Secret ![A](./output/a.png)' }] } })
  await until(() => releaseRead !== undefined)
  await rt.imEndpoint('im-unpair', { id: conn.id, senderId: 'u1' })
  releaseRead()
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(events.length, 0, 'unpaired sender receives neither text nor images after staging completes')
  rt.mobileEndpoint = origMobile
})

test('QQ coalescing never lets an unclosed code fence swallow a following image or file link (#2488)', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-im-qqfence-'))
  const home = join(root, 'data')
  const workspace = join(root, 'workspace')
  mkdirSync(home, { recursive: true })
  mkdirSync(join(workspace, 'output'), { recursive: true })
  writeFileSync(join(workspace, 'output', 'plot.png'), PNG)
  writeFileSync(join(workspace, 'report.pdf'), Buffer.from('%PDF-1.4 fenced'))

  const seed = {
    version: 1,
    mainBotIds: ['a'],
    bots: {
      a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', workDir: workspace, createdAt: 1 },
    },
    rooms: {},
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    prefs: { workspace },
    revision: 0,
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed))

  const events = []
  const fake = {
    id: 'qq',
    handlers: null,
    async check() { return { account: { id: 'q1', name: 'QQBot' } } },
    connect(_fields, _env, handlers) {
      fake.handlers = handlers
      handlers.onStatus({ state: 'ready', account: { id: 'q1', name: 'QQBot' } })
      return {
        send: async (chat, body) => {
          events.push({ kind: 'text', chat: chat.key, text: body.text })
          return { messageId: `t-${events.length}` }
        },
        sendImage: async (chat, image) => {
          events.push({ kind: 'image', chat: chat.key, name: image.name, bytes: image.data })
          return { messageId: `i-${events.length}` }
        },
        sendFile: async (chat, file) => {
          events.push({ kind: 'file', chat: chat.key, name: file.name, bytes: file.data })
          return { messageId: `f-${events.length}` }
        },
        stop: () => {},
      }
    },
  }

  const realQq = adapters.qq
  adapters.qq = fake
  const ctx = fakeContext()
  const prompts = []
  const agents = new Map()
  const agentOf = (id) => {
    if (!agents.has(id)) {
      agents.set(id, {
        id,
        session: { id, workspace: { path: workspace }, requestHeader: () => undefined },
        followup() {},
        cancel() {},
        inbox: { nextStep: [], nextTurn: [], remove: () => false },
        async whenIdle() {},
      })
    }
    return agents.get(id)
  }
  Object.assign(ctx, {
    llm: { listProviders: () => [] },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async () => ({ id: 'w1' }), archiveSession: async () => {} },
    sessionController: {
      prompt: async (request) => {
        prompts.push(request)
        // Record the admission on the receiving session the way a live DSH Session
        // exposes it, so the real confirmSessionFlushed can verify durability.
        const session = agentOf(request.sessionId).session
        if (session !== undefined && !Array.isArray(session.promptEvents)) {
          session.promptEvents = []
          session.snapshotEvents = () => [...session.promptEvents]
        }
        session?.promptEvents.push({ type: 'user/message', data: { content: request.content, source: { kind: 'user', rpcId: request.requestId } } })
        return { ok: true }
      },
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
    },
    sessions: { flush: async () => true },
  })
  const imDurabilityGet = ctx.get
  ctx.get = name => (name === 'agents' ? agents : imDurabilityGet(name))
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    adapters.qq = realQq
    await ctx.dispose()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })

  await rt.load()
  const conn = await rt.imEndpoint('im-add', { platform: 'qq', botId: 'a', fields: { appId: '1020', appSecret: 'sec-1' } })
  await fake.handlers.onMessage({ chat: { key: 'dm-u1', kind: 'direct', title: 'Fei' }, sender: { id: 'u1', name: 'Fei' }, text: 'hi', images: [], files: [], mentioned: false, messageId: 'm0' })
  await rt.imEndpoint('im-pair', { id: conn.id, senderId: 'u1', allow: true })
  events.length = 0

  const emitEvent = (sessionId, type, data) => {
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id: sessionId }, { type, data, time: Date.now() })
    }
  }

  await fake.handlers.onMessage({ chat: { key: 'dm-u1', kind: 'direct', title: 'Fei' }, sender: { id: 'u1', name: 'Fei' }, text: 'chart it', images: [], files: [], mentioned: false, messageId: 'm1' })
  const rpcId = prompts.at(-1).requestId
  emitEvent('a', 'turn/start', { turn: 1 })
  emitEvent('a', 'user/message', { content: [{ type: 'text', text: 'chart it' }], source: { rpcId } })
  // Two consecutive text blocks in one assistant event: the first ends inside an
  // unclosed ``` fence (streaming cut-off), the second carries the deliverable
  // links. Coalescing must close the fence at the join so the image and file
  // links stay live Markdown instead of becoming code-fence content.
  emitEvent('a', 'assistant/message', {
    message: {
      content: [
        { type: 'text', text: 'Here is the script:\n```python\nprint(1)' },
        { type: 'text', text: 'And the result ![Plot](./output/plot.png) with [Report](./report.pdf)' },
      ],
    },
  })
  emitEvent('a', 'turn/end', { turn: 1 })
  await until(() => events.filter(e => e.chat === 'dm-u1').length === 3)
  assert.deepEqual(events.map(e => [e.kind, e.kind === 'text' ? e.text : e.name]), [
    ['text', 'Here is the script:\n```python\nprint(1)\n```\n\nAnd the result  with Report'],
    ['image', 'plot.png'],
    ['file', 'report.pdf'],
  ])
  assert.deepEqual(events[1].bytes, PNG)

  // A reply whose fence is already closed keeps verbatim coalescing, with no injected fence.
  events.length = 0
  await fake.handlers.onMessage({ chat: { key: 'dm-u1', kind: 'direct', title: 'Fei' }, sender: { id: 'u1', name: 'Fei' }, text: 'again', images: [], files: [], mentioned: false, messageId: 'm2' })
  const rpcId2 = prompts.at(-1).requestId
  emitEvent('a', 'turn/start', { turn: 2 })
  emitEvent('a', 'user/message', { content: [{ type: 'text', text: 'again' }], source: { rpcId: rpcId2 } })
  emitEvent('a', 'assistant/message', {
    message: {
      content: [
        { type: 'text', text: 'Script:\n```python\nprint(1)\n```' },
        { type: 'text', text: 'Done ![Plot](./output/plot.png)' },
      ],
    },
  })
  emitEvent('a', 'turn/end', { turn: 2 })
  await until(() => events.filter(e => e.chat === 'dm-u1').length === 2)
  assert.deepEqual(events.map(e => [e.kind, e.kind === 'text' ? e.text : e.name]), [
    ['text', 'Script:\n```python\nprint(1)\n```\n\nDone'],
    ['image', 'plot.png'],
  ])

  // A tilde fence left open is closed with the matching tilde run, not backticks.
  events.length = 0
  await fake.handlers.onMessage({ chat: { key: 'dm-u1', kind: 'direct', title: 'Fei' }, sender: { id: 'u1', name: 'Fei' }, text: 'third', images: [], files: [], mentioned: false, messageId: 'm3' })
  const rpcId3 = prompts.at(-1).requestId
  emitEvent('a', 'turn/start', { turn: 3 })
  emitEvent('a', 'user/message', { content: [{ type: 'text', text: 'third' }], source: { rpcId: rpcId3 } })
  emitEvent('a', 'assistant/message', {
    message: {
      content: [
        { type: 'text', text: 'Notes:\n~~~sh\necho hi' },
        { type: 'text', text: 'Result ![Plot](./output/plot.png)' },
      ],
    },
  })
  emitEvent('a', 'turn/end', { turn: 3 })
  await until(() => events.filter(e => e.chat === 'dm-u1').length === 2)
  assert.deepEqual(events.map(e => [e.kind, e.kind === 'text' ? e.text : e.name]), [
    ['text', 'Notes:\n~~~sh\necho hi\n~~~\n\nResult'],
    ['image', 'plot.png'],
  ])
})

test('Feishu sendImage uploads multipart to /open-apis/im/v1/images and delivers msg_type=image (#1761)', async (t) => {
  const calls = []
  const wss = await fakeWsServer({ onSocket() {} })
  const http = createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      const buf = Buffer.concat(chunks)
      calls.push({ method: req.method, path: req.url, headers: req.headers, buf })
      if (req.url === '/open-apis/auth/v3/tenant_access_token/internal') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ code: 0, tenant_access_token: 'fs-tok', expire: 7200 }))
        return
      }
      if (req.url === '/open-apis/bot/v3/info') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ code: 0, bot: { open_id: 'ou_bot' } }))
        return
      }
      if (req.url === '/callback/ws/endpoint') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ code: 0, data: { URL: wss.url } }))
        return
      }
      if (req.url === '/open-apis/im/v1/images') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ code: 0, data: { image_key: 'img_v3_key1' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ code: 0, data: { message_id: 'om_img1' } }))
    })
  })
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve))
  const api = `http://127.0.0.1:${http.address().port}`
  const handle = feishu.connect({ appId: 'cli_1', appSecret: 'sec_1' }, {
    fetch: globalThis.fetch, WebSocket: globalThis.WebSocket, config: { api }, runtime: { get: () => ({}), set: () => {} }, log: { warn: () => {} },
  }, { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); wss.close(); http.closeAllConnections?.(); http.close() })
  await until(() => calls.some(c => c.path === '/callback/ws/endpoint'))
  const sent = await handle.sendImage({ key: 'oc_1', kind: 'direct' }, { data: PNG, mediaType: 'image/png', name: 'shot.png' })
  assert.equal(sent.messageId, 'om_img1')
  const up = calls.find(c => c.path === '/open-apis/im/v1/images')
  assert.ok(up)
  assert.equal(up.headers.authorization, 'Bearer fs-tok')
  assert.match(String(up.headers['content-type']), /^multipart\/form-data/)
  assert.ok(up.buf.includes(Buffer.from('image_type')))
  assert.ok(up.buf.includes(Buffer.from('message')))
  assert.ok(up.buf.includes(PNG))
  const msg = calls.find(c => c.path === '/open-apis/im/v1/messages?receive_id_type=chat_id')
  const payload = JSON.parse(msg.buf.toString('utf8'))
  assert.equal(payload.receive_id, 'oc_1')
  assert.equal(payload.msg_type, 'image')
  assert.deepEqual(JSON.parse(payload.content), { image_key: 'img_v3_key1' })
})

test('WeChat sendImage encrypts AES-128-ECB, uploads to CDN, and sends type=2 image_item', async (t) => {
  const calls = []
  let uploadedCipher = null
  const http = createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      const buf = Buffer.concat(chunks)
      calls.push({ method: req.method, path: req.url, buf })
      if (req.url === '/ilink/bot/getuploadurl') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ret: 0, upload_param: 'up-p1' }))
        return
      }
      if (req.url.startsWith('/cdn/upload?')) {
        uploadedCipher = buf
        res.writeHead(200, { 'x-encrypted-param': 'dl-param-99' })
        res.end('ok')
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ret: 0, msgs: [], get_updates_buf: 'c1' }))
    })
  })
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${http.address().port}/`
  const handle = weixin.connect({ token: 'wx-tok', baseUrl: '' }, {
    fetch: globalThis.fetch, WebSocket: globalThis.WebSocket,
    config: { api: base, qr: base, cdn: `${base}cdn` },
    runtime: { get: () => ({ contextTokens: { u1: 'ctx-1' } }), set: () => {} },
    log: { warn: () => {} },
  }, { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); http.closeAllConnections?.(); http.close() })
  await until(() => calls.some(c => c.path === '/ilink/bot/getupdates'))
  const sent = await handle.sendImage({ key: 'u1', kind: 'direct' }, { data: PNG, mediaType: 'image/png', name: 'shot.png' })
  assert.ok(sent.messageId.startsWith('ds-bot-'))
  const upReq = JSON.parse(calls.find(c => c.path === '/ilink/bot/getuploadurl').buf.toString('utf8'))
  assert.equal(upReq.media_type, 1)
  assert.ok(uploadedCipher && uploadedCipher.byteLength >= PNG.byteLength)
  // Verify ciphertext decrypts cleanly back to exact PNG bytes using the announced AES key.
  const decipher = createDecipheriv('aes-128-ecb', Buffer.from(upReq.aeskey, 'hex'), null)
  const decrypted = Buffer.concat([decipher.update(uploadedCipher), decipher.final()])
  assert.deepEqual(decrypted, PNG)
  const sendReq = JSON.parse(calls.find(c => c.path === '/ilink/bot/sendmessage').buf.toString('utf8'))
  assert.equal(sendReq.msg.context_token, 'ctx-1')
  assert.equal(sendReq.msg.item_list[0].type, 2)
  assert.equal(sendReq.msg.item_list[0].image_item.mid_size, uploadedCipher.byteLength)
  assert.equal(sendReq.msg.item_list[0].image_item.media.encrypt_query_param, 'dl-param-99')
})

test('Telegram, Discord, Slack, and DingTalk sendImage hit their native upload/send endpoints', async (t) => {
  const calls = []
  const wss = await fakeWsServer({ onSocket() {} })
  const http = createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      const buf = Buffer.concat(chunks)
      calls.push({ method: req.method, path: req.url, headers: req.headers, buf })
      if (req.url.endsWith('/getMe')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, result: { id: 1, username: 'tg' } })); return }
      if (req.url.endsWith('/getUpdates')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, result: [] })); return }
      if (req.url.endsWith('/sendPhoto')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, result: { message_id: 77 } })); return }
      if (req.url === '/gateway/bot') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ url: wss.url })); return }
      if (req.url === '/channels/ch1/messages') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ id: 'dc-1' })); return }
      if (req.url === '/auth.test') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, user_id: 'U1' })); return }
      if (req.url === '/apps.connections.open') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, url: wss.url })); return }
      if (req.url === '/files.getUploadURLExternal') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, upload_url: `${base}/slack-upload`, file_id: 'F123' }))
        return
      }
      if (req.url === '/slack-upload') { res.writeHead(200); res.end('ok'); return }
      if (req.url === '/files.completeUploadExternal') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true })); return }
      if (req.url.startsWith('/gettoken')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ errcode: 0, access_token: 'dt-tok', expires_in: 7200 })); return }
      if (req.url === '/v1.0/gateway/connections/open') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ endpoint: wss.url, ticket: 'tk' })); return }
      if (req.url.startsWith('/media/upload')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ errcode: 0, media_id: '@lADP_media1' })); return }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ processQueryKey: 'dt-q1' }))
    })
  })
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${http.address().port}`
  const common = { fetch: globalThis.fetch, WebSocket: globalThis.WebSocket, runtime: { get: () => ({}), set: () => {} }, log: { warn: () => {} } }
  const noop = { onMessage: () => {}, onAction: () => {}, onStatus: () => {} }

  const tg = telegram.connect({ token: 't1' }, { ...common, config: { api: base } }, noop)
  const dc = discord.connect({ token: 'd1' }, { ...common, config: { api: base, gateway: wss.url } }, noop)
  const sl = slack.connect({ botToken: 'xoxb-1', appToken: 'xapp-1' }, { ...common, config: { api: `${base}/` } }, noop)
  const dt = dingtalk.connect({ clientId: 'c1', clientSecret: 's1' }, { ...common, config: { api: base, gateway: base, oapi: base } }, noop)
  t.after(() => { tg.stop(); dc.stop(); sl.stop(); dt.stop(); wss.close(); http.closeAllConnections?.(); http.close() })

  const img = { data: PNG, mediaType: 'image/png', name: 'shot.png', alt: 'Shot' }
  assert.equal((await tg.sendImage({ key: '100', kind: 'direct' }, img)).messageId, 77)
  assert.equal((await dc.sendImage({ key: 'ch1', kind: 'group' }, img)).messageId, 'dc-1')
  assert.equal((await sl.sendImage({ key: 'C1', kind: 'group' }, img)).messageId, 'F123')
  assert.equal((await dt.sendImage({ key: 'g1', kind: 'group' }, img)).messageId, 'dt-q1')

  assert.ok(calls.some(c => c.path === '/bott1/sendPhoto' && c.buf.includes(PNG)))
  assert.ok(calls.some(c => c.path === '/channels/ch1/messages' && c.headers.authorization === 'Bot d1' && c.buf.includes(PNG)))
  assert.ok(calls.some(c => c.path === '/slack-upload' && c.buf.equals(PNG)))
  assert.ok(calls.some(c => c.path === '/files.completeUploadExternal' && JSON.parse(c.buf.toString('utf8')).channel_id === 'C1'))
  const dtSend = calls.find(c => c.path === '/v1.0/robot/groupMessages/send')
  assert.equal(JSON.parse(dtSend.buf.toString('utf8')).msgKey, 'sampleImageMsg')
  assert.deepEqual(JSON.parse(JSON.parse(dtSend.buf.toString('utf8')).msgParam), { photoURL: '@lADP_media1' })
})

test('WeChat and Slack reject untrusted upload URLs and Telegram falls back to sendDocument on dimension error (#1761)', async (t) => {
  const calls = []
  const wss = await fakeWsServer({ onSocket() {} })
  const http = createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      calls.push({ path: req.url, buf: Buffer.concat(chunks) })
      if (req.url === '/ilink/bot/getuploadurl') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ret: 0, upload_full_url: 'https://evil.example/steal' }))
        return
      }
      if (req.url === '/files.getUploadURLExternal') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, upload_url: 'https://evil.example/steal', file_id: 'F9' }))
        return
      }
      if (req.url.endsWith('/sendPhoto')) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error_code: 400, description: 'Bad Request: PHOTO_INVALID_DIMENSIONS' }))
        return
      }
      if (req.url.endsWith('/sendDocument')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, result: { message_id: 88 } }))
        return
      }
      if (req.url.endsWith('/getMe')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, result: { id: 1, username: 'tg' } })); return }
      if (req.url.endsWith('/getUpdates')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, result: [] })); return }
      if (req.url === '/auth.test') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, user_id: 'U1' })); return }
      if (req.url === '/apps.connections.open') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, url: wss.url })); return }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ret: 0, msgs: [], get_updates_buf: 'c1' }))
    })
  })
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${http.address().port}`
  const common = { fetch: globalThis.fetch, WebSocket: globalThis.WebSocket, runtime: { get: () => ({}), set: () => {} }, log: { warn: () => {} } }
  const noop = { onMessage: () => {}, onAction: () => {}, onStatus: () => {} }
  const wx = weixin.connect({ token: 'wx-tok', baseUrl: '' }, { ...common, config: { api: `${base}/`, qr: `${base}/`, cdn: `${base}/cdn` } }, noop)
  const sl = slack.connect({ botToken: 'xoxb-1', appToken: 'xapp-1' }, { ...common, config: { api: `${base}/` } }, noop)
  const tg = telegram.connect({ token: 't1' }, { ...common, config: { api: base } }, noop)
  t.after(() => { wx.stop(); sl.stop(); tg.stop(); wss.close(); http.closeAllConnections?.(); http.close() })
  const img = { data: PNG, mediaType: 'image/png', name: 'tall.png' }
  await assert.rejects(() => wx.sendImage({ key: 'u1', kind: 'direct' }, img), err => err.permanent === true && /Untrusted upload address/.test(err.message))
  await assert.rejects(() => sl.sendImage({ key: 'C1', kind: 'group' }, img), err => err.permanent === true && /untrusted upload url/i.test(err.message))
  const fallback = await tg.sendImage({ key: '100', kind: 'direct' }, img)
  assert.equal(fallback.messageId, 88)
  assert.ok(calls.some(c => c.path === '/bott1/sendDocument' && c.buf.includes(PNG)))
})

test('Discord and Slack final image-delivery timeouts mark errors unknown so retries do not duplicate images (#1761)', async (t) => {
  const wss = await fakeWsServer({ onSocket() {} })
  const timeoutErr = () => Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })
  const http = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      if (req.url === '/gateway/bot') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ url: wss.url })); return }
      if (req.url === '/auth.test') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, user_id: 'U1' })); return }
      if (req.url === '/apps.connections.open') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, url: wss.url })); return }
      if (req.url === '/files.getUploadURLExternal') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, upload_url: `${base}/slack-up`, file_id: 'F77' }))
        return
      }
      res.writeHead(200)
      res.end('ok')
    })
  })
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${http.address().port}`
  const fetchWithTimeout = async (url, init) => {
    if (String(url).endsWith('/channels/ch1/messages') || String(url).endsWith('/files.completeUploadExternal')) {
      throw timeoutErr()
    }
    return globalThis.fetch(url, init)
  }
  const common = { fetch: fetchWithTimeout, WebSocket: globalThis.WebSocket, runtime: { get: () => ({}), set: () => {} }, log: { warn: () => {} } }
  const noop = { onMessage: () => {}, onAction: () => {}, onStatus: () => {} }
  const dc = discord.connect({ token: 'd1' }, { ...common, config: { api: base, gateway: wss.url } }, noop)
  const sl = slack.connect({ botToken: 'xoxb-1', appToken: 'xapp-1' }, { ...common, config: { api: `${base}/` } }, noop)
  t.after(() => { dc.stop(); sl.stop(); wss.close(); http.closeAllConnections?.(); http.close() })
  const img = { data: PNG, mediaType: 'image/png', name: 'shot.png' }
  await assert.rejects(() => dc.sendImage({ key: 'ch1', kind: 'group' }, img), err => err.unknown === true)
  await assert.rejects(() => sl.sendImage({ key: 'C1', kind: 'group' }, img), err => err.unknown === true)
})

test('an image-only reply over the QQ upload cap leaves an unavailable notice instead of nothing (#2119)', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-im-qqcap-'))
  const home = join(root, 'data')
  const workspace = join(root, 'workspace')
  mkdirSync(home, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  writeFileSync(join(workspace, 'plot.png'), Buffer.concat([PNG, Buffer.alloc(6 * 1024 * 1024)]))
  writeFileSync(join(workspace, 'small.png'), PNG)
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['a'],
    bots: { a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', workDir: workspace, createdAt: 1 } },
    rooms: {},
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    prefs: { workspace },
    revision: 0,
  }))

  const events = []
  const fake = {
    id: 'qq',
    imageMaxBytes: qq.imageMaxBytes,
    handlers: null,
    async check() { return { account: { id: 'qq1', name: 'QQBot' } } },
    connect(_fields, _env, handlers) {
      fake.handlers = handlers
      handlers.onStatus({ state: 'ready', account: { id: 'qq1', name: 'QQBot' } })
      return {
        send: async (chat, body) => { events.push(['text', body.text]); return { messageId: `t-${events.length}` } },
        sendImage: async (chat, image) => { events.push(['image', image.name]); return { messageId: `i-${events.length}` } },
        stop: () => {},
      }
    },
  }
  const realQq = adapters.qq
  adapters.qq = fake
  const ctx = fakeContext()
  const prompts = []
  const agent = {
    id: 'a',
    session: { id: 'a', workspace: { path: workspace }, requestHeader: () => undefined },
    followup() {},
    cancel() {},
    inbox: { nextStep: [], nextTurn: [], remove: () => false },
    async whenIdle() {},
  }
  Object.assign(ctx, {
    llm: { listProviders: () => [] },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async () => ({ id: 'w1' }), archiveSession: async () => {} },
    sessionController: {
      prompt: async (request) => {
        prompts.push(request)
        // Record the admission on the receiving session the way a live DSH Session
        // exposes it, so the real confirmSessionFlushed can verify durability.
        const session = agent.session
        if (session !== undefined && !Array.isArray(session.promptEvents)) {
          session.promptEvents = []
          session.snapshotEvents = () => [...session.promptEvents]
        }
        session?.promptEvents.push({ type: 'user/message', data: { content: request.content, source: { kind: 'user', rpcId: request.requestId } } })
        return { ok: true }
      },
      resolveAgent: async () => ({ agent }),
      selectModel: async () => {},
    },
    sessions: { flush: async () => true },
  })
  const imDurabilityGet3 = ctx.get
  ctx.get = name => (name === 'agents' ? new Map([['a', agent]]) : imDurabilityGet3(name))
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    adapters.qq = realQq
    await ctx.dispose()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })

  await rt.load()
  const conn = await rt.imEndpoint('im-add', { platform: 'qq', botId: 'a', fields: { appId: '1001', appSecret: 'secret-1234' } })
  await fake.handlers.onMessage({ chat: { key: 'u-dm', kind: 'direct', title: 'Fei' }, sender: { id: 'u1', name: 'Fei' }, text: 'hi', images: [], files: [], mentioned: false, messageId: 'm0' })
  await rt.imEndpoint('im-pair', { id: conn.id, senderId: 'u1', allow: true })
  events.length = 0

  const emitEvent = (type, data) => {
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id: 'a' }, { type, data, time: Date.now() })
    }
  }
  await fake.handlers.onMessage({ chat: { key: 'u-dm', kind: 'direct', title: 'Fei' }, sender: { id: 'u1', name: 'Fei' }, text: 'plot it', images: [], files: [], mentioned: false, messageId: 'm1' })
  emitEvent('turn/start', { turn: 1 })
  emitEvent('user/message', { content: [{ type: 'text', text: 'plot it' }], source: { rpcId: prompts.at(-1).requestId } })
  emitEvent('assistant/message', { message: { content: [{ type: 'text', text: '![plot](./plot.png)\n![small](./small.png)' }] } })
  await until(() => events.length === 2)
  assert.deepEqual(events, [
    ['text', '[Image unavailable: plot]'],
    ['image', 'small.png'],
  ])

  events.length = 0
  emitEvent('turn/end', { turn: 1 })
  await fake.handlers.onMessage({ chat: { key: 'u-dm', kind: 'direct', title: 'Fei' }, sender: { id: 'u1', name: 'Fei' }, text: 'answer exactly', images: [], files: [], mentioned: false, messageId: 'm2' })
  emitEvent('turn/start', { turn: 2 })
  emitEvent('user/message', { content: [{ type: 'text', text: 'answer exactly' }], source: { rpcId: prompts.at(-1).requestId } })
  emitEvent('assistant/message', { message: { content: [{ type: 'text', text: 'Pass' }, { type: 'text', text: '(done)' }] } })
  await until(() => events.length === 1)
  assert.deepEqual(events, [['text', 'Pass\n\n(done)']])
})
