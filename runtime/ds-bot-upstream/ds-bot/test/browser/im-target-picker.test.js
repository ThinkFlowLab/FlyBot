import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

const { outputFiles } = await build({
  stdin: {
    resolveDir: fileURLToPath(new URL('../..', import.meta.url)),
    contents: `
      import { createElement as h, useState } from 'react'
      import { createRoot } from 'react-dom/client'
      import { ImPage, IM_CSS } from './src/client/im-page.js'
      import { MODEL_CSS } from './src/client/model-menu.js'
      import { SHELL_CSS, botOwnCss } from './src/client/styles.js'

      function Fixture({ size, edit }) {
        const bots = Array.from({ length: size }, (_, i) => ({ id: String(i + 1), name: 'Bot ' + String(i + 1).padStart(2, '0') }))
        const [connections, setConnections] = useState(edit ? [{
          id: 'example', platform: 'telegram', botId: '1', enabled: true,
          account: { name: 'Demo Telegram' }, paired: [], requests: [],
          chats: { sample: { kind: 'group', title: 'Example channel', target: null } },
        }] : [])
        const update = patch => setConnections(([conn]) => [{ ...conn, ...patch(conn) }])
        const actions = {
          imUpdate: async (_id, patch) => update(() => patch),
          imChat: async (_id, { chatKey, target }) => update(conn => ({
            chats: { ...conn.chats, [chatKey]: { ...conn.chats[chatKey], target } },
          })),
        }
        return h(ImPage, { roster: {
          bots, rooms: [{ id: 'ops', name: 'Ops Room' }], im: { platforms: ['telegram'], connections },
        }, actions })
      }

      const style = document.createElement('style')
      style.textContent = botOwnCss(SHELL_CSS) + MODEL_CSS + IM_CSS + '*{animation:none!important;transition:none!important}'
      document.head.append(style)
      const root = document.getElementById('root')
      createRoot(root).render(h(Fixture, { size: Number(root.dataset.size), edit: root.hasAttribute('data-edit') }))
    `,
  },
  bundle: true, format: 'iife', platform: 'browser', write: false, logLevel: 'silent',
})

test('the IM target picker scrolls and searches without losing selection or keyboard access', async (t) => {
  const executablePath = process.env.BROWSER_EXECUTABLE_PATH
  const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) })
  t.after(() => browser.close())
  const openSettings = async ({ size = 40, edit = false, reducedMotion = 'reduce' } = {}) => {
    const page = await browser.newPage({ viewport: { width: 886, height: 550 }, reducedMotion })
    page.setDefaultTimeout(3000)
    await page.setContent(`<div id="root" data-size="${size}" ${edit ? 'data-edit' : ''}></div>`)
    await page.addScriptTag({ content: outputFiles[0].text })
    await page.getByRole('button', { name: edit ? /Demo Telegram/ : 'Telegram' }).click()
    return page
  }

  await t.test('choose the last Bot in the Telegram setup list with the mouse', async () => {
    const page = await openSettings()
    try {
      const trigger = page.getByRole('button', { name: 'Talks to' })
      await trigger.click()
      const menu = page.getByRole('menu', { name: 'Talks to' })
      await menu.waitFor()
      const last = menu.getByRole('menuitemradio', { name: 'Bot 40' })
      assert.equal(await last.evaluate(node => node.getBoundingClientRect().top > innerHeight), true)
      const box = await menu.boundingBox()
      await page.mouse.move(box.x + box.width / 2, box.y + box.height - 24)
      await page.mouse.wheel(0, 5000)
      await page.waitForFunction(node => {
        const item = node.getBoundingClientRect()
        const popup = node.closest('[role="menu"]').getBoundingClientRect()
        return item.top >= popup.top && item.bottom <= popup.bottom
      }, await last.elementHandle(), { timeout: 1500 })
      await last.click()
      assert.equal((await trigger.innerText()).trim(), 'Bot 40')
    } finally { await page.close() }
  })

  await t.test('search and choose targets from connection and group bindings', async () => {
    const page = await openSettings({ edit: true })
    try {
      const trigger = page.getByRole('button', { name: 'Talks to' })
      await trigger.click()
      const menu = page.getByRole('menu', { name: 'Talks to' })
      const search = menu.getByRole('searchbox')
      await search.fill('nobody')
      await menu.getByRole('status').filter({ hasText: 'No matches' }).waitFor()
      await search.fill(' BOT 40 ')
      assert.equal(await menu.getByRole('menuitemradio').count(), 1)
      await search.press('ArrowDown')
      const choice = menu.getByRole('menuitemradio', { name: 'Bot 40' })
      assert.equal(await choice.evaluate(node => node === document.activeElement), true)
      await choice.press('Enter')
      await menu.waitFor({ state: 'hidden' })
      assert.equal((await trigger.innerText()).trim(), 'Bot 40')
      await trigger.click()
      assert.equal(await search.inputValue(), '')
      assert.equal(await menu.getByRole('menuitemradio', { name: 'Bot 40' }).getAttribute('aria-checked'), 'true')
      await search.press('Escape')
      await menu.waitFor({ state: 'hidden' })
      assert.equal(await trigger.evaluate(node => node === document.activeElement), true)

      const binding = page.getByRole('button', { name: 'Bound to' })
      await binding.click()
      const targets = page.getByRole('menu', { name: 'Bound to' })
      const filter = targets.getByRole('searchbox')
      await filter.fill('ops')
      assert.deepEqual(await targets.getByRole('menuitemradio').allTextContents(), ['Ops Room'])
      await targets.getByRole('menuitemradio', { name: 'Ops Room' }).click()
      await targets.waitFor({ state: 'hidden' })
      assert.equal((await binding.innerText()).trim(), 'Ops Room')
      await binding.click()
      await targets.getByRole('menuitemradio', { name: 'Not bound' }).click()
      assert.equal((await binding.innerText()).trim(), 'Not bound')
    } finally { await page.close() }
  })

  await t.test('keyboard reopening during the exit restores search focus and resets the list scroll', async () => {
    const page = await openSettings({ reducedMotion: 'no-preference' })
    try {
      const trigger = page.getByRole('button', { name: 'Talks to' })
      const menu = page.getByRole('menu', { name: 'Talks to' })
      const search = menu.getByRole('searchbox')
      const list = menu.locator('.bt-model-scroll')
      await trigger.focus()
      await page.keyboard.press('Enter')
      await search.waitFor()
      assert.equal(await search.evaluate(input => input === document.activeElement), true)
      await page.keyboard.type('Bot')
      assert.equal(await search.inputValue(), 'Bot')
      const box = await list.boundingBox()
      await page.mouse.move(box.x + box.width / 2, box.y + box.height - 20)
      await page.mouse.wheel(0, 620)
      await page.waitForFunction(node => node.scrollTop > 0, await list.elementHandle())

      // Keep the exit timer from unmounting the input before the keyboard reopens it.
      const time = Date.now()
      await page.clock.install({ time })
      await page.clock.pauseAt(time + 1000)
      const original = await search.elementHandle()
      await page.keyboard.press('Escape')
      assert.equal(await menu.getAttribute('data-leaving'), 'true')
      assert.equal(await trigger.evaluate(button => button === document.activeElement), true)
      await page.keyboard.press('Enter')
      assert.equal(await trigger.getAttribute('aria-expanded'), 'true')
      assert.equal(await search.evaluate((input, retained) => input === retained, original), true)
      assert.equal(await search.inputValue(), '')
      assert.equal(await search.evaluate(input => input === document.activeElement), true)
      assert.equal(await list.evaluate(node => node.scrollTop), 0)
      assert.equal(await menu.getByRole('menuitemradio', { name: 'Bot 01' }).getAttribute('aria-checked'), 'true')
      await page.keyboard.type('Bot 20')
      assert.equal(await search.inputValue(), 'Bot 20')
      assert.deepEqual(await menu.getByRole('menuitemradio').allTextContents(), ['Bot 20'])
    } finally { await page.close() }
  })

  await t.test('search keeps Home, End and IME keys while arrows still navigate choices', async () => {
    const page = await openSettings()
    try {
      await page.getByRole('button', { name: 'Talks to' }).click()
      const menu = page.getByRole('menu', { name: 'Talks to' })
      const search = menu.getByRole('searchbox')
      await search.fill('Bot 0')
      const keys = await search.evaluateHandle(input => {
        const observed = []
        input.addEventListener('keydown', event => observed.push(event))
        return observed
      })
      for (const key of ['Home', 'End']) {
        await search.press(key)
        assert.equal(await search.evaluate(input => input === document.activeElement), true)
      }
      assert.deepEqual(await keys.evaluate(events => events.map(event => [event.key, event.defaultPrevented])), [
        ['Home', false], ['End', false],
      ])

      // Cover both composition signals without requiring an installed OS input method.
      for (const [isComposing, keyCode] of [[true, 0], [false, 229]]) {
        for (const key of ['ArrowDown', 'ArrowUp']) {
          const result = await search.evaluate((input, init) => {
            const event = new KeyboardEvent('keydown', { key: init.key, isComposing: init.isComposing, bubbles: true, cancelable: true })
            Object.defineProperty(event, 'keyCode', { value: init.keyCode })
            input.dispatchEvent(event)
            return [input === document.activeElement, event.defaultPrevented]
          }, { key, isComposing, keyCode })
          assert.deepEqual(result, [true, false])
        }
      }

      await search.press('ArrowDown')
      const first = menu.getByRole('menuitemradio', { name: 'Bot 01' })
      const last = menu.getByRole('menuitemradio', { name: 'Bot 09' })
      const focused = choice => choice.evaluate(button => button === document.activeElement)
      assert.equal(await focused(first), true)
      await first.press('End')
      assert.equal(await focused(last), true)
      await last.press('Home')
      assert.equal(await focused(first), true)
      await search.press('ArrowUp')
      assert.equal(await focused(last), true)
    } finally { await page.close() }
  })

  await t.test('a single Bot stays selectable and an empty list has a status', async () => {
    for (const size of [1, 0]) {
      const page = await openSettings({ size })
      try {
        await page.getByRole('button', { name: 'Talks to' }).click()
        const menu = page.getByRole('menu', { name: 'Talks to' })
        await menu.waitFor()
        assert.equal(await menu.getByRole('searchbox').count(), 0)
        if (size === 1) await menu.getByRole('menuitemradio', { name: 'Bot 01' }).click()
        else await menu.getByRole('status').filter({ hasText: 'No matches' }).waitFor()
      } finally { await page.close() }
    }
  })
})
