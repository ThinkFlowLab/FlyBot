import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

// #3166: the plugin manager's detail page is the shell's own layout panel, not one of the Bot
// surface's `ui` overlays, so the clear on the way into Agent mode never reached it: coming back
// to Bot mode left the panel covering the Bot. Mounting the whole client needs the shell's
// services, so this guards the shape of `setSurface` instead — the panel is closed on the way
// back, before the landing check.
const source = readFileSync(new URL('../src/client/index.js', import.meta.url), 'utf8')

const setSurfaceBody = () => {
  const start = source.indexOf('setSurface: (mode) => {')
  assert.notEqual(start, -1, 'the client still defines setSurface')
  const end = source.indexOf('\n    },', start)
  assert.notEqual(end, -1, 'setSurface still ends where expected')
  return source.slice(start, end)
}

test('coming back to Bot mode closes the shell panel first (#3166)', () => {
  const body = setSurfaceBody()
  const backToBot = body.indexOf("if (mode !== 'bot') return")
  assert.notEqual(backToBot, -1, 'setSurface still returns early for Agent mode')
  const guard = body.indexOf('ctx.layout.panelInfo?.getSnapshot().activePanelId', backToBot)
  const close = body.indexOf('ctx.layout.selectPanel(null)', backToBot)
  const land = body.indexOf('ensureBotHome()', backToBot)
  assert.notEqual(guard, -1, 'the way back checks for an open shell panel')
  assert.notEqual(close, -1, 'and closes it')
  assert.notEqual(land, -1, 'the landing check is still there')
  assert.ok(guard < land && close < land, 'the panel closes before the landing check, not after it')
  // The Agent branch clears its own overlays; this one is only for the return.
  assert.equal(body.slice(0, backToBot).includes('ctx.layout.selectPanel(null)'), false, 'nothing closes the panel on the way out')
})
