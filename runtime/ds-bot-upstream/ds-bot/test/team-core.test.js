import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  assembleTeamActions,
  clearFailedSends,
  createBrowserController,
  createDraftFiles,
  createFeedController,
  createNavigationActions,
  createSessionStore,
  createStoreActions,
  createTeamPull,
  createTeamStore,
  createUpdateController,
  diffLiveRosterFields,
  hasPendingFailedAttachments,
  indexRoster,
  partForRoster,
  pendingFailedByChat,
  persistPrefs,
  pruneRemovedChatDrafts,
  seenKeyOf,
  SETTINGS_PANEL_IDS,
  startComputerBridge,
  teamActions,
} from '../src/client/team-core/index.js'
import { sectionFoldWrites } from '../src/client/team-actions.js'
import { readRescuedForChat } from '../src/client/question-draft.js'
import { legacyKeys, STORAGE } from '../src/client/storage.js'

function makeStorage(initial = {}) {
  const map = new Map(Object.entries(initial))
  return {
    map,
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)) },
    removeItem: k => { map.delete(k) },
  }
}

test('the cached team default Agent preset is available before the first roster pull', () => {
  const storage = makeStorage()
  persistPrefs({ defaultBotPreset: 'research' }, storage)
  assert.equal(createTeamStore({ storage }).roster.getSnapshot().prefs.defaultBotPreset, 'research')
  persistPrefs({}, storage)
  assert.equal(createTeamStore({ storage }).roster.getSnapshot().prefs.defaultBotPreset, undefined)
})

test('team-core roster helpers resolve multi-part bots, rooms, and seenKey consistently', () => {
  const indexed = indexRoster({
    revision: 2,
    bots: [{ id: 'bot-a', sessionId: 'bot-a-p2', parts: ['bot-a', 'bot-a-p2'] }],
    rooms: [{ id: 'room-1', sessionId: 'room-1-p2', ownParts: ['room-1', 'room-1-p2'] }],
    agents: [{ id: 'agent-1', sessions: ['cs-1'] }],
  })
  assert.equal(partForRoster(indexed, 'bot-a'), 'bot-a-p2')
  assert.equal(partForRoster(indexed, 'bot-a-p2'), 'bot-a-p2')
  assert.equal(partForRoster(indexed, 'room-1'), 'room-1-p2')
  assert.equal(partForRoster(indexed, 'room-1-p2'), 'room-1-p2')
  assert.equal(partForRoster(indexed, 'unknown'), 'unknown')
  // Group room segments resolve to the stable room id for visit tracking.
  assert.equal(seenKeyOf(indexed, 'bot-a-p2'), 'bot-a')
  assert.equal(seenKeyOf(indexed, 'room-1-p2'), 'room-1')
})

test('team-core pull serializes out-of-order replies, short-circuits unchanged liveKey, and notifies removed chats', async () => {
  const storage = makeStorage()
  const store = createTeamStore({ storage })
  const removedLog = []
  const hydratedLog = []
  const foldWrites = sectionFoldWrites()

  const p1 = Promise.withResolvers()
  const p2 = Promise.withResolvers()
  let callCount = 0
  const call = async (endpoint) => {
    if (endpoint !== 'state') return {}
    callCount += 1
    if (callCount === 1) return p1.promise
    if (callCount === 2) return p2.promise
    if (callCount === 3) {
      return { revision: 2, unchanged: true, liveKey: 'lk-2b', botTails: { 'bot-a': { lastAt: 100, preview: 'Saved reply' } } }
    }
    if (callCount === 4) return { revision: 2, unchanged: true, liveKey: 'lk-2b' }
    return {
      revision: 3,
      modelsKey: 'm1',
      liveKey: 'lk-3',
      bots: [{ id: 'bot-a', sessionId: 'bot-a', parts: ['bot-a'] }],
      rooms: [],
      agents: [],
      sections: [],
      prefs: { theme: 'ember' },
    }
  }
  const { pull } = createTeamPull({
    call,
    store,
    foldWrites,
    storage,
    onChatsRemoved: gone => removedLog.push(gone),
    onHydrated: indexed => hydratedLog.push(indexed.revision),
  })

  const first = pull()
  const second = pull()
  p2.resolve({
    revision: 2,
    modelsKey: 'm1',
    liveKey: 'lk-2',
    bots: [
      { id: 'bot-a', sessionId: 'bot-a', parts: ['bot-a'] },
      { id: 'bot-b', sessionId: 'bot-b', parts: ['bot-b'] },
    ],
    rooms: [],
    agents: [],
    sections: [],
    connectors: [{ id: 'c1' }],
    prefs: { theme: 'deepseek' },
  })
  assert.equal(await second, true)
  p1.resolve({ revision: 1, modelsKey: 'm1', liveKey: 'lk-1', bots: [], rooms: [] })
  assert.equal(await first, false)
  assert.equal(store.roster.getSnapshot().revision, 2)

  // A cold tail can arrive after the roster without a state revision change.
  assert.equal(await pull(), true)
  assert.deepEqual(store.roster.getSnapshot().botTails, { 'bot-a': { lastAt: 100, preview: 'Saved reply' } })

  // Same liveKey + unchanged revision returns false without touching roster.
  const beforeSnap = store.roster.getSnapshot()
  assert.equal(await pull(), false)
  assert.equal(store.roster.getSnapshot(), beforeSnap)

  // Revision 3 removes bot-b and persists prefs.
  assert.equal(await pull(), true)
  assert.deepEqual(removedLog, [['bot-b']])
  assert.deepEqual(hydratedLog, [2, 3])
  assert.equal(JSON.parse(storage.getItem('ds-bot:prefs')).theme, 'ember')

  // diffLiveRosterFields detects boolean, nullable, and JSON live fields including speech, memoryReviews & cloudAuth.
  const diff = diffLiveRosterFields(
    { readOnly: 'locked', speech: true, memoryReviews: { 'bot-a': { status: 'pending' } }, cloudAuth: { signedIn: false, user: null } },
    { readOnly: null, speech: false, memoryReviews: {}, cloudAuth: { signedIn: true, user: { id: 'u1', displayName: 'Ada' } } },
  )
  assert.deepEqual(diff, {
    readOnly: 'locked',
    speech: true,
    memoryReviews: { 'bot-a': { status: 'pending' } },
    cloudAuth: { signedIn: false, user: null },
  })
})

test('team-core pull propagates cloudAuth sign-in and sign-out across unchanged-revision live pulls', async () => {
  const storage = makeStorage()
  const store = createTeamStore({ storage })
  const responses = [
    {
      revision: 1,
      modelsKey: 'm1',
      liveKey: 'lk-signed-in',
      bots: [{ id: 'bot-a', sessionId: 'bot-a', parts: ['bot-a'] }],
      rooms: [],
      agents: [],
      sections: [],
      cloudAuth: { signedIn: true, user: { id: 'u1', displayName: 'Ada' } },
    },
    {
      revision: 1,
      unchanged: true,
      liveKey: 'lk-signed-out',
      cloudAuth: { signedIn: false, user: null },
    },
    {
      revision: 1,
      unchanged: true,
      liveKey: 'lk-signed-in-2',
      cloudAuth: { signedIn: true, user: { id: 'u2', displayName: 'Grace' } },
    },
  ]
  const { pull } = createTeamPull({
    call: async () => responses.shift(),
    store,
    storage,
  })
  assert.equal(await pull(), true)
  assert.equal(store.roster.getSnapshot().cloudAuth?.signedIn, true)
  assert.equal(store.roster.getSnapshot().cloudAuth?.user?.displayName, 'Ada')

  assert.equal(await pull(), true)
  assert.equal(store.roster.getSnapshot().cloudAuth?.signedIn, false)
  assert.equal(store.roster.getSnapshot().cloudAuth?.user, null)

  assert.equal(await pull(), true)
  assert.equal(store.roster.getSnapshot().cloudAuth?.signedIn, true)
  assert.equal(store.roster.getSnapshot().cloudAuth?.user?.displayName, 'Grace')
})

test('team-core session store and feed controller deduplicate replays and manage reconnect state', async () => {
  const storage = makeStorage()
  const store = createTeamStore({ storage })
  store.roster.set(indexRoster({
    revision: 1,
    bots: [
      { id: 'b1', sessionId: 'b1', parts: ['b1'] },
      { id: 'b2', sessionId: 'b2', parts: ['b2'] },
    ],
    rooms: [{ id: 'r1', sessionId: 'r1', ownParts: ['r1'] }],
  }))
  const liveEvents = []
  const sessionStore = createSessionStore({
    store,
    onNoteLive: (sid, kind, val) => liveEvents.push([sid, kind, val]),
  })
  let feedCb = null
  let readCalls = 0
  const feed = createFeedController({
    store,
    sessionStore,
    openFeed: (cb) => { feedCb = cb; return () => {} },
    read: () => { readCalls += 1 },
    onNoteLive: (sid, kind, val) => liveEvents.push([sid, kind, val]),
    reconnectNoticeMs: 20,
  })
  const stop = feed.start()
  try {
    sessionStore.show('b1')
    feedCb('hello', { revision: 1, resumed: true })
    assert.equal(readCalls, 0)
    feedCb('hello', { revision: 1, resumed: false })
    assert.equal(readCalls, 1)

    // Background reply counts once even if replayed on resumed reconnect.
    feedCb('message', { sessionId: 'b2', item: { kind: 'bot', text: 'hi', seq: 10, block: 0, turn: 0, time: 100 } })
    feedCb('message', { sessionId: 'b2', item: { kind: 'bot', text: 'hi', seq: 10, block: 0, turn: 0, time: 100 } })
    assert.equal(sessionStore.sessions.getSnapshot().byId.b2?.replyCount, 1)
    assert.equal(sessionStore.closingReply('b2', 0), 'hi')

    // Stream emits noteLive only on start/end transitions.
    feedCb('stream', { sessionId: 'b1', text: 'a' })
    feedCb('stream', { sessionId: 'b1', text: 'b' })
    feedCb('stream', { sessionId: 'b1', phase: 'end' })
    assert.deepEqual(liveEvents, [['b1', 'reply', { text: true }], ['b1', 'reply', null]])

    // Disconnect notice appears after reconnectNoticeMs and clears on hello.
    feedCb('lost', {})
    assert.equal(sessionStore.connection.getSnapshot().status, 'connected')
    await new Promise(resolve => setTimeout(resolve, 35))
    assert.equal(sessionStore.connection.getSnapshot().status, 'reconnecting')
    feedCb('hello', { revision: 1, resumed: true })
    assert.equal(sessionStore.connection.getSnapshot().status, 'connected')
  } finally {
    stop()
  }
})

test('feed messages and group notices advance activity only with valid event times', () => {
  const store = createTeamStore({ storage: makeStorage() })
  const sessionStore = createSessionStore({ store })
  let onFeed
  const feed = createFeedController({ store, sessionStore, openFeed: cb => { onFeed = cb; return () => {} } })
  const stop = feed.start()
  try {
    const emit = {
      bot: time => onFeed('message', { sessionId: 'bot', item: { kind: 'bot', text: 'Reply', time } }),
      room: time => onFeed('notice', { roomId: 'room', kind: 'group', text: 'Reply', time }),
    }
    for (const [id, send] of Object.entries(emit)) {
      const updatedAt = () => sessionStore.sessions.getSnapshot().byId[id]?.updatedAt
      for (const time of [undefined, 0, -1, Number.NaN, Infinity]) {
        send(time)
        assert.equal(updatedAt(), undefined)
      }
      sessionStore.editRow(id, row => ({ ...row, updatedAt: Number.NaN }))
      send(300)
      assert.equal(updatedAt(), 300)
      send(Number.NaN)
      send(100)
      assert.equal(updatedAt(), 300)
    }
  } finally {
    stop()
  }
})

test('team-core drafts manage draft files, failed-send reload guard, and removed chat pruning', () => {
  clearFailedSends()
  const pool = createDraftFiles()
  const img = { name: 'shot.png', size: 12, type: 'image/png' }
  const doc = { name: 'notes.txt', size: 4, type: 'text/plain' }
  const ids = pool.restoreDraftFiles('bot-a', [img, { kind: 'file', file: doc }, null, {}])
  assert.equal(ids.length, 2)
  assert.deepEqual(pool.draftFiles(ids), [
    { kind: 'image', file: img },
    { kind: 'file', file: doc },
  ])
  pool.pruneBySessions(sid => sid !== 'bot-a')
  assert.deepEqual(pool.draftFiles(ids), [])

  const storage = makeStorage({ 'ds-bot:drafts': JSON.stringify({ 'bot-a': 'hello', 'bot-b': 'keep' }) })
  const prunedChats = []
  const questionDrafts = { pruneChats: chats => prunedChats.push(...chats) }
  pendingFailedByChat.set('bot-a', [{ text: 'failed', items: [{ previewUrl: 'blob:a' }] }])
  assert.equal(hasPendingFailedAttachments(), true)
  pruneRemovedChatDrafts(['bot-a'], questionDrafts, { storage })
  assert.deepEqual(prunedChats, ['bot-a'])
  assert.equal(hasPendingFailedAttachments(), false)
  assert.deepEqual(JSON.parse(storage.getItem('ds-bot:drafts')), { 'bot-b': 'keep' })
})

test('team-core navigation actions serialize recoverOpening and landOn across async pulls', async () => {
  const storage = makeStorage()
  const store = createTeamStore({ storage })
  store.roster.set(indexRoster({
    revision: 1,
    bots: [{ id: 'bot-a', sessionId: 'bot-a-p1', parts: ['bot-a-p1'] }],
    rooms: [],
  }))
  const landed = []
  const recovered = []
  const retried = []
  const pullDeferred = Promise.withResolvers()
  const nav = createNavigationActions({
    call: async (name) => {
      if (name === 'recover-session') {
        store.roster.set(indexRoster({
          revision: 2,
          bots: [{ id: 'bot-a', sessionId: 'bot-a-p2', parts: ['bot-a-p1', 'bot-a-p2'] }],
          rooms: [],
        }))
      }
      return {}
    },
    after: p => p,
    pull: async () => {
      await pullDeferred.promise
      store.roster.set(indexRoster({
        revision: 3,
        bots: [{ id: 'bot-a', sessionId: 'bot-a-p3', parts: ['bot-a-p1', 'bot-a-p2', 'bot-a-p3'] }],
        rooms: [],
      }))
    },
    store,
    onRetry: target => retried.push(target),
    onRecovered: sid => recovered.push(sid),
    onLand: target => landed.push(target),
  })

  nav.actions.retryOpening('bot-a-p1')
  assert.deepEqual(retried, ['bot-a-p1'])

  await nav.actions.recoverOpening('bot-a')
  assert.deepEqual(recovered, ['bot-a-p2'])

  // Stale expectedSeq does not land.
  nav.actions.landOn('bot-a', null, nav.actions.navSeq() - 1)
  assert.deepEqual(landed, [])

  // Async landOn waits for pull, then lands on the new part unless superseded.
  const pendingLand = nav.actions.landOn('bot-a', { kind: 'bot', botId: 'bot-a', sessionId: 'bot-a-p2' })
  pullDeferred.resolve()
  await pendingLand
  assert.deepEqual(landed, ['bot-a-p3'])
})

test('team-core update controller merges plugin, DSH, and ownApp updates without duplicate check calls', async () => {
  const storage = makeStorage()
  const store = createTeamStore({ storage })
  const calls = []
  let ownListener = null
  const ctrl = createUpdateController({
    call: async (name, body) => {
      calls.push([name, body])
      if (name === 'update-check') return { phase: 'available', latest: '0.4.3', current: '0.4.2' }
      if (name === 'update-install') return { phase: 'installing' }
      if (name === 'dsh-update-install') return { phase: 'installing', latest: '1.2.0' }
      return {}
    },
    update: store.update,
    getAppUpdates: () => null,
    getOwnAppUpdates: () => ({
      state: async () => ({ phase: 'idle', version: '0.4.2' }),
      subscribe: (fn) => { ownListener = fn; return () => { ownListener = null } },
      check: async () => { calls.push(['own-check']) },
    }),
  })
  const stop = ctrl.start()
  try {
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(store.update.getSnapshot().latest, '0.4.3')
    assert.equal(store.update.getSnapshot().ownApp.version, '0.4.2')

    const countBefore = calls.filter(([n]) => n === 'update-check').length
    await ctrl.actions.checkUpdate()
    const countAfter = calls.filter(([n]) => n === 'update-check').length
    // Fresh checkUpdate must NOT trigger a second immediate update-check.
    assert.equal(countAfter - countBefore, 1)

    ownListener?.({ phase: 'available', version: '0.4.3' })
    assert.equal(store.update.getSnapshot().ownApp.phase, 'available')
    await ctrl.actions.checkOwnApp()
    assert.equal(calls.some(([n]) => n === 'own-check'), true)
  } finally {
    stop()
  }
})

test('team-core browser and computer controllers manage tabs, retains, cursor abort, and store actions', async () => {
  const storage = makeStorage()
  const store = createTeamStore({ storage })
  store.roster.set({
    ...indexRoster({
      revision: 1,
      browser: true,
      computer: { enabled: true },
      bots: [{ id: 'bot-a', name: 'Alpha', sessionId: 'bot-a', parts: ['bot-a'] }],
      rooms: [],
    }),
    ready: true,
  })
  const storeActions = createStoreActions({ store, clearPanelYieldOnToggle: true })
  store.setPanelYield(true)
  storeActions.toggleLeftHidden()
  assert.equal(store.ui.getSnapshot().panelYield, false)

  const forgotten = []
  const bridge = {
    acquire: async key => ({ partition: `persist:${key}` }),
    forget: async key => { forgotten.push(key) },
    views: { hold: async () => {}, subscribe: () => () => {}, place: async () => {} },
  }
  const browser = createBrowserController({
    call: (name, _body, signal) => {
      if (name === 'browser-wait') {
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('aborted')))
        })
      }
      return Promise.resolve({})
    },
    store,
    bridge,
    onClosePanel: () => store.ui.set(s => ({ ...s, details: null })),
  })
  const stopBrowser = browser.start()
  try {
    browser.actions.openBrowser('bot-a')
    assert.equal(store.ui.getSnapshot().view, 'browser')
    assert.equal(store.ui.getSnapshot().details, 'bot-a')
    assert.equal(browser.browserTabs.getSnapshot()['bot-a']?.ids?.length, 1)

    // Removing bot-a reconciles browser panel back to details and forgets its partition.
    store.roster.set({
      ...indexRoster({ revision: 2, browser: true, computer: { enabled: true }, bots: [], rooms: [] }),
      ready: true,
    })
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(store.ui.getSnapshot().view, 'details')
    assert.deepEqual(forgotten, ['bot:bot-a'])
  } finally {
    stopBrowser()
  }

  let cursorAborted = false
  const computerRows = []
  const stops = []
  const stopComputer = startComputerBridge({
    call: (name, _body, signal) => {
      if (name === 'computer-cursor-wait') {
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => { cursorAborted = true; reject(new Error('aborted')) })
        })
      }
      return Promise.resolve({})
    },
    store,
    onStop: (botId, all) => stops.push([botId, all]),
    appComputer: {
      computer: payload => computerRows.push(payload),
      computerCursor: () => {},
      onComputerAction: (cb) => { cb({ kind: 'stop', botId: 'bot-a' }); return () => {} },
    },
  })
  store.computer.set({ leases: [{ botId: 'bot-a', kind: 'foreground', appName: 'Safari' }], bots: {} })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(computerRows.at(-1)?.rows?.length, 1)
  assert.deepEqual(stops, [['bot-a', false]])
  stopComputer()
  assert.equal(cursorAborted, true)
})

test('team-core assembleTeamActions orchestrates openChanges, steerQueued, openSession, and host hooks uniformly', async () => {
  const storage = makeStorage()
  const store = createTeamStore({ storage })
  store.roster.set(indexRoster({
    revision: 1,
    bots: [{ id: 'bot-a', sessionId: 'bot-a-p2', parts: ['bot-a', 'bot-a-p2'] }],
    rooms: [],
    agents: [{ id: 'agent-1', sessions: ['cs-1'] }],
  }))
  const openedTeam = []
  const openedAgent = []
  const openedChanges = []
  let closedPanelCount = 0
  let fallbackSteerCalls = 0
  const nav = createNavigationActions({
    call: async () => ({}),
    after: p => p,
    pull: async () => false,
    store,
    onRetry: () => {},
    onRecovered: () => {},
    onLand: () => {},
  })
  const updateCtrl = createUpdateController({ call: async () => ({}), update: store.update, getAppUpdates: () => null, getOwnAppUpdates: () => null })
  const browserCtrl = createBrowserController({ call: async () => ({}), store, bridge: null })
  const actions = assembleTeamActions({
    call: async (endpoint, body) => {
      if (endpoint === 'changes-check') return body.seq === 5
      if (endpoint === 'bot-steer-queue') return body.ids.includes('q-fallback') ? { fallback: true } : { ok: true }
      return {}
    },
    after: p => p,
    store,
    foldWrites: sectionFoldWrites(),
    panelFolded: () => false,
    nav,
    updateCtrl,
    browserCtrl,
    host: {
      afterClosePanel: () => { closedPanelCount += 1 },
      openChanges: changes => openedChanges.push(changes),
      isAgentSession: id => id === 'cs-1',
      openTeamSession: args => openedTeam.push(args),
      openAgentSession: sid => openedAgent.push(sid),
      steerQueued: async (sid, { tryBotBatch }) => {
        const res = await tryBotBatch(sid === 'bot-a-p2' ? ['q-fallback'] : ['q-1'])
        if (res === 'fallback') fallbackSteerCalls += 1
      },
    },
  })

  // openSession routes agent sessions to openAgentSession and bots to openTeamSession with partFor resolution.
  actions.openSession('cs-1')
  assert.deepEqual(openedAgent, ['cs-1'])
  actions.openSession('bot-a')
  assert.equal(openedTeam.length, 1)
  assert.equal(openedTeam[0].target, 'bot-a-p2')

  // openChanges checks availability via host and notices when unavailable.
  await actions.openChanges({ sessionId: 'bot-a-p2', seq: 5, turn: 1 })
  assert.equal(openedChanges.length, 1)
  await actions.openChanges({ sessionId: 'bot-a-p2', seq: 99, turn: 1 })
  assert.equal(openedChanges.length, 1)
  assert.ok(store.ui.getSnapshot().toast?.text)

  // steerQueued delegates bot batch and falls back when host signals fallback: true.
  await actions.steerQueued('bot-a-p2')
  assert.equal(fallbackSteerCalls, 1)

  // closePanel triggers host cleanup hook; defaults for holdSettingsLook & SETTINGS_PANEL_IDS work.
  actions.closePanel()
  assert.equal(closedPanelCount, 1)
  assert.equal(typeof actions.holdSettingsLook(), 'function')
  assert.equal(SETTINGS_PANEL_IDS.has('models'), true)
})

test('team-core pull preserves question drafts for rescue when session recovery replaces a surviving Bot part', async () => {
  const storage = makeStorage()
  const store = createTeamStore({ storage })
  const removedLog = []
  store.roster.subscribe(() => {
    store.questionDrafts.reconcileRoster(store.roster.getSnapshot())
  })
  let step = 0
  const { pull } = createTeamPull({
    call: async () => {
      step += 1
      if (step === 1) {
        return {
          revision: 1,
          modelsKey: 'm1',
          liveKey: 'lk-1',
          bots: [{
            id: 'bot-a',
            sessionId: 'bot-a-p2',
            parts: ['bot-a', 'bot-a-p2'],
          }],
          questions: { 'bot-a-p2': { id: 'q1', question: 'Confirm?' } },
          rooms: [],
          agents: [],
        }
      }
      if (step === 2) {
        // Session recovery drops missing part bot-a-p2 and creates bot-a-p3 on surviving bot-a.
        return {
          revision: 2,
          modelsKey: 'm1',
          liveKey: 'lk-2',
          bots: [{
            id: 'bot-a',
            sessionId: 'bot-a-p3',
            parts: ['bot-a', 'bot-a-p3'],
          }],
          questions: {},
          rooms: [],
          agents: [],
        }
      }
      // Deleting bot-a removes both its stable id and its remaining parts.
      return {
        revision: 3,
        modelsKey: 'm1',
        liveKey: 'lk-3',
        bots: [],
        questions: {},
        rooms: [],
        agents: [],
      }
    },
    store,
    storage,
    onChatsRemoved: (gone) => {
      removedLog.push(gone)
      store.questionDrafts.pruneChats(gone)
    },
  })

  await pull()
  store.questionDrafts.noteDraft({
    kind: 'ask_user',
    id: 'q1',
    sessionId: 'bot-a-p2',
    chatId: 'bot-a',
    text: 'my unsent custom answer',
  })

  await pull()
  assert.deepEqual(removedLog, [])
  assert.equal(readRescuedForChat(store.questionDrafts.rescued.getSnapshot(), 'bot-a', 'bot-a-p3'), 'my unsent custom answer')

  await pull()
  assert.deepEqual(removedLog.length, 1)
  assert.equal(removedLog[0].includes('bot-a'), true)
  assert.equal(removedLog[0].includes('bot-a-p3'), true)
})

test('team-core pull does not drop live roster fields on overlapping pulls while avatar hydration is pending', async () => {
  const storage = makeStorage()
  const store = createTeamStore({ storage })
  const slowHydrate = Promise.withResolvers()
  let hydrateCount = 0
  const avatarRefs = {
    hydrate: async (state) => {
      hydrateCount += 1
      if (hydrateCount === 1) return { state, incomplete: true }
      if (hydrateCount === 2) {
        await slowHydrate.promise
        return { state, incomplete: false }
      }
      return { state, incomplete: false }
    },
    clear: () => {},
  }
  let callNum = 0
  const { pull } = createTeamPull({
    call: async () => {
      callNum += 1
      if (callNum === 1) {
        return {
          revision: 1,
          modelsKey: 'm1',
          liveKey: 'lk-1',
          readOnly: null,
          inbox: null,
          bots: [{ id: 'bot-a', sessionId: 'bot-a', parts: ['bot-a'] }],
          rooms: [],
          agents: [],
        }
      }
      return {
        revision: 1,
        modelsKey: 'm1',
        liveKey: 'lk-2',
        readOnly: 'locked',
        inbox: { unread: 2 },
        bots: [{ id: 'bot-a', sessionId: 'bot-a', parts: ['bot-a'] }],
        rooms: [],
        agents: [],
      }
    },
    store,
    storage,
    avatarRefs,
  })

  // Initial pull leaves avatarIncomplete = true at revision 1, liveKey lk-1.
  await pull()
  assert.equal(store.roster.getSnapshot().readOnly, null)

  // Pull #1 receives liveKey lk-2 and stalls inside avatarRefs.hydrate().
  const p1 = pull()
  await new Promise(resolve => setImmediate(resolve))
  // Pull #2 starts concurrently, hydrates immediately with sameState && !avatarsChanged.
  const p2 = pull()
  await p2
  slowHydrate.resolve()
  await p1

  // Live roster fields MUST be applied (never skipped due to premature liveKey advance).
  assert.equal(store.roster.getSnapshot().readOnly, 'locked')
  assert.deepEqual(store.roster.getSnapshot().inbox, { unread: 2 })
})

test('team-core store uses injected storage for migration, sharedMap writes, storage sync events, and pagehide visits', () => {
  const legacyUnreadKey = legacyKeys(STORAGE.unread)[0]
  const storage = makeStorage({
    [legacyUnreadKey]: JSON.stringify({ 'bot-legacy': true }),
  })
  const store = createTeamStore({ storage })
  store.roster.set(indexRoster({
    revision: 1,
    bots: [{ id: 'bot-a', sessionId: 'bot-a-p2', parts: ['bot-a', 'bot-a-p2'] }],
    rooms: [],
  }))

  // Legacy key migrated inside injected storage and read into ui.unread.
  assert.equal(store.ui.getSnapshot().unread['bot-legacy'], true)
  assert.equal(storage.getItem(legacyUnreadKey), null)

  // Writes go to injected storage.
  store.writeUnread('bot-a', true)
  assert.equal(JSON.parse(storage.getItem('ds-bot:unread'))['bot-a'], true)
  store.toggleReaction('msg-1', 0, '👍')
  assert.deepEqual(JSON.parse(storage.getItem('ds-bot:reactions'))['msg-1']['0'], ['👍'])

  // attachWindowListeners syncs unread, reactions, seen, rescuedDrafts and records visits on pagehide.
  const listeners = new Map()
  const fakeWin = {
    addEventListener: (type, fn) => { listeners.set(type, fn) },
    removeEventListener: (type, fn) => { if (listeners.get(type) === fn) listeners.delete(type) },
  }
  const detach = store.attachWindowListeners(fakeWin)
  try {
    store.beginVisit('bot-a-p2')
    listeners.get('pagehide')()
    const seenAfterHide = JSON.parse(storage.getItem('ds-bot:seen'))
    assert.equal(typeof seenAfterHide['bot-a'], 'number')

    // Simulate another window updating unread, reactions, seen, and rescuedDrafts.
    storage.setItem('ds-bot:unread', JSON.stringify({ 'bot-other': true }))
    listeners.get('storage')({ key: 'ds-bot:unread', storageArea: storage })
    assert.deepEqual(store.ui.getSnapshot().unread, { 'bot-other': true })

    storage.setItem('ds-bot:reactions', JSON.stringify({ 'msg-2': { 0: ['🔥'] } }))
    listeners.get('storage')({ key: 'ds-bot:reactions', storageArea: storage })
    assert.deepEqual(store.ui.getSnapshot().reactions, { 'msg-2': { 0: ['🔥'] } })

    const futureSeen = Date.now() + 60_000
    storage.setItem('ds-bot:seen', JSON.stringify({ 'bot-a': futureSeen }))
    listeners.get('storage')({ key: 'ds-bot:seen', storageArea: storage })
    store.beginVisit('bot-a-p2')
    assert.equal(store.ui.getSnapshot().visits['bot-a-p2']?.seen, futureSeen)

    storage.setItem('ds-bot:rescued-drafts', JSON.stringify({ 'bot-a': 'rescued from tab 2' }))
    listeners.get('storage')({ key: 'ds-bot:rescued-drafts', storageArea: storage })
    assert.equal(readRescuedForChat(store.questionDrafts.rescued.getSnapshot(), 'bot-a', 'bot-a-p2'), 'rescued from tab 2')
  } finally {
    detach()
  }
  assert.equal(listeners.size, 0)
})

test('team-core feed controller start/stop is idempotent across duplicate starts and respects chatCovered by default', async () => {
  const storage = makeStorage()
  const store = createTeamStore({ storage })
  store.roster.set(indexRoster({
    revision: 1,
    bots: [{ id: 'b1', sessionId: 'b1', parts: ['b1'] }],
    rooms: [],
  }))
  const sessionStore = createSessionStore({ store })
  const openCalls = []
  const closedCalls = []
  const feed = createFeedController({
    store,
    sessionStore,
    openFeed: (cb) => {
      const idx = openCalls.length
      openCalls.push(cb)
      return () => { closedCalls.push(idx) }
    },
    reconnectNoticeMs: 25,
  })

  const stop1 = feed.start()
  // Arm lostTimer on run #1, then immediately start run #2 without calling stop1().
  openCalls[0]('lost', {})
  const stop2 = feed.start()
  try {
    // Run #1's feed must have been closed when run #2 started.
    assert.deepEqual(closedCalls, [0])
    // Calling stale stop1() must NOT stop run #2.
    stop1()
    assert.deepEqual(closedCalls, [0])

    // Waiting past run #1's lostTimer must NOT flip run #2 to reconnecting.
    await new Promise(resolve => setTimeout(resolve, 40))
    assert.equal(sessionStore.connection.getSnapshot().status, 'connected')

    // Default isCovered treats ui.chatCovered === true as covered so active replies stay unread.
    sessionStore.show('b1')
    store.ui.set(s => ({ ...s, chatCovered: true }))
    openCalls[1]('message', { sessionId: 'b1', item: { kind: 'bot', text: 'covered reply', seq: 1, turn: 0, time: 100 } })
    assert.equal(sessionStore.status.getSnapshot().get('b1')?.completionUnread, true)
  } finally {
    stop2()
  }
  assert.deepEqual(closedCalls, [0, 1])
})

test('team-core update controller start/stop is idempotent, ignores stale stop, and guards null appUpdates', async () => {
  const storage = makeStorage()
  const store = createTeamStore({ storage })
  const calls = []
  let activeOwnSubs = 0
  const ctrl = createUpdateController({
    call: async (name) => {
      calls.push(name)
      if (name === 'update-install') return { phase: 'installing' }
      return { phase: 'idle' }
    },
    update: store.update,
    getAppUpdates: () => null,
    getOwnAppUpdates: () => ({
      state: async () => ({ phase: 'idle' }),
      subscribe: () => {
        activeOwnSubs += 1
        return () => { activeOwnSubs -= 1 }
      },
    }),
  })

  // openAppUpdates is a safe no-op when appUpdates bridge is absent.
  await ctrl.actions.openAppUpdates('0.4.2')

  const stop1 = ctrl.start()
  const stop2 = ctrl.start()
  try {
    // Second start must have torn down first start's subscriptions.
    assert.equal(activeOwnSubs, 1)
    // Calling stale stop1() must NOT reset wakeUpdate or break active run #2.
    stop1()
    assert.equal(activeOwnSubs, 1)

    const checksBefore = calls.filter(n => n === 'update-check').length
    await ctrl.actions.installUpdate()
    await new Promise(resolve => setTimeout(resolve, 15))
    const checksAfter = calls.filter(n => n === 'update-check').length
    assert.equal(checksAfter > checksBefore, true, 'stale stop1 must not disable wakeUpdate for active run #2')
  } finally {
    stop2()
  }
  assert.equal(activeOwnSubs, 0)
})

test('team-core browser controller start/stop is idempotent and survives stop-then-restart cleanly', async () => {
  const storage = makeStorage()
  const store = createTeamStore({ storage })
  store.roster.set({
    ...indexRoster({
      revision: 1,
      browser: true,
      bots: [{ id: 'bot-a', name: 'Alpha', sessionId: 'bot-a', parts: ['bot-a'] }],
      rooms: [],
    }),
    ready: true,
  })
  let activeWaits = 0
  let totalWaits = 0
  let openViewCalls = 0
  const bridge = {
    acquire: async key => ({ partition: `persist:${key}` }),
    forget: async () => {},
    views: {
      create: async () => { openViewCalls += 1 },
      sync: async () => [],
      hold: async () => {},
      subscribe: () => () => {},
      place: async () => {},
      close: async () => {},
    },
  }
  const browser = createBrowserController({
    call: (name, _body, signal) => {
      if (name === 'browser-wait') {
        activeWaits += 1
        totalWaits += 1
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            activeWaits -= 1
            reject(new Error('aborted'))
          })
        })
      }
      return Promise.resolve({})
    },
    store,
    bridge,
    onClosePanel: () => store.ui.set(s => ({ ...s, details: null })),
  })

  // Duplicate start must tear down run #1 (no duplicate browser-wait loops) and ignore stale stop1.
  const stop1 = browser.start()
  const stop2 = browser.start()
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(activeWaits, 1, 'duplicate start must not leave duplicate browser-wait polls')
  stop1()
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(activeWaits, 1, 'stale stop1 must not stop active run #2')
  stop2()
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(activeWaits, 0)

  // Stop-then-restart (e.g. StrictMode double effect) must keep browser tabs & views working.
  const stop3 = browser.start()
  try {
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(activeWaits, 1, 'restarted controller must resume browser-wait polling')
    assert.equal(totalWaits >= 3, true)
    browser.actions.openBrowser('bot-a')
    const tabId = browser.browserTabs.getSnapshot()['bot-a']?.active
    assert.ok(tabId, 'restarted controller must still open tabs')
    await browser.actions.browserShow(tabId, { left: 0, top: 0, width: 400, height: 300 })
    assert.equal(openViewCalls >= 1, true, 'restarted controller must not stay permanently disposed')
  } finally {
    stop3()
  }
})

test('team-core computer bridge skips backoff on intentional abort, refreshes tray on Bot rename/avatar, and uses fallback name', async () => {
  const storage = makeStorage()
  const store = createTeamStore({ storage })
  store.roster.set({
    ...indexRoster({
      revision: 1,
      computer: { enabled: true },
      bots: [{ id: 'bot-a', name: 'Alpha', color: '#4d6bfe', sessionId: 'bot-a', parts: ['bot-a'] }],
      rooms: [],
    }),
    ready: true,
  })
  const computerPayloads = []
  let pollCount = 0
  let abortFirst = null
  const stop = startComputerBridge({
    call: (name, _body, signal) => {
      if (name === 'computer-cursor-wait') {
        pollCount += 1
        if (pollCount === 1) {
          return new Promise((_resolve, reject) => {
            signal?.addEventListener('abort', () => {
              abortFirst = true
              reject(new Error('aborted'))
            })
          })
        }
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('aborted')))
        })
      }
      return Promise.resolve({})
    },
    store,
    appComputer: {
      computer: payload => computerPayloads.push(payload),
      computerCursor: () => {},
    },
  })
  try {
    // Active lease for known bot-a and unknown bot-ghost.
    store.computer.set({
      leases: [
        { botId: 'bot-a', kind: 'foreground', appName: 'Safari' },
        { botId: 'bot-ghost', kind: 'background', appName: 'Finder' },
      ],
      bots: {},
    })
    assert.equal(computerPayloads.at(-1)?.rows?.[0]?.name, 'Alpha')
    assert.equal(computerPayloads.at(-1)?.rows?.[1]?.name, 'a Bot')

    // Renaming bot-a and changing its avatar refreshes tray rows automatically.
    store.roster.set({
      ...indexRoster({
        revision: 2,
        computer: { enabled: true },
        bots: [{ id: 'bot-a', name: 'Alpha Prime', avatar: { image: 'data:image/png;base64,abc' }, sessionId: 'bot-a', parts: ['bot-a'] }],
        rooms: [],
      }),
      ready: true,
    })
    assert.equal(computerPayloads.at(-1)?.rows?.[0]?.name, 'Alpha Prime')
    assert.equal(computerPayloads.at(-1)?.rows?.[0]?.avatar, 'data:image/png;base64,abc')

    // Toggling enabled true -> false -> true aborts poll #1 and starts poll #2 without 2000ms backoff.
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(pollCount, 1)
    store.roster.set({ ...store.roster.getSnapshot(), computer: { enabled: false } })
    store.roster.set({ ...store.roster.getSnapshot(), computer: { enabled: true } })
    await new Promise(resolve => setTimeout(resolve, 60))
    assert.equal(abortFirst, true)
    assert.equal(pollCount, 2, 're-enabling after intentional abort must not wait 2000ms backoff')
  } finally {
    stop()
  }
})

test('team-core navigation landOn always returns a Promise even on early exit', async () => {
  const storage = makeStorage()
  const store = createTeamStore({ storage })
  store.roster.set(indexRoster({
    revision: 1,
    bots: [{ id: 'bot-a', sessionId: 'bot-a', parts: ['bot-a'] }],
    rooms: [],
  }))
  const nav = createNavigationActions({
    call: async () => ({}),
    after: p => p,
    pull: async () => false,
    store,
    onRetry: () => {},
    onRecovered: () => {},
    onLand: () => {},
  })
  const earlyMismatch = nav.actions.landOn('bot-a', null, 999)
  assert.equal(typeof earlyMismatch?.then, 'function', 'landOn must return a Promise on expectedSeq mismatch')
  await earlyMismatch
  const fastLand = nav.actions.landOn('bot-a', null)
  assert.equal(typeof fastLand?.then, 'function', 'landOn must return a Promise on direct land')
  await fastLand
})

test('team-core assembleTeamActions rejects extra keys colliding with shared actions and forwards openSession message', () => {
  const storage = makeStorage()
  const store = createTeamStore({ storage })
  store.roster.set(indexRoster({
    revision: 1,
    bots: [{ id: 'bot-a', sessionId: 'bot-a', parts: ['bot-a'] }],
    rooms: [],
  }))
  const call = async () => ({})
  const after = p => p
  const nav = createNavigationActions({
    call,
    after,
    pull: async () => false,
    store,
    onRetry: () => {},
    onRecovered: () => {},
    onLand: () => {},
  })
  const updateCtrl = createUpdateController({ call, update: store.update, getAppUpdates: () => null, getOwnAppUpdates: () => null })
  const browserCtrl = createBrowserController({ call, store, bridge: null })
  const baseArgs = { call, after, store, foldWrites: sectionFoldWrites(), panelFolded: () => false, nav, updateCtrl, browserCtrl }

  assert.throws(
    () => assembleTeamActions({ ...baseArgs, extra: { openSettings: () => {} } }),
    /openSettings/,
    'assembleTeamActions must throw when extra collides with a shared action key',
  )
  assert.throws(
    () => assembleTeamActions({ ...baseArgs, extra: { toggleDetails: () => {} } }),
    /toggleDetails/,
    'assembleTeamActions must throw when extra collides with an assembled shared action key',
  )

  let seenMessage = null
  const actions = assembleTeamActions({
    ...baseArgs,
    host: { openTeamSession: ({ message }) => { seenMessage = message } },
    extra: { hostOnlyHelper: () => 'ok' },
  })
  assert.equal(actions.hostOnlyHelper(), 'ok')
  const jump = { seq: 5, text: 'hello' }
  actions.openSession('bot-a', jump)
  assert.deepEqual(seenMessage, jump)
})

test('team-core actions stageImage and stageFile forward optional AbortSignal to call', async () => {
  const storage = makeStorage()
  const store = createTeamStore({ storage })
  const calls = []
  const actions = teamActions({
    call: async (endpoint, payload, signal) => {
      calls.push({ endpoint, payload, signal })
      return { id: `${endpoint}-1` }
    },
    after: p => p,
    partFor: store.partFor,
    roster: store.roster,
    ui: store.ui,
    live: store.live,
    cards: store.cards,
    heldCards: store.heldCards,
    turnClock: store.turnClock,
  })
  const imgController = new AbortController()
  const fileController = new AbortController()

  assert.deepEqual(
    await actions.stageImage('image/png', 'AQID', 'shot.png', imgController.signal),
    { id: 'stage-image-1' },
  )
  assert.deepEqual(
    await actions.stageFile('notes.txt', 'aGk=', 'text/plain', fileController.signal),
    { id: 'stage-file-1' },
  )
  await actions.stageImage('image/jpeg', 'BAUG')

  assert.deepEqual(calls[0], {
    endpoint: 'stage-image',
    payload: { mediaType: 'image/png', data: 'AQID', name: 'shot.png' },
    signal: imgController.signal,
  })
  assert.deepEqual(calls[1], {
    endpoint: 'stage-file',
    payload: { name: 'notes.txt', data: 'aGk=', mediaType: 'text/plain' },
    signal: fileController.signal,
  })
  assert.deepEqual(calls[2], {
    endpoint: 'stage-image',
    payload: { mediaType: 'image/jpeg', data: 'BAUG' },
    signal: undefined,
  })
})

test('team-core sends include a request ID and retry an unconfirmed Web send with the returned ID', async () => {
  const calls = []
  const actions = teamActions({
    call: async (endpoint, payload) => {
      assert.equal(endpoint, 'send')
      calls.push(payload)
      if (calls.length === 1) {
        throw Object.assign(new Error('Not stored yet'), { code: 'bot/unavailable', details: { requestId: 'host-id' } })
      }
      return true
    },
    after: p => p,
    partFor: id => `${id}-part`,
  })
  assert.equal(await actions.send('bot-a', 'hello'), true)
  assert.ok(calls[0].requestId)
  assert.equal(calls[0].fresh, true)
  const { fresh: _firstFresh, ...firstWithoutFresh } = calls[0]
  assert.deepEqual(calls[1], { ...firstWithoutFresh, requestId: 'host-id' })
  assert.equal(calls[1].fresh, undefined)
  assert.equal(await actions.send('bot-a', 'hello'), true)
  assert.notEqual(calls[2].requestId, calls[0].requestId)
  assert.equal(calls[2].fresh, true)
  assert.equal(await actions.send('bot-a', 'hello', { requestId: 'explicit-id' }), true)
  assert.equal(calls[3].requestId, 'explicit-id')
  assert.equal(calls[3].fresh, undefined)
})

test('team-core send resolves on host confirmation without waiting on a slow background pull', async () => {
  let pullCalls = 0
  let resolvePull
  let failSend = false
  const actions = teamActions({
    call: async (endpoint) => {
      assert.equal(endpoint, 'send')
      if (failSend) throw new Error('offline')
      return true
    },
    after: (p) => p.then(async (value) => {
      pullCalls += 1
      await new Promise((resolve) => { resolvePull = resolve })
      return value
    }),
    partFor: id => id,
  })
  const result = await actions.send('bot-a', 'hello')
  assert.equal(result, true)
  assert.equal(pullCalls, 1)
  resolvePull()

  failSend = true
  await assert.rejects(() => actions.send('bot-a', 'hello'), /offline/)
  assert.equal(pullCalls, 1)
})
