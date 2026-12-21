import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { chromium } from 'playwright-core'
import { CONVERSATION_CSS, SHELL_CSS } from '../../src/client/styles.js'
// This static sheet is exported beside React view code that needs a UI host.
const userMessage = readFileSync(new URL('../../src/client/user-message.js', import.meta.url), 'utf8')
const USER_MESSAGE_CSS = userMessage.match(/^export const USER_MESSAGE_CSS = `([^`]+)`/m)?.[1]
assert.ok(USER_MESSAGE_CSS, 'the user message CSS is available')

function message(id, { reactions = false } = {}) {
  return `<div class="bt-msg" id="${id}"><div class="bt-msg-line">
    <div class="bt-bubble" data-text-interaction-source>Message ${id}.${id === 'tall'
      ? '<a id="edge-link" href="#visited">Edge link</a><span id="edge-text">Selectable text at the right edge</span>'
      : ''}</div>
    <div class="bt-tools"><button class="bt-tool">React</button><button class="bt-tool" id="${id}-reply">Reply</button><button class="bt-tool">More</button></div>
  </div>${reactions ? '<div class="bt-reacts"><button class="bt-react">★</button></div>' : ''}</div>`
}

function page(layout, { reactions = false, width = '.8' } = {}) {
  return `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">
  <style>${SHELL_CSS}${CONVERSATION_CSS}${USER_MESSAGE_CSS}
  body { margin: 0; --bt-msg-w:${width} }
  main { width:min(960px, calc(100% - 48px)); margin:24px auto }
  #tall .bt-bubble { position:relative; width:768px; height:736px }
  body[data-bt-layout=flat] #tall .bt-bubble { width:100% }
  #edge-link { position:absolute; right:1px; bottom:6px }
  #edge-text { position:absolute; right:1px; bottom:32px }
  /* Measure the hover hit region without the fade masking a missed sample. */
  .bt-tools, .bt-utools { transition:none }
  </style>
  <body data-bt-layout="${layout}"><main>
    <div class="bt-astack">${message('previous')}${message('tall', { reactions })}${layout === 'flat' ? '' : '<div class="bt-utime">1:40</div>'}</div>
    <div class="bt-astack">${message('next')}</div>
    <div class="bt-umsg"><div class="bt-ustack"><div class="bt-ubody">User message</div><div class="bt-utime">1:41</div></div>
    <div class="bt-utools"><button>Copy</button></div></div>
  </main></body>`
}

const center = box => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 })
const bottom = box => box.y + box.height
const right = box => box.x + box.width
const moveAway = tab => tab.mouse.move(2, 2)

async function at(tab, x, y) {
  await tab.mouse.move(x, y)
  return tab.evaluate(({ x, y }) => {
    const tools = id => {
      const style = getComputedStyle(document.querySelector(`#${id} .bt-tools`))
      return style.display !== 'none' && style.visibility === 'visible'
    }
    const hit = document.elementFromPoint(x, y)
    return {
      x, y, hit: hit?.id || hit?.className || hit?.tagName,
      messageHovered: document.querySelector('#tall').matches(':hover'),
      timestampHovered: document.querySelector('.bt-astack > .bt-utime')?.matches(':hover') ?? false,
      toolVisible: tools('tall'), earlierVisible: tools('previous'), nextVisible: tools('next'),
    }
  }, { x, y })
}

async function sweep(tab, from, to, steps) {
  const samples = []
  for (let index = 0; index <= steps; index++) {
    const fraction = index / steps
    samples.push(await at(tab, from.x + (to.x - from.x) * fraction, from.y + (to.y - from.y) * fraction))
  }
  return samples
}

async function layoutProbe(tab, layout) {
  await tab.setContent(page(layout))
  await moveAway(tab)
  const bubble = await tab.locator('#tall .bt-bubble').boundingBox()
  const row = await tab.locator('#tall').boundingBox()
  const reply = await tab.locator('#tall-reply').boundingBox()
  const target = center(reply)
  const result = { geometry: { bubble, row, reply } }
  if (layout === 'bubble') {
    result.diagonals = []
    for (const height of [.08, .5, .91]) {
      await moveAway(tab)
      result.diagonals.push(await sweep(tab, { x: right(bubble) - 20, y: bubble.y + height * bubble.height }, target, 12))
    }
    await moveAway(tab)
    const timestamp = await tab.locator('.bt-astack > .bt-utime').boundingBox()
    result.geometry.timestamp = timestamp
    const timeCenter = center(timestamp)
    result.timestamp = [
      ...await sweep(tab, { x: timeCenter.x, y: bottom(bubble) - 2 }, timeCenter, 12),
      ...await sweep(tab, timeCenter, { x: timeCenter.x, y: bottom(bubble) - 2 }, 12),
      ...await sweep(tab, { x: timeCenter.x, y: bottom(bubble) - 2 }, target, 24),
    ]
    await moveAway(tab)
    result.coldGutter = await at(tab, right(bubble) + 25, bubble.y + 60)
    await at(tab, right(bubble) - 4, bubble.y + 60)
    result.beyondGutter = await at(tab, right(bubble) + 83, bubble.y + 60)
  } else {
    result.gap = await sweep(tab, { x: target.x, y: bottom(row) - 3 }, { x: target.x, y: reply.y + 4 }, 20)
    await moveAway(tab)
    result.diagonalGap = await sweep(tab, { x: target.x - 12, y: bottom(row) - 3 }, { x: target.x, y: reply.y + 4 }, 20)
  }
  return result
}

async function interactionProbe(tab) {
  await tab.setContent(page('bubble', { reactions: true }))
  const pointOf = async selector => center(await tab.locator(selector).boundingBox())
  const bubble = await tab.locator('#tall .bt-bubble').boundingBox()
  const link = await tab.locator('#edge-link').boundingBox()
  const linkPoint = { x: right(link) - 1, y: center(link).y }
  await at(tab, right(bubble) - 12, center(link).y)
  const edge = await at(tab, linkPoint.x, linkPoint.y)
  await tab.mouse.click(linkPoint.x, linkPoint.y)
  const edgeLinkClicked = await tab.evaluate(() => location.hash === '#visited')
  const text = await tab.locator('#edge-text').boundingBox()
  const { y } = center(text)
  await tab.mouse.move(right(text) - 2, y)
  await tab.mouse.down()
  await tab.mouse.move(text.x + 3, y, { steps: 12 })
  await tab.mouse.up()
  const selection = await tab.evaluate(() => ({
    text: getSelection().toString(),
    startsInBubble: document.querySelector('#tall .bt-bubble').contains(getSelection().anchorNode),
    endsInBubble: document.querySelector('#tall .bt-bubble').contains(getSelection().focusNode),
  }))
  await tab.evaluate(() => { getSelection().removeAllRanges(); document.activeElement.blur(); location.hash = '' })
  const reactionPoint = await pointOf('.bt-react')
  const reaction = await at(tab, reactionPoint.x, reactionPoint.y)
  const nextPoint = await pointOf('#next .bt-bubble')
  const next = await at(tab, nextPoint.x, nextPoint.y)
  const previousPoint = await pointOf('#previous .bt-bubble')
  const previous = await at(tab, previousPoint.x, previousPoint.y)
  const userPoint = await pointOf('.bt-ubody')
  await at(tab, userPoint.x, userPoint.y)
  const user = await tab.evaluate(() => ({
    sideToolbar: Boolean(document.querySelector('.bt-umsg .bt-tools')),
    copyVisible: getComputedStyle(document.querySelector('.bt-utools')).visibility === 'visible',
  }))
  await moveAway(tab)
  await tab.locator('main').evaluate(main => {
    main.classList.add('bt-exchange')
    main.style.animation = 'none'
  })
  await at(tab, right(bubble) - 12, bubble.y + 60)
  const exchangeGutter = await at(tab, right(bubble) + 25, bubble.y + 60)
  return { edge, edgeLinkClicked, selection, reaction, next, previous, user, exchangeGutter }
}

async function widthProbe(browser, viewportWidth, touch) {
  const tab = await browser.newPage({ viewport: { width: viewportWidth, height: 1050 }, isMobile: touch, hasTouch: touch })
  try {
    await tab.setContent(page('bubble', { width: '1' }))
    const row = await tab.locator('#tall').boundingBox()
    const flow = await tab.locator('main').boundingBox()
    const reply = await tab.locator('#tall-reply').boundingBox()
    const media = await tab.evaluate(() => ({
      hover: matchMedia('(hover:hover)').matches,
      narrow: matchMedia('(max-width:640px)').matches,
      pageWidth: document.documentElement.scrollWidth,
    }))
    const target = center(reply)
    let crossing
    if (touch) {
      await tab.locator('#tall .bt-tools').evaluate(tools => { tools.dataset.open = '' })
      crossing = await tab.locator('#tall .bt-tools').evaluate(tools => getComputedStyle(tools).visibility === 'visible')
    } else {
      crossing = await sweep(tab, { x: target.x, y: bottom(row) - 3 }, target, 40)
    }
    return { row, flow, reply, media, crossing }
  } finally {
    await tab.close()
  }
}

test('message hover tools follow the pointer across their geometry without stealing adjacent input', async (t) => {
  const executablePath = process.env.BROWSER_EXECUTABLE_PATH
  let browser
  try {
    browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) })
      .catch(error => { if (executablePath) throw error; return chromium.launch({ channel: 'chrome', headless: true }).catch(() => { throw error }) })
  } catch (error) {
    if (!process.env.CI && !executablePath && /not found|doesn't exist|not installed/i.test(error.message)) {
      t.skip('Chromium or Chrome is required for message hover geometry')
      return
    }
    throw error
  }
  try {
    const tab = await browser.newPage({ viewport: { width: 1100, height: 1000 } })
    const evidence = {
      chromium: browser.version(),
      wideBubble: await layoutProbe(tab, 'bubble'),
      flat: await layoutProbe(tab, 'flat'),
      interactions: await interactionProbe(tab),
      narrowMouse: await widthProbe(browser, 620, false),
      wideTouch: await widthProbe(browser, 800, true),
      narrowTouch: await widthProbe(browser, 390, true),
    }
    if (process.env.HOVER_PROBE_OUTPUT) writeFileSync(process.env.HOVER_PROBE_OUTPUT, JSON.stringify(evidence, null, 2) + '\n')

    const { wideBubble, flat, interactions, narrowMouse, wideTouch, narrowTouch } = evidence
    const dropped = samples => samples.filter(sample => !sample.toolVisible).length
    assert.deepEqual({
      diagonals: wideBubble.diagonals.map(dropped),
      timestamp: dropped(wideBubble.timestamp),
      flat: [dropped(flat.gap), dropped(flat.diagonalGap)],
      narrow: dropped(narrowMouse.crossing),
    }, { diagonals: [0, 0, 0], timestamp: 0, flat: [0, 0], narrow: 0 })
    assert.ok(wideBubble.timestamp.some(sample => sample.timestampHovered), 'the route really crosses the timestamp')
    assert.ok(wideBubble.timestamp.every(sample => !sample.earlierVisible), 'the timestamp belongs only to the last bubble')
    assert.equal(wideBubble.coldGutter.toolVisible, false)
    assert.equal(wideBubble.beyondGutter.toolVisible, false)
    assert.equal(interactions.edge.hit, 'edge-link')
    assert.equal(interactions.edgeLinkClicked, true)
    assert.match(interactions.selection.text, /Selectable text/)
    assert.equal(interactions.selection.startsInBubble && interactions.selection.endsInBubble, true)
    assert.equal(interactions.reaction.hit, 'bt-react')
    assert.deepEqual([interactions.next.toolVisible, interactions.next.nextVisible], [false, true])
    assert.deepEqual([interactions.previous.toolVisible, interactions.previous.earlierVisible], [false, true])
    assert.deepEqual(interactions.user, { sideToolbar: false, copyVisible: true })
    assert.equal(interactions.exchangeGutter.messageHovered, false, 'the exchange hides its tools and their gutter')
    assert.equal(narrowMouse.media.narrow, true)
    for (const [sample, viewportWidth] of [[wideTouch, 800], [narrowTouch, 390]]) {
      assert.equal(sample.media.hover, false)
      assert.equal(sample.media.pageWidth, viewportWidth)
      assert.equal(sample.row.width, sample.flow.width, 'touch retains the full configured bubble width')
      assert.equal(sample.crossing, true)
    }
  } finally {
    await browser.close()
  }
})
