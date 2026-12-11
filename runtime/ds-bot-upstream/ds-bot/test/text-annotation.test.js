import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const bundle = await build({
  stdin: { contents: "export { annotatedMessage, annotationKey, composeQuotedMessage, insertAnnotation, quoteMarkdown, quotePreviewText, TextSelectionAction } from './src/client/text-annotation.js'", resolveDir: root },
  bundle: true, format: 'cjs', platform: 'node', write: false, logLevel: 'silent', external: ['react'],
})
let runtime = hookRuntime()
const module = { exports: {} }
runInNewContext(bundle.outputFiles[0].text, {
  module, exports: module.exports,
  setTimeout: (...args) => setTimeout(...args),
  clearTimeout: (...args) => clearTimeout(...args),
  window: { matchMedia: () => ({ matches: true }) },
  require: name => {
    if (name !== 'react') throw new Error(`no platform module ${name}`)
    return runtime.react
  },
})
const { annotatedMessage, annotationKey, composeQuotedMessage, insertAnnotation, quoteMarkdown, quotePreviewText, TextSelectionAction } = module.exports
function hookRuntime() {
  const values = []
  let index = 0
  return {
    react: {
      createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
      useState(initial) {
        const cell = values[index++] ??= { value: typeof initial === 'function' ? initial() : initial }
        return [cell.value, next => { cell.value = typeof next === 'function' ? next(cell.value) : next }]
      },
      useRef(current) { return (values[index++] ??= { current }) },
      useEffect() { index += 1 },
    },
    render(component, props) { index = 0; return component(props) },
    reset() { values.length = 0; index = 0 },
  }
}
const findAll = (node, type, found = []) => {
  if (Array.isArray(node)) { for (const child of node) findAll(child, type, found); return found }
  if (node === null || typeof node !== 'object') return found
  if (node.type === type) found.push(node)
  for (const child of node.children ?? []) findAll(child, type, found)
  return found
}
const textOf = node => {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'object') return textOf(node.children)
  return ''
}

function bench({ team = true, sessionId = 'bot', canQuote = true, readCopyText = undefined, onCopy = undefined } = {}) {
  runtime.reset()
  const sent = []
  const inserted = []
  const copied = []
  const errors = []
  const calls = { clear: 0, dismiss: 0 }
  let selectedText = 'The selected text'
  const roster = { byId: team && sessionId === 'bot' ? { bot: {} } : {}, roomsById: team && sessionId === 'room' ? { room: {} } : {} }
  const props = {
    sessionId,
    useSession: select => select({ removed: false, subagent: null }),
    useRoster: select => select(roster),
    readText: () => selectedText,
    ...(readCopyText ? { readCopyText } : {}),
    setSelectedText(next) { selectedText = next },
    clearSelection: () => { calls.clear += 1; selectedText = null },
    dismiss: () => { calls.dismiss += 1 },
    onCopy: onCopy ?? (async text => { copied.push(text); return true }),
    canQuote,
    inputActions: {
      insertQuote: text => { inserted.push(['quote', text]); return true },
      captureInsertion: () => ({ draftRev: 2 }),
      insertText: (text, span) => { inserted.push(['text', text, span]); return true },
    },
    actions: {
      send: async (...args) => { sent.push(args) },
      reportError: (...args) => { errors.push(args) },
    },
    t: key => key === 'quote.add' ? 'Quote text' : key,
  }
  const render = () => runtime.render(TextSelectionAction, props)
  const openEditor = () => {
    const buttons = findAll(render(), 'button')
    const annotate = buttons.find(button => textOf(button) === 'Annotate')
    assert.ok(annotate)
    annotate.props.onClick()
    return render()
  }
  return { props, sent, inserted, copied, errors, calls, render, openEditor, setSelectedText(next) { selectedText = next } }
}
const key = patch => ({ key: 'Enter', prevented: 0, stopped: 0, preventDefault() { this.prevented += 1 }, stopPropagation() { this.stopped += 1 }, ...patch })

beforeEach(t => t.mock.timers.enable({ apis: ['setTimeout'] }))

const drain = () => new Promise(resolve => setImmediate(resolve))

const settle = async t => {
  // Drain the VM's cross-realm send promise before advancing its exit timer.
  await drain()
  t.mock.timers.tick(0)
}

test('an annotation stays outside the multiline Markdown quote', () => {
  assert.equal(quoteMarkdown('First\r\nSecond\rThird'), '> First\n> Second\n> Third')
  assert.equal(annotatedMessage('First\nSecond', '  Explain this.\nWith two lines.  '), '> First\n> Second\n\nExplain this.\nWith two lines.')
  assert.equal(annotatedMessage('A quote', ' Note '), '> A quote\n\nNote')
  assert.equal(annotatedMessage('A quote', ' \n '), '> A quote')
})

test('composeQuotedMessage joins staged quotes, annotations, and composer text cleanly', () => {
  assert.equal(composeQuotedMessage([{ quote: 'Excerpt A', note: '' }], 'Looks off'), '> Excerpt A\n\nLooks off')
  assert.equal(
    composeQuotedMessage([
      { quote: 'Line 1\nLine 2', note: 'Fix line 2' },
      { quote: 'Excerpt B', note: 'Keep this' },
    ], 'Overall summary'),
    '> Line 1\n> Line 2\n\nFix line 2\n\n> Excerpt B\n\nKeep this\n\nOverall summary',
  )
  assert.equal(composeQuotedMessage([{ quote: 'Only quote', note: '' }], '  '), '> Only quote')
  assert.equal(composeQuotedMessage([], 'Plain message'), 'Plain message')
  assert.equal(quotePreviewText('  Line 1\n\nLine 2  ', 10), 'Line 1 Li…')
  assert.equal(quotePreviewText('Short', 20), 'Short')
})

test('composer insertion keeps the annotation outside the host quote', () => {
  const inserted = []
  const actions = {
    insertQuote: text => { inserted.push(['quote', text]); return true },
    captureInsertion: () => ({ draftRev: 3 }),
    insertText: (text, span) => { inserted.push(['text', text, span]); return true },
  }
  assert.equal(insertAnnotation(actions, 'A quote', ' Note'), true)
  assert.deepEqual(inserted, [['quote', 'A quote'], ['text', '\n\nNote\n\n', { draftRev: 3 }]])
  inserted.length = 0
  assert.equal(insertAnnotation(actions, 'A quote', ' \n'), true)
  assert.deepEqual(inserted, [['quote', 'A quote']])
  inserted.length = 0
  actions.insertQuote = () => false
  assert.equal(insertAnnotation(actions, 'A quote', 'Note'), false)
  assert.deepEqual(inserted, [])
})

test('the note does not run into existing text after the host composer caret', () => {
  let draft = 'BeforeAfter'
  let caret = 'Before'.length
  const insertText = (content, at) => {
    draft = draft.slice(0, at.start) + content + draft.slice(at.end)
    caret = at.start + content.length
    return true
  }
  const captureInsertion = () => ({ start: caret, end: caret, draftRev: 1 })
  const actions = {
    insertQuote: text => insertText(`\n\n${quoteMarkdown(text)}`, captureInsertion()),
    insertText,
    captureInsertion,
  }
  assert.equal(insertAnnotation(actions, 'Excerpt', 'Note'), true)
  assert.equal(draft, 'Before\n\n> Excerpt\n\nNote\n\nAfter')
})

test('an unsuccessful host note insertion returns false', () => {
  const actions = { insertQuote: () => true, captureInsertion: () => ({}), insertText: () => false }
  assert.equal(insertAnnotation(actions, 'A quote', 'Note'), false)
})

test('the desktop adapter receives separate quote and note values in one insertion', () => {
  const inserted = []
  const actions = {
    insertAnnotation: (...args) => { inserted.push(args); return true },
    insertQuote: () => assert.fail('desktop insertion must be atomic'),
  }
  assert.equal(insertAnnotation(actions, 'First\nSecond', ' Note\nMore '), true)
  assert.deepEqual(inserted, [['First\nSecond', 'Note\nMore']])
  actions.insertAnnotation = () => false
  assert.equal(insertAnnotation(actions, 'A quote', 'Note'), false)
})

test('Enter adds, Ctrl or Command+Enter sends, and Shift+Enter or IME composition stays in the field', () => {
  assert.equal(annotationKey(key({})), 'add')
  assert.equal(annotationKey(key({ ctrlKey: true })), 'send')
  assert.equal(annotationKey(key({ metaKey: true })), 'send')
  assert.equal(annotationKey(key({ shiftKey: true })), null)
  assert.equal(annotationKey(key({ isComposing: true })), null)
  assert.equal(annotationKey(key({ isComposing: false, keyCode: 229 })), null)
  assert.equal(annotationKey(key({ key: 'a' })), null)
})

test('selecting text in a Bot chat offers Copy, Quote, and Annotate without opening the editor', async t => {
  const app = bench()
  const tree = app.render()
  assert.equal(findAll(tree, 'textarea').length, 0)
  const buttons = findAll(tree, 'button')
  assert.deepEqual(buttons.map(textOf), ['Copy', 'Quote text', 'Annotate'])
  for (const button of buttons) {
    let prevented = 0
    button.props.onPointerDown({ preventDefault() { prevented += 1 } })
    assert.equal(prevented, 1)
  }
  buttons[1].props.onClick()
  assert.deepEqual(app.inserted, [['quote', 'The selected text']])
  assert.deepEqual(app.sent, [])
  assert.deepEqual(app.calls, { clear: 1, dismiss: 1 })

  const copyApp = bench()
  const copyButtons = findAll(copyApp.render(), 'button')
  copyButtons[0].props.onClick()
  await settle(t)
  assert.deepEqual(copyApp.copied, ['The selected text'])
  assert.deepEqual(copyApp.calls, { clear: 1, dismiss: 1 })
})

test('adding from a Bot selection sends quote and annotation to the current composer after choosing Annotate', async t => {
  const app = bench()
  const editor = app.openEditor()
  // Focusing the annotation textarea may collapse the browser selection later.
  app.setSelectedText(null)
  const field = findAll(editor, 'textarea')[0]
  field.props.onChange({ target: { value: 'Explain this' } })
  const event = key({})
  findAll(app.render(), 'textarea')[0].props.onKeyDown(event)
  assert.equal(event.prevented, 1)
  assert.equal(event.stopped, 1)
  assert.equal(findAll(app.render(), 'section')[0].props['data-leaving'], true)
  await settle(t)
  assert.deepEqual(app.inserted, [['quote', 'The selected text'], ['text', '\n\nExplain this\n\n', { draftRev: 2 }]])
  assert.deepEqual(app.sent, [])
  assert.deepEqual(app.calls, { clear: 0, dismiss: 1 }, 'Add must not clear the composer caret')
})

test('Copy uses untrimmed readCopyText and Annotate cancels pending Copy auto-dismiss timer', async t => {
  const copied = []
  let resolveCopy
  const app = bench({
    readCopyText: () => '    indented code line',
    onCopy: text => new Promise((resolve) => {
      copied.push(text)
      resolveCopy = resolve
    }),
  })
  const buttons = findAll(app.render(), 'button')
  buttons[0].props.onClick()
  assert.deepEqual(copied, ['    indented code line'])
  // Click Annotate immediately after Copy resolves; Copy's close timer must be cancelled.
  resolveCopy(true)
  await drain()
  findAll(app.render(), 'button')[2].props.onClick()
  assert.equal(findAll(app.render(), 'textarea').length, 1)
  t.mock.timers.tick(500)
  assert.equal(app.calls.dismiss, 0, 'Annotate cancels Copy auto-dismiss timer')
  assert.equal(findAll(app.render(), 'textarea').length, 1)
})

test('Ctrl+Enter sends the annotated quote to a group through the existing send action', async t => {
  const app = bench({ sessionId: 'room' })
  findAll(app.openEditor(), 'textarea')[0].props.onChange({ target: { value: 'Check this part' } })
  findAll(app.render(), 'textarea')[0].props.onKeyDown(key({ ctrlKey: true }))
  await drain()
  assert.deepEqual(app.sent.map(([sessionId, text]) => [sessionId, text]), [['room', '> The selected text\n\nCheck this part']])
  assert.ok(app.sent[0][2].request.requestId)
  assert.deepEqual(app.inserted, [])
  assert.equal(app.calls.clear, 1)
  assert.equal(app.calls.dismiss, 0)
  t.mock.timers.tick(0)
  assert.equal(app.calls.dismiss, 1)
})

test('an empty annotation is a normal quote, including on direct send', async t => {
  const app = bench()
  app.openEditor()
  findAll(app.render(), 'textarea')[0].props.onKeyDown(key({ ctrlKey: true }))
  await settle(t)
  assert.deepEqual(app.sent.map(([sessionId, text]) => [sessionId, text]), [['bot', '> The selected text']])
  assert.ok(app.sent[0][2].request.requestId)
})

test('Shift+Enter leaves the annotation open and Escape dismisses it without sending', async t => {
  const app = bench()
  const field = findAll(app.openEditor(), 'textarea')[0]
  const newline = key({ shiftKey: true })
  field.props.onKeyDown(newline)
  assert.equal(newline.prevented, 0)
  assert.equal(newline.stopped, 0)
  field.props.onKeyDown(key({ key: 'Escape' }))
  await settle(t)
  assert.deepEqual(app.sent, [])
  assert.deepEqual(app.inserted, [])
  assert.deepEqual(app.calls, { clear: 1, dismiss: 1 })
})

test('a failed send reports the error and retains the annotation editor', async t => {
  const app = bench()
  app.props.actions.send = async () => { throw new Error('offline') }
  const field = findAll(app.openEditor(), 'textarea')[0]
  field.props.onChange({ target: { value: 'Keep this draft' } })
  findAll(app.render(), 'textarea')[0].props.onKeyDown(key({ ctrlKey: true }))
  await settle(t)
  assert.equal(app.errors.length, 1)
  assert.equal(app.errors[0][0].message, 'offline')
  assert.equal(app.errors[0][1], 'text-annotation')
  assert.deepEqual(app.calls, { clear: 0, dismiss: 0 })
  assert.equal(findAll(app.render(), 'textarea').length, 1)
})

test('a plain Session offers Copy and Quote, and read-only mode offers Copy only', () => {
  const app = bench({ team: false })
  const tree = app.render()
  assert.equal(findAll(tree, 'textarea').length, 0)
  const buttons = findAll(tree, 'button')
  assert.deepEqual(buttons.map(textOf), ['Copy', 'Quote text'])
  buttons[1].props.onClick()
  assert.deepEqual(app.inserted, [['quote', 'The selected text']])
  assert.deepEqual(app.sent, [])
  assert.deepEqual(app.calls, { clear: 1, dismiss: 1 })

  const readOnlyApp = bench({ canQuote: false })
  const roButtons = findAll(readOnlyApp.render(), 'button')
  assert.deepEqual(roButtons.map(textOf), ['Copy'])
})
