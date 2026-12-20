import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

// The client module imports the icon set (a React module) and the interface copy; bundle
// it with a React stand-in, as the composer's own client tests do.
const { outputFiles } = await build({
  stdin: {
    contents: `export * from './command-actions.js'\nexport * from './new-part-source.js'\n`,
    resolveDir: fileURLToPath(new URL('../src/client', import.meta.url)),
  },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react'],
})
const module = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module, exports: module.exports,
  require: name => (name === 'react' ? { createElement: () => null } : {}),
})
const { installCommandActions, commandEntries, newPartSource, NEW_PART, SCHEDULED_TASK } = module.exports
const plain = value => JSON.parse(JSON.stringify(value))

const bot = { id: 'a', name: 'A', sessionId: 'a-current' }
const bot2 = { id: 'b', name: 'Code Reviewer', sessionId: 'b-current' }
const outsideBot = { id: 'c', name: 'Outside Bot', sessionId: 'c-current' }
const room = { id: 'r1', name: 'G', members: ['a', 'b'], admin: 'a' }
const rosterOf = () => ({
  getSnapshot: () => ({
    ready: true,
    bots: [bot, bot2, outsideBot],
    byId: { a: bot, 'a-current': bot, 'a-part': bot, b: bot2, 'b-current': bot2, c: outsideBot },
    roomsById: { r1: room, 'r1-part': room },
  }),
})

const calls = []
const actions = {
  openSettings: (...args) => calls.push(['settings', ...args]),
  composeGoal: id => calls.push(['goal', id]),
  newPart: async (...args) => { calls.push(['newPart', ...args]); return { sessionId: 'a-next' } },
  groupNewPart: async (roomId, options) => {
    calls.push(['groupNewPart', roomId, options])
    return {
      roomId,
      explicit: options?.botIds !== undefined,
      switched: [{ botId: 'a', name: 'A', sessionId: 'ga-next' }],
      alreadyClean: [],
      skipped: [],
    }
  },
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

test('the new-part action works on Bot DM current part and group chat current part', async () => {
  const localCalls = []
  const localNotices = []
  const localActions = {
    ...actions,
    notice: (text, options) => localNotices.push([text, options]),
    newPart: async (botId, sid, options) => {
      localCalls.push(['newPart', botId, sid, options ? { ...options } : undefined])
      return { sessionId: 'a-next' }
    },
    groupNewPart: async (roomId, options) => {
      localCalls.push(['groupNewPart', roomId, options ? { ...options } : undefined])
      return {
        roomId,
        explicit: false,
        switched: [{ botId: 'a', name: 'A', sessionId: 'ga-2' }],
        alreadyClean: [],
        skipped: [{ botId: 'b', name: 'Code Reviewer', reason: 'busy' }],
      }
    },
  }
  const { contributions } = commandEntries({ roster: rosterOf(), actions: localActions })
  const nextPart = contributions.find(item => item.name === NEW_PART)
  assert.ok(nextPart)
  assert.equal(nextPart.available({ sessionId: 'a-current' }), true)
  assert.equal(nextPart.available({ sessionId: 'a-part' }), false, 'older DM part must not offer /new-part')
  assert.equal(nextPart.available({ sessionId: 'a' }), false, 'non-current DM id must not offer /new-part')
  assert.equal(nextPart.available({ sessionId: 'r1' }), true, 'group chat current part must offer /new-part')
  assert.equal(nextPart.available({ sessionId: 'r1-part' }), false, 'older group part must not offer /new-part')
  assert.equal(nextPart.available({ sessionId: 'plain-dsh-agent' }), false)
  assert.equal(nextPart.label(), 'Start a new part')
  assert.equal(nextPart.description(), 'Start a clean conversation part; earlier messages stay searchable')

  const result = await nextPart.ui.run({ sessionId: 'a-current' })
  assert.deepEqual(result, { sessionId: 'a-next' })

  const groupResult = await nextPart.ui.run({ sessionId: 'r1' })
  assert.equal(groupResult.outcome.tone, 'warn')
  assert.match(groupResult.outcome.text, /Started a clean part for A; skipped busy: Code Reviewer/)
  assert.deepEqual(plain(localCalls), [
    ['newPart', 'a', 'a-current', { manual: true, clean: true }],
    ['groupNewPart', 'r1', null],
  ])
  assert.deepEqual(plain(localNotices), [
    ['Started a clean part for A; skipped busy: Code Reviewer', { tone: 'warn' }],
  ])

  // Absent actions hide /new-part cleanly on the corresponding surface.
  const withoutAction = commandEntries({ roster: rosterOf(), actions: { openSettings: actions.openSettings, composeGoal: actions.composeGoal } })
  const hidden = withoutAction.contributions.find(item => item.name === NEW_PART)
  assert.equal(hidden.available({ sessionId: 'a-current' }), false)
  assert.equal(hidden.available({ sessionId: 'r1' }), false)
})

test('newPartSource handles /new-part @Bot targeting, aliases, and validation in DSH plugin mode', async () => {
  const localCalls = []
  const localNotices = []
  let nextResponse = {
    roomId: 'r1',
    explicit: true,
    switched: [{ botId: 'b', name: 'Code Reviewer', sessionId: 'gb-2' }],
    alreadyClean: [],
    skipped: [],
  }
  const rosterWithPunct = () => ({
    getSnapshot: () => ({
      ready: true,
      bots: [
        { id: 'a', name: 'A', sessionId: 'a-current' },
        { id: 'b', name: 'Code Reviewer', sessionId: 'b-current' },
        { id: 'c', name: 'Outside Bot', sessionId: 'c-current' },
        { id: 'd', name: 'Doc', sessionId: 'd-current' },
        { id: 'e', name: 'Doc,', sessionId: 'e-current' },
      ],
      byId: {
        a: { id: 'a', name: 'A', sessionId: 'a-current', parts: ['a-part'] },
        'a-current': { id: 'a', name: 'A', sessionId: 'a-current', parts: ['a-part'] },
        'a-part': { id: 'a', name: 'A', sessionId: 'a-current', parts: ['a-part'] },
        b: { id: 'b', name: 'Code Reviewer', sessionId: 'b-current', parts: [] },
        'b-current': { id: 'b', name: 'Code Reviewer', sessionId: 'b-current', parts: [] },
        c: { id: 'c', name: 'Outside Bot', sessionId: 'c-current', parts: [] },
        d: { id: 'd', name: 'Doc', sessionId: 'd-current', parts: [] },
        e: { id: 'e', name: 'Doc,', sessionId: 'e-current', parts: [] },
      },
      roomsById: {
        r1: { id: 'r1', sessionId: 'r1', name: 'Team', members: ['a', 'b', 'd'], parts: ['r1-part'] },
        'r1-part': { id: 'r1', sessionId: 'r1', name: 'Team', members: ['a', 'b', 'd'], parts: ['r1-part'] },
      },
    }),
  })
  const source = newPartSource({
    roster: rosterWithPunct(),
    actions: {
      notice: (text, options) => localNotices.push([text, options]),
      newPart: async (...args) => { localCalls.push(['newPart', ...args]); return { sessionId: 'a-next' } },
      groupNewPart: async (roomId, options) => {
        localCalls.push(['groupNewPart', roomId, options])
        return nextResponse
      },
    },
  })

  // Offers `/new-part` in DSH `/` menu with group-specific description and `@Bot` hint (hidden inline & on older parts).
  const groupCandidates = plain(await source.candidates({ sessionId: 'r1' }, { query: 'new', position: 'leading' }))
  assert.equal(groupCandidates.length, 1)
  assert.equal(groupCandidates[0].name, NEW_PART)
  assert.equal(groupCandidates[0].hint, '@Bot')
  assert.match(groupCandidates[0].description, /@Bot/)
  assert.equal((await source.candidates({ sessionId: 'r1' }, { query: '换段', position: 'leading' })).length, 1)
  assert.deepEqual(plain(await source.candidates({ sessionId: 'r1' }, { query: 'new', position: 'inline' })), [])
  assert.deepEqual(plain(await source.candidates({ sessionId: 'r1-part' }, { query: 'new', position: 'leading' })), [])

  // onPick and matchSpace/matchClaim enter CommandClaim mode so users can press Enter or add @Bot.
  const picked = source.onPick({ session: { sessionId: 'r1' }, action: 'pick', candidate: { name: NEW_PART } })
  assert.equal(picked?.claim?.name, NEW_PART)
  assert.equal(picked?.claim?.hint, '@Bot')
  const spaced = source.matchSpace({ sessionId: 'r1' }, '/换段')
  assert.equal(spaced?.claim?.token, '/换段 ')
  const restored = await source.matchClaim({ sessionId: 'r1' }, '/new-part')
  assert.equal(restored?.token, '/new-part ')

  // Bare canonical `/new-part` claims through inputTriggers (never bypassing attachment check or draft retention).
  const claimBare = await source.matchEnter({ sessionId: 'r1' }, '/new-part', undefined, { attachments: 0 })
  assert.ok(claimBare?.claim)
  await claimBare.claim.submit('', null, [])
  assert.deepEqual(plain(localCalls.at(-1)), ['groupNewPart', 'r1', null])

  // Bare `/new-part` in DM also routes through the awaitable claim path.
  const claimDm = await source.matchEnter({ sessionId: 'a-current' }, '/new-part', undefined, { attachments: 0 })
  assert.ok(claimDm?.claim)
  await claimDm.claim.submit('', null, [])
  assert.deepEqual(plain(localCalls.at(-1)), ['newPart', 'a', 'a-current', { manual: true, clean: true }])

  // `/new-part @Code Reviewer` (name with space) claims and targets only b.
  const claimSingle = await source.matchEnter({ sessionId: 'r1' }, '/new-part @Code Reviewer', undefined, { attachments: 0 })
  assert.ok(claimSingle?.claim)
  await claimSingle.claim.submit('@Code Reviewer', null, [])
  assert.deepEqual(plain(localCalls.at(-1)), ['groupNewPart', 'r1', { botIds: ['b'] }])
  assert.deepEqual(plain(localNotices.at(-1)), ['Started a clean part for Code Reviewer', { tone: 'success' }])

  // Chinese alias with multiple targets `/换段 @A @Code Reviewer`.
  const claimMulti = await source.matchEnter({ sessionId: 'r1' }, '/换段 @A @Code Reviewer', undefined, { attachments: 0 })
  assert.ok(claimMulti?.claim)
  await claimMulti.claim.submit('@A @Code Reviewer', null, [])
  assert.deepEqual(plain(localCalls.at(-1)), ['groupNewPart', 'r1', { botIds: ['a', 'b'] }])

  // `@everyone` targets all idle members (`options` undefined).
  const claimAll = await source.matchEnter({ sessionId: 'r1' }, '/new-part @everyone', undefined, { attachments: 0 })
  assert.ok(claimAll?.claim)
  await claimAll.claim.submit('@everyone', null, [])
  assert.deepEqual(plain(localCalls.at(-1)), ['groupNewPart', 'r1', null])

  // All-busy outcome throws `bot/busy` so composer keeps draft and surfaces the busy reason.
  nextResponse = { roomId: 'r1', explicit: true, switched: [], alreadyClean: [], skipped: [{ botId: 'a', name: 'A', reason: 'busy' }] }
  const claimBusy = await source.matchEnter({ sessionId: 'r1' }, '/new-part @A', undefined, { attachments: 0 })
  await assert.rejects(claimBusy.claim.submit('@A', null, []), err => err?.code === 'bot/busy' && /Wait for A to finish/.test(err.message))

  // All-failed outcome throws `bot/unavailable` (not `bot/busy`).
  nextResponse = { roomId: 'r1', explicit: true, switched: [], alreadyClean: [], skipped: [{ botId: 'a', name: 'A', reason: 'failed' }] }
  const claimFailed = await source.matchEnter({ sessionId: 'r1' }, '/new-part @A', undefined, { attachments: 0 })
  await assert.rejects(claimFailed.claim.submit('@A', null, []), err => err?.code === 'bot/unavailable' && /Could not start a new part for A/.test(err.message))

  // Mixed switched + busy + failed surfaces BOTH busy and failed names.
  nextResponse = {
    roomId: 'r1',
    explicit: false,
    switched: [{ botId: 'a', name: 'A', sessionId: 'ga-2' }],
    alreadyClean: [],
    skipped: [
      { botId: 'b', name: 'Code Reviewer', reason: 'busy' },
      { botId: 'd', name: 'Doc', reason: 'failed' },
    ],
  }
  const claimMixed = await source.matchEnter({ sessionId: 'r1' }, '/new-part', undefined, { attachments: 0 })
  await claimMixed.claim.submit('', null, [])
  assert.deepEqual(plain(localNotices.at(-1)), [
    'Started a clean part for A; skipped busy: Code Reviewer; could not switch: Doc',
    { tone: 'warn' },
  ])

  // Mixed busy + failed (with 0 switched) surfaces BOTH reasons and throws.
  nextResponse = {
    roomId: 'r1',
    explicit: false,
    switched: [],
    alreadyClean: [],
    skipped: [
      { botId: 'b', name: 'Code Reviewer', reason: 'busy' },
      { botId: 'd', name: 'Doc', reason: 'failed' },
    ],
  }
  const claimMixedErr = await source.matchEnter({ sessionId: 'r1' }, '/new-part', undefined, { attachments: 0 })
  await assert.rejects(claimMixedErr.claim.submit('', null, []), /Wait for busy Bots: Code Reviewer; could not switch: Doc/)

  // Outside Bot named `Doc,` must NOT silently resolve to room member `Doc` + comma separator.
  await assert.rejects(source.matchEnter({ sessionId: 'r1' }, '/new-part @Doc,', undefined, { attachments: 0 }), /Unknown group member: Doc,/)

  // Invalid member, Bot outside the group, arbitrary extra text, and attachments reject cleanly.
  await assert.rejects(source.matchEnter({ sessionId: 'r1' }, '/new-part @Outside Bot', undefined, { attachments: 0 }), /Unknown group member: Outside Bot/)
  await assert.rejects(source.matchEnter({ sessionId: 'r1' }, '/new-part @Ghost', undefined, { attachments: 0 }), /Unknown group member: Ghost/)
  await assert.rejects(source.matchEnter({ sessionId: 'r1' }, '/new-part hello', undefined, { attachments: 0 }), /Use \/new-part/)
  await assert.rejects(source.matchEnter({ sessionId: 'r1' }, '/new-part', undefined, { attachments: 1 }), /attachments/)
  await assert.rejects(source.matchEnter({ sessionId: 'a-current' }, '/new-part @A', undefined, { attachments: 0 }), /no arguments/)

  // Empty host response (nothing switched/clean/skipped) throws rather than silently clearing draft.
  nextResponse = { roomId: 'r1', explicit: true, switched: [], alreadyClean: [], skipped: [] }
  const claimEmpty = await source.matchEnter({ sessionId: 'r1' }, '/new-part @A', undefined, { attachments: 0 })
  await assert.rejects(claimEmpty.claim.submit('@A', null, []), /Could not start a new part right now/)

  // Claimed command whose room disappeared before submit throws (never resolves undefined and hangs DSH input).
  let liveSnap = rosterWithPunct().getSnapshot()
  const mutableSource = newPartSource({
    roster: { getSnapshot: () => liveSnap },
    actions: {
      notice: (text, options) => localNotices.push([text, options]),
      groupNewPart: async () => nextResponse,
    },
  })
  const pickedBeforeDelete = mutableSource.onPick({ session: { sessionId: 'r1' }, action: 'pick', candidate: { name: NEW_PART } })
  assert.ok(pickedBeforeDelete?.claim)
  liveSnap = { ...liveSnap, roomsById: {} }
  await assert.rejects(pickedBeforeDelete.claim.submit('', null, []), /no longer available/)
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
    openSettings: async () => { throw new Error('Settings unavailable') },
  }
  installCommandActions(ctx, { roster: rosterOf(), actions: failingActions })
  // `/new-part` is intentionally owned by `newPartSource` on `inputTriggers`, not `commandUi`.
  assert.deepEqual(registrations, [['register', 'scheduled-task'], ['decorate', 'goal']])
  assert.equal(registeredEntries.has('new-part'), false)
  // Calling the wrapped plugin action surfaces the host error via actions.notice and swallows async rejection cleanly.
  registeredEntries.get('scheduled-task').ui.run({ sessionId: 'a-current' })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(notices, ['Settings unavailable'])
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
