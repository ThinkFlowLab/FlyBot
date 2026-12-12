import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))

const { outputFiles } = await build({
  stdin: { contents: "export * from './src/client/bot-status.js'", resolveDir: PLUGIN },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})

// The clock's subscribe is driven by hand, with timers the test counts.
const stores = []
const timers = new Map()
let nextTimer = 1
const react = {
  createContext: initial => ({ value: initial, Provider: ({ children }) => children }),
  useContext: ctx => ctx.value,
  useSyncExternalStore: (subscribe, getSnapshot) => { stores.push(subscribe); return getSnapshot() },
  createElement: (type, props, ...children) => ({ type, props: { ...props, children } }), Fragment: Symbol('Fragment'),
  useEffect() {}, useLayoutEffect() {}, useState: initial => [initial, () => {}], useCallback: fn => fn,
  useMemo: make => make(), useRef: current => ({ current }), useId: () => 'id',
}
const module = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module, exports: module.exports, window: { innerWidth: 1280 }, Date,
  document: { body: {}, documentElement: { hasAttribute: () => false }, querySelector: () => null },
  setInterval: (fn) => { const id = nextTimer++; timers.set(id, fn); return id },
  clearInterval: id => timers.delete(id),
  require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: child => child } : {}),
})
const { minutesLabel, useMinuteNow, waitText } = module.exports
// The bundle runs in its own realm; plain copies compare by value.
const statusFacts = (...args) => JSON.parse(JSON.stringify(module.exports.statusFacts(...args)))

const MIN = 60_000
const bots = [{ id: 'lead', name: 'Lead' }, { id: 'coder', name: 'Coder' }, { id: 'review', name: 'Reviewer' }]
const rooms = [{ id: 'r1', name: 'Launch' }]
const rosterOf = (items = []) => ({
  bots, rooms,
  byId: Object.fromEntries(bots.map(bot => [bot.id, bot])),
  roomsById: Object.fromEntries(rooms.map(room => [room.id, room])),
  inbox: { count: items.length, items },
})

test('minutesLabel reads minutes and hours, and nothing without a time', () => {
  const now = 10 * 60 * MIN
  assert.equal(minutesLabel(undefined, now), '')
  assert.equal(minutesLabel(Number.NaN, now), '')
  assert.equal(minutesLabel(now - 30_000, now), '')
  assert.equal(minutesLabel(now - 4 * MIN - 10_000, now), '4m')
  assert.equal(minutesLabel(now - 65 * MIN, now), '1h 5m')
  assert.equal(minutesLabel(now - 120 * MIN, now), '2h')
  assert.equal(minutesLabel(now + MIN, now), '')
})

test('every row shares one minute timer that stops with the last row', () => {
  stores.length = 0
  useMinuteNow()
  useMinuteNow()
  const offs = stores.map(subscribe => subscribe(() => {}))
  assert.equal(timers.size, 1)
  offs[0]()
  assert.equal(timers.size, 1)
  offs[1]()
  assert.equal(timers.size, 0)
})

test('status facts come approval, group work, waits, then whom the work is for', () => {
  const lead = bots[0]
  const roster = rosterOf([{ id: 'approval:a1', kind: 'approval', group: 'decide', botId: 'lead', at: 100 }])
  const waiting = { waits: [{ id: 'w1', to: 'coder', name: 'old', at: 200 }, { id: 'w2', room: 'r1' }], for: ['review'] }
  const idle = statusFacts(lead, { rooms: [], waiting }, roster)
  assert.deepEqual(idle.map(fact => fact.kind), ['approval', 'wait', 'wait', 'for'])
  assert.deepEqual(idle[0], { kind: 'approval', text: 'Waiting for your approval', at: 100 })
  assert.deepEqual(idle[1], { kind: 'wait', text: 'Waiting for Coder to hand back', name: 'Coder', botId: 'coder', at: 200 })
  // A wait without its own time leaves the duration out.
  assert.deepEqual(idle[2], { kind: 'wait', text: 'Waiting for Launch to hand back', name: 'Launch', roomId: 'r1' })
  assert.deepEqual(idle[3], { kind: 'for', text: 'For Reviewer' })

  const away = statusFacts(lead, { rooms: [{ roomId: 'r1', tool: 'bash', since: 300 }], waiting }, roster)
  assert.deepEqual(away.map(fact => fact.kind), ['approval', 'away', 'for'])
  assert.equal(away[1].at, 300)
  assert.match(away[1].text, /^Launch · .+…$/)

  const running = statusFacts(lead, { rooms: [{ roomId: 'r1', tool: 'bash' }], waiting }, roster, { running: true })
  assert.deepEqual(running.map(fact => fact.kind), ['approval', 'for'])
})

test('a deferred item counts as an approval only when it asks the user to decide', () => {
  const lead = bots[0]
  const fix = statusFacts(lead, {}, rosterOf([{ id: 'blocked:lead', kind: 'blocked', group: 'fix', botId: 'lead', at: 1 }]))
  assert.deepEqual(fix, [])
  const task = statusFacts(lead, {}, rosterOf([{ id: 'approval:a2', kind: 'approval', group: 'decide', botId: 'lead', taskId: 't1', at: 1 }]))
  assert.deepEqual(task.map(fact => fact.kind), ['approval'])
})

test('wait names join once each, and a wait without a known name is left out', () => {
  assert.equal(waitText([]), '')
  assert.equal(waitText(['Coder', 'Launch', 'Coder']), 'Waiting for Coder and Launch to hand back')
  const facts = statusFacts(bots[0], { waiting: { waits: [{ id: 'w3', to: 'gone' }] } }, rosterOf())
  assert.deepEqual(facts, [])
})
