import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

// The client module imports the icon set (a React module) and the interface copy; bundle
// it with a React stand-in, as the composer's own client tests do.
const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/client/command-actions.js', import.meta.url))],
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react'],
})
const module = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module, exports: module.exports,
  require: name => (name === 'react' ? { createElement: () => null } : {}),
})
const { installCommandActions, commandEntries, NEW_PART, SCHEDULED_TASK } = module.exports

const bot = { id: 'a', name: 'A', sessionId: 'a-current' }
const room = { id: 'r1', name: 'G', members: ['a'], admin: 'a' }
const rosterOf = () => ({
  getSnapshot: () => ({
    byId: { a: bot, 'a-current': bot, 'a-part': bot },
    roomsById: { r1: room, 'r1-part': room },
  }),
})

const calls = []
const actions = {
  openSettings: (...args) => calls.push(['settings', ...args]),
  composeGoal: id => calls.push(['goal', id]),
  newPart: async (...args) => { calls.push(['newPart', ...args]); return { sessionId: 'a-next' } },
}

test('the scheduled-task action exists for a Bot chat and a group chat, and for nothing else', () => {
  const { contributions, decorations } = commandEntries({ roster: rosterOf(), actions })
  assert.equal(contributions.length, 2)
  assert.equal(decorations.length, 1)
  const schedule = contributions.find(item => item.name === SCHEDULED_TASK)
  assert.ok(schedule)
  assert.equal(schedule.available({ sessionId: 'a-current' }), true)
  assert.equal(schedule.available({ sessionId: 'a-part' }), true)
  assert.equal(schedule.available({ sessionId: 'r1' }), true)
  assert.equal(schedule.available({ sessionId: 'r1-part' }), true)
  assert.equal(schedule.available({ sessionId: 'plain-dsh-agent' }), false)
  assert.equal(typeof schedule.label(), 'string')
  assert.equal(typeof schedule.description(), 'string')
})

test('picking the scheduled-task action opens this chat\u2019s scheduled tasks', () => {
  calls.length = 0
  const { contributions } = commandEntries({ roster: rosterOf(), actions })
  const schedule = contributions.find(item => item.name === SCHEDULED_TASK)
  schedule.ui.run({ sessionId: 'a-current' })
  schedule.ui.run({ sessionId: 'r1' })
  assert.deepEqual(calls, [['settings', 'schedules', 'bot:a'], ['settings', 'schedules', 'room:r1']])
})

test('the new-part action exists only on a Bot DM current part and starts a clean manual part', async () => {
  const localCalls = []
  const localActions = {
    ...actions,
    newPart: async (botId, sid, options) => {
      localCalls.push(['newPart', botId, sid, options ? { ...options } : undefined])
      return { sessionId: 'a-next' }
    },
  }
  const { contributions } = commandEntries({ roster: rosterOf(), actions: localActions })
  const nextPart = contributions.find(item => item.name === NEW_PART)
  assert.ok(nextPart)
  assert.equal(nextPart.available({ sessionId: 'a-current' }), true)
  assert.equal(nextPart.available({ sessionId: 'a-part' }), false, 'older part must not offer /new-part')
  assert.equal(nextPart.available({ sessionId: 'a' }), false, 'non-current id must not offer /new-part')
  assert.equal(nextPart.available({ sessionId: 'r1' }), false, 'group chat must not offer /new-part')
  assert.equal(nextPart.available({ sessionId: 'r1-part' }), false)
  assert.equal(nextPart.available({ sessionId: 'plain-dsh-agent' }), false)
  assert.equal(nextPart.label(), 'Start a new part')
  assert.equal(nextPart.description(), 'Start a clean conversation part; earlier messages stay searchable')

  const result = await nextPart.ui.run({ sessionId: 'a-current' })
  assert.deepEqual(result, { sessionId: 'a-next' })
  assert.deepEqual(localCalls, [['newPart', 'a', 'a-current', { manual: true, clean: true }]])

  // Absent newPart action hides /new-part cleanly.
  const withoutAction = commandEntries({ roster: rosterOf(), actions: { openSettings: actions.openSettings, composeGoal: actions.composeGoal } })
  const hidden = withoutAction.contributions.find(item => item.name === NEW_PART)
  assert.equal(hidden.available({ sessionId: 'a-current' }), false)
})

test('a bare /goal in a group chat opens the group goal, and a Bot chat is left to the host', () => {
  calls.length = 0
  const { decorations } = commandEntries({ roster: rosterOf(), actions })
  const [goal] = decorations
  assert.equal(goal.name, 'goal')
  assert.equal(goal.available({ sessionId: 'r1' }), true)
  assert.equal(goal.available({ sessionId: 'r1-part' }), true)
  assert.equal(goal.available({ sessionId: 'a-current' }), false)
  goal.ui.run({ sessionId: 'r1' })
  assert.deepEqual(calls, [['goal', 'r1']])
})

test('the install registers contributions and decoration with the command surface and guards async rejections', async () => {
  const registrations = []
  const registeredEntries = new Map()
  const ctx = {
    inject(services, callback) {
      assert.equal(services.length, 1)
      assert.equal(services[0], 'commandUi')
      const scope = {
        effect: execute => execute(),
        commandUi: {
          register: contribution => { registrations.push(['register', contribution.name]); registeredEntries.set(contribution.name, contribution); return () => {} },
          decorate: decoration => { registrations.push(['decorate', decoration.name]); return () => {} },
        },
      }
      callback(scope)
      return { dispose() {} }
    },
  }
  const notices = []
  const failingActions = {
    ...actions,
    notice: message => notices.push(message),
    newPart: async () => { throw new Error('Wait for the current turn to finish before starting a new part') },
  }
  installCommandActions(ctx, { roster: rosterOf(), actions: failingActions })
  assert.deepEqual(registrations, [['register', 'scheduled-task'], ['register', 'new-part'], ['decorate', 'goal']])
  assert.equal('aliases' in registeredEntries.get('new-part'), false, 'plugin commandUi.register must not receive desktop-only aliases field')
  // Calling the wrapped plugin action surfaces the host error via actions.notice and swallows async rejection cleanly.
  registeredEntries.get('new-part').ui.run({ sessionId: 'a-current' })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(notices, ['Wait for the current turn to finish before starting a new part'])
})

test('both READMEs document every DS Bot action in the `/` menu', async () => {
  const { readFile } = await import('node:fs/promises')
  const { contributions, decorations } = commandEntries({ roster: rosterOf(), actions })
  const names = [...contributions, ...decorations].map(item => `\`/${item.name}\``)
  for (const file of ['../../README.md', '../../README.zh.md']) {
    const text = await readFile(new URL(file, import.meta.url), 'utf8')
    for (const name of names) assert.ok(text.includes(name), `${file.slice(6)} must document ${name}`)
  }
})
