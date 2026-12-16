import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PAGE_MOVE, PAGE_MOVING, pageMove, pageTransition } from '../src/client/page-transition.js'

const place = (key, nav, navIndex, depth = 0, tab = -1) => ({ key, nav, navIndex, depth, tab })

test('a Settings page change goes in, out, along the rail or along the tabs', () => {
  const team = place('group:team', 'team', 5)
  assert.equal(pageMove(team, team), null)
  assert.equal(pageMove(null, team), null)
  assert.equal(pageMove(team, place('bots:b1', 'team', 5, 1)), 'in')
  assert.equal(pageMove(place('bots:b1', 'team', 5, 1), team), 'out')
  assert.equal(pageMove(team, place('appearance:', 'appearance', 3)), 'up')
  assert.equal(pageMove(team, place('group:connect', 'connect', 6)), 'down')
  // A Bot's page to another rail entry moves along the rail, not back out.
  assert.equal(pageMove(place('bots:b1', 'team', 5, 1), place('group:connect', 'connect', 6)), 'down')
  assert.equal(pageMove(place('general:', 'general', 2, 0, 0), place('shortcuts:', 'general', 2, 0, 1)), 'right')
  assert.equal(pageMove(place('shortcuts:', 'general', 2, 0, 1), place('general:', 'general', 2, 0, 0)), 'left')
  assert.equal(pageMove(place('bots:b1', 'team', 5, 1), place('bots:b2', 'team', 5, 1)), 'swap')
})

function fakeDocument({ transitions = true } = {}) {
  const classes = new Set()
  const attrs = new Map()
  const root = {
    classList: { add: name => classes.add(name), remove: name => classes.delete(name), contains: name => classes.has(name) },
    setAttribute: (name, value) => attrs.set(name, value),
    removeAttribute: name => attrs.delete(name),
    getAttribute: name => attrs.get(name) ?? null,
  }
  const started = []
  const doc = { documentElement: root }
  if (transitions) {
    doc.startViewTransition = (callback) => {
      let finish
      const record = { callback, skipped: false, done: null, finished: new Promise((resolve) => { finish = resolve }) }
      record.run = async () => {
        record.done = Promise.resolve(callback())
        await record.done
        finish()
      }
      started.push(record)
      return {
        ready: Promise.resolve(),
        updateCallbackDone: Promise.resolve(),
        finished: record.finished,
        skipTransition: () => { record.skipped = true },
      }
    }
  }
  return { doc, root, started }
}

test('without view transitions the page changes at once', () => {
  const { doc, root } = fakeDocument({ transitions: false })
  const moves = pageTransition(doc)
  let changed = 0
  moves.start(() => { changed += 1 })
  assert.equal(changed, 1)
  assert.equal(root.classList.contains(PAGE_MOVING), false)
  assert.equal(moves.pending(), false)
})

test('the old page holds until the new one lands, then the way it went is named', async () => {
  const { doc, root, started } = fakeDocument()
  const moves = pageTransition(doc)
  let changed = 0
  moves.start(() => { changed += 1 })
  assert.equal(root.classList.contains(PAGE_MOVING), true)
  assert.equal(changed, 0, 'the browser runs the change after it captures the old page')
  const run = started[0].run()
  assert.equal(changed, 1)
  assert.equal(moves.pending(), true)
  moves.land('in')
  assert.equal(root.getAttribute(PAGE_MOVE), 'in')
  assert.equal(moves.pending(), false)
  await run
  assert.equal(started[0].skipped, false)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(root.classList.contains(PAGE_MOVING), false)
  assert.equal(root.getAttribute(PAGE_MOVE), null)
})

test('a route change that keeps the page drops the transition', async () => {
  const { doc, started } = fakeDocument()
  const moves = pageTransition(doc)
  moves.start(() => {})
  const run = started[0].run()
  moves.land(null)
  await run
  assert.equal(started[0].skipped, true)
})

test('a newer change takes over one still waiting, and a lost landing lets go in time', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { doc, started } = fakeDocument()
  const moves = pageTransition(doc)
  moves.start(() => {})
  const first = started[0].run()
  moves.start(() => {})
  await first
  assert.equal(started[0].skipped, true)
  const second = started[1].run()
  assert.equal(moves.pending(), true)
  t.mock.timers.tick(300)
  await second
  assert.equal(started[1].skipped, true)
  assert.equal(moves.pending(), false)
})

test('a page that renders inside the change still lands it', async () => {
  const { doc, root, started } = fakeDocument()
  const moves = pageTransition(doc)
  moves.start(() => { moves.land('down') })
  assert.equal(moves.busy(), true)
  const run = started[0].run()
  assert.equal(root.getAttribute(PAGE_MOVE), 'down')
  assert.equal(moves.pending(), false)
  await run
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(moves.busy(), false)
  assert.equal(started[0].skipped, false)
})

test('a change taken over before it runs never routes, and closing stops the one under way', async () => {
  const { doc, root, started } = fakeDocument()
  const moves = pageTransition(doc)
  const routes = []
  moves.start(() => routes.push('b'))
  moves.start(() => routes.push('c'))
  await started[0].run()
  assert.deepEqual(routes, [], 'the older change does not route once a newer one starts')
  const second = started[1].run()
  assert.deepEqual(routes, ['c'])
  moves.land('down')
  await second
  moves.start(() => routes.push('d'))
  moves.cancel()
  assert.equal(root.classList.contains(PAGE_MOVING), false)
  assert.equal(moves.busy(), false)
  await started[2].run()
  assert.deepEqual(routes, ['c'], 'a change cancelled before it runs never routes')
  assert.equal(started[2].skipped, true)
})
