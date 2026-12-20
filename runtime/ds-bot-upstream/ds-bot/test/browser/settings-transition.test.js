import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

const pluginDir = fileURLToPath(new URL('../..', import.meta.url))
const bundle = async (contents, format) => (await build({
  stdin: { contents, resolveDir: pluginDir },
  bundle: true, format, platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})).outputFiles[0].text

const styles = { exports: {} }
runInNewContext(await bundle("export { SHELL_CSS, botOwnCss } from './src/client/styles.js'", 'cjs'), {
  module: styles, exports: styles.exports, require: () => ({ createContext: () => ({}) }),
})
const { SHELL_CSS, botOwnCss } = styles.exports
const moduleScript = await bundle("import { pageTransition } from './src/client/page-transition.js'; window.pageTransition = pageTransition", 'iife')

async function launchBrowser() {
  const options = { headless: true, ...(process.env.BROWSER_EXECUTABLE_PATH ? { executablePath: process.env.BROWSER_EXECUTABLE_PATH } : {}) }
  try {
    return await chromium.launch(options)
  } catch (error) {
    if (process.env.BROWSER_EXECUTABLE_PATH) throw error
    return chromium.launch({ channel: 'chrome', headless: true }).catch(() => { throw error })
  }
}

const dialog = `<div class="bt-settings-layer"><div class="bt-settings">
  <nav class="bt-settings-nav"><button class="bt-settings-item" aria-current="page">Team</button></nav>
  <div class="bt-settings-main">
    <div class="bt-settings-head" data-parts=""><h2>Team</h2>
      <div class="bt-settings-head-end"><div class="bt-settings-actions"><button class="bt-soft bt-soft-sm">Open settings file</button></div></div></div>
    <nav class="bt-settings-anchors"><button class="bt-anchor" aria-current="location">Bots</button></nav>
    <div class="bt-settings-scroll bt-settings-page"><section style="height:120px">Bots</section></div>
  </div>
</div></div>`

test('a Settings page change keeps the old page up until the new one lands (#2618)', async (t) => {
  let browser
  try {
    browser = await launchBrowser()
  } catch (error) {
    if (!process.env.CI && /not found|doesn't exist|not installed/i.test(error.message)) {
      t.skip('Chromium or Chrome is required for the settings transition check')
      return
    }
    throw error
  }
  try {
    // The classic surface installs the sheet through botOwnCss; the rules must survive it.
    for (const [sheet, css] of [['shell', SHELL_CSS], ['classic', botOwnCss(SHELL_CSS)]]) {
      const page = await browser.newPage({ viewport: { width: 1200, height: 800 } })
      try {
        await page.setContent(`<style>${css}</style>${dialog}`)
        await page.addScriptTag({ content: moduleScript })
        const supported = await page.evaluate(() => typeof document.startViewTransition === 'function')
        if (!supported) { t.skip('this Chromium has no view transitions'); return }
        const held = await page.evaluate(async () => {
          window.moves = window.pageTransition(document)
          const main = document.querySelector('.bt-settings-main')
          window.moves.start(() => {
            main.querySelector('.bt-settings-anchors').remove()
            main.querySelector('.bt-settings-head').removeAttribute('data-parts')
            main.querySelector('h2').textContent = 'Chief'
            main.querySelector('.bt-settings-head').insertAdjacentHTML('afterbegin', '<button class="bt-icon-btn" aria-label="Back to Bots"></button>')
            main.querySelector('.bt-settings-page').outerHTML = '<div class="bt-settings-scroll bt-settings-page"><div data-page-loading="">Loading…</div></div>'
          })
          for (let tries = 0; tries < 50 && !main.querySelector('[data-page-loading]'); tries += 1) await new Promise(resolve => setTimeout(resolve, 10))
          window.moves.land('in', main)
          return window.moves.pending()
        })
        assert.equal(held, true, `${sheet}: the old page waits while the new one loads its code`)
        const motion = await page.evaluate(async () => {
          document.querySelector('[data-page-loading]').outerHTML = '<section style="height:300px">Chief</section>'
          await new Promise(resolve => setTimeout(resolve, 0))
          const pending = window.moves.pending()
          for (let frames = 0; frames < 30 && !document.getAnimations().some(a => a.effect?.pseudoElement); frames += 1) await new Promise(requestAnimationFrame)
          const root = document.documentElement
          const animations = document.getAnimations().filter(a => a.effect?.pseudoElement?.startsWith('::view-transition'))
          for (const animation of animations) { animation.pause(); animation.currentTime = 0 }
          const opacity = pseudo => getComputedStyle(root, pseudo).opacity
          const result = {
            pending,
            moving: root.classList.contains('bt-page-move'),
            way: root.getAttribute('data-bt-page-move'),
            names: [...new Set(animations.map(a => `${a.effect.pseudoElement} ${a.animationName ?? ''}`.trim()))].sort(),
            oldPage: opacity('::view-transition-old(bt-set-page)'),
            newPage: opacity('::view-transition-new(bt-set-page)'),
            title: [opacity('::view-transition-old(bt-set-title)'), opacity('::view-transition-new(bt-set-title)')],
          }
          for (const animation of animations) animation.finish()
          for (let frames = 0; frames < 10 && root.classList.contains('bt-page-move'); frames += 1) await new Promise(requestAnimationFrame)
          result.after = root.classList.contains('bt-page-move') || root.hasAttribute('data-bt-page-move')
          return result
        })
        assert.equal(motion.pending, false, sheet)
        assert.equal(motion.moving, true, sheet)
        assert.equal(motion.way, 'in', sheet)
        for (const name of [
          '::view-transition-new(bt-set-page) bt-vt-from',
          '::view-transition-old(bt-set-page) bt-vt-to',
          '::view-transition-old(bt-set-tabs) bt-vt-out',
          '::view-transition-new(bt-set-back) bt-fade',
          '::view-transition-old(bt-set-title) bt-vt-out',
          '::view-transition-new(bt-set-title) bt-fade',
        ]) assert.ok(motion.names.includes(name), `${sheet}: ${name} in ${motion.names.join(', ')}`)
        // The first frame still shows the whole old page: never an empty pane.
        assert.equal(motion.oldPage, '1', sheet)
        assert.equal(motion.newPage, '0', sheet)
        assert.deepEqual(motion.title, ['1', '0'], sheet)
        assert.equal(motion.after, false, `${sheet}: the root lets go once the change is done`)
      } finally { await page.close() }
    }
  } finally { await browser.close() }
})
