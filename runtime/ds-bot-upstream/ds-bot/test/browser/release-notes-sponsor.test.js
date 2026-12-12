import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import { RELEASE_NOTES } from '../../src/shared/release-notes.js'

const entry = RELEASE_NOTES.find(r => r.version === '0.4.10')
const zh = entry.notes.zh
assert.equal(zh.items.length, 13, 'fixture is the real v0.4.10 13-item release')
assert.ok(zh.sponsor, 'v0.4.10 carries the ModelGo sponsor')

const PLUGIN = fileURLToPath(new URL('../..', import.meta.url))

// Render the REAL ReleaseNotesDialog (no hand-written fixtureHtml): the bundle
// imports release-notes-dialog.js + styles.js + ui/index.js from source, mounts
// with the real v0.4.10 data (13 items + ModelGo sponsor), and injects the real
// stylesheets. If production code moves the sponsor back inside .bt-rn-body or
// shrinks the dialog back to min(580px,...), the geometry assertions below fail.
let bundlePromise
const getBundle = () => (bundlePromise ??= build({
  stdin: {
    contents: `
      import React, { createElement as h } from 'react'
      import { createRoot } from 'react-dom/client'
      import { ReleaseNotesDialog } from './src/client/release-notes-dialog.js'
      import { RELEASE_NOTES } from './src/shared/release-notes.js'
      import { SHELL_CSS, botOwnCss } from './src/client/styles.js'
      import { UI_CSS } from './src/client/ui/index.js'

      const css = [
        ':root{--bt-main:#fff;--bt-ink:#111;--bt-ink-2:#444;--bt-ink-3:#777;--bt-line:#e5e5e5;--bt-line-2:#d4d4d4;--bt-accent:#2563eb;--bt-sidebar:#f5f5f5;--bt-card:#fff;--bt-hover:#eee;--bt-font:system-ui,sans-serif;--bt-btn-shadow:none;--bt-z-modal:100;--bt-z-console:90;--bt-z-console-child:95;--bt-z-palette:110;--bt-z-alert:120;--bt-z-lightbox:130;--bt-z-popover:80;--bt-z-coach:140}',
        'body[data-ds-dark-theme]{--bt-main:#1c1c1e;--bt-ink:#f5f5f7;--bt-ink-2:#c7c7cc;--bt-ink-3:#98989f;--bt-line:#333;--bt-line-2:#48484a;--bt-sidebar:#2c2c2e}',
        'body{margin:0}',
        botOwnCss(UI_CSS + SHELL_CSS),
        '*{animation:none!important;transition:none!important}',
      ].join('\\n')
      const style = document.createElement('style')
      style.textContent = css
      document.head.appendChild(style)

      window.__RN_ERRORS__ = []
      window.addEventListener('error', event => { window.__RN_ERRORS__.push(String(event.error?.message ?? event.message ?? 'error')) })

      createRoot(document.getElementById('root')).render(
        h(ReleaseNotesDialog, {
          current: '0.4.10',
          releases: RELEASE_NOTES,
          onClose: () => {},
          onSetupProvider: () => {},
        }),
      )
      window.__RN_RENDERED__ = true
    `,
    resolveDir: PLUGIN,
  },
  bundle: true,
  format: 'iife',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
}).then(({ outputFiles }) => outputFiles[0].text))

async function launchBrowser() {
  const options = {
    headless: true,
    ...(process.env.BROWSER_EXECUTABLE_PATH ? { executablePath: process.env.BROWSER_EXECUTABLE_PATH } : {}),
  }
  try {
    return await chromium.launch(options)
  } catch (error) {
    if (process.env.BROWSER_EXECUTABLE_PATH) throw error
    return chromium.launch({ channel: 'chrome', headless: true }).catch(() => { throw error })
  }
}

test('release-notes sponsor card is pinned above the footer and fully visible without scrolling (13 items, standard + 720px viewports)', async (t) => {
  let browser
  try {
    browser = await launchBrowser()
  } catch (error) {
    if (!process.env.CI && /not found|doesn't exist|not installed/i.test(error.message)) {
      t.skip('Chromium or Chrome is required for the release-notes sponsor geometry regression')
      return
    }
    throw error
  }
  const bundle = await getBundle()
  try {
    for (const viewport of [{ width: 1280, height: 900 }, { width: 1024, height: 720 }]) {
      const page = await browser.newPage({ viewport })
      const pageErrors = []
      page.on('pageerror', error => pageErrors.push(error))
      try {
        await page.setContent('<!doctype html><html><head></head><body><div id="root"></div></body></html>')
        await page.addScriptTag({ content: bundle })
        await page.waitForSelector('.bt-rn-dialog .bt-rn-sponsor', { timeout: 15000 })
        assert.deepEqual(pageErrors, [], 'real ReleaseNotesDialog must mount without page errors')
        const geo = await page.evaluate(() => {
          const rect = sel => {
            const el = document.querySelector(sel)
            const r = el.getBoundingClientRect()
            return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height }
          }
          const body = document.querySelector('.bt-rn-body')
          const sponsor = document.querySelector('.bt-rn-sponsor')
          const foot = document.querySelector('.bt-rn-dialog .bt-rn-foot')
          return {
            dialog: rect('.bt-rn-dialog'),
            body: rect('.bt-rn-body'),
            clientHeight: body.clientHeight,
            scrollHeight: body.scrollHeight,
            sponsor: rect('.bt-rn-sponsor'),
            foot: rect('.bt-rn-dialog .bt-rn-foot'),
            sponsorInBody: Boolean(document.querySelector('.bt-rn-body .bt-rn-sponsor')),
            sponsorClosestBodyIsNull: sponsor ? sponsor.closest('.bt-rn-body') === null : false,
            sponsorNextIsFoot: sponsor ? sponsor.nextElementSibling === foot : false,
            sponsorParentIsDialog: sponsor ? sponsor.parentElement === document.querySelector('.bt-rn-dialog') : false,
            itemCount: document.querySelectorAll('.bt-rn-body .bt-rn-item').length,
            viewport: { width: innerWidth, height: innerHeight },
          }
        })
        const label = `${viewport.width}x${viewport.height}`
        assert.equal(geo.itemCount, 13, `${label}: real dialog renders all 13 v0.4.10 items`)
        assert.equal(geo.sponsorInBody, false, `${label}: sponsor must not live inside the scrollable body`)
        assert.equal(geo.sponsorClosestBodyIsNull, true, `${label}: sponsor.closest('.bt-rn-body') must be null`)
        assert.equal(geo.sponsorNextIsFoot, true, `${label}: sponsor must sit immediately above .bt-rn-foot`)
        assert.equal(geo.sponsorParentIsDialog, true, `${label}: sponsor parent must be the dialog element`)
        // Fully inside the dialog and the viewport, above the footer, below the body — no overlap.
        assert.ok(geo.sponsor.bottom <= geo.dialog.bottom + 0.5, `${label}: sponsor bottom ${geo.sponsor.bottom} within dialog bottom ${geo.dialog.bottom}`)
        assert.ok(geo.sponsor.top >= 0 && geo.sponsor.bottom <= geo.viewport.height, `${label}: sponsor fully in viewport`)
        assert.ok(geo.sponsor.bottom <= geo.foot.top + 0.5, `${label}: sponsor clears footer (bottom ${geo.sponsor.bottom} <= foot top ${geo.foot.top})`)
        assert.ok(geo.sponsor.top >= geo.body.bottom - 0.5, `${label}: sponsor starts at/after body bottom (no overlap with list)`)
        assert.ok(geo.body.height >= 120, `${label}: body keeps a readable height (${geo.body.height}px)`)
        if (viewport.height === 720) {
          assert.ok(geo.scrollHeight > geo.clientHeight, `${label}: 13 items overflow the body so it stays scrollable (scroll ${geo.scrollHeight} > client ${geo.clientHeight})`)
        }
      } finally { await page.close() }
    }
  } finally { await browser.close() }
})
