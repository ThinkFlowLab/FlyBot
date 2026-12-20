import assert from 'node:assert/strict'
import { dirname } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

// styles.js reaches React through motion.js; the CSS itself needs none of it, so the
// bundle is loaded with an empty React and only the CSS strings are read back.
const plugin = dirname(dirname(fileURLToPath(import.meta.url)))
const { outputFiles } = await build({
  stdin: {
    contents: "export { CONVERSATION_CSS, SHELL_CSS } from './src/client/styles.js'\nexport { UI_CSS } from './src/client/ui/index.js'\nexport { DSH_CONVERSATION_CSS } from './src/client/styles-dsh.js'",
    resolveDir: plugin,
  },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom'],
})
const loaded = { exports: {} }
new Function('module', 'exports', 'require', outputFiles[0].text)(loaded, loaded.exports, () => ({}))
const { CONVERSATION_CSS, DSH_CONVERSATION_CSS, SHELL_CSS, UI_CSS } = loaded.exports

// The phone rules live in one width breakpoint, so both a Bot chat and a group's
// chat flow get them, and the desktop shares stay as they are.
const breakpoint = '@media (max-width:640px){'
const extractPhone = (css) => {
  const out = []
  let from = 0
  while (true) {
    const at = css.indexOf(breakpoint, from)
    if (at === -1) break
    let depth = 0
    let end = -1
    for (let index = at; index < css.length; index += 1) {
      if (css[index] === '{') depth += 1
      else if (css[index] === '}') {
        depth -= 1
        if (depth === 0) { end = index + 1; break }
      }
    }
    assert.notEqual(end, -1, 'the phone breakpoint is not closed')
    out.push(css.slice(at, end))
    from = end
  }
  return out.join('\n')
}
const phone = extractPhone(`${UI_CSS}\n${CONVERSATION_CSS}`)
assert.ok(phone.length > 0, 'no phone breakpoint in the conversation/UI styles')

test('the phone breakpoint gives the chat flow the width of the screen', () => {
  assert.match(phone, /\.bt-msg,\.bt-astack\[data-lead\]>\.bt-msg\{max-width:100%\}/)
  assert.match(phone, /\.bt-bubble\{max-width:100%;overflow-wrap:anywhere;word-break:break-word\}/)
  assert.match(DSH_CONVERSATION_CSS, /\[data-chat-flow\] \[class\*="_bubble"\]\{max-width:100%;overflow-wrap:anywhere;word-break:break-word\}/)
  assert.match(CONVERSATION_CSS, /\[data-bt-flow\] :is\(pre,table\)\{max-width:100%;overflow-x:auto\}/)
})

test('the phone breakpoint makes a card full width and its options tappable', () => {
  assert.match(phone, /\.bt-q\{[^}]*width:100%;max-width:none/)
  assert.match(phone, /\.bt-q-inline>\.bt-q[^{]*\{width:100%;max-width:100%\}/)
  assert.match(phone, /\.bt-q \.bt-q-opt,\.bt-q button,\.dv-seg\.dv-view-seg button\{min-height:44px\}/)
  assert.match(phone, /\.bt-q-opt-label,\.bt-q \.dv-q-label\{white-space:normal;overflow-wrap:anywhere\}/)
})

test('the desktop widths stay outside the phone breakpoint', () => {
  assert.ok(SHELL_CSS.includes('.bt-msg{display:flex;flex-direction:column;align-items:flex-start;max-width:min(calc(var(--bt-msg-w) * 100%),calc(100% - 82px))}'))
  assert.ok(SHELL_CSS.includes('.bt-bubble{max-width:min(calc(var(--bt-msg-w) * 100%),calc(100% - 82px))'))
  assert.ok(UI_CSS.includes('.bt-q-inline>.bt-q{margin:0;max-width:min(550px,86%)}'))
})

test('touch devices reclaim the toolbar gutter without changing the width setting', () => {
  const start = SHELL_CSS.indexOf('@media (hover:none){')
  const touch = SHELL_CSS.slice(start, SHELL_CSS.indexOf('\n}', start) + 2)
  assert.match(touch, /\.bt-bubble,\.bt-msg\{max-width:calc\(var\(--bt-msg-w\) \* 100%\)\}/)
  assert.match(touch, /\.bt-astack\[data-lead\]>\.bt-msg\{max-width:calc\(var\(--bt-msg-w\) \* \(100% - 30px\) \+ 30px\)\}/)
  assert.doesNotMatch(touch, /82px/)
})
