import assert from 'node:assert/strict'
import { test, beforeEach } from 'node:test'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import {
  captureAdmissionBaseline, chatOfSession, clearDraftIfContentMatches, clearDraftIfMatches, dropPartDraft, dropSentDraft,
  flushDrafts, forgetKeptFiles, hasLivePartDraft, hasUnpersistedDraftTexts, isSentAdmitted, keepDraft, keepSentDraft,
  markSentAdmitted, maxUserSeqOf, peekSentDraft, pruneDrafts, readDraftQuotes, readDraftText, replaceDraftIfMatches, setDraftPendingSend, takeDraft, takeSentDraft,
} from '../src/client/draft-keep.js'
import { createSource } from '../src/client/sources.js'
import { teamActions } from '../src/client/team-actions.js'
import { STORAGE } from '../src/client/storage.js'

const memoryStorage = () => {
  const values = new Map()
  return {
    getItem: key => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => { values.set(key, String(value)) },
    removeItem: (key) => { values.delete(key) },
  }
}

const image = name => ({ kind: 'image', file: { name } })

let storage
beforeEach(() => {
  storage = memoryStorage()
  forgetKeptFiles()
})

const roster = {
  byId: {
    bee: { id: 'bee', sessionId: 'bee-2', parts: ['bee', 'bee-2'] },
    'bee-2': { id: 'bee', sessionId: 'bee-2', parts: ['bee', 'bee-2'] },
    chief: { id: 'chief', parts: ['chief'] },
  },
  roomsById: {
    room: { id: 'room', sessionId: 'room-3', ownParts: ['room', 'room-3'] },
  },
}

// Built before any test is declared: under --test-force-exit the runner ends the
// process once the tests declared so far are done, so tests declared after a
// top-level await would never run.
const PLUGIN_DIR = dirname(dirname(fileURLToPath(import.meta.url)))
const keeperBundle = await build({
  stdin: {
    contents: "export { DraftKeeper } from './src/client/composer.js'; export { keepDraft, takeDraft, forgetKeptFiles } from './src/client/draft-keep.js'",
    resolveDir: PLUGIN_DIR,
  },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom'],
})

test('a Session finds its chat and the part the chat is on', () => {
  assert.deepEqual(chatOfSession(roster, 'bee'), { id: 'bee', part: 'bee-2' })
  assert.deepEqual(chatOfSession(roster, 'bee-2'), { id: 'bee', part: 'bee-2' })
  assert.deepEqual(chatOfSession(roster, 'chief'), { id: 'chief', part: 'chief' })
  assert.deepEqual(chatOfSession(roster, 'room-3'), { id: 'room', part: 'room-3' })
  assert.deepEqual(chatOfSession(roster, 'room'), { id: 'room', part: 'room-3' })
  assert.equal(chatOfSession(roster, 'agent-session'), undefined, 'a DSH Agent Session is not a chat')
  assert.equal(chatOfSession(roster, ''), undefined)
})

test('coming back to the same part gets the files back; the shell keeps the text itself', () => {
  keepDraft({ chatId: 'bee', part: 'bee-2', text: 'hello', files: [image('red.png')] }, storage)
  const back = takeDraft({ chatId: 'bee', part: 'bee-2', text: 'hello', attached: 0 }, storage)
  assert.equal(back.text, '')
  assert.deepEqual(back.files.map(item => item.file.name), ['red.png'])
  assert.equal(back.from, 'bee-2')
})

test('a newer part gets the text and the files when its box is empty', () => {
  keepDraft({ chatId: 'bee', part: 'bee', text: 'hello', files: [image('red.png')] }, storage)
  const back = takeDraft({ chatId: 'bee', part: 'bee-2', text: '', attached: 0 }, storage)
  assert.equal(back.text, 'hello')
  assert.equal(back.files.length, 1)
  assert.equal(back.from, 'bee')
})

test('a box that already has its own text or files keeps them', () => {
  keepDraft({ chatId: 'bee', part: 'bee', text: 'old', files: [image('red.png')] }, storage)
  const back = takeDraft({ chatId: 'bee', part: 'bee-2', text: 'typed here', attached: 1 }, storage)
  assert.equal(back.text, '')
  assert.deepEqual(back.files, [])
  assert.equal(back.from, undefined)
})

test('a send or an emptied box leaves nothing to take back', () => {
  keepDraft({ chatId: 'bee', part: 'bee-2', text: 'hello', files: [image('red.png')] }, storage)
  keepDraft({ chatId: 'bee', part: 'bee-2', text: '', files: [] }, storage)
  assert.equal(storage.getItem(STORAGE.drafts), '{}')
  const back = takeDraft({ chatId: 'bee', part: 'bee-3', text: '', attached: 0 }, storage)
  assert.deepEqual(back, { text: '', files: [], from: undefined })
})

test('a sent text is remembered for this page and Session only, and read once', () => {
  keepDraft({ chatId: 'bee', part: 'bee-2', text: 'hello', files: [] }, storage)
  keepSentDraft({ chatId: 'bee', sessionId: 'bee-2', text: 'hello', baseline: captureAdmissionBaseline() })
  assert.deepEqual(JSON.parse(storage.getItem(STORAGE.drafts)), { bee: { part: 'bee-2', text: 'hello' } }, 'the shared draft store is not touched')
  assert.equal(takeSentDraft({ chatId: 'bee', sessionId: 'bee-3' }), undefined, 'another Session of the chat does not read it')
  assert.equal(peekSentDraft({ chatId: 'bee', sessionId: 'bee-2' })?.text, 'hello')
  assert.equal(takeSentDraft({ chatId: 'bee', sessionId: 'bee-2' })?.text, 'hello')
  assert.equal(takeSentDraft({ chatId: 'bee', sessionId: 'bee-2' }), undefined, 'the sent text is read once')
})

test('a settled send forgets its text, so a later visit cannot clear a same-text draft', () => {
  keepSentDraft({ chatId: 'bee', sessionId: 'bee-2', text: '继续' })
  keepSentDraft({ chatId: 'bee', sessionId: 'bee-3', text: 'another' })
  dropSentDraft({ chatId: 'bee', sessionId: 'bee-2' })
  assert.equal(takeSentDraft({ chatId: 'bee', sessionId: 'bee-2' }), undefined)
  assert.equal(takeSentDraft({ chatId: 'bee', sessionId: 'bee-3' })?.text, 'another', 'only that Session is forgotten')
})

test('a deleted chat takes this page\'s sent marks with it, and only that chat\'s', () => {
  keepSentDraft({ chatId: 'bee', sessionId: 'bee-a', text: 'one' })
  keepSentDraft({ chatId: 'bee', sessionId: 'bee-b', text: 'two' })
  keepSentDraft({ chatId: 'chief', sessionId: 'chief', text: 'three' })
  pruneDrafts(['bee'], storage)
  assert.equal(takeSentDraft({ chatId: 'bee', sessionId: 'bee-a' }), undefined)
  assert.equal(takeSentDraft({ chatId: 'bee', sessionId: 'bee-b' }), undefined)
  assert.equal(takeSentDraft({ chatId: 'chief', sessionId: 'chief' })?.text, 'three')
})

test('admission verification distinguishes new Host admissions from pre-existing history and unconfirmed attempts', () => {
  const oldChat = {
    order: ['u1'],
    nodes: {
      get: k => (k === 'u1' ? { kind: 'user', anchorSeq: 4, data: { seq: 4, content: [{ type: 'text', text: '继续' }] } } : undefined),
      values: () => [{ kind: 'user', anchorSeq: 4, data: { seq: 4, content: [{ type: 'text', text: '继续' }] } }],
    },
  }
  assert.equal(maxUserSeqOf(oldChat), 4)
  const baseline = captureAdmissionBaseline({
    chat: oldChat,
    pendingSubmissions: [{ requestId: 'old-req', text: '继续' }],
    queue: [{ id: 'old-q', source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] }],
  })
  const watch = { text: ' 继续 ', baseline, admitted: false }
  // Nothing new since baseline: not admitted.
  assert.equal(isSentAdmitted(watch, {
    chat: oldChat,
    pendingSubmissions: [{ requestId: 'old-req', text: '继续' }],
    queue: [{ id: 'old-q', source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] }],
  }), false)
  // A new accepted pendingSubmission confirms admission (trimmed like DSH serializeDraftPrompt).
  assert.equal(isSentAdmitted(watch, { pendingSubmissions: [{ requestId: 'new-req', text: '继续' }] }), true)
  // A new user queue row confirms admission; a bot-sourced row does not.
  assert.equal(isSentAdmitted(watch, { queue: [{ id: 'bot-q', source: { kind: 'bot' }, content: [{ type: 'text', text: '继续' }] }] }), false)
  assert.equal(isSentAdmitted(watch, { queue: [{ id: 'new-q', source: { kind: 'user' }, content: [{ type: 'image' }, { type: 'text', text: '继续' }] }] }), true)
  // A new durable user or steering node above baseline.maxUserSeq confirms admission.
  const admittedChat = {
    order: ['u1', 's2'],
    nodes: {
      get: k => (k === 's2' ? { kind: 'steering', anchorSeq: 7, data: { seq: 7, messageId: 'new-steer', source: { kind: 'user', rpcId: 'new-req' }, content: [{ type: 'text', text: '继续' }] } } : oldChat.nodes.get(k)),
      values: () => [
        ...oldChat.nodes.values(),
        { kind: 'steering', anchorSeq: 7, data: { seq: 7, messageId: 'new-steer', source: { kind: 'user', rpcId: 'new-req' }, content: [{ type: 'text', text: '继续' }] } },
      ],
    },
  }
  assert.equal(isSentAdmitted(watch, { chat: admittedChat }), true)
  // Latching admitted via markSentAdmitted sticks even after echoes retire.
  keepSentDraft({ chatId: 'bee', sessionId: 'bee-2', text: '继续', baseline })
  markSentAdmitted({ chatId: 'bee', sessionId: 'bee-2' })
  assert.equal(isSentAdmitted(peekSentDraft({ chatId: 'bee', sessionId: 'bee-2' }), {}), true)
})


test('in-memory attachment drafts are never silently dropped across many chats and clear on pruneDrafts', () => {
  const foldedPaste = { kind: 'file', file: new File(['x'.repeat(20_000)], 'pasted-log.txt', { type: 'text/plain' }) }
  keepDraft({ chatId: 'chat-0', part: 'part-0', text: '', files: [foldedPaste] }, storage)
  for (let i = 1; i <= 40; i += 1) {
    keepDraft({ chatId: `chat-${i}`, part: `part-${i}`, text: '', files: [image(`${i}.png`)] }, storage)
  }
  assert.deepEqual(takeDraft({ chatId: 'chat-0', part: 'part-0', text: '', attached: 0 }, storage).files.map(item => item.file.name), ['pasted-log.txt'], 'folded pasted text in an earlier chat must survive beyond 32 other attachment drafts')
  assert.deepEqual(takeDraft({ chatId: 'chat-40', part: 'part-40', text: '', attached: 0 }, storage).files.map(item => item.file.name), ['40.png'])
  pruneDrafts(['chat-0'], storage)
  assert.deepEqual(takeDraft({ chatId: 'chat-0', part: 'part-0', text: '', attached: 0 }, storage).files, [], 'deleting a chat still frees its attachment draft')
})

test('sent draft watches are bounded least-recently-used memory, keeping the active send', () => {
  for (let i = 0; i < 256; i += 1) keepSentDraft({ chatId: `chat-${i}`, sessionId: 's', text: `send ${i}` })
  assert.equal(peekSentDraft({ chatId: 'chat-0', sessionId: 's' })?.text, 'send 0')
  keepSentDraft({ chatId: 'chat-256', sessionId: 's', text: 'send 256' })
  assert.equal(peekSentDraft({ chatId: 'chat-0', sessionId: 's' })?.text, 'send 0', 'the active send survives eviction')
  assert.equal(peekSentDraft({ chatId: 'chat-1', sessionId: 's' }), undefined, 'the least recently used send watch is evicted')
  assert.equal(peekSentDraft({ chatId: 'chat-256', sessionId: 's' })?.text, 'send 256')
})

test('dropPartDraft drops only the named part and hasLivePartDraft detects another tab\'s draft on the same part', () => {
  keepDraft({ chatId: 'bee', part: 'bee', text: 'older', files: [image('a.png')] }, storage)
  assert.equal(hasLivePartDraft({ chatId: 'bee', part: 'bee-2' }, storage), false)
  dropPartDraft({ chatId: 'bee', part: 'bee-2' }, storage)
  assert.deepEqual(JSON.parse(storage.getItem(STORAGE.drafts)), { bee: { part: 'bee', text: 'older' } })
  keepDraft({ chatId: 'bee', part: 'bee-2', text: 'fresh', files: [] }, storage)
  assert.equal(hasLivePartDraft({ chatId: 'bee', part: 'bee-2' }, storage), true)
  dropPartDraft({ chatId: 'bee', part: 'bee-2' }, storage)
  assert.equal(hasLivePartDraft({ chatId: 'bee', part: 'bee-2' }, storage), false)
})

test('a removed image stays removed', () => {
  keepDraft({ chatId: 'bee', part: 'bee-2', text: '', files: [image('green.png'), image('blue.png')] }, storage)
  keepDraft({ chatId: 'bee', part: 'bee-2', text: '', files: [image('blue.png')] }, storage)
  const back = takeDraft({ chatId: 'bee', part: 'bee-2', text: '', attached: 0 }, storage)
  assert.deepEqual(back.files.map(item => item.file.name), ['blue.png'])
})

test('each chat keeps its own draft', () => {
  keepDraft({ chatId: 'bee', part: 'bee-2', text: 'for Bee', files: [image('bee.png')] }, storage)
  keepDraft({ chatId: 'chief', part: 'chief', text: 'for Chief', files: [] }, storage)
  assert.deepEqual(takeDraft({ chatId: 'chief', part: 'chief', text: 'for Chief', attached: 0 }, storage).files, [])
  assert.deepEqual(takeDraft({ chatId: 'bee', part: 'bee-2', text: '', attached: 0 }, storage).files.map(item => item.file.name), ['bee.png'])
})

test('the text is kept in browser storage, the files are not', () => {
  keepDraft({ chatId: 'bee', part: 'bee-2', text: 'hello', files: [image('red.png')] }, storage)
  assert.deepEqual(JSON.parse(storage.getItem(STORAGE.drafts)), { bee: { part: 'bee-2', text: 'hello' } })
  forgetKeptFiles()
  const back = takeDraft({ chatId: 'bee', part: 'bee-3', text: '', attached: 0 }, storage)
  assert.equal(back.text, 'hello', 'a reload still carries the text to a newer part')
  assert.deepEqual(back.files, [])
})

test('broken or missing storage keeps nothing and breaks nothing', () => {
  storage.setItem(STORAGE.drafts, 'not json')
  assert.deepEqual(takeDraft({ chatId: 'bee', part: 'bee-2', text: '', attached: 0 }, storage), { text: '', files: [], from: undefined })
  const throwing = { getItem: () => { throw new Error('blocked') }, setItem: () => { throw new Error('blocked') } }
  keepDraft({ chatId: 'bee', part: 'bee-2', text: 'hello', files: [] }, throwing)
  assert.equal(takeDraft({ chatId: 'bee', part: 'bee-3', text: '', attached: 0 }, throwing).text, '')
})

test('a deleted chat takes its draft with it', () => {
  keepDraft({ chatId: 'bee', part: 'bee-2', text: 'hello', files: [image('red.png')] }, storage)
  keepDraft({ chatId: 'chief', part: 'chief', text: 'stay', files: [] }, storage)
  pruneDrafts(['bee'], storage)
  assert.deepEqual(JSON.parse(storage.getItem(STORAGE.drafts)), { chief: { part: 'chief', text: 'stay' } })
  assert.deepEqual(takeDraft({ chatId: 'bee', part: 'bee-2', text: '', attached: 0 }, storage).files, [])
})

test('paste cards wait for their files again, in the part the draft went to', () => {
  const ui = createSource({ paste: {} })
  const actions = teamActions({ call: async () => ({}), after: value => value, partFor: id => id, roster: createSource({}), ui, live: createSource({}), cards: createSource({}), heldCards: createSource({}), turnClock: createSource({}), panelFolded: () => false })
  const id = actions.addPaste('bee', 'long text', 'Pasted text (9 characters).txt')
  actions.linkPastes('bee', [{ blockId: id, attachmentId: 'draft-1' }])
  actions.reopenPastes('bee', 'bee')
  assert.deepEqual(ui.getSnapshot().paste.bee.map(block => block.attachmentId), [null])
  actions.linkPastes('bee', [{ blockId: id, attachmentId: 'draft-2' }])
  actions.reopenPastes('bee', 'bee-2')
  assert.equal(ui.getSnapshot().paste.bee, undefined)
  assert.deepEqual(ui.getSnapshot().paste['bee-2'].map(block => [block.text, block.attachmentId]), [['long text', null]])
  actions.reopenPastes(undefined, 'bee-2')
  assert.equal(ui.getSnapshot().paste['bee-2'].length, 1, 'a draft with no cards moves none')
})

// The files go back through the shell's own draft intake; a DSH that renames it must
// fail here, not silently in a Bot chat.
test('the pinned DSH conversation service has the draft intake the keeper uses', async () => {
  const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
  const harness = process.env.DSH_HARNESS ?? join(PLUGIN, 'dev', 'harness')
  const require = createRequire(join(harness, 'package.json'))
  const types = require.resolve('@deepseek-ai/dsh-client-ui-conversation/package.json')
  const { readFile } = await import('node:fs/promises')
  const service = await readFile(join(dirname(types), 'lib', 'types', 'client', 'service.d.ts'), 'utf8')
  assert.match(service, /createDrafts\(sessionId: SessionId, files: readonly File\[\], uploadImages: boolean\): readonly ComposerAttachment\[\];/)
  assert.match(service, /resolveDraftAttachments\(ids: readonly DraftAttachmentId\[\]\): readonly ComposerAttachment\[\];/)
  assert.match(service, /releaseDraftAttachment\(id: DraftAttachmentId\): void;/)
  const input = await readFile(join(dirname(types), 'lib', 'types', 'client', 'contract', 'input.d.ts'), 'utf8')
  assert.match(input, /addAttachments\(ids: readonly DraftAttachmentId\[\]\): boolean;/)
  assert.match(input, /readonly phase: 'plain' \| 'adjudicating' \| 'claimed' \| 'submitting' \| 'sending';/)
  assert.match(input, /readonly queue: InboxState\['next-turn'\];/)
  const records = await readFile(join(dirname(types), 'lib', 'types', 'client', 'contract', 'records.d.ts'), 'utf8')
  assert.match(records, /export interface UserMessageNode \{[\s\S]*?messageId\?: MessageId;/)
  assert.match(records, /export interface SteeringMessageNode \{[\s\S]*?messageId: MessageId;/)
  const sessionTypes = require.resolve('@deepseek-ai/dsh-api-session-controller/package.json')
  const sessionSnap = await readFile(join(dirname(sessionTypes), 'lib', 'types', 'client', 'contract', 'snapshot.d.ts'), 'utf8')
  assert.match(sessionSnap, /readonly requestId: SessionRequestId;/)
  assert.match(sessionSnap, /readonly pendingSubmissions: readonly PendingSubmission\[\];/)
  assert.match(sessionSnap, /readonly openState: OpenState;/)
  const chatTypes = require.resolve('@deepseek-ai/dsh-client-ui-chat/package.json')
  const chatSnap = await readFile(join(dirname(chatTypes), 'lib', 'types', 'client', 'contract', 'snapshot.d.ts'), 'utf8')
  assert.match(chatSnap, /chat: ChatSnapshot;/)
  assert.match(chatSnap, /readonly nodes: ChatNodeStore;/)
  const chatMsg = await readFile(join(dirname(chatTypes), 'lib', 'types', 'client', 'conversation-nodes', 'message.d.ts'), 'utf8')
  assert.match(chatMsg, /user: ReferencedUserMessageNode;/)
  assert.match(chatMsg, /steering: ReferencedSteeringMessageNode;/)
  const uiSessionTypes = require.resolve('@deepseek-ai/dsh-client-ui-session/package.json')
  const uiSession = await readFile(join(dirname(uiSessionTypes), 'lib', 'types', 'client', 'index.d.ts'), 'utf8')
  assert.match(uiSession, /useProjection: UseProjection;/)
  const agentTypes = require.resolve('@deepseek-ai/dsh-agent/package.json')
  const agent = await readFile(join(dirname(agentTypes), 'lib', 'types', 'types.d.ts'), 'utf8')
  assert.match(agent, /readonly 'next-step': readonly UserMessage\[\];/)
  assert.match(agent, /inbox: InboxWireState;/)
})


function loadKeeper(localStorage, extraGlobals = {}) {
  let cursor = 0
  const slots = []
  const pendingEffects = []
  const depsChanged = (prev, next) => prev === undefined || next === undefined || prev.length !== next.length || next.some((v, i) => !Object.is(v, prev[i]))
  const scheduleEffect = (fn, deps) => {
    const i = cursor++
    const prev = slots[i]
    if (prev === undefined || depsChanged(prev.deps, deps)) {
      const cell = prev ?? {}
      cell.deps = deps
      slots[i] = cell
      pendingEffects.push(() => {
        cell.cleanup?.()
        cell.cleanup = fn()
      })
    }
  }
  const react = {
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    Fragment: 'fragment',
    useRef: (init) => {
      const i = cursor++
      if (slots[i] === undefined) slots[i] = { current: init }
      return slots[i]
    },
    useEffect: scheduleEffect,
    useLayoutEffect: scheduleEffect,
    useState: init => [typeof init === 'function' ? init() : init, () => {}],
    useMemo: make => make(),
    useCallback: fn => fn,
  }
  const mod = { exports: {} }
  const warnings = []
  runInNewContext(keeperBundle.outputFiles[0].text, {
    module: mod, exports: mod.exports, localStorage,
    console: { warn: (...args) => warnings.push(args) },
    require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: node => node } : {}),
    ...extraGlobals,
  })
  const render = (props) => {
    cursor = 0
    pendingEffects.length = 0
    mod.exports.DraftKeeper(props)
    for (const fn of pendingEffects.splice(0)) fn()
  }
  const unmount = () => {
    for (const cell of slots) cell?.cleanup?.()
    slots.length = 0
  }
  // A fresh mount of the same module: the component's refs start empty, the kept draft
  // stays in storage, as when the user leaves the chat and comes back.
  const remount = (props) => {
    unmount()
    render(props)
  }
  return { ...mod.exports, render, remount, unmount, warnings }
}

test('DraftKeeper releases refused drafts, tells the user, and does not retry on every later send', () => {
  const ls = memoryStorage()
  const { keepDraft: keep, takeDraft: take, render } = loadKeeper(ls)
  keep({ chatId: 'bee', part: 'bee-2', text: 'hello', files: [image('red.png')] }, ls)

  const released = []
  const reopened = []
  const notices = []
  let restores = 0
  const actions = {
    draftFiles: ids => ids.map(id => image(id)),
    restoreDraftFiles: (_sid, files) => { restores += 1; return files.map((_, i) => `draft-${i + 1}`) },
    releaseDraftFiles: ids => released.push(...ids),
    reopenPastes: (from, to) => reopened.push([from, to]),
    notice: text => notices.push(text),
  }
  const inputActions = { setDraft() {}, addAttachments: () => false }
  const state = { draft: 'hello', attachmentIds: [], phase: 'plain' }
  const props = { sessionId: 'bee-2', inputActions, actions, useRoster: pick => pick(roster), useInput: pick => pick(state) }
  render(props)

  assert.deepEqual(released, ['draft-1'], 'refused drafts must be released so uploads do not leak')
  assert.deepEqual(reopened, [], 'paste cards stay closed when attachments were refused')
  assert.equal(notices.length, 1, 'the user hears the files could not come back')
  const now = take({ chatId: 'bee', part: 'bee-2', text: 'hello', attached: 0 }, ls)
  assert.equal(now.files.length, 0, 'the draft is kept from what the box holds now')

  // A send and its return to plain do not run the failed restore again.
  state.phase = 'sending'
  render(props)
  state.draft = ''
  state.phase = 'plain'
  render(props)
  assert.equal(restores, 1)
  assert.equal(notices.length, 1)
})

test('DraftKeeper waits while a send is in flight and restores once the composer returns to plain', () => {
  const ls = memoryStorage()
  const { keepDraft: keep, takeDraft: take, render } = loadKeeper(ls)
  keep({ chatId: 'bee', part: 'bee', text: 'carry me', files: [image('red.png')] }, ls)

  const setDrafts = []
  const attached = []
  const reopened = []
  const actions = {
    draftFiles: ids => ids.map(() => image('red.png')),
    restoreDraftFiles: () => ['draft-9'],
    releaseDraftFiles: () => assert.fail('should not release when waiting on frozen phase'),
    reopenPastes: (from, to) => reopened.push([from, to]),
  }
  const inputActions = {
    setDraft: text => setDrafts.push(text),
    addAttachments: ids => { attached.push(...ids); return true },
  }
  const state = { draft: '', attachmentIds: [], phase: 'sending' }
  const props = {
    sessionId: 'bee-2', inputActions, actions,
    useRoster: pick => pick(roster),
    useInput: pick => pick(state),
  }

  render(props)
  assert.deepEqual(setDrafts, [])
  assert.deepEqual(attached, [])
  const preserved = take({ chatId: 'bee', part: 'bee-2', text: '', attached: 0 }, ls)
  assert.equal(preserved.text, 'carry me')
  assert.deepEqual(Array.from(preserved.files, item => item.file.name), ['red.png'])

  state.phase = 'plain'
  render(props)
  assert.deepEqual(setDrafts, ['carry me'])
  assert.deepEqual(attached, ['draft-9'])
  assert.deepEqual(reopened, [['bee', 'bee-2']])
})

test('DraftKeeper releases unattached drafts and preserves kept text/files if restore throws', () => {
  const ls = memoryStorage()
  const { keepDraft: keep, takeDraft: take, render, warnings } = loadKeeper(ls)
  keep({ chatId: 'bee', part: 'bee', text: 'keep me', files: [image('red.png')] }, ls)

  const released = []
  const actions = {
    draftFiles: () => [],
    restoreDraftFiles: () => ['draft-boom'],
    releaseDraftFiles: ids => released.push(...ids),
    reopenPastes: () => {},
  }
  const inputActions = {
    setDraft() {},
    addAttachments: () => { throw new Error('boom') },
  }
  render({
    sessionId: 'bee-2', inputActions, actions,
    useRoster: pick => pick(roster),
    useInput: pick => pick({ draft: '', attachmentIds: [], phase: 'plain' }),
  })

  assert.deepEqual(released, ['draft-boom'])
  assert.equal(warnings.length, 1)
  const stillKept = take({ chatId: 'bee', part: 'bee-2', text: '', attached: 0 }, ls)
  assert.equal(stillKept.text, 'keep me')
  assert.deepEqual(Array.from(stillKept.files, item => item.file.name), ['red.png'])
})

test('pruning drops only the chats named, so another team\'s drafts in the same browser stay', () => {
  keepDraft({ chatId: 'bee', part: 'bee-2', text: 'this team', files: [] }, storage)
  keepDraft({ chatId: 'other-team-bot', part: 'x', text: 'another team', files: [] }, storage)
  pruneDrafts([], storage)
  pruneDrafts(['gone-bot'], storage)
  assert.deepEqual(Object.keys(JSON.parse(storage.getItem(STORAGE.drafts))).sort(), ['bee', 'other-team-bot'])
})

test('a paste card whose file the composer no longer has waits for it again', () => {
  const ui = createSource({ paste: {} })
  const actions = teamActions({ call: async () => ({}), after: value => value, partFor: id => id, roster: createSource({}), ui, live: createSource({}), cards: createSource({}), heldCards: createSource({}), turnClock: createSource({}), panelFolded: () => false })
  const kept = actions.addPaste('s1', 'kept text', 'Pasted text (9 characters).txt')
  const stale = actions.addPaste('s1', 'stale text', 'Pasted text (10 characters).txt')
  actions.linkPastes('s1', [{ blockId: kept, attachmentId: 'live' }, { blockId: stale, attachmentId: 'released' }])
  actions.unlinkPastes('s1', [stale])
  assert.deepEqual(ui.getSnapshot().paste.s1.map(block => [block.text, block.attachmentId]), [['kept text', 'live'], ['stale text', null]])
  const before = ui.getSnapshot()
  actions.unlinkPastes('s1', [stale])
  assert.equal(ui.getSnapshot(), before, 'nothing to change keeps the state')
})

test('DraftKeeper stops keeping a draft that is being sent, and keeps it again if the send fails', () => {
  const ls = memoryStorage()
  const { takeDraft: take, render } = loadKeeper(ls)
  const actions = {
    draftFiles: ids => ids.map(id => image(`${id}.png`)),
    restoreDraftFiles: () => [],
    releaseDraftFiles: () => {},
    reopenPastes: () => {},
  }
  const inputActions = { setDraft() {}, addAttachments: () => true }
  const state = { draft: 'look at this', attachmentIds: ['img'], phase: 'plain' }
  const props = { sessionId: 'bee-2', inputActions, actions, useRoster: pick => pick(roster), useInput: pick => pick(state) }
  render(props)
  assert.deepEqual(Array.from(take({ chatId: 'bee', part: 'bee-2', text: '', attached: 0 }, ls).files, item => item.file.name), ['img.png'])

  // Send pressed; the composer closes before the Host answers: nothing comes back.
  state.phase = 'sending'
  render(props)
  // A plain copy: the keeper runs in its own vm context, whose objects are not this realm's.
  assert.deepEqual(JSON.parse(JSON.stringify(take({ chatId: 'bee', part: 'bee-3', text: '', attached: 0 }, ls))), { text: '', files: [] })

  // The send failed and the shell gave the draft back.
  state.phase = 'plain'
  render(props)
  const back = take({ chatId: 'bee', part: 'bee-3', text: '', attached: 0 }, ls)
  assert.equal(back.text, 'look at this')
  assert.deepEqual(Array.from(back.files, item => item.file.name), ['img.png'])
})

test('owned Classic Agent Sessions get stable draft keys and survive switches and pruning', () => {
  const classicRoster = {
    ...roster,
    agentOf: { 'classic-s1': 'agent-a' },
    agents: [{ id: 'agent-a', sessions: ['classic-s1', 'classic-s2'] }],
  }
  assert.deepEqual(chatOfSession(classicRoster, 'classic-s1'), { id: 'classic-s1', part: 'classic-s1' })
  assert.deepEqual(chatOfSession(classicRoster, 'classic-s2'), { id: 'classic-s2', part: 'classic-s2' })
  assert.equal(chatOfSession(classicRoster, 'unowned-session'), undefined)

  keepDraft({ chatId: 'classic-s1', part: 'classic-s1', text: 'draft one', files: [image('one.png')] }, storage)
  keepDraft({ chatId: 'classic-s2', part: 'classic-s2', text: 'draft two', files: [] }, storage)
  keepDraft({ chatId: 'bee', part: 'bee-2', text: 'bot draft', files: [] }, storage)
  const stored = JSON.parse(storage.getItem(STORAGE.drafts))
  assert.equal(stored['classic-s1'].text, 'draft one')
  assert.equal(stored['classic-s2'].text, 'draft two')
  assert.equal(stored.bee.text, 'bot draft')
  const back = takeDraft({ chatId: 'classic-s1', part: 'classic-s1', text: 'draft one', attached: 0 }, storage)
  assert.deepEqual(back.files.map(item => item.file.name), ['one.png'])

  pruneDrafts(['classic-s1'], storage)
  const afterPrune = JSON.parse(storage.getItem(STORAGE.drafts))
  assert.equal(afterPrune['classic-s1'], undefined)
  assert.equal(afterPrune['classic-s2'].text, 'draft two')
  assert.equal(afterPrune.bee.text, 'bot draft')
})

test('keepDraft preserves structured quotes when legacy callers omit quotes, clears on explicit [], and retains dirty quotes on storage quota error', () => {
  keepDraft({
    chatId: 'bee',
    part: 'bee-2',
    text: 'draft body',
    files: [],
    quotes: [{ quote: 'Excerpt A', note: 'Fix this' }],
  }, storage)
  assert.deepEqual(readDraftQuotes('bee', storage), [{ quote: 'Excerpt A', note: 'Fix this' }])

  // Another tab (e.g., DSH Web plugin composer) edits text without passing `quotes`.
  keepDraft({ chatId: 'bee', part: 'bee-2', text: 'edited in plugin tab', files: [] }, storage)
  assert.equal(readDraftText('bee', storage), 'edited in plugin tab')
  assert.deepEqual(readDraftQuotes('bee', storage), [{ quote: 'Excerpt A', note: 'Fix this' }])

  // Explicit `quotes: []` clears them.
  keepDraft({ chatId: 'bee', part: 'bee-2', text: '', files: [], quotes: [] }, storage)
  assert.deepEqual(readDraftQuotes('bee', storage), [])

  // Storage quota failure returns false so callers can retain an in-memory fallback.
  const failingStorage = {
    getItem: key => storage.getItem(key),
    setItem: () => { throw new Error('QuotaExceededError') },
    removeItem: key => storage.removeItem(key),
  }
  const persisted = keepDraft({
    chatId: 'bee',
    part: 'bee-2',
    text: '',
    files: [],
    quotes: [{ quote: 'Unsaved quota quote', note: '' }],
  }, failingStorage)
  assert.equal(persisted, false)
})

// Real DSH session + conversation fixtures matching SessionSnapshot and ChatSnapshot.
const chatSnapshot = (messages = []) => {
  const map = new Map()
  const order = []
  for (const [index, msg] of messages.entries()) {
    const key = `msg-${index + 1}`
    order.push(key)
    map.set(key, {
      kind: msg.kind ?? 'user',
      anchorSeq: msg.seq,
      data: {
        kind: msg.kind ?? 'user',
        ...(msg.messageId !== undefined ? { messageId: msg.messageId } : {}),
        seq: msg.seq,
        content: [{ type: 'text', text: msg.text }],
        source: { kind: 'user', ...(msg.rpcId !== undefined ? { rpcId: msg.rpcId } : {}) },
      },
    })
  }
  return { views: { get: target => (target === 'chat' ? { order, nodes: { get: k => map.get(k), values: () => [...map.values()] } } : undefined) } }
}

const sessionHooks = ({ session = { openState: 'open', pendingSubmissions: [] }, messages = [], nextStep = [] } = {}) => {
  const conv = { messages }
  const inbox = { 'next-step': nextStep }
  return {
    session,
    conv,
    inbox,
    useSession: pick => pick(session),
    useConversation: pick => pick(chatSnapshot(conv.messages)),
    useProjection: (key, pick) => {
      const value = key === 'inbox' ? inbox : undefined
      return typeof pick === 'function' ? pick(value) : value
    },
  }
}

test('DraftKeeper clears the sent text only after Host admission is confirmed (#1891)', () => {
  const ls = memoryStorage()
  const { render, remount } = loadKeeper(ls)
  const setDrafts = []
  const actions = {
    draftFiles: () => [],
    restoreDraftFiles: () => [],
    releaseDraftFiles: () => {},
    reopenPastes: () => {},
  }
  const inputActions = { setDraft: text => setDrafts.push(text), addAttachments: () => true }
  const state = { draft: 'hello there', attachmentIds: [], phase: 'plain', queue: [] }
  const host = sessionHooks()
  const props = {
    sessionId: 'bee-2', inputActions, actions,
    useRoster: pick => pick(roster),
    useInput: pick => pick(state),
    useSession: host.useSession,
    useConversation: host.useConversation,
  }

  // The user types, sends, and leaves before the shell commits the emptied draft.
  render(props)
  state.phase = 'sending'
  render(props)

  // Returning while history is still loading waits without wiping or keeping stale text.
  state.phase = 'plain'
  host.session.openState = 'loading'
  remount(props)
  assert.deepEqual(setDrafts, [], 'waits for session history before deciding')
  assert.deepEqual(JSON.parse(ls.getItem(STORAGE.drafts)), {}, 'does not re-keep stale text while loading')

  // Host history opens with the admitted durable user message: now the stale draft clears.
  host.session.openState = 'open'
  host.conv.messages = [{ seq: 1, text: 'hello there' }]
  render(props)
  assert.deepEqual(setDrafts, [''], 'the admitted sent text is cleared from the box')
  assert.deepEqual(JSON.parse(ls.getItem(STORAGE.drafts)), {}, 'and it is not carried to a newer part')
})

test('DraftKeeper preserves an unsent draft when a mid-send navigation aborted or Host refused before admission (#2003 review)', () => {
  const ls = memoryStorage()
  const { render, remount } = loadKeeper(ls)
  const setDrafts = []
  const state = { draft: '继续', attachmentIds: [], phase: 'plain', queue: [] }
  // Pre-existing turn already contains the same text at seq 2.
  const host = sessionHooks({ messages: [{ seq: 2, text: '继续' }] })
  const props = {
    sessionId: 'bee-2',
    inputActions: { setDraft: text => setDrafts.push(text), addAttachments: () => true },
    actions: { draftFiles: () => [], restoreDraftFiles: () => [], releaseDraftFiles: () => {}, reopenPastes: () => {} },
    useRoster: pick => pick(roster),
    useInput: pick => pick(state),
    useSession: host.useSession,
    useConversation: host.useConversation,
  }

  render(props)
  state.phase = 'sending'
  render(props)

  // User navigated away before Host accepted (aborted on scope disposal or refused):
  // no new pendingSubmission, queue item, or durable message above seq 2 exists.
  state.phase = 'plain'
  remount(props)
  assert.deepEqual(setDrafts, [], 'unconfirmed send must NOT wipe the unsent draft')
  assert.deepEqual(JSON.parse(ls.getItem(STORAGE.drafts)), { bee: { part: 'bee-2', text: '继续' } }, 'the unsent draft stays kept for retry')
})

test('DraftKeeper does not carry a sent text to the part the chat moved to', () => {
  const ls = memoryStorage()
  const { render, remount } = loadKeeper(ls)
  const setDrafts = []
  const actions = {
    draftFiles: () => [],
    restoreDraftFiles: () => [],
    releaseDraftFiles: () => {},
    reopenPastes: () => {},
  }
  const inputActions = { setDraft: text => setDrafts.push(text), addAttachments: () => true }
  const state = { draft: 'hello there', attachmentIds: [], phase: 'plain', queue: [] }
  const host = sessionHooks()
  const props = {
    sessionId: 'bee-2', inputActions, actions,
    useRoster: pick => pick(roster),
    useInput: pick => pick(state),
    useSession: host.useSession,
    useConversation: host.useConversation,
  }

  remount(props)
  state.phase = 'sending'
  render(props)
  // The chat moved on to a newer part while the reply finished; its box starts empty.
  state.phase = 'plain'
  state.draft = ''
  const moved = { ...props, sessionId: 'bee-4', useRoster: pick => pick({ byId: { 'bee-4': { id: 'bee', sessionId: 'bee-4', parts: ['bee', 'bee-2'] } }, roomsById: {} }) }
  remount(moved)
  assert.deepEqual(setDrafts, [], 'the new part opens empty')
  assert.deepEqual(JSON.parse(ls.getItem(STORAGE.drafts)), {}, 'the sent text is gone for good')
})

test('DraftKeeper keeps a command draft even though its composer closed while it settled', () => {
  const ls = memoryStorage()
  const { render, remount } = loadKeeper(ls)
  const setDrafts = []
  const actions = {
    draftFiles: () => [],
    restoreDraftFiles: () => [],
    releaseDraftFiles: () => {},
    reopenPastes: () => {},
  }
  const inputActions = { setDraft: text => setDrafts.push(text), addAttachments: () => true }
  const state = { draft: '/goal ship it', attachmentIds: [], phase: 'plain', queue: [] }
  const host = sessionHooks()
  const props = {
    sessionId: 'bee-2', inputActions, actions,
    useRoster: pick => pick(roster),
    useInput: pick => pick(state),
    useSession: host.useSession,
    useConversation: host.useConversation,
  }

  remount(props)
  state.phase = 'submitting'
  render(props)
  // A command is not a message that went out: the text stays the user's.
  state.phase = 'plain'
  remount(props)
  assert.deepEqual(setDrafts, [], 'the command text is not cleared')
  assert.deepEqual(JSON.parse(ls.getItem(STORAGE.drafts)), { bee: { part: 'bee-2', text: '/goal ship it' } })
})

// One visit of a composer: the shell mounts it for a chat, in a page that keeps its own
// memory while browser storage is shared by every tab.
const draftKeeperProps = (state, setDrafts, host = sessionHooks()) => ({
  sessionId: 'bee-2',
  inputActions: { setDraft: text => setDrafts.push(text), addAttachments: () => true },
  actions: { draftFiles: () => [], restoreDraftFiles: () => [], releaseDraftFiles: () => {}, reopenPastes: () => {} },
  useRoster: pick => pick(roster),
  useInput: pick => pick(state),
  useSession: host.useSession,
  useConversation: host.useConversation,
  useProjection: host.useProjection,
})

test("a send never clears another tab's draft, and each tab still clears its own admitted sent text (#2003 review)", () => {
  const ls = memoryStorage()
  const tabA = loadKeeper(ls)
  const tabB = loadKeeper(ls)
  const hostA = sessionHooks()
  const hostB = sessionHooks()
  const stateA = { draft: '继续', attachmentIds: [], phase: 'plain', queue: [] }
  const stateB = { draft: '继续', attachmentIds: [], phase: 'plain', queue: [] }
  const setA = []
  const setB = []
  const propsA = draftKeeperProps(stateA, setA, hostA)
  const propsB = draftKeeperProps(stateB, setB, hostB)

  // Tab A sends '继续' and leaves mid-send; Host admits it.
  tabA.render(propsA)
  stateA.phase = 'sending'
  tabA.render(propsA)
  hostA.conv.messages = [{ seq: 1, text: '继续' }]
  hostB.conv.messages = [{ seq: 1, text: '继续' }]

  // Tab B opens bee-2 and writes a fresh unsent draft with the same text '继续'.
  tabB.remount(propsB)
  assert.deepEqual(setB, [], "tab A's sent text does not clear tab B's draft")
  assert.deepEqual(JSON.parse(ls.getItem(STORAGE.drafts)), { bee: { part: 'bee-2', text: '继续' } })

  // Tab A returns to bee-2: even though Tab A's earlier send was admitted, Tab B wrote
  // a fresh unsent draft for bee-2 in shared storage, so Tab A must NOT erase it.
  stateA.phase = 'plain'
  tabA.remount(propsA)
  assert.deepEqual(setA, [], "tab A returning must not erase tab B's fresh same-text draft")
  assert.deepEqual(JSON.parse(ls.getItem(STORAGE.drafts)), { bee: { part: 'bee-2', text: '继续' } })

  // When no other tab wrote a fresh draft for bee-2, Tab A clears its own admitted sent text.
  setA.length = 0
  stateA.draft = '继续2'
  stateA.phase = 'plain'
  tabA.render(propsA)
  stateA.phase = 'sending'
  tabA.render(propsA)
  hostA.conv.messages = [{ seq: 1, text: '继续' }, { seq: 2, text: '继续2' }]
  stateA.phase = 'plain'
  tabA.remount(propsA)
  assert.deepEqual(setA, [''], 'tab A still clears its own admitted sent text when no other tab replaced it')
})

test("clearing a sent draft passes '' to takeDraft so an earlier part's waiting draft is carried instead of wiped (#2003 review)", () => {
  const ls = memoryStorage()
  const { keepDraft: keep, takeDraft: take, render, remount } = loadKeeper(ls)
  keep({ chatId: 'bee', part: 'bee', text: 'older unsent text', files: [image('red.png')] }, ls)

  const setDrafts = []
  const attached = []
  const reopened = []
  const state = { draft: 'look at this', attachmentIds: [], phase: 'sending', queue: [] }
  const host = sessionHooks()
  const props = {
    sessionId: 'bee-2',
    inputActions: {
      setDraft: (text) => { setDrafts.push(text); state.draft = text },
      addAttachments: (ids) => { attached.push(...ids); state.attachmentIds = [...ids]; return true },
    },
    actions: {
      draftFiles: ids => ids.map(() => image('red.png')),
      restoreDraftFiles: () => ['draft-7'],
      releaseDraftFiles: () => {},
      reopenPastes: (from, to) => reopened.push([from, to]),
    },
    useRoster: pick => pick(roster),
    useInput: pick => pick(state),
    useSession: host.useSession,
    useConversation: host.useConversation,
  }

  // Composer opens mid-send on bee-2: earlier part's draft in bee stays untouched.
  render(props)
  const preserved = take({ chatId: 'bee', part: 'bee-2', text: '', attached: 0 }, ls)
  assert.equal(preserved.text, 'older unsent text', "the earlier part's draft is not dropped by the send")
  assert.deepEqual(Array.from(preserved.files, item => item.file.name), ['red.png'])

  // Composer leaves mid-send; Host admits 'look at this'; returning hands stale 'look at this' back.
  state.phase = 'plain'
  host.session.pendingSubmissions = [{ requestId: 'req-1', placement: 'transcript', time: 1, text: 'look at this', attachments: [] }]
  remount(props)
  assert.deepEqual(setDrafts, ['older unsent text'], 'replaces stale sent text with the earlier part draft')
  assert.deepEqual(attached, ['draft-7'])
  assert.deepEqual(reopened, [['bee', 'bee-2']])
  // Next render after restored draft lands must keep it under bee-2 instead of wiping it.
  render(props)
  assert.deepEqual(JSON.parse(ls.getItem(STORAGE.drafts)), { bee: { part: 'bee-2', text: 'older unsent text' } })
})

test("a composer mounted mid-send leaves an earlier part's draft for the take when the send settles normally (#2003 review)", () => {
  const ls = memoryStorage()
  const { keepDraft: keep, takeDraft: take, render } = loadKeeper(ls)
  keep({ chatId: 'bee', part: 'bee', text: 'older unsent text', files: [image('red.png')] }, ls)

  const setDrafts = []
  const state = { draft: 'look at this', attachmentIds: [], phase: 'sending', queue: [] }
  const props = draftKeeperProps(state, setDrafts)

  render(props)
  const preserved = take({ chatId: 'bee', part: 'bee-2', text: '', attached: 0 }, ls)
  assert.equal(preserved.text, 'older unsent text', "the earlier part's draft is not dropped by the send")
  assert.deepEqual(Array.from(preserved.files, item => item.file.name), ['red.png'])

  // The send settles without handing its text back: the earlier draft is carried now.
  state.phase = 'plain'
  state.draft = ''
  render(props)
  assert.deepEqual(setDrafts, ['older unsent text'])
})

// A chat with two parallel Sessions: whichever one the user looks at is the chat's
// current part, as in the roster the client builds.
const parallelRoster = current => ({
  byId: {
    'bee-a': { id: 'bee', sessionId: current, parts: ['bee-a', 'bee-b'] },
    'bee-b': { id: 'bee', sessionId: current, parts: ['bee-a', 'bee-b'] },
  },
  roomsById: {},
})

const parallelProps = (session, state, setDrafts, host = sessionHooks()) => ({
  sessionId: session,
  inputActions: { setDraft: text => setDrafts.push(text), addAttachments: () => true },
  actions: { draftFiles: () => [], restoreDraftFiles: () => [], releaseDraftFiles: () => {}, reopenPastes: () => {} },
  useRoster: pick => pick(parallelRoster(session)),
  useInput: pick => pick(state),
  useSession: host.useSession,
  useConversation: host.useConversation,
})

test("another Session of the same chat does not take the sent text (#2003 review)", () => {
  const ls = memoryStorage()
  const page = loadKeeper(ls)
  const hostA = sessionHooks()
  const hostB = sessionHooks()
  const stateA = { draft: '继续', attachmentIds: [], phase: 'plain', queue: [] }
  const stateB = { draft: '继续', attachmentIds: [], phase: 'plain', queue: [] }
  const setA = []
  const setB = []
  const propsA = parallelProps('bee-a', stateA, setA, hostA)
  const propsB = parallelProps('bee-b', stateB, setB, hostB)

  // Session A is open and sends the text; Host queues it on A.
  page.render(propsA)
  stateA.phase = 'sending'
  page.render(propsA)
  stateA.queue = [{ id: 'q-1', source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] }]

  // The user switches to parallel Session B, whose unsent draft has the same text.
  page.remount(propsB)
  assert.deepEqual(setB, [], "Session A's sent text does not clear B's draft")

  // Clear B's draft before returning so B does not carry its text into A; A still
  // clears its own admitted sent text because B never consumed A's sent watch.
  stateB.draft = ''
  page.render(propsB)
  stateA.phase = 'plain'
  page.remount(propsA)
  assert.deepEqual(setA, [''], 'A still clears its own admitted sent text')
})

test("a different draft in another Session does not consume the sent text (#2003 review)", () => {
  const ls = memoryStorage()
  const page = loadKeeper(ls)
  const hostA = sessionHooks()
  const hostB = sessionHooks()
  const stateA = { draft: '继续', attachmentIds: [], phase: 'plain', queue: [] }
  const stateB = { draft: 'other', attachmentIds: [], phase: 'plain', queue: [] }
  const setA = []
  const setB = []
  const propsA = parallelProps('bee-a', stateA, setA, hostA)
  const propsB = parallelProps('bee-b', stateB, setB, hostB)

  page.render(propsA)
  stateA.phase = 'sending'
  page.render(propsA)
  hostA.conv.messages = [{ seq: 1, text: '继续' }]

  page.remount(propsB)
  assert.deepEqual(setB, [], "B's own draft is untouched")
  // Returning to A clears A's stale sent text and carries B's kept draft rather than
  // leaving A's sent text in the box (which would happen if B had consumed A's watch).
  stateA.phase = 'plain'
  page.remount(propsA)
  assert.deepEqual(setA, ['other'], "B did not consume A's admitted sent text")
})

test('isSentAdmitted normalizes quote-reply boundaries (blank lines and inline quote separator) without collapsing plain text (#2003 review)', () => {
  const baseline = captureAdmissionBaseline()
  // Single newline between quote and body vs DSH serializeDraftPrompt blank line.
  assert.equal(isSentAdmitted(
    { text: '> quote\nhello', baseline, admitted: false },
    { pendingSubmissions: [{ requestId: 'r1', text: '> quote\n\nhello' }] },
  ), true)
  // Inline QuoteNode clipboard projection (`> quote Please explain`) vs serialized `> quote\n\nPlease explain`.
  assert.equal(isSentAdmitted(
    { text: '> quote Please explain', baseline, admitted: false },
    { chat: chatSnapshot([{ seq: 1, text: '> quote\n\nPlease explain' }]).views.get('chat') },
  ), true)
  // Multi-line quote + intro + reply body across queue and next-step channels.
  assert.equal(isSentAdmitted(
    { text: 'intro\n> line 1\n> line 2\nPlease explain', baseline, admitted: false },
    { queue: [{ id: 'q1', source: { kind: 'user' }, content: [{ type: 'text', text: 'intro\n\n> line 1\n> line 2\n\nPlease explain' }] }] },
  ), true)
  assert.equal(isSentAdmitted(
    { text: 'intro > line 1\n> line 2 Please explain', baseline, admitted: false },
    { nextStep: [{ id: 's1', source: { kind: 'user' }, content: [{ type: 'text', text: 'intro\n\n> line 1\n> line 2\n\nPlease explain' }] }] },
  ), true)
  // Plain text blank-line differences and mismatched replies must NOT falsely match.
  assert.equal(isSentAdmitted(
    { text: 'hello\nworld', baseline, admitted: false },
    { pendingSubmissions: [{ requestId: 'r2', text: 'hello\n\nworld' }] },
  ), false)
  assert.equal(isSentAdmitted(
    { text: 'hello world', baseline, admitted: false },
    { pendingSubmissions: [{ requestId: 'r3', text: 'hello\n\nworld' }] },
  ), false)
  assert.equal(isSentAdmitted(
    { text: '> quote\nhello', baseline, admitted: false },
    { pendingSubmissions: [{ requestId: 'r4', text: '> quote\n\nother' }] },
  ), false)
})

test('DraftKeeper clears an admitted quote+body reply even when editor draft and serialized prompt differ at the quote boundary (#2003 review)', () => {
  for (const draftText of ['> quoted text\nPlease explain', '> quoted text Please explain']) {
    const ls = memoryStorage()
    const { render, remount } = loadKeeper(ls)
    const setDrafts = []
    const state = { draft: draftText, attachmentIds: [], phase: 'plain', queue: [] }
    const host = sessionHooks()
    const props = draftKeeperProps(state, setDrafts, host)

    render(props)
    state.phase = 'sending'
    render(props)

    // Host serializes quote boundary with a blank line (`\n\n`).
    host.conv.messages = [{ seq: 1, text: '> quoted text\n\nPlease explain' }]
    state.phase = 'plain'
    remount(props)
    assert.deepEqual(setDrafts, [''], `must clear stale quote reply draft: ${JSON.stringify(draftText)}`)
    assert.deepEqual(JSON.parse(ls.getItem(STORAGE.drafts)), {})
  }
})

test('DraftKeeper uses the pre-send baseline so fast local Host acceptance before the sending effect still clears on return (#2003 review)', () => {
  const ls = memoryStorage()
  const { render, remount } = loadKeeper(ls)
  const setDrafts = []
  const state = { draft: 'fast local send', attachmentIds: [], phase: 'plain', queue: [] }
  const host = sessionHooks({ messages: [{ seq: 2, text: 'earlier' }] })
  const props = draftKeeperProps(state, setDrafts, host)

  // Plain render establishes pre-send baseline at seq 2.
  render(props)

  // Fast local Host admits seq 3 BEFORE DraftKeeper's 'sending' effect runs.
  state.phase = 'sending'
  host.conv.messages = [{ seq: 2, text: 'earlier' }, { seq: 3, text: 'fast local send' }]
  render(props)

  // User navigates away and later returns with stale sent text in editor.
  state.phase = 'plain'
  remount(props)
  assert.deepEqual(setDrafts, [''], 'fast local acceptance must not be absorbed into the send baseline')
  assert.deepEqual(JSON.parse(ls.getItem(STORAGE.drafts)), {})
})

test('DraftKeeper confirms steering admission via inbox next-step projection when pendingSubmissions already retired (#2003 review)', () => {
  const ls = memoryStorage()
  const { render, remount } = loadKeeper(ls)
  const setDrafts = []
  const state = { draft: 'stop and check tests', attachmentIds: [], phase: 'plain', queue: [] }
  const host = sessionHooks({
    nextStep: [{ id: 'old-steer', source: { kind: 'user' }, content: [{ type: 'text', text: 'stop and check tests' }] }],
  })
  const props = draftKeeperProps(state, setDrafts, host)

  render(props)
  state.phase = 'sending'
  render(props)

  // Failed/aborted steer: only the pre-existing baseline next-step item exists -> must NOT clear.
  state.phase = 'plain'
  remount(props)
  assert.deepEqual(setDrafts, [], 'pre-existing next-step item must not falsely confirm a failed steer')

  // Retry steer: Host admits a new next-step item and retires pendingSubmissions before step completes.
  state.phase = 'sending'
  render(props)
  host.inbox['next-step'] = [
    ...host.inbox['next-step'],
    { id: 'new-steer', source: { kind: 'user' }, content: [{ type: 'text', text: 'stop and check tests' }] },
  ]
  state.phase = 'plain'
  remount(props)
  assert.deepEqual(setDrafts, [''], 'new inbox next-step item confirms steering admission and clears stale draft')
})

test('entering sending or dropPartDraft cancels a pending 300ms debounced draft write and syncs cross-tab hasLivePartDraft (#2003 review)', async () => {
  const ls = memoryStorage()
  const { render, remount } = loadKeeper(ls, { setTimeout, clearTimeout })
  const setDrafts = []
  const state = { draft: 'typed just before enter', attachmentIds: [], phase: 'plain', queue: [] }
  const host = sessionHooks()
  const props = draftKeeperProps(state, setDrafts, host)

  // Plain typing schedules a 300ms debounced write (not in storage yet).
  render(props)
  assert.equal(ls.getItem(STORAGE.drafts), null, 'debounced write should still be pending')

  // User presses Enter within 300ms -> must clear and cancel the debounce timer.
  state.phase = 'sending'
  render(props)
  await new Promise(resolve => setTimeout(resolve, 350))
  assert.equal(ls.getItem(STORAGE.drafts), '{}', 'cancelled debounce timer must not resurrect the sent draft')

  // Another tab writes a fresh draft directly into shared storage while this tab's cache holds '{}'.
  ls.setItem(STORAGE.drafts, JSON.stringify({ bee: { part: 'bee-2', text: 'typed just before enter' } }))
  host.conv.messages = [{ seq: 1, text: 'typed just before enter' }]
  state.phase = 'plain'
  remount(props)
  assert.deepEqual(setDrafts, [], 'synced hasLivePartDraft must detect another tab writing a fresh draft')
  assert.deepEqual(JSON.parse(ls.getItem(STORAGE.drafts)), { bee: { part: 'bee-2', text: 'typed just before enter' } })

  // Direct dropPartDraft also cancels a pending 300ms debounced write for that part.
  const ls2 = memoryStorage()
  keepDraft({ chatId: 'bee', part: 'bee-2', text: 'debounced drop', files: [] }, ls2, { deferMs: 300 })
  dropPartDraft({ chatId: 'bee', part: 'bee-2' }, ls2)
  await new Promise(resolve => setTimeout(resolve, 350))
  assert.equal(ls2.getItem(STORAGE.drafts), '{}')
})

test('clearing an admitted sent draft lands a rescued question-card draft cleanly without re-injecting the sent text (#2003 review)', () => {
  const ls = memoryStorage()
  const { render, remount } = loadKeeper(ls)
  const setDrafts = []
  const consumed = []
  let rescuedMap = {}
  const state = { draft: 'sent message', attachmentIds: [], phase: 'plain', queue: [], occurrences: [] }
  const host = sessionHooks()
  const props = {
    sessionId: 'bee-2',
    inputActions: {
      setDraft: (text) => { setDrafts.push(text); state.draft = text },
      addAttachments: () => true,
    },
    actions: {
      draftFiles: () => [],
      restoreDraftFiles: () => [],
      releaseDraftFiles: () => {},
      reopenPastes: () => {},
      consumeRescuedDraft: (chatId, sessionId, text) => {
        consumed.push([chatId, sessionId, text])
        rescuedMap = {}
      },
    },
    useRoster: pick => pick(roster),
    useInput: pick => pick(state),
    useSession: host.useSession,
    useConversation: host.useConversation,
    useProjection: host.useProjection,
    useRescuedDrafts: pick => pick(rescuedMap),
  }

  render(props)
  state.phase = 'sending'
  render(props)

  // While away, Host admits the sent message and an interrupted question card rescues a draft.
  rescuedMap = { bee: 'rescued answer' }
  state.phase = 'plain'
  host.session.openState = 'loading'
  remount(props)
  assert.deepEqual(setDrafts, [], 'waits while session is loading before deciding')

  host.session.openState = 'open'
  host.conv.messages = [{ seq: 1, text: 'sent message' }]
  render(props)
  assert.deepEqual(setDrafts, ['rescued answer'], 'replaces stale sent text with only the rescued answer')
  assert.deepEqual(consumed, [['bee', 'bee-2', 'rescued answer']])
  assert.deepEqual(JSON.parse(ls.getItem(STORAGE.drafts)), { bee: { part: 'bee-2', text: 'rescued answer' } })
})

test('maxUserSeqOf skips trailing synthetic user nodes without seq and works with plain iterables without Iterator#filter (#2003 review)', () => {
  const nodes = new Map([
    ['u1', { kind: 'user', anchorSeq: 4, data: { seq: 4, content: [{ type: 'text', text: 'durable' }] } }],
    ['u-opt', { kind: 'user', data: { content: [{ type: 'text', text: 'optimistic' }] } }],
  ])
  const chatWithTrailingOptimistic = { order: ['u1', 'u-opt'], nodes }
  assert.equal(maxUserSeqOf(chatWithTrailingOptimistic), 4)

  // Plain iterable (no `.filter` method, simulating Safari < 18.4 / older WebView).
  const plainIterable = {
    [Symbol.iterator]() {
      const list = [{ kind: 'user', anchorSeq: 6, data: { seq: 6, content: [{ type: 'text', text: 'hello' }] } }]
      let index = 0
      return { next: () => (index < list.length ? { value: list[index++], done: false } : { value: undefined, done: true }) }
    },
  }
  const chatWithPlainIterable = { nodes: { values: () => plainIterable } }
  assert.equal(maxUserSeqOf(chatWithPlainIterable), 6)
  assert.equal(isSentAdmitted(
    { text: 'hello', baseline: { maxUserSeq: 5, pendingIds: new Set(), queueIds: new Set() }, admitted: false },
    { chat: chatWithPlainIterable },
  ), true)
})

test('a pre-existing baseline-queued message draining into the transcript does not satisfy admission of an identical unsent retry (#2003 review)', () => {
  const baseline = captureAdmissionBaseline({
    chat: chatSnapshot([{ seq: 2, messageId: 'm-1', text: 'earlier' }]).views.get('chat'),
    pendingSubmissions: [{ requestId: 'rpc-pending', text: '继续' }],
    queue: [{ id: 'q-old', source: { kind: 'user', rpcId: 'rpc-old' }, content: [{ type: 'text', text: '继续' }] }],
  })
  const watch = { text: '继续', baseline, admitted: false }

  // 1) Real DSH path: baseline-queued item drains into transcript carrying its messageId / source.rpcId.
  assert.equal(isSentAdmitted(watch, {
    queue: [],
    chat: chatSnapshot([
      { seq: 2, messageId: 'm-1', text: 'earlier' },
      { seq: 8, messageId: 'q-old', rpcId: 'rpc-old', text: '继续' },
    ]).views.get('chat'),
  }), false, 'baseline-queued message moved into transcript must NOT confirm a new send')

  // Same check when only messageId or only rpcId is present, or when a baseline pendingSubmission enters queue/transcript.
  assert.equal(isSentAdmitted(watch, {
    queue: [],
    chat: chatSnapshot([{ seq: 8, messageId: 'q-old', text: '继续' }]).views.get('chat'),
  }), false, 'messageId alone excludes drained baseline queue item')
  assert.equal(isSentAdmitted(watch, {
    queue: [{ id: 'q-from-pending', source: { kind: 'user', rpcId: 'rpc-pending' }, content: [{ type: 'text', text: '继续' }] }],
  }), false, 'source.rpcId excludes baseline pendingSubmission moving into queue')
  assert.equal(isSentAdmitted(watch, {
    queue: [],
    chat: chatSnapshot([{ seq: 8, messageId: 'm-from-pending', rpcId: 'rpc-pending', text: '继续' }]).views.get('chat'),
  }), false, 'source.rpcId excludes baseline pendingSubmission moving into transcript')

  // 2) Synthetic/unidentified transcript node path (no messageId or rpcId): count-based guard blocks a single drain.
  assert.equal(isSentAdmitted(watch, {
    queue: [],
    chat: chatSnapshot([{ seq: 8, text: '继续' }]).views.get('chat'),
  }), false, 'single unidentified transcript node cannot confirm admission when one baseline-queued item drained')
  assert.equal(isSentAdmitted(watch, {
    queue: [],
    chat: chatSnapshot([{ seq: 8, text: '继续' }, { seq: 10, text: '继续' }]).views.get('chat'),
  }), true, 'second matching transcript node beyond drained baseline count confirms new send')

  // 3) Once a genuinely new message (distinct messageId) also arrives in transcript, admission is confirmed.
  assert.equal(isSentAdmitted(watch, {
    queue: [],
    chat: chatSnapshot([
      { seq: 8, messageId: 'q-old', rpcId: 'rpc-old', text: '继续' },
      { seq: 10, messageId: 'q-new', rpcId: 'rpc-new', text: '继续' },
    ]).views.get('chat'),
  }), true, 'distinct new messageId confirms admission even after old queued message drained')

  // 4) End-to-end DraftKeeper: aborted repeat send while baseline queued message drains preserves unsent retry draft.
  const ls = memoryStorage()
  const { render, remount } = loadKeeper(ls)
  const setDrafts = []
  const state = {
    draft: '继续',
    attachmentIds: [],
    phase: 'plain',
    queue: [{ id: 'q-old', source: { kind: 'user', rpcId: 'rpc-old' }, content: [{ type: 'text', text: '继续' }] }],
  }
  const host = sessionHooks({ messages: [{ seq: 2, messageId: 'm-1', text: 'earlier' }] })
  const props = draftKeeperProps(state, setDrafts, host)

  render(props)
  state.phase = 'sending'
  render(props)

  // User leaves mid-send (aborted before admission); while away, q-old runs and enters the transcript at seq 8.
  state.phase = 'plain'
  state.queue = []
  host.conv.messages = [
    { seq: 2, messageId: 'm-1', text: 'earlier' },
    { seq: 8, messageId: 'q-old', rpcId: 'rpc-old', text: '继续' },
  ]
  remount(props)
  assert.deepEqual(setDrafts, [], 'unsent retry draft must NOT be wiped when only pre-existing queued message drained')
  assert.deepEqual(JSON.parse(ls.getItem(STORAGE.drafts)), { bee: { part: 'bee-2', text: '继续' } })
})

test('unrelated queue or transcript updates on an untouched empty composer do not erase another tab\'s saved draft (#2003 review)', async () => {
  const ls = memoryStorage()
  const storageListeners = []
  const fakeWindow = {
    addEventListener: (type, fn) => { if (type === 'storage') storageListeners.push(fn) },
    removeEventListener: () => {},
  }
  const tabA = loadKeeper(ls, { window: fakeWindow, setTimeout, clearTimeout })
  const tabB = loadKeeper(ls, { setTimeout, clearTimeout })
  const hostA = sessionHooks({ messages: [{ seq: 1, messageId: 'm-1', text: 'hi' }] })
  const hostB = sessionHooks({ messages: [{ seq: 1, messageId: 'm-1', text: 'hi' }] })
  const stateA = {
    draft: '',
    attachmentIds: [],
    phase: 'plain',
    queue: [{ id: 'q-1', source: { kind: 'user' }, content: [{ type: 'text', text: 'queued work' }] }],
  }
  const stateB = { draft: 'Check the deployment notes', attachmentIds: [], phase: 'plain', queue: stateA.queue }
  const setA = []
  const setB = []
  const propsA = draftKeeperProps(stateA, setA, hostA)
  const propsB = draftKeeperProps(stateB, setB, hostB)

  // Tab A opens with an empty composer and settles.
  tabA.render(propsA)
  await new Promise(resolve => setTimeout(resolve, 350))

  // Tab B types and saves a fresh draft in shared storage; browser notifies Tab A via storage event.
  tabB.render(propsB)
  await new Promise(resolve => setTimeout(resolve, 350))
  const savedRaw = ls.getItem(STORAGE.drafts)
  assert.deepEqual(JSON.parse(savedRaw), { bee: { part: 'bee-2', text: 'Check the deployment notes' } })
  for (const fn of storageListeners) fn({ key: STORAGE.drafts, newValue: savedRaw })

  // In Tab A, user deletes the queued item and new host messages / steering / pendingSubmissions arrive
  // without ever editing Tab A's empty composer.
  stateA.queue = []
  hostA.conv.messages = [
    { seq: 1, messageId: 'm-1', text: 'hi' },
    { seq: 2, messageId: 'm-2', text: 'incoming message' },
  ]
  hostA.inbox['next-step'] = [{ id: 'st-1', source: { kind: 'user' }, content: [{ type: 'text', text: 'steer' }] }]
  hostA.session.pendingSubmissions = [{ requestId: 'req-other', placement: 'transcript', time: 2, text: 'other', attachments: [] }]
  tabA.render(propsA)
  await new Promise(resolve => setTimeout(resolve, 350))

  assert.deepEqual(JSON.parse(ls.getItem(STORAGE.drafts)), { bee: { part: 'bee-2', text: 'Check the deployment notes' } }, 'Tab B carry-over draft must survive Tab A queue/transcript updates')
  assert.equal(takeDraft({ chatId: 'bee', part: 'bee-3', text: '', attached: 0 }, ls).text, 'Check the deployment notes')
})

test('deferred restore after loading persists an unadmitted retry draft without needing another edit (#2003 review)', () => {
  const ls = memoryStorage()
  const { render, remount } = loadKeeper(ls)
  const setDrafts = []
  const state = { draft: 'retry me', attachmentIds: [], phase: 'plain', queue: [] }
  const host = sessionHooks()
  const props = draftKeeperProps(state, setDrafts, host)

  render(props)
  state.phase = 'sending'
  render(props)

  // Return while session is still loading, then open with NO admission (aborted send).
  state.phase = 'plain'
  host.session.openState = 'loading'
  remount(props)
  assert.deepEqual(setDrafts, [])
  assert.deepEqual(JSON.parse(ls.getItem(STORAGE.drafts)), {})

  host.session.openState = 'open'
  render(props)
  assert.deepEqual(setDrafts, [], 'unadmitted retry draft stays in composer')
  assert.deepEqual(JSON.parse(ls.getItem(STORAGE.drafts)), { bee: { part: 'bee-2', text: 'retry me' } }, 'deferred restore persists recovered retry draft')
})

test('deferred restore does not overwrite another tab\'s newer live draft when openState finishes loading (#2003 review)', async () => {
  const ls = memoryStorage()
  const tabA = loadKeeper(ls, { setTimeout, clearTimeout })
  const tabB = loadKeeper(ls, { setTimeout, clearTimeout })
  const setA = []
  const setB = []
  const stateA = { draft: 'Run the tests', attachmentIds: [], phase: 'plain', queue: [] }
  const stateB = { draft: 'Review the results', attachmentIds: [], phase: 'plain', queue: [] }
  const hostA = sessionHooks()
  const hostB = sessionHooks()
  const propsA = draftKeeperProps(stateA, setA, hostA)
  const propsB = draftKeeperProps(stateB, setB, hostB)

  // Tab A sends, switches away, and returns while session is still loading.
  tabA.render(propsA)
  stateA.phase = 'sending'
  tabA.render(propsA)
  stateA.phase = 'plain'
  hostA.session.openState = 'loading'
  tabA.remount(propsA)
  assert.deepEqual(setA, [])

  // While Tab A is loading, Tab B saves a newer draft for the same session.
  tabB.render(propsB)
  await new Promise(resolve => setTimeout(resolve, 350))
  assert.deepEqual(JSON.parse(ls.getItem(STORAGE.drafts)), { bee: { part: 'bee-2', text: 'Review the results' } })

  // Tab A finishes loading with unchanged editor/projection values -> must preserve Tab B's draft.
  hostA.session.openState = 'open'
  tabA.render(propsA)
  await new Promise(resolve => setTimeout(resolve, 350))
  assert.deepEqual(setA, [])
  assert.deepEqual(JSON.parse(ls.getItem(STORAGE.drafts)), { bee: { part: 'bee-2', text: 'Review the results' } })
})

test('direct remount on an already-open session does not overwrite another tab\'s newer live draft (#2003 review)', async () => {
  const ls = memoryStorage()
  const tabA = loadKeeper(ls, { setTimeout, clearTimeout })
  const tabB = loadKeeper(ls, { setTimeout, clearTimeout })
  const setA = []
  const setB = []
  const stateA = { draft: 'Run the tests', attachmentIds: [], phase: 'plain', queue: [] }
  const stateB = { draft: 'Review the results', attachmentIds: [], phase: 'plain', queue: [] }
  const hostA = sessionHooks({ openState: 'open' })
  const hostB = sessionHooks({ openState: 'open' })
  const propsA = draftKeeperProps(stateA, setA, hostA)
  const propsB = draftKeeperProps(stateB, setB, hostB)

  // Tab A sends and switches away.
  tabA.render(propsA)
  stateA.phase = 'sending'
  tabA.render(propsA)

  // Tab B saves a newer distinct draft for the same session.
  tabB.render(propsB)
  await new Promise(resolve => setTimeout(resolve, 350))
  assert.deepEqual(JSON.parse(ls.getItem(STORAGE.drafts)), { bee: { part: 'bee-2', text: 'Review the results' } })

  // Tab A directly remounts onto the already-open session without editing -> must preserve Tab B's draft.
  stateA.phase = 'plain'
  tabA.remount(propsA)
  await new Promise(resolve => setTimeout(resolve, 350))
  assert.deepEqual(setA, [])
  assert.deepEqual(JSON.parse(ls.getItem(STORAGE.drafts)), { bee: { part: 'bee-2', text: 'Review the results' } })

  // Once the user genuinely edits in Tab A, that new edit persists normally.
  stateA.draft = 'Updated locally in Tab A'
  tabA.render(propsA)
  await new Promise(resolve => setTimeout(resolve, 350))
  assert.deepEqual(JSON.parse(ls.getItem(STORAGE.drafts)), { bee: { part: 'bee-2', text: 'Updated locally in Tab A' } })
})

test('isSentAdmitted matches inline quote replies whose body contains whitespace-only lines (#2003 review)', () => {
  const baseline = captureAdmissionBaseline()
  // Inline quote followed by body containing a spaces-only line vs DSH serialized blank-line boundary.
  assert.equal(isSentAdmitted(
    { text: '> quote Explain\n \nMore', baseline, admitted: false },
    { pendingSubmissions: [{ requestId: 'r-ws-1', text: '> quote\n\nExplain\n \nMore' }] },
  ), true)
  assert.equal(isSentAdmitted(
    { text: '> quote\nExplain\n \nMore', baseline, admitted: false },
    { chat: chatSnapshot([{ seq: 1, messageId: 'm-ws-1', text: '> quote\n\nExplain\n \nMore' }]).views.get('chat') },
  ), true)
  // Distinct body whitespace must not falsely match.
  assert.equal(isSentAdmitted(
    { text: '> quote Explain\n\nMore', baseline, admitted: false },
    { pendingSubmissions: [{ requestId: 'r-ws-2', text: '> quote\n\nExplain\n \nMore' }] },
  ), false)
})

test('preserving another tab\'s live text draft still keeps this page\'s private attachment draft (#2003 review)', async () => {
  for (const mode of ['direct', 'deferred']) {
    const ls = memoryStorage()
    const tabA = loadKeeper(ls, { setTimeout, clearTimeout })
    const tabB = loadKeeper(ls, { setTimeout, clearTimeout })
    const setA = []
    const setB = []
    const restoredNames = []
    const localFile = image('local-image.png')
    const extraFile = image('extra-image.png')
    const fileMap = { 'att-1': localFile, 'att-2': extraFile }
    const stateA = { draft: 'Run the tests', attachmentIds: [], phase: 'plain', queue: [] }
    const stateB = { draft: 'Review the results', attachmentIds: [], phase: 'plain', queue: [] }
    const hostA = sessionHooks({ openState: 'open' })
    const hostB = sessionHooks({ openState: 'open' })
    const propsA = {
      ...draftKeeperProps(stateA, setA, hostA),
      actions: {
        draftFiles: ids => ids.map(id => fileMap[id]).filter(Boolean),
        restoreDraftFiles: (_sid, files) => {
          restoredNames.push(...files.map(file => file.name))
          return files.map((_file, idx) => `restored-${idx}`)
        },
        releaseDraftFiles: () => {},
        reopenPastes: () => {},
      },
    }
    const propsB = draftKeeperProps(stateB, setB, hostB)

    // Tab A starts a send, switches away, and Tab B saves a competing live text draft.
    tabA.render(propsA)
    stateA.phase = 'sending'
    tabA.render(propsA)

    tabB.render(propsB)
    await new Promise(resolve => setTimeout(resolve, 350))
    assert.deepEqual(JSON.parse(ls.getItem(STORAGE.drafts)), { bee: { part: 'bee-2', text: 'Review the results' } })

    // Tab A returns with a local attachment while the box still holds the sent text.
    stateA.phase = 'plain'
    stateA.attachmentIds = ['att-1']
    if (mode === 'deferred') {
      hostA.session.openState = 'loading'
      tabA.remount(propsA)
      hostA.session.openState = 'open'
      tabA.render(propsA)
    } else {
      tabA.remount(propsA)
    }
    await new Promise(resolve => setTimeout(resolve, 350))
    assert.deepEqual(setA, [], `${mode}: must not clear composer text`)
    assert.deepEqual(JSON.parse(ls.getItem(STORAGE.drafts)), { bee: { part: 'bee-2', text: 'Review the results' } }, `${mode}: Tab B text stays intact`)

    // Adding a second attachment in Tab A without editing text updates private files only.
    stateA.attachmentIds = ['att-1', 'att-2']
    tabA.render(propsA)
    await new Promise(resolve => setTimeout(resolve, 350))
    assert.deepEqual(JSON.parse(ls.getItem(STORAGE.drafts)), { bee: { part: 'bee-2', text: 'Review the results' } }, `${mode}: attachment change does not overwrite Tab B text`)

    // Tab A switches away and remounts with empty attachments -> private attachments restore.
    stateA.attachmentIds = []
    tabA.remount(propsA)
    assert.deepEqual(restoredNames, ['local-image.png', 'extra-image.png'], `${mode}: private attachments survive competing Tab B text draft`)

    // Once restored attachment IDs land on that second remount (with either stale sent text or
    // an empty box in Tab A), Tab B's shared text draft must STILL remain intact.
    for (const secondMountDraft of ['Run the tests', '']) {
      stateA.draft = secondMountDraft
      stateA.attachmentIds = []
      tabA.remount(propsA)
      stateA.attachmentIds = ['restored-0', 'restored-1']
      tabA.render(propsA)
      await new Promise(resolve => setTimeout(resolve, 350))
      assert.deepEqual(
        JSON.parse(ls.getItem(STORAGE.drafts)),
        { bee: { part: 'bee-2', text: 'Review the results' } },
        `${mode} (second remount draft=${JSON.stringify(secondMountDraft)}): Tab B text stays intact`,
      )
    }
  }
})

test('PR #3128 R53 P1-1b & P2-2: conditional draft clear/replace aborts on interleaved write, respects part, and retries ordinary RPC clear after storage recovery', () => {
  // 1. Interleaved B write between initial read and pre-write verify aborts conditional clear without clobbering B.
  for (const usePending of [false, true]) {
    const backing = new Map()
    const seed = usePending
      ? { bee: { part: 'bee-2', text: 'draft A', pendingSend: { requestId: 'req-a', phase: 'delivered-unknown' } } }
      : { bee: { part: 'bee-2', text: 'draft A' } }
    backing.set(STORAGE.drafts, JSON.stringify(seed))
    let gets = 0
    const racedStorage = {
      getItem: (key) => {
        if (key === STORAGE.drafts) {
          gets += 1
          if (gets === 2) {
            backing.set(STORAGE.drafts, JSON.stringify({ bee: { part: 'bee-2', text: 'draft B from other tab' } }))
          }
        }
        return backing.has(key) ? backing.get(key) : null
      },
      setItem: (key, value) => { backing.set(key, String(value)) },
      removeItem: (key) => { backing.delete(key) },
    }
    const ok = usePending
      ? clearDraftIfMatches({ chatId: 'bee', part: 'bee-2', text: 'draft A', requestId: 'req-a' }, racedStorage)
      : clearDraftIfContentMatches({ chatId: 'bee', part: 'bee-2', text: 'draft A', requestId: 'req-a' }, racedStorage)
    assert.equal(ok, false, `usePending=${usePending}: must abort when B wrote before setItem`)
    assert.deepEqual(JSON.parse(backing.get(STORAGE.drafts)), { bee: { part: 'bee-2', text: 'draft B from other tab' } })
  }

  // 2. clearDraftIfContentMatches enforces `part` so another part with identical text is never erased.
  const partLs = memoryStorage()
  keepDraft({ chatId: 'bee', part: 'bee-3', text: 'same text', files: [] }, partLs)
  assert.equal(clearDraftIfContentMatches({ chatId: 'bee', part: 'bee-2', text: 'same text' }, partLs), false)
  assert.equal(readDraftText('bee', partLs), 'same text')
  assert.equal(clearDraftIfContentMatches({ chatId: 'bee', part: 'bee-3', text: 'same text' }, partLs), true)
  assert.equal(readDraftText('bee', partLs), '')

  // 3. Ordinary RPC success (no pendingSend) whose clear write fails queues conditional clear and clears on flushDrafts once storage recovers.
  const retryBacking = new Map()
  let denyWrites = false
  const retryLs = {
    getItem: key => (retryBacking.has(key) ? retryBacking.get(key) : null),
    setItem: (key, value) => {
      if (denyWrites) throw new Error('QuotaExceededError')
      retryBacking.set(key, String(value))
    },
    removeItem: key => { retryBacking.delete(key) },
  }
  keepDraft({ chatId: 'bee', part: 'bee-2', text: 'sent once', files: [] }, retryLs)
  denyWrites = true
  assert.equal(clearDraftIfContentMatches({ chatId: 'bee', part: 'bee-2', text: 'sent once', requestId: 'req-plain' }, retryLs), false)
  assert.equal(JSON.parse(retryBacking.get(STORAGE.drafts)).bee.text, 'sent once')
  denyWrites = false
  flushDrafts(retryLs)
  assert.equal(JSON.parse(retryBacking.get(STORAGE.drafts)).bee, undefined, 'queued ordinary conditional clear must finish on flushDrafts')

  // 4. If another window saved a newer draft before storage recovered, flushDrafts must NOT delete it.
  keepDraft({ chatId: 'bee', part: 'bee-2', text: 'sent twice', files: [] }, retryLs)
  denyWrites = true
  assert.equal(clearDraftIfContentMatches({ chatId: 'bee', part: 'bee-2', text: 'sent twice', requestId: 'req-plain-2' }, retryLs), false)
  denyWrites = false
  keepDraft({ chatId: 'bee', part: 'bee-2', text: 'newer draft from B', files: [] }, retryLs)
  flushDrafts(retryLs)
  assert.equal(readDraftText('bee', retryLs), 'newer draft from B')

  // 5. replaceDraftIfMatches updates non-empty residual when matching and aborts when another window overwrote disk.
  const repLs = memoryStorage()
  keepDraft({ chatId: 'bee', part: 'bee-2', text: 'msg A', files: [], quotes: [{ quote: 'Q1', note: '' }] }, repLs)
  assert.equal(replaceDraftIfMatches({
    chatId: 'bee',
    part: 'bee-2',
    expectedText: 'msg A',
    expectedQuotes: [{ quote: 'Q1', note: '' }],
    nextPart: 'bee-2',
    nextText: '',
    nextQuotes: [{ quote: 'Q1', note: '' }],
  }, repLs), true)
  assert.deepEqual(JSON.parse(repLs.getItem(STORAGE.drafts)).bee, { part: 'bee-2', text: '', quotes: [{ quote: 'Q1', note: '' }] })
  assert.equal(setDraftPendingSend({
    chatId: 'bee',
    part: 'bee-2',
    text: 'wrong',
    quotes: [],
    pendingSend: { requestId: 'r-x', phase: 'delivered-unknown' },
  }, repLs), false)
})

test('PR #3128 R53 P2-3: debounced clear writes to storage when timer fires', async () => {
  const ls = memoryStorage()
  keepDraft({ chatId: 'bee', part: 'bee-2', text: 'to clear', files: [] }, ls)
  assert.equal(JSON.parse(ls.getItem(STORAGE.drafts)).bee.text, 'to clear')

  keepDraft({ chatId: 'bee', part: 'bee-2', text: '', files: [], quotes: [] }, ls, { deferMs: 25 })
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(JSON.parse(ls.getItem(STORAGE.drafts)).bee, undefined, 'debounced clear must persist deletion to disk')
  assert.equal(hasUnpersistedDraftTexts(), false)
})

test('PR #3128 R54 P1-1, P1-3 & P2-2: post-last-read setItem race, quote-id & rev collision, debounced retry vs B draft, and debounced clear retry', async () => {
  const loadDraftKeep = async () => {
    const out = await build({
      entryPoints: [join(dirname(fileURLToPath(import.meta.url)), '../src/client/draft-keep.js')],
      bundle: true,
      format: 'cjs',
      platform: 'browser',
      write: false,
      logLevel: 'silent',
    })
    const sb = {
      console,
      setTimeout,
      clearTimeout,
      crypto: globalThis.crypto,
      module: { exports: {} },
    }
    sb.exports = sb.module.exports
    sb.globalThis = sb
    runInNewContext(out.outputFiles[0].text, sb)
    return sb.module.exports
  }

  // 1. R54 P1-1(a): B writes full draft AFTER A's last getItem and BEFORE A's setItem commits (both plain & pendingSend clear).
  for (const usePending of [false, true]) {
    const modA = await loadDraftKeep()
    const modB = await loadDraftKeep()
    const map = new Map()
    const rawLs = {
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => { map.set(k, String(v)) },
      removeItem: k => { map.delete(k) },
    }
    modA.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'draft A', files: [] }, rawLs)
    if (usePending) {
      modA.setDraftPendingSend({ chatId: 'bee', part: 'bee-2', text: 'draft A', pendingSend: { requestId: 'req-a', phase: 'delivered-unknown' } }, rawLs)
    }
    let raceFired = false
    const racedLsA = {
      getItem: k => rawLs.getItem(k),
      setItem: (k, v) => {
        if (!raceFired && k === STORAGE.drafts) {
          raceFired = true
          // B saves a brand-new draft while A mirrors the derived manifest after committing A's delete tombstone!
          modB.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'draft B from B', files: [] }, rawLs)
        }
        rawLs.setItem(k, v)
      },
      removeItem: k => rawLs.removeItem(k),
    }
    const cleared = usePending
      ? modA.clearDraftIfMatches({ chatId: 'bee', part: 'bee-2', text: 'draft A', requestId: 'req-a' }, racedLsA)
      : modA.clearDraftIfContentMatches({ chatId: 'bee', part: 'bee-2', text: 'draft A', requestId: 'req-a' }, racedLsA)
    assert.equal(raceFired, true)
    assert.equal(cleared, true, `usePending=${usePending}: tombstone committed before B wrote a newer draft`)
    const cold = await loadDraftKeep()
    assert.equal(cold.readDraftText('bee', rawLs), 'draft B from B', `usePending=${usePending}: cold read must preserve B's draft`)
    assert.equal(JSON.parse(rawLs.getItem(STORAGE.drafts)).bee.text, 'draft B from B', `usePending=${usePending}: manifest mirror must preserve B's draft`)
  }

  // 2. R54 P1-1(b): Independent quote with same text but different quote ID (and same plain text rev) must not be cleared by A.
  {
    const modA = await loadDraftKeep()
    const modB = await loadDraftKeep()
    const ls = memoryStorage()
    modA.keepDraft({ chatId: 'bee', part: 'bee-2', text: '', files: [], quotes: [{ id: 'q-a', quote: 'Shared excerpt', note: '' }] }, ls)
    modB.keepDraft({ chatId: 'bee', part: 'bee-2', text: '', files: [], quotes: [{ id: 'q-b', quote: 'Shared excerpt', note: '' }] }, ls)
    assert.equal(
      modA.clearDraftIfContentMatches({ chatId: 'bee', part: 'bee-2', text: '', quotes: [{ id: 'q-a', quote: 'Shared excerpt', note: '' }] }, ls),
      false,
      'different quote ID & rev must prevent A from clearing B independent quote',
    )
    const cold = await loadDraftKeep()
    assert.equal(cold.readDraftQuotes('bee', ls)[0]?.id, 'q-b')
  }

  // 3. R54 P1-3: Debounced recovery retry in A must NOT overwrite B's newer persisted draft and must keep unpersisted risk.
  {
    const modA = await loadDraftKeep()
    const modB = await loadDraftKeep()
    const map = new Map()
    let blockA = true
    const lsA = {
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => { if (blockA) throw new Error('QuotaExceededError'); map.set(k, String(v)) },
      removeItem: k => { map.delete(k) },
    }
    const lsB = {
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => { map.set(k, String(v)) },
      removeItem: k => { map.delete(k) },
    }
    modA.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'unsaved from A', files: [] }, lsA, { deferMs: 300 })
    modA.flushDrafts(lsA)
    assert.equal(modA.hasUnpersistedDraftTexts(), true)

    modB.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'newer saved by B', files: [] }, lsB)
    blockA = false
    modA.flushDrafts(lsA)
    const cold = await loadDraftKeep()
    assert.equal(cold.readDraftText('bee', lsB), 'newer saved by B', 'recovery retry must never overwrite B newer draft')
    assert.equal(modA.hasUnpersistedDraftTexts(), true, 'A unsaved draft must stay flagged when B owns disk')
  }

  // 4. R54 P2-2: Debounced clear write failure retries conditionally on flushDrafts without deleting B's newer draft.
  for (const bIntervenes of [false, true]) {
    const modA = await loadDraftKeep()
    const modB = await loadDraftKeep()
    const map = new Map()
    let blockA = false
    const lsA = {
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => { if (blockA) throw new Error('QuotaExceededError'); map.set(k, String(v)) },
      removeItem: k => { map.delete(k) },
    }
    const lsB = {
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => { map.set(k, String(v)) },
      removeItem: k => { map.delete(k) },
    }
    modA.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'old text', files: [] }, lsA)
    blockA = true
    modA.keepDraft({ chatId: 'bee', part: 'bee-2', text: '', files: [], quotes: [] }, lsA, { deferMs: 25 })
    await new Promise(resolve => setTimeout(resolve, 60))
    assert.equal(JSON.parse(map.get(STORAGE.drafts)).bee.text, 'old text')

    if (bIntervenes) modB.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'newer from B', files: [] }, lsB)
    blockA = false
    modA.flushDrafts(lsA)
    const cold = await loadDraftKeep()
    assert.equal(
      cold.readDraftText('bee', lsB),
      bIntervenes ? 'newer from B' : '',
      `bIntervenes=${bIntervenes}: debounced clear retry must clean old draft but preserve B`,
    )
  }

  // 5. R55 P1-1(a): B saves ANOTHER chat (chatB) during A's clear/replace of chatA -> cold read of chatB stays intact.
  {
    const modA = await loadDraftKeep()
    const modB = await loadDraftKeep()
    const map = new Map()
    const rawLs = {
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => { map.set(k, String(v)) },
      removeItem: k => { map.delete(k) },
    }
    modA.keepDraft({ chatId: 'chat-a', part: 'pa', text: 'draft A', files: [] }, rawLs)
    let raced = false
    const racedLsA = {
      getItem: k => rawLs.getItem(k),
      setItem: (k, v) => {
        if (!raced && k === STORAGE.drafts) {
          raced = true
          modB.keepDraft({ chatId: 'chat-b', part: 'pb', text: 'new B in other chat', files: [] }, rawLs)
        }
        rawLs.setItem(k, v)
      },
      removeItem: k => rawLs.removeItem(k),
    }
    modA.clearDraftIfContentMatches({ chatId: 'chat-a', part: 'pa', text: 'draft A' }, racedLsA)
    assert.equal(raced, true)
    const cold = await loadDraftKeep()
    assert.equal(cold.readDraftText('chat-b', rawLs), 'new B in other chat', 'concurrent other-chat draft must survive cold read via authoritative slot')
  }

  // 6. R55 P1-1(b): Double-interleave on same chat (B-1 during clear, B-2 during repair) -> cold read sees B-2, never B-1.
  {
    const modA = await loadDraftKeep()
    const modB = await loadDraftKeep()
    const map = new Map()
    const rawLs = {
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => { map.set(k, String(v)) },
      removeItem: k => { map.delete(k) },
    }
    modA.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'draft A', files: [] }, rawLs)
    let manifestWrites = 0
    const racedLsA = {
      getItem: k => rawLs.getItem(k),
      setItem: (k, v) => {
        if (k === STORAGE.drafts) {
          manifestWrites += 1
          if (manifestWrites === 1) modB.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'new B-1', files: [] }, rawLs)
          else if (manifestWrites === 2) modB.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'new B-2', files: [] }, rawLs)
        }
        rawLs.setItem(k, v)
      },
      removeItem: k => rawLs.removeItem(k),
    }
    assert.equal(modA.clearDraftIfContentMatches({ chatId: 'bee', part: 'bee-2', text: 'draft A' }, racedLsA), true)
    const cold = await loadDraftKeep()
    assert.equal(cold.readDraftText('bee', rawLs), 'new B-2', 'double-interleave during repair must preserve latest B-2')
    assert.equal(JSON.parse(rawLs.getItem(STORAGE.drafts)).bee.text, 'new B-2', 'manifest mirror must also preserve latest B-2')
  }

  // 7. R55 P1-3: B saves between flushDrafts baseline check and commit -> B stays intact and A retains unpersisted risk.
  {
    const modA = await loadDraftKeep()
    const modB = await loadDraftKeep()
    const map = new Map()
    let blockA = true
    let raceFlush = false
    const rawLs = {
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => { map.set(k, String(v)) },
      removeItem: k => { map.delete(k) },
    }
    const lsA = {
      getItem: k => rawLs.getItem(k),
      setItem: (k, v) => {
        if (blockA) throw new Error('QuotaExceededError')
        if (!raceFlush && k === STORAGE.drafts) {
          raceFlush = true
          modB.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'raced B during flush', files: [] }, rawLs)
        }
        rawLs.setItem(k, v)
      },
      removeItem: k => rawLs.removeItem(k),
    }
    modA.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'A unsaved', files: [] }, lsA, { deferMs: 300 })
    modA.flushDrafts(lsA)
    blockA = false
    modA.flushDrafts(lsA)
    assert.equal(raceFlush, true)
    const cold = await loadDraftKeep()
    assert.equal(cold.readDraftText('bee', rawLs), 'raced B during flush')
    assert.equal(modA.hasUnpersistedDraftTexts(), true)
  }

  // 8. R55 P1-4: B saves BEFORE debounced clear timer fires, timer write is denied, recovery flushDrafts must NOT delete B.
  {
    const modA = await loadDraftKeep()
    const modB = await loadDraftKeep()
    const map = new Map()
    let blockA = false
    const rawLs = {
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => { map.set(k, String(v)) },
      removeItem: k => { map.delete(k) },
    }
    const lsA = {
      getItem: k => rawLs.getItem(k),
      setItem: (k, v) => { if (blockA) throw new Error('QuotaExceededError'); rawLs.setItem(k, v) },
      removeItem: k => rawLs.removeItem(k),
    }
    modA.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'old from A', files: [] }, lsA)
    modA.keepDraft({ chatId: 'bee', part: 'bee-2', text: '', files: [], quotes: [] }, lsA, { deferMs: 30 })
    // B writes BEFORE the 30ms debounce timer fires!
    modB.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'new from B before timer', files: [] }, rawLs)
    blockA = true
    await new Promise(resolve => setTimeout(resolve, 65))
    blockA = false
    modA.flushDrafts(lsA)
    const cold = await loadDraftKeep()
    assert.equal(cold.readDraftText('bee', rawLs), 'new from B before timer', 'failed debounced clear must NEVER bind to B draft saved before timer fired')
  }

  // 9. R55 P2-2: Slot-only write rejection rolls back manifest and returns false without split-brain rev.
  {
    const modA = await loadDraftKeep()
    const map = new Map()
    let denySlot = false
    const ls = {
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => {
        if (denySlot && String(k).startsWith(`${STORAGE.drafts}:slot:`)) throw new Error('SlotQuotaError')
        map.set(k, String(v))
      },
      removeItem: k => { map.delete(k) },
    }
    modA.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'pending text', files: [] }, ls)
    const revBefore = modA.readDraftRev('bee', ls)
    denySlot = true
    const ok = modA.setDraftPendingSend({
      chatId: 'bee',
      part: 'bee-2',
      text: 'pending text',
      pendingSend: { requestId: 'req-slot-1', phase: 'delivered-unknown' },
    }, ls)
    assert.equal(ok, false, 'slot write failure must return false instead of split-brain success')
    assert.equal(modA.readDraftRev('bee', ls), revBefore, 'failed slot write must not advance in-memory rev')
    assert.equal(JSON.parse(map.get(STORAGE.drafts)).bee.pendingSend, undefined, 'manifest must roll back on slot failure')
    denySlot = false
    assert.equal(modA.setDraftPendingSend({
      chatId: 'bee',
      part: 'bee-2',
      text: 'pending text',
      pendingSend: { requestId: 'req-slot-1', phase: 'delivered-unknown' },
    }, ls), true)
    assert.equal(modA.clearDraftIfMatches({
      chatId: 'bee',
      part: 'bee-2',
      text: 'pending text',
      requestId: 'req-slot-1',
      expectedRev: modA.readDraftRev('bee', ls),
    }, ls), true)
    assert.equal(modA.readDraftText('bee', ls), '')
  }
})

test('PR #3128 R56 P1-1..P1-3 & P2-1..P2-2: guarded rollback, deleted-slot tombstones, same-text local edit identity, debounced clear races, repaired rev compatibility, and slot-rejection retry', async () => {
  const draftKeepUrl = new URL('../src/client/draft-keep.js', import.meta.url).href
  let seq = 0
  const loadDraftKeep = () => import(`${draftKeepUrl}?r56=${Date.now()}-${++seq}`)

  // 1. R55 P1-1(a): Manifest write failure in writeEntry after B committed newer slot must NOT roll back B's slot.
  {
    const modA = await loadDraftKeep()
    const modB = await loadDraftKeep()
    const map = new Map()
    let injected = false
    const rawLs = {
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => { map.set(k, String(v)) },
      removeItem: k => { map.delete(k) },
    }
    const lsA = {
      getItem: k => rawLs.getItem(k),
      setItem: (k, v) => {
        if (k === STORAGE.drafts && !injected) {
          injected = true
          // B commits a brand-new draft into both slot and manifest before A's manifest write fails!
          assert.equal(modB.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'committed by B', files: [] }, rawLs), true)
          throw new Error('QuotaExceededError')
        }
        rawLs.setItem(k, v)
      },
      removeItem: k => rawLs.removeItem(k),
    }
    modA.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'initial', files: [] }, rawLs)
    assert.equal(modA.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'A failing write', files: [] }, lsA), false)
    const cold = await loadDraftKeep()
    assert.equal(cold.readDraftText('bee', rawLs), 'committed by B', 'A rollback must never overwrite B committed slot')
    assert.equal(JSON.parse(map.get(STORAGE.drafts)).bee.text, 'committed by B')
  }

  // 2. R55 P1-1(b): Stale manifest write from another chat after confirmed delete must NEVER resurrect deleted draft.
  {
    const modA = await loadDraftKeep()
    const modB = await loadDraftKeep()
    const map = new Map()
    const rawLs = {
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => { map.set(k, String(v)) },
      removeItem: k => { map.delete(k) },
    }
    modA.keepDraft({ chatId: 'chatA', part: 'pa1', text: 'old unconfirmed A', files: [] }, rawLs)
    assert.equal(modA.setDraftPendingSend({
      chatId: 'chatA',
      part: 'pa1',
      text: 'old unconfirmed A',
      pendingSend: { requestId: 'req-a-1', phase: 'delivered-unknown' },
    }, rawLs), true)
    const revA = modA.readDraftRev('chatA', rawLs)

    let clearedA = false
    const lsB = {
      getItem: k => rawLs.getItem(k),
      setItem: (k, v) => {
        if (k === STORAGE.drafts && !clearedA) {
          clearedA = true
          // Right before B writes its stale manifest (for chatB, still containing chatA), A confirms & deletes chatA!
          assert.equal(modA.clearDraftIfMatches({
            chatId: 'chatA',
            part: 'pa1',
            text: 'old unconfirmed A',
            requestId: 'req-a-1',
            expectedRev: revA,
          }, rawLs), true)
        }
        rawLs.setItem(k, v)
      },
      removeItem: k => rawLs.removeItem(k),
    }
    assert.equal(modB.keepDraft({ chatId: 'chatB', part: 'pb1', text: 'fresh B draft', files: [] }, lsB), true)
    const cold = await loadDraftKeep()
    assert.equal(cold.readDraftText('chatA', rawLs), '', 'stale manifest from chatB must never resurrect deleted chatA')
    assert.equal(cold.readDraftPendingSend('chatA', rawLs), null, 'deleted chatA pendingSend must never resurrect')
    assert.equal(cold.readDraftText('chatB', rawLs), 'fresh B draft', 'chatB draft must remain intact')
  }

  // 3. R55 P1-2 (storage): Clear + re-type identical text during write denial preserves new edit & risk when old receipt clears disk.
  {
    const modA = await loadDraftKeep()
    const map = new Map()
    let deny = false
    const ls = {
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => { if (deny) throw new Error('QuotaExceededError'); map.set(k, String(v)) },
      removeItem: k => { if (deny) throw new Error('QuotaExceededError'); map.delete(k) },
    }
    modA.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'same text', files: [] }, ls)
    assert.equal(modA.setDraftPendingSend({
      chatId: 'bee',
      part: 'bee-2',
      text: 'same text',
      pendingSend: { requestId: 'req-same-1', phase: 'delivered-unknown' },
    }, ls), true)
    const oldRev = modA.readDraftRev('bee', ls)

    deny = true
    assert.equal(modA.keepDraft({ chatId: 'bee', part: 'bee-2', text: '', files: [] }, ls), false)
    assert.equal(modA.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'same text', files: [] }, ls), false)
    assert.equal(modA.hasUnpersistedDraftTexts(), true)

    deny = false
    assert.equal(modA.clearDraftIfMatches({
      chatId: 'bee',
      part: 'bee-2',
      text: 'same text',
      requestId: 'req-same-1',
      expectedRev: oldRev,
    }, ls), true)
    assert.equal(modA.hasUnpersistedDraftTexts(), true, 're-typed identical local draft must stay guarded after old receipt clears disk')

    modA.flushDrafts(ls)
    assert.equal(modA.hasUnpersistedDraftTexts(), false)
    const cold = await loadDraftKeep()
    assert.equal(cold.readDraftText('bee', ls), 'same text', 'flushed re-typed draft must persist to disk')
    assert.equal(cold.readDraftPendingSend('bee', ls), null, 're-typed draft must not inherit old pendingSend')
  }

  // 4. R55 P1-3(a): B writes between timer baseline check and delete slot snapshot -> A must NOT capture/delete B.
  {
    const modA = await loadDraftKeep()
    const modB = await loadDraftKeep()
    const map = new Map()
    const rawLs = {
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => { map.set(k, String(v)) },
      removeItem: k => { map.delete(k) },
    }
    modA.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'A old', files: [] }, rawLs)
    let armed = false
    let injected = false
    const lsA = {
      getItem: (k) => {
        const val = rawLs.getItem(k)
        if (armed && !injected && k === `${STORAGE.drafts}:slot:bee`) {
          injected = true
          // B commits right after A's first baseline slot read!
          modB.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'B mid-timer draft', files: [] }, rawLs)
        }
        return val
      },
      setItem: (k, v) => rawLs.setItem(k, v),
      removeItem: k => rawLs.removeItem(k),
    }
    modA.keepDraft({ chatId: 'bee', part: 'bee-2', text: '', files: [] }, lsA, { deferMs: 25 })
    armed = true
    await new Promise(resolve => setTimeout(resolve, 60))
    const cold = await loadDraftKeep()
    assert.equal(cold.readDraftText('bee', rawLs), 'B mid-timer draft', 'debounced clear must never capture/delete B saved mid-check')
  }

  // 5. R55 P1-3(b): Fresh module A without knownRev queues debounced clear while B edits same->tmp->same (new rev) -> A refuses to delete B.
  {
    const modInit = await loadDraftKeep()
    const modA = await loadDraftKeep()
    const modB = await loadDraftKeep()
    const map = new Map()
    const rawLs = {
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => { map.set(k, String(v)) },
      removeItem: k => { map.delete(k) },
    }
    modInit.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'same', files: [] }, rawLs)
    // modA never calls readDraftText/takeDraft -> knownRev is empty (baseRev === null).
    modA.keepDraft({ chatId: 'bee', part: 'bee-2', text: '', files: [] }, rawLs, { deferMs: 30 })
    modB.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'tmp', files: [] }, rawLs)
    modB.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'same', files: [] }, rawLs)
    await new Promise(resolve => setTimeout(resolve, 65))
    const cold = await loadDraftKeep()
    assert.equal(cold.readDraftText('bee', rawLs), 'same', 'uncached baseRev on slotted draft must never delete B same-text newer rev')
  }

  // 6. R56 P1-1(a) + P1-2: Concurrent B commit during A's flushDrafts mirror preserves B's exact revB,
  // rejects unknown historical rev C, and keeps A's reload risk true without false success.
  {
    const modA = await loadDraftKeep()
    const modB = await loadDraftKeep()
    const modC = await loadDraftKeep()
    const map = new Map()
    let denyA = false
    let raceMirror = false
    let revB = null
    const rawLs = {
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => { map.set(k, String(v)) },
      removeItem: k => { map.delete(k) },
    }
    // Historical C wrote & cleared 'B pending draft' earlier, retaining old revC.
    modC.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'B pending draft', files: [] }, rawLs)
    const oldRevC = modC.readDraftRev('bee', rawLs)
    modC.keepDraft({ chatId: 'bee', part: 'bee-2', text: '', files: [] }, rawLs)

    const lsA = {
      getItem: k => rawLs.getItem(k),
      setItem: (k, v) => {
        if (denyA) throw new Error('QuotaExceededError')
        if (raceMirror && k === STORAGE.drafts) {
          raceMirror = false
          modB.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'B pending draft', files: [] }, rawLs)
          modB.setDraftPendingSend({
            chatId: 'bee',
            part: 'bee-2',
            text: 'B pending draft',
            pendingSend: { requestId: 'req-b-race', phase: 'delivered-unknown' },
          }, rawLs)
          revB = modB.readDraftRev('bee', rawLs)
        }
        rawLs.setItem(k, v)
      },
      removeItem: k => rawLs.removeItem(k),
    }
    denyA = true
    assert.equal(modA.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'A failed draft', files: [] }, lsA), false)
    assert.equal(modA.hasUnpersistedDraftTexts(), true)

    denyA = false
    raceMirror = true
    modA.flushDrafts(lsA)
    assert.ok(revB, 'B must have committed during A mirror')
    assert.equal(modA.hasUnpersistedDraftTexts(), true, 'A must retain reload risk when superseded by B')
    const midCold = await loadDraftKeep()
    assert.equal(midCold.readDraftText('bee', rawLs), 'B pending draft')
    assert.equal(midCold.readDraftPendingSend('bee', rawLs)?.rev, revB, 'slot must preserve B exact revB without re-signing')

    // Unknown historical revC MUST be rejected (R56 P1-2)!
    assert.equal(modC.clearDraftIfContentMatches({
      chatId: 'bee',
      part: 'bee-2',
      text: 'B pending draft',
      expectedRev: oldRevC,
    }, rawLs), false, 'stale unknown revC must NEVER clear B slot')

    // B confirms with its exact revB -> MUST succeed!
    assert.equal(modB.clearDraftIfMatches({
      chatId: 'bee',
      part: 'bee-2',
      text: 'B pending draft',
      requestId: 'req-b-race',
      expectedRev: revB,
    }, rawLs), true, 'exact owner revB must clear cleanly')
    const afterCold = await loadDraftKeep()
    assert.equal(afterCold.readDraftText('bee', rawLs), '')
    assert.equal(afterCold.readDraftPendingSend('bee', rawLs), null)
  }

  // 7. R55 P2-2: Slot-only rejection on setDraftPendingSend queues retry so flushDrafts persists pendingSend & clears reload risk.
  {
    const modA = await loadDraftKeep()
    const map = new Map()
    let denySlot = false
    const ls = {
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => {
        if (denySlot && String(k).startsWith(`${STORAGE.drafts}:slot:`)) throw new Error('SlotQuotaError')
        map.set(k, String(v))
      },
      removeItem: k => { map.delete(k) },
    }
    modA.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'retry identity', files: [] }, ls)
    denySlot = true
    assert.equal(modA.setDraftPendingSend({
      chatId: 'bee',
      part: 'bee-2',
      text: 'retry identity',
      pendingSend: { requestId: 'req-p2-2', phase: 'delivered-unknown' },
    }, ls), false)
    assert.equal(modA.hasUnpersistedDraftTexts(), true)

    denySlot = false
    modA.flushDrafts(ls)
    assert.equal(modA.hasUnpersistedDraftTexts(), false, 'flushDrafts must retry pendingSend and clear reload risk')
    const cold = await loadDraftKeep()
    assert.equal(cold.readDraftPendingSend('bee', ls)?.pendingSend?.requestId, 'req-p2-2')
  }

  // 8. R56 P1-1(a) false-success + P1-1(b) stale manifest during tombstone + P1-3 empty baseline + P2-1 unchanged cold manifest clear.
  {
    // (a) A's keepDraft superseded by B before manifest write succeeds -> A must return false & keep reload risk!
    const modA = await loadDraftKeep()
    const modB = await loadDraftKeep()
    const map = new Map()
    let injected = false
    const rawLs = {
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => { map.set(k, String(v)) },
      removeItem: k => { map.delete(k) },
    }
    const lsA = {
      getItem: k => rawLs.getItem(k),
      setItem: (k, v) => {
        if (!injected && k === STORAGE.drafts) {
          injected = true
          modB.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'B superseded A', files: [] }, rawLs)
        }
        rawLs.setItem(k, v)
      },
      removeItem: k => rawLs.removeItem(k),
    }
    assert.equal(modA.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'A unsent', files: [] }, lsA), false, 'superseded local write must NOT report success')
    assert.equal(modA.hasUnpersistedDraftTexts(), true, 'superseded local write must keep reload risk')
    const cold = await loadDraftKeep()
    assert.equal(cold.readDraftText('bee', rawLs), 'B superseded A')

    // (b) Stale manifest from unrelated chatB landing right during A's tombstone write must NEVER resurrect chatA!
    const modA2 = await loadDraftKeep()
    const map2 = new Map()
    const rawLs2 = {
      getItem: k => (map2.has(k) ? map2.get(k) : null),
      setItem: (k, v) => { map2.set(k, String(v)) },
      removeItem: k => { map2.delete(k) },
    }
    modA2.keepDraft({ chatId: 'chatA', part: 'pa', text: 'old A', files: [] }, rawLs2)
    modA2.setDraftPendingSend({ chatId: 'chatA', part: 'pa', text: 'old A', pendingSend: { requestId: 'req-a', phase: 'delivered-unknown' } }, rawLs2)
    const revA2 = modA2.readDraftRev('chatA', rawLs2)
    const staleManifestWithA = JSON.stringify({ ...JSON.parse(map2.get(STORAGE.drafts)), chatB: { part: 'pb', text: 'B fresh' } })
    let firedStale = false
    const lsA2 = {
      getItem: k => rawLs2.getItem(k),
      setItem: (k, v) => {
        rawLs2.setItem(k, v)
        if (!firedStale && String(k).startsWith(`${STORAGE.drafts}:slot:chatA`)) {
          firedStale = true
          // B's stale manifest (still containing old chatA + pendingSend) lands right as A writes its tombstone!
          rawLs2.setItem(`${STORAGE.drafts}:slot:chatB`, JSON.stringify({ rev: 'rev-b-other', entry: { part: 'pb', text: 'B fresh' } }))
          rawLs2.setItem(STORAGE.drafts, staleManifestWithA)
        }
      },
      removeItem: k => rawLs2.removeItem(k),
    }
    assert.equal(modA2.clearDraftIfMatches({ chatId: 'chatA', part: 'pa', text: 'old A', requestId: 'req-a', expectedRev: revA2 }, lsA2), true)
    assert.equal(firedStale, true)
    const cold2 = await loadDraftKeep()
    assert.equal(cold2.readDraftText('chatA', rawLs2), '', 'stale manifest during tombstone must NEVER resurrect chatA')
    assert.equal(cold2.readDraftPendingSend('chatA', rawLs2), null)
    assert.equal(cold2.readDraftText('chatB', rawLs2), 'B fresh')

    // (c) R56 P1-3: Empty debounced baseline (type then clear before flush) must NEVER delete B's independently saved draft!
    const modA3 = await loadDraftKeep()
    const modB3 = await loadDraftKeep()
    const ls3 = memoryStorage()
    modA3.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'temp', files: [] }, ls3, { deferMs: 30 })
    modA3.keepDraft({ chatId: 'bee', part: 'bee-2', text: '', files: [] }, ls3, { deferMs: 30 })
    modB3.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'B independent draft', files: [] }, ls3)
    modA3.flushDrafts(ls3)
    const cold3 = await loadDraftKeep()
    assert.equal(cold3.readDraftText('bee', ls3), 'B independent draft', 'empty baseline clear must NEVER delete B draft')

    // (d) R56 P2-1: Cold module loading from manifest without prior syncStoredDraft clears unchanged slotted draft cleanly!
    const modInit4 = await loadDraftKeep()
    const modA4 = await loadDraftKeep()
    const ls4 = memoryStorage()
    modInit4.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'unchanged draft', files: [] }, ls4)
    modA4.keepDraft({ chatId: 'bee', part: 'bee-2', text: '', files: [] }, ls4, { deferMs: 30 })
    modA4.flushDrafts(ls4)
    const cold4 = await loadDraftKeep()
    assert.equal(cold4.readDraftText('bee', ls4), '', 'unchanged slotted draft must clear cleanly on cold manifest entry')
  }
})

test('PR #3128 R58 P1-1, P1-2(b), P2: rev-scoped conditional commits never overwrite concurrent B, cold manifest never claims unobserved B, and partial batch tracks reload risk per key', async () => {
  const draftKeepUrl = new URL('../src/client/draft-keep.js', import.meta.url).href
  let seq = 0
  const loadDraftKeep = () => import(`${draftKeepUrl}?r58=${Date.now()}-${++seq}`)

  const makeRawLs = () => {
    const map = new Map()
    return {
      map,
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => { map.set(k, String(v)) },
      removeItem: k => { map.delete(k) },
    }
  }

  // 1a. R58 P1-1(clearDraftIfMatches): B commits RIGHT BEFORE A's conditional delete setItem -> B survives with exact revB and A returns false.
  {
    const modA = await loadDraftKeep()
    const modB = await loadDraftKeep()
    const rawLs = makeRawLs()
    modA.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'A draft', files: [] }, rawLs)
    assert.equal(modA.setDraftPendingSend({
      chatId: 'bee',
      part: 'bee-2',
      text: 'A draft',
      pendingSend: { requestId: 'req-a1', phase: 'delivered-unknown' },
    }, rawLs), true)
    const revA = modA.readDraftRev('bee', rawLs)
    let injected = false
    let revB = null
    const lsA = {
      getItem: k => rawLs.getItem(k),
      setItem: (k, v) => {
        if (!injected && String(k).startsWith(`${STORAGE.drafts}:slot:bee`)) {
          injected = true
          assert.equal(modB.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'B concurrent', files: [] }, rawLs), true)
          revB = modB.readDraftRev('bee', rawLs)
        }
        rawLs.setItem(k, v)
      },
      removeItem: k => rawLs.removeItem(k),
    }
    assert.equal(modA.clearDraftIfMatches({
      chatId: 'bee',
      part: 'bee-2',
      text: 'A draft',
      requestId: 'req-a1',
      expectedRev: revA,
    }, lsA), false, 'delete superseded right before setItem must return false')
    assert.equal(injected, true)
    const cold = await loadDraftKeep()
    assert.equal(cold.readDraftText('bee', rawLs), 'B concurrent')
    assert.equal(cold.readDraftRev('bee', rawLs), revB, 'B exact revB must survive untouched')
    assert.equal(cold.readDraftPendingSend('bee', rawLs), null)
  }

  // 1b. R58 P1-1(clearDraftIfMatches B-after): B commits AFTER A's tombstone setItem (during mirror) -> B survives exact revB and A returns true.
  {
    const modA = await loadDraftKeep()
    const modB = await loadDraftKeep()
    const rawLs = makeRawLs()
    modA.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'A draft', files: [] }, rawLs)
    assert.equal(modA.setDraftPendingSend({
      chatId: 'bee',
      part: 'bee-2',
      text: 'A draft',
      pendingSend: { requestId: 'req-a2', phase: 'delivered-unknown' },
    }, rawLs), true)
    const revA = modA.readDraftRev('bee', rawLs)
    let injected = false
    let revB = null
    const lsA = {
      getItem: k => rawLs.getItem(k),
      setItem: (k, v) => {
        if (!injected && k === STORAGE.drafts) {
          injected = true
          assert.equal(modB.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'B after delete', files: [] }, rawLs), true)
          revB = modB.readDraftRev('bee', rawLs)
        }
        rawLs.setItem(k, v)
      },
      removeItem: k => rawLs.removeItem(k),
    }
    assert.equal(modA.clearDraftIfMatches({
      chatId: 'bee',
      part: 'bee-2',
      text: 'A draft',
      requestId: 'req-a2',
      expectedRev: revA,
    }, lsA), true, 'delete that committed before B must still return true')
    assert.equal(injected, true)
    const cold = await loadDraftKeep()
    assert.equal(cold.readDraftText('bee', rawLs), 'B after delete')
    assert.equal(cold.readDraftRev('bee', rawLs), revB, 'B exact revB committed after delete must survive untouched')
  }

  // 1c. R58 P1-1(debounced clear in writeEntry): B commits RIGHT BEFORE A's tombstone setItem -> B survives exact revB.
  {
    const modA = await loadDraftKeep()
    const modB = await loadDraftKeep()
    const rawLs = makeRawLs()
    modA.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'A old', files: [] }, rawLs)
    let injected = false
    let revB = null
    const lsA = {
      getItem: k => rawLs.getItem(k),
      setItem: (k, v) => {
        if (!injected && String(k).startsWith(`${STORAGE.drafts}:slot:bee`)) {
          injected = true
          assert.equal(modB.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'B before debounced clear', files: [] }, rawLs), true)
          revB = modB.readDraftRev('bee', rawLs)
        }
        rawLs.setItem(k, v)
      },
      removeItem: k => rawLs.removeItem(k),
    }
    modA.keepDraft({ chatId: 'bee', part: 'bee-2', text: '', files: [] }, lsA, { deferMs: 30 })
    modA.flushDrafts(lsA)
    assert.equal(injected, true)
    const cold = await loadDraftKeep()
    assert.equal(cold.readDraftText('bee', rawLs), 'B before debounced clear')
    assert.equal(cold.readDraftRev('bee', rawLs), revB)
  }

  // 1d. R58 P1-1(flushDrafts text retry): B commits RIGHT BEFORE A's retry setItem -> B survives exact revB & A retains reload risk.
  {
    const modA = await loadDraftKeep()
    const modB = await loadDraftKeep()
    const rawLs = makeRawLs()
    let denyA = true
    let injectOnSlot = false
    let revB = null
    const lsA = {
      getItem: k => rawLs.getItem(k),
      setItem: (k, v) => {
        if (denyA) throw new Error('QuotaExceededError')
        if (injectOnSlot && String(k).startsWith(`${STORAGE.drafts}:slot:bee`)) {
          injectOnSlot = false
          assert.equal(modB.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'B before retry', files: [] }, rawLs), true)
          revB = modB.readDraftRev('bee', rawLs)
        }
        rawLs.setItem(k, v)
      },
      removeItem: k => rawLs.removeItem(k),
    }
    assert.equal(modA.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'A failed text', files: [] }, lsA), false)
    assert.equal(modA.hasUnpersistedDraftTexts(), true)
    denyA = false
    injectOnSlot = true
    modA.flushDrafts(lsA)
    assert.ok(revB)
    assert.equal(modA.hasUnpersistedDraftTexts(), true, 'superseded text retry must keep reload risk true')
    const cold = await loadDraftKeep()
    assert.equal(cold.readDraftText('bee', rawLs), 'B before retry')
    assert.equal(cold.readDraftRev('bee', rawLs), revB)
  }

  // 1e. R58 P1-1(setDraftPendingSend & flushDrafts pendingSend attach): B commits RIGHT BEFORE setItem -> B survives with NO pendingSend & A keeps reload risk.
  {
    const modA = await loadDraftKeep()
    const modB = await loadDraftKeep()
    const rawLs = makeRawLs()
    let denySlot = false
    let injectOnSlot = false
    let revB = null
    const lsA = {
      getItem: k => rawLs.getItem(k),
      setItem: (k, v) => {
        if (denySlot && String(k).startsWith(`${STORAGE.drafts}:slot:`)) throw new Error('SlotQuotaError')
        if (injectOnSlot && String(k).startsWith(`${STORAGE.drafts}:slot:bee`)) {
          injectOnSlot = false
          assert.equal(modB.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'B clean draft', files: [] }, rawLs), true)
          revB = modB.readDraftRev('bee', rawLs)
        }
        rawLs.setItem(k, v)
      },
      removeItem: k => rawLs.removeItem(k),
    }
    modA.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'A old text', files: [] }, lsA)
    denySlot = true
    assert.equal(modA.setDraftPendingSend({
      chatId: 'bee',
      part: 'bee-2',
      text: 'A old text',
      pendingSend: { requestId: 'req-ps-race', phase: 'delivered-unknown' },
    }, lsA), false)
    assert.equal(modA.hasUnpersistedDraftTexts(), true)

    denySlot = false
    injectOnSlot = true
    modA.flushDrafts(lsA)
    assert.ok(revB)
    assert.equal(modA.hasUnpersistedDraftTexts(), true, 'superseded pendingSend retry must retain reload risk')
    const cold = await loadDraftKeep()
    assert.equal(cold.readDraftText('bee', rawLs), 'B clean draft')
    assert.equal(cold.readDraftRev('bee', rawLs), revB)
    assert.equal(cold.readDraftPendingSend('bee', rawLs), null, 'B must NEVER inherit A pendingSend or old text')
  }

  // 2. R58 P1-2(b): Cold manifest entry seeing stale A while slot already holds unobserved B (mirror failed) must NEVER delete B.
  {
    const modInit = await loadDraftKeep()
    const modB = await loadDraftKeep()
    const modColdA = await loadDraftKeep()
    const rawLs = makeRawLs()
    modInit.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'old manifest A', files: [] }, rawLs)
    const lsBNoMirror = {
      getItem: k => rawLs.getItem(k),
      setItem: (k, v) => {
        if (k === STORAGE.drafts) throw new Error('MirrorQuotaError')
        rawLs.setItem(k, v)
      },
      removeItem: k => rawLs.removeItem(k),
    }
    assert.equal(modB.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'unobserved slot B', files: [] }, lsBNoMirror), true)
    assert.equal(JSON.parse(rawLs.getItem(STORAGE.drafts)).bee.text, 'old manifest A', 'manifest intentionally stays stale A')
    // Cold caller never reads slot first; sees stale A in manifest and queues debounced clear.
    modColdA.keepDraft({ chatId: 'bee', part: 'bee-2', text: '', files: [] }, rawLs, { deferMs: 30 })
    modColdA.flushDrafts(rawLs)
    const cold = await loadDraftKeep()
    assert.equal(cold.readDraftText('bee', rawLs), 'unobserved slot B', 'cold manifest clear must NEVER claim and delete unobserved slot B')
  }

  // 3. R58 P2: Partial batch commit (debounced B fails slot, immediate A succeeds) tracks reload risk per chat.
  {
    const modA = await loadDraftKeep()
    const rawLs = makeRawLs()
    const ls = {
      getItem: k => rawLs.getItem(k),
      setItem: (k, v) => {
        if (String(k).startsWith(`${STORAGE.drafts}:slot:chatB`)) throw new Error('ChatBQuotaError')
        rawLs.setItem(k, v)
      },
      removeItem: k => rawLs.removeItem(k),
    }
    assert.equal(modA.keepDraft({ chatId: 'chatB', part: 'pb1', text: 'B fails', files: [] }, ls, { deferMs: 30 }), true)
    assert.equal(modA.keepDraft({ chatId: 'chatA', part: 'pa1', text: 'A succeeds', files: [] }, ls), false, 'batch returns false because chatB failed')
    assert.equal(modA.hasUnpersistedDraftTexts(), true, 'chatB failure flags reload risk')
    const cold = await loadDraftKeep()
    assert.equal(cold.readDraftText('chatA', rawLs), 'A succeeds')
    // User clears the ONLY failed chat (chatB) -> reload risk MUST become false because chatA actually persisted!
    assert.equal(modA.keepDraft({ chatId: 'chatB', part: 'pb1', text: '', files: [] }, ls), true)
    assert.equal(modA.hasUnpersistedDraftTexts(), false, 'clearing the only failed chat must clear reload risk without falsely blaming chatA')
  }
})

test('PR #3128 R59 P1-1..P1-3: commit-locked conditional writes, chain-preserving cleanup, background storage event isolation, and multi-request pendingSend protection', async () => {
  const draftKeepUrl = new URL('../src/client/draft-keep.js', import.meta.url).href
  let seq = 0
  const loadDraftKeep = () => import(`${draftKeepUrl}?r59=${Date.now()}-${++seq}`)

  const makeRawLs = () => {
    const map = new Map()
    return {
      map,
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => { map.set(k, String(v)) },
      removeItem: k => { map.delete(k) },
    }
  }

  // 1a. R59 P1-1(1): Two conditional flushDrafts() text retries racing on the same rep:<rev> key.
  // Whichever wins commits cleanly; the other backs off without overwriting and keeps reload risk true.
  {
    const modInit = await loadDraftKeep()
    const modA = await loadDraftKeep()
    const modB = await loadDraftKeep()
    const rawLs = makeRawLs()
    modInit.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'base', files: [] }, rawLs)

    let denyA = false
    let denyB = false
    let injectedOnRep = false
    let armRepHook = false
    const lsB = {
      getItem: k => rawLs.getItem(k),
      setItem: (k, v) => { if (denyB) throw new Error('Quota'); rawLs.setItem(k, v) },
      removeItem: k => rawLs.removeItem(k),
    }
    const lsA = {
      getItem: k => rawLs.getItem(k),
      setItem: (k, v) => {
        if (denyA) throw new Error('Quota')
        if (armRepHook && !injectedOnRep && String(k).includes(':rep:')) {
          injectedOnRep = true
          // B runs while A already holds the per-chat commit lock -> B must yield, NOT falsely succeed!
          modB.flushDrafts(lsB)
        }
        rawLs.setItem(k, v)
      },
      removeItem: k => rawLs.removeItem(k),
    }
    modA.readDraftText('bee', lsA)
    modB.readDraftText('bee', lsB)
    denyA = true
    denyB = true
    assert.equal(modA.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'A retry', files: [] }, lsA), false)
    assert.equal(modB.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'B retry', files: [] }, lsB), false)
    denyA = false
    denyB = false
    armRepHook = true
    modA.flushDrafts(lsA)
    assert.equal(injectedOnRep, true)
    const cold = await loadDraftKeep()
    assert.equal(cold.readDraftText('bee', rawLs), 'A retry', 'lock-holder A commits cleanly')
    assert.equal(modA.hasUnpersistedDraftTexts(), false)
    assert.equal(modB.hasUnpersistedDraftTexts(), true, 'yielded B must retain reload risk and never falsely claim success')

    // Reverse injection point: B runs BEFORE A acquires lock (on A's lock setItem) -> B wins and A does NOT overwrite B!
    const rawLs2 = makeRawLs()
    const modInit2 = await loadDraftKeep()
    const modA2 = await loadDraftKeep()
    const modB2 = await loadDraftKeep()
    modInit2.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'base2', files: [] }, rawLs2)
    let denyA2 = false
    let denyB2 = false
    let armLockHook = false
    let injectedOnLock = false
    const lsB2 = {
      getItem: k => rawLs2.getItem(k),
      setItem: (k, v) => { if (denyB2) throw new Error('Quota'); rawLs2.setItem(k, v) },
      removeItem: k => rawLs2.removeItem(k),
    }
    const lsA2 = {
      getItem: k => rawLs2.getItem(k),
      setItem: (k, v) => {
        if (denyA2) throw new Error('Quota')
        if (armLockHook && !injectedOnLock && String(k).endsWith(':lx')) {
          injectedOnLock = true
          modB2.flushDrafts(lsB2)
        }
        rawLs2.setItem(k, v)
      },
      removeItem: k => rawLs2.removeItem(k),
    }
    modA2.readDraftText('bee', lsA2)
    modB2.readDraftText('bee', lsB2)
    denyA2 = true
    denyB2 = true
    assert.equal(modA2.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'A retry 2', files: [] }, lsA2), false)
    assert.equal(modB2.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'B retry 2', files: [] }, lsB2), false)
    denyA2 = false
    denyB2 = false
    armLockHook = true
    modA2.flushDrafts(lsA2)
    assert.equal(injectedOnLock, true)
    const cold2 = await loadDraftKeep()
    assert.equal(cold2.readDraftText('bee', rawLs2), 'B retry 2', 'B committed before A lock must NEVER be overwritten by A')
    assert.equal(modB2.hasUnpersistedDraftTexts(), false)
    assert.equal(modA2.hasUnpersistedDraftTexts(), true, 'losing A must keep reload risk true')
  }

  // 1b. R59 P1-1(2): Conditional clear on rev0 vs concurrent flushDrafts() live replacement on rev0 -> tombstone NEVER bypassed!
  {
    const modInit = await loadDraftKeep()
    const modA = await loadDraftKeep()
    const modB = await loadDraftKeep()
    const rawLs = makeRawLs()
    modInit.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'base', files: [] }, rawLs)
    modB.readDraftText('bee', rawLs)
    const rev0 = modB.readDraftRev('bee', rawLs)

    let denyA = false
    let armClearHook = false
    let clearedByB = false
    const lsA = {
      getItem: k => rawLs.getItem(k),
      setItem: (k, v) => {
        if (denyA) throw new Error('Quota')
        if (armClearHook && !clearedByB && String(k).endsWith(':lx')) {
          clearedByB = true
          assert.equal(modB.clearDraftIfContentMatches({ chatId: 'bee', part: 'bee-2', text: 'base', expectedRev: rev0 }, rawLs), true)
        }
        rawLs.setItem(k, v)
      },
      removeItem: k => rawLs.removeItem(k),
    }
    modA.readDraftText('bee', lsA)
    denyA = true
    assert.equal(modA.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'A stale retry', files: [] }, lsA), false)
    denyA = false
    armClearHook = true
    modA.flushDrafts(lsA)
    assert.equal(clearedByB, true)
    const cold = await loadDraftKeep()
    assert.equal(cold.readDraftText('bee', rawLs), '', 'conditional retry must NEVER resurrect a committed tombstone')
    assert.equal(modA.hasUnpersistedDraftTexts(), true)
  }

  // 1c. R59 P1-1(3): A commits intermediate rep edge revMid, then B builds successor revB on top of revMid during mirror -> A must NEVER delete revMid edge!
  {
    const modInit = await loadDraftKeep()
    const modA = await loadDraftKeep()
    const modB = await loadDraftKeep()
    const rawLs = makeRawLs()
    modInit.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'base', files: [] }, rawLs)
    let denyA = false
    let armMirrorHook = false
    let bSucceeded = false
    const lsA = {
      getItem: k => rawLs.getItem(k),
      setItem: (k, v) => {
        if (denyA) throw new Error('Quota')
        rawLs.setItem(k, v)
        if (armMirrorHook && !bSucceeded && k === STORAGE.drafts) {
          bSucceeded = true
          // B reads A's committed mid text and attaches a successor replacement on top of revMid!
          assert.equal(modB.readDraftText('bee', rawLs), 'mid text')
          const midRev = modB.readDraftRev('bee', rawLs)
          assert.equal(modB.replaceDraftIfMatches({
            chatId: 'bee',
            part: 'bee-2',
            expectedText: 'mid text',
            expectedRev: midRev,
            nextPart: 'bee-2',
            nextText: 'successor B',
          }, rawLs), true)
        }
      },
      removeItem: k => rawLs.removeItem(k),
    }
    modA.readDraftText('bee', lsA)
    denyA = true
    assert.equal(modA.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'mid text', files: [] }, lsA), false)
    denyA = false
    armMirrorHook = true
    modA.flushDrafts(lsA)
    assert.equal(bSucceeded, true)
    const cold = await loadDraftKeep()
    assert.equal(cold.readDraftText('bee', rawLs), 'successor B', 'A must NEVER sever an intermediate edge required by committed successor B')
  }

  // 2. R59 P1-2: Unrelated manifest storage event after B saved with mirror failure must NEVER promote B into A's clear baseline.
  {
    const rawLs = makeRawLs()
    const listenersA = []
    const prevWin = globalThis.window
    const prevLs = globalThis.localStorage
    try {
      globalThis.window = {
        addEventListener: (type, fn) => { if (type === 'storage') listenersA.push(fn) },
        removeEventListener: () => {},
      }
      globalThis.localStorage = rawLs
      const modA = await loadDraftKeep()
      const modB = await loadDraftKeep()
      assert.equal(modA.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'A visible', files: [] }, rawLs), true)
      const lsBNoMirror = {
        getItem: k => rawLs.getItem(k),
        setItem: (k, v) => { if (k === STORAGE.drafts) throw new Error('MirrorQuota'); rawLs.setItem(k, v) },
        removeItem: k => rawLs.removeItem(k),
      }
      assert.equal(modB.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'B unseen', files: [] }, lsBNoMirror), true)
      const revB = modB.readDraftRev('bee', lsBNoMirror)
      const staleWithOther = JSON.stringify({ ...JSON.parse(rawLs.getItem(STORAGE.drafts)), other: { part: 'o1', text: 'other' } })
      rawLs.setItem(STORAGE.drafts, staleWithOther)
      for (const fn of listenersA) fn({ key: STORAGE.drafts, newValue: staleWithOther })

      // User in A clears what A displays ('A visible') -> MUST NOT delete unseen B!
      modA.keepDraft({ chatId: 'bee', part: 'bee-2', text: '', files: [] }, rawLs)
      const cold = await loadDraftKeep()
      assert.equal(cold.readDraftText('bee', rawLs), 'B unseen', 'background manifest event must NEVER promote unseen B into A clear baseline')
      assert.equal(cold.readDraftRev('bee', rawLs), revB)
    } finally {
      globalThis.window = prevWin
      globalThis.localStorage = prevLs
    }
  }

  // 3. R59 P1-3: Two windows share rev0; A fails :ps: for reqA, B succeeds :ps: for reqB -> A's clearDraftIfMatches(reqA) MUST reject & preserve B's reqB!
  {
    const modA = await loadDraftKeep()
    const modB = await loadDraftKeep()
    const rawLs = makeRawLs()
    modA.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'shared draft', files: [] }, rawLs)
    const rev0 = modA.readDraftRev('bee', rawLs)
    modB.readDraftText('bee', rawLs)

    const lsADenyPs = {
      getItem: k => rawLs.getItem(k),
      setItem: (k, v) => { if (String(k).includes(':ps:')) throw new Error('PsQuota'); rawLs.setItem(k, v) },
      removeItem: k => rawLs.removeItem(k),
    }
    assert.equal(modA.setDraftPendingSend({
      chatId: 'bee',
      part: 'bee-2',
      text: 'shared draft',
      expectedRev: rev0,
      pendingSend: { requestId: 'req-A', phase: 'delivered-unknown' },
    }, lsADenyPs), false)
    assert.equal(modB.setDraftPendingSend({
      chatId: 'bee',
      part: 'bee-2',
      text: 'shared draft',
      expectedRev: rev0,
      pendingSend: { requestId: 'req-B', phase: 'delivered-unknown' },
    }, rawLs), true)

    // Durable receipt for req-A arrives in A -> MUST NOT delete B's req-B or text!
    assert.equal(modA.clearDraftIfMatches({
      chatId: 'bee',
      part: 'bee-2',
      text: 'shared draft',
      requestId: 'req-A',
      expectedRev: rev0,
    }, rawLs), false, 'req-A receipt must NEVER clear B req-B on same draft rev')

    // Even after A flushes later, A must NOT overwrite B's req-B!
    modA.flushDrafts(rawLs)
    const cold = await loadDraftKeep()
    assert.equal(cold.readDraftText('bee', rawLs), 'shared draft')
    assert.equal(cold.readDraftPendingSend('bee', rawLs)?.pendingSend?.requestId, 'req-B')
  }
})

test('PR #3128 R60 P1-1: Lamport 2-register commit lock enforces true mutual exclusion across real 2-worker interleaved storage ops for rep/rep and ps/ps', async () => {
  const { Worker } = await import('node:worker_threads')
  const draftKeepUrl = new URL('../src/client/draft-keep.js', import.meta.url).href

  // Two real Node Worker threads share a single serialized KV map over Atomics/SharedArrayBuffer.
  // Scheduler reproduces the exact R59 P1-1 interleaving:
  //   1. B reads empty :ly (Step 2) and pauses RIGHT BEFORE writing :ly (Step 3).
  //   2. A acquires the Lamport lock, passes baseline check, and pauses RIGHT BEFORE target setItem (:rep: or :ps:).
  //   3. B resumes Step 3 (:ly write) -> Step 4 MUST see X !== B, abort WITHOUT writing target, and keep reload risk true!
  //   4. A resumes target write, exits lock, and Dekker handshake releases contention cleanly so a subsequent C commits!
  for (const mode of ['rep-rep', 'ps-ps']) {
    // Two separate per-worker Atomics mailboxes so the main thread deterministically
    // reproduces Pi's exact worst-case schedule on EVERY run:
    //   1. B runs through Step 1 (set :lx) + Step 2 (get :ly -> null) and pauses on Step 3 (set :ly).
    //   2. A runs Step 1..4 (acquires lock!), passes baseline checks, and pauses on target setItem (:rep:/:ps:).
    //   3. Main thread unblocks B's Step 3 (set :ly) -> B runs Step 4 (get :lx !== B) and MUST abort!
    //   4. Main thread unblocks A's target setItem -> A commits cleanly and Dekker handshake releases contention!
    const sabA = new SharedArrayBuffer(4096)
    const sabB = new SharedArrayBuffer(4096)
    const ctrlA = new Int32Array(sabA, 0, 8)
    const ctrlB = new Int32Array(sabB, 0, 8)
    const bufA = new Uint8Array(sabA, 32)
    const bufB = new Uint8Array(sabB, 32)
    const store = new Map()
    const seedMod = await import(`${draftKeepUrl}?r60seed=${Date.now()}-${mode}`)
    const rawSeedLs = {
      getItem: k => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { store.set(k, String(v)) },
      removeItem: k => { store.delete(k) },
    }
    seedMod.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'initial', files: [] }, rawSeedLs)
    const baseRev = seedMod.readDraftRev('bee', rawSeedLs)

    const workerCode = `
      const { workerData, parentPort } = require('node:worker_threads');
      const ctrl = new Int32Array(workerData.sab, 0, 8);
      const dataBuf = new Uint8Array(workerData.sab, 32);
      const dec = new TextDecoder();
      const enc = new TextEncoder();
      const rpc = (op, key, val = null) => {
        const payload = enc.encode(JSON.stringify({ who: workerData.who, op, key, val }));
        dataBuf.set(payload, 0);
        Atomics.store(ctrl, 1, payload.length);
        Atomics.store(ctrl, 0, 1);
        Atomics.notify(ctrl, 0, 1);
        while (Atomics.load(ctrl, 0) !== 2) {
          Atomics.wait(ctrl, 0, 1, 5);
        }
        const resLen = Atomics.load(ctrl, 1);
        const res = JSON.parse(dec.decode(dataBuf.slice(0, resLen)));
        Atomics.store(ctrl, 0, 0);
        return res;
      };
      (async () => {
        const mod = await import(workerData.draftKeepUrl + '?w=' + workerData.who + '-' + Date.now());
        let deny = false;
        const ls = {
          getItem: k => rpc('get', k).value,
          setItem: (k, v) => {
            if (deny) throw new Error('Quota');
            rpc('set', k, String(v));
          },
          removeItem: k => { rpc('del', k); },
        };
        mod.readDraftText('bee', ls);
        if (workerData.mode === 'rep-rep') {
          deny = true;
          mod.keepDraft({ chatId: 'bee', part: 'bee-2', text: workerData.who + '-draft', files: [] }, ls);
          deny = false;
          mod.flushDrafts(ls);
          parentPort.postMessage({ who: workerData.who, risk: mod.hasUnpersistedDraftTexts() });
        } else {
          const ok = mod.setDraftPendingSend({
            chatId: 'bee',
            part: 'bee-2',
            text: 'initial',
            expectedRev: workerData.baseRev,
            pendingSend: { requestId: 'req-' + workerData.who, phase: 'delivered-unknown' },
          }, ls);
          parentPort.postMessage({ who: workerData.who, ok, risk: mod.hasUnpersistedDraftTexts() });
        }
      })().catch(err => parentPort.postMessage({ who: workerData.who, error: String(err) }));
    `

    const dec = new TextDecoder()
    const enc = new TextEncoder()
    const wA = new Worker(workerCode, { eval: true, workerData: { who: 'A', mode, sab: sabA, draftKeepUrl, baseRev } })
    const wB = new Worker(workerCode, { eval: true, workerData: { who: 'B', mode, sab: sabB, draftKeepUrl, baseRev } })

    const results = new Map()
    const donePromise = new Promise((resolve, reject) => {
      const onMsg = (m) => {
        if (m.error) return reject(new Error(m.error))
        results.set(m.who, m)
        if (results.size === 2) resolve()
      }
      wA.on('message', onMsg)
      wB.on('message', onMsg)
      wA.on('error', reject)
      wB.on('error', reject)
    })

    const execOp = (req) => {
      if (req.op === 'get') return { value: store.has(req.key) ? store.get(req.key) : null }
      if (req.op === 'set') { store.set(req.key, req.val); return { ok: true } }
      if (req.op === 'del') { store.delete(req.key); return { ok: true } }
      return {}
    }
    const peek = (c, b) => (Atomics.load(c, 0) === 1 ? JSON.parse(dec.decode(b.slice(0, Atomics.load(c, 1)))) : null)
    const reply = (c, b, req) => {
      const resp = enc.encode(JSON.stringify(execOp(req)))
      b.set(resp, 0)
      Atomics.store(c, 1, resp.length)
      Atomics.store(c, 0, 2)
      Atomics.notify(c, 0, 1)
    }

    // Deterministic phase machine:
    // phase 0: run ONLY B until B arrives at `set :ly` (holding B right before Step 3!).
    // phase 1: run ONLY A until A arrives at target `set :rep:` / `set :ps:` (holding A inside CS!).
    // phase 2: run ONLY B to completion (B MUST see X !== B at Step 4 and abort!).
    // phase 3: run A to completion!
    let phase = 0
    let done = false
    donePromise.finally(() => { done = true })
    const pump = () => new Promise((resolve) => {
      const step = () => {
        if (done) return resolve()
        const reqA = peek(ctrlA, bufA)
        const reqB = peek(ctrlB, bufB)
        if (phase === 0) {
          if (reqB) {
            if (reqB.op === 'set' && reqB.key.endsWith(':ly')) phase = 1
            else reply(ctrlB, bufB, reqB)
          }
        } else if (phase === 1) {
          if (reqA) {
            if (reqA.op === 'set' && (reqA.key.includes(':rep:') || reqA.key.includes(':ps:'))) phase = 2
            else reply(ctrlA, bufA, reqA)
          }
        } else if (phase === 2) {
          if (results.has('B')) phase = 3
          else if (reqB) reply(ctrlB, bufB, reqB)
        } else {
          if (reqA) reply(ctrlA, bufA, reqA)
          if (reqB) reply(ctrlB, bufB, reqB)
        }
        setImmediate(step)
      }
      step()
    })
    await Promise.all([donePromise, pump()])
    await Promise.all([wA.terminate(), wB.terminate()])
    assert.equal(phase, 3, 'deterministic worst-case interleaving must have executed all phases')

    const rA = results.get('A')
    const rB = results.get('B')
    const cold = await import(`${draftKeepUrl}?r60cold=${Date.now()}-${mode}`)
    if (mode === 'rep-rep') {
      assert.equal(rA.risk, false, 'lock-holder A must commit cleanly')
      assert.equal(rB.risk, true, 'B resuming :ly write after A won X must abort and keep reload risk')
      assert.equal(cold.readDraftText('bee', rawSeedLs), 'A-draft')
    } else {
      assert.equal(rA.ok, true, 'lock-holder A must commit pendingSend')
      assert.equal(rB.ok, false, 'B resuming :ly write after A won X must return false')
      assert.equal(rB.risk, true, 'B must retain reload risk')
      assert.equal(cold.readDraftPendingSend('bee', rawSeedLs)?.pendingSend?.requestId, 'req-A')
    }
    // Verify lock is immediately reusable (Dekker release handshake) with no 5s stall!
    assert.equal(cold.clearDraftIfContentMatches({
      chatId: 'bee',
      part: 'bee-2',
      text: cold.readDraftText('bee', rawSeedLs),
      expectedRev: cold.readDraftRev('bee', rawSeedLs),
    }, rawSeedLs), true, 'lock must release immediately after contention without waiting for TTL')
  }
})

test('PR #3128 R61 P1-1 & P2-1: fencing epochs block expired lock-holder overwrite for rep/rep & ps/ps, and late Step-3 abort releases immediately when winner already exited', async () => {
  const { Worker } = await import('node:worker_threads')
  const draftKeepUrl = new URL('../src/client/draft-keep.js', import.meta.url).href

  const runWorkers = async ({ mode, nowA, nowB, schedule }) => {
    const sabA = new SharedArrayBuffer(4096)
    const sabB = new SharedArrayBuffer(4096)
    const ctrlA = new Int32Array(sabA, 0, 8)
    const ctrlB = new Int32Array(sabB, 0, 8)
    const bufA = new Uint8Array(sabA, 32)
    const bufB = new Uint8Array(sabB, 32)
    const store = new Map()
    const seedMod = await import(`${draftKeepUrl}?r61seed=${Date.now()}-${mode}-${schedule}`)
    const rawSeedLs = {
      getItem: k => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { store.set(k, String(v)) },
      removeItem: k => { store.delete(k) },
    }
    seedMod.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'initial', files: [] }, rawSeedLs)
    const baseRev = seedMod.readDraftRev('bee', rawSeedLs)

    const workerCode = `
      const { workerData, parentPort } = require('node:worker_threads');
      Date.now = () => workerData.fixedNow;
      const ctrl = new Int32Array(workerData.sab, 0, 8);
      const dataBuf = new Uint8Array(workerData.sab, 32);
      const dec = new TextDecoder();
      const enc = new TextEncoder();
      const rpc = (op, key, val = null) => {
        const payload = enc.encode(JSON.stringify({ who: workerData.who, op, key, val }));
        dataBuf.set(payload, 0);
        Atomics.store(ctrl, 1, payload.length);
        Atomics.store(ctrl, 0, 1);
        Atomics.notify(ctrl, 0, 1);
        while (Atomics.load(ctrl, 0) !== 2) {
          Atomics.wait(ctrl, 0, 1, 5);
        }
        const resLen = Atomics.load(ctrl, 1);
        const res = JSON.parse(dec.decode(dataBuf.slice(0, resLen)));
        Atomics.store(ctrl, 0, 0);
        return res;
      };
      (async () => {
        const mod = await import(workerData.draftKeepUrl + '?w61=' + workerData.who + '-' + Date.now() + '-' + Math.random());
        let deny = false;
        const ls = {
          getItem: k => rpc('get', k).value,
          setItem: (k, v) => { if (deny) throw new Error('Quota'); rpc('set', k, String(v)); },
          removeItem: k => { rpc('del', k); },
        };
        mod.readDraftText('bee', ls);
        if (workerData.mode === 'rep-rep') {
          deny = true;
          mod.keepDraft({ chatId: 'bee', part: 'bee-2', text: workerData.who + '-draft', files: [] }, ls);
          deny = false;
          mod.flushDrafts(ls);
          parentPort.postMessage({ who: workerData.who, risk: mod.hasUnpersistedDraftTexts() });
        } else {
          const ok = mod.setDraftPendingSend({
            chatId: 'bee',
            part: 'bee-2',
            text: 'initial',
            expectedRev: workerData.baseRev,
            pendingSend: { requestId: 'req-' + workerData.who, phase: 'delivered-unknown' },
          }, ls);
          parentPort.postMessage({ who: workerData.who, ok, risk: mod.hasUnpersistedDraftTexts() });
        }
      })().catch(err => parentPort.postMessage({ who: workerData.who, error: String(err) }));
    `

    const dec = new TextDecoder()
    const enc = new TextEncoder()
    const wA = new Worker(workerCode, { eval: true, workerData: { who: 'A', mode, fixedNow: nowA, sab: sabA, draftKeepUrl, baseRev } })
    const wB = new Worker(workerCode, { eval: true, workerData: { who: 'B', mode, fixedNow: nowB, sab: sabB, draftKeepUrl, baseRev } })
    const results = new Map()
    const donePromise = new Promise((resolve, reject) => {
      const onMsg = (m) => {
        if (m.error) return reject(new Error(m.error))
        results.set(m.who, m)
        if (results.size === 2) resolve()
      }
      wA.on('message', onMsg)
      wB.on('message', onMsg)
      wA.on('error', reject)
      wB.on('error', reject)
    })
    const execOp = (req) => {
      if (req.op === 'get') return { value: store.has(req.key) ? store.get(req.key) : null }
      if (req.op === 'set') { store.set(req.key, req.val); return { ok: true } }
      if (req.op === 'del') { store.delete(req.key); return { ok: true } }
      return {}
    }
    const peek = (c, b) => (Atomics.load(c, 0) === 1 ? JSON.parse(dec.decode(b.slice(0, Atomics.load(c, 1)))) : null)
    const reply = (c, b, req) => {
      const resp = enc.encode(JSON.stringify(execOp(req)))
      b.set(resp, 0)
      Atomics.store(c, 1, resp.length)
      Atomics.store(c, 0, 2)
      Atomics.notify(c, 0, 1)
    }

    let phase = 0
    let done = false
    donePromise.finally(() => { done = true })
    const pump = () => new Promise((resolve) => {
      const step = () => {
        if (done) return resolve()
        const reqA = peek(ctrlA, bufA)
        const reqB = peek(ctrlB, bufB)
        if (schedule === 'expired-takeover') {
          // phase 0: run ONLY A until A pauses right before target (:rep:/:ps:) setItem.
          // phase 1: run ONLY B to completion (at t=15001 ms, taking over expired lock!).
          // phase 2: resume A to completion!
          if (phase === 0) {
            if (reqA) {
              if (reqA.op === 'set' && (reqA.key.includes(':rep:') || reqA.key.includes(':ps:'))) phase = 1
              else reply(ctrlA, bufA, reqA)
            }
          } else if (phase === 1) {
            if (results.has('B')) phase = 2
            else if (reqB) reply(ctrlB, bufB, reqB)
          } else {
            if (reqA) reply(ctrlA, bufA, reqA)
            if (reqB) reply(ctrlB, bufB, reqB)
          }
        } else {
          // 'late-abort-after-release' (R60 P2-1):
          // phase 0: run ONLY B until B pauses right before `set :ly`.
          // phase 1: run ONLY A to full completion (commits AND releases lock!).
          // phase 2: resume B to completion (B writes :ly after A already exited, sees winnerDone -> must release immediately!).
          if (phase === 0) {
            if (reqB) {
              if (reqB.op === 'set' && reqB.key.endsWith(':ly')) phase = 1
              else reply(ctrlB, bufB, reqB)
            }
          } else if (phase === 1) {
            if (results.has('A')) phase = 2
            else if (reqA) reply(ctrlA, bufA, reqA)
          } else {
            if (reqA) reply(ctrlA, bufA, reqA)
            if (reqB) reply(ctrlB, bufB, reqB)
          }
        }
        setImmediate(step)
      }
      step()
    })
    await Promise.all([donePromise, pump()])
    await Promise.all([wA.terminate(), wB.terminate()])
    assert.equal(phase, 2)
    return { rA: results.get('A'), rB: results.get('B'), rawSeedLs }
  }

  // 1. R61 P1-1: Expired lock takeover (A at t=10000 pauses before target write; B at t=15001 takes over & commits).
  for (const mode of ['rep-rep', 'ps-ps']) {
    const { rA, rB, rawSeedLs } = await runWorkers({ mode, nowA: 10000, nowB: 15001, schedule: 'expired-takeover' })
    const cold = await import(`${draftKeepUrl}?r61cold=${Date.now()}-${mode}`)
    if (mode === 'rep-rep') {
      assert.equal(rB.risk, false, 'higher-epoch takeover B must commit cleanly')
      assert.equal(rA.risk, true, 'expired holder A waking up later must detect shadow & retain reload risk')
      assert.equal(cold.readDraftText('bee', rawSeedLs), 'B-draft', 'cold read must preserve takeover B, never stale A')
    } else {
      assert.equal(rB.ok, true, 'higher-epoch takeover B must attach pendingSend')
      assert.equal(rA.ok, false, 'expired holder A must return false')
      assert.equal(rA.risk, true, 'expired holder A must retain reload risk')
      assert.equal(cold.readDraftPendingSend('bee', rawSeedLs)?.pendingSend?.requestId, 'req-B', 'cold read must preserve B req-B')
    }
  }

  // 2. R61 P2-1: B pauses before :ly, A commits & releases completely, B resumes :ly & aborts -> C immediately clears at SAME timestamp (no 5s stall)!
  const realNow = Date.now
  try {
    for (const mode of ['rep-rep', 'ps-ps']) {
      const { rA, rB, rawSeedLs } = await runWorkers({ mode, nowA: 10000, nowB: 10000, schedule: 'late-abort-after-release' })
      if (mode === 'rep-rep') {
        assert.equal(rA.risk, false)
        assert.equal(rB.risk, true)
      } else {
        assert.equal(rA.ok, true)
        assert.equal(rB.ok, false)
      }
      Date.now = () => 10000
      const modC = await import(`${draftKeepUrl}?r61c=${Date.now()}-${mode}-${Math.random()}`)
      const textAfterA = modC.readDraftText('bee', rawSeedLs)
      const revAfterA = modC.readDraftRev('bee', rawSeedLs)
      assert.equal(modC.clearDraftIfContentMatches({
        chatId: 'bee',
        part: 'bee-2',
        text: textAfterA,
        expectedRev: revAfterA,
      }, rawSeedLs), true, `${mode}: C must acquire lock immediately at same timestamp without waiting for 5s TTL`)
      assert.equal(modC.readDraftText('bee', rawSeedLs), '')
    }
  } finally {
    Date.now = realNow
  }
})

test('PR #3128 R62 P1-1 & P2-1: pause-before-fence same-epoch guard, cross-op ps/del/rep fencing, and 3-competitor X overwrite release', async () => {
  const { Worker } = await import('node:worker_threads')
  const draftKeepUrl = new URL('../src/client/draft-keep.js', import.meta.url).href

  const workerCode = `
    const { workerData, parentPort } = require('node:worker_threads')
    const { sab, draftKeepUrl, workerId, op, nowMs, seedRev } = workerData
    const ctrl = new Int32Array(sab, 0, 4)
    const buf = new Uint8Array(sab, 16)
    const call = (req) => {
      const encoded = Buffer.from(JSON.stringify(req), 'utf8')
      Atomics.store(ctrl, 1, encoded.length)
      buf.set(encoded, 0)
      Atomics.store(ctrl, 0, 1)
      Atomics.notify(ctrl, 0)
      while (Atomics.load(ctrl, 0) === 1) Atomics.wait(ctrl, 0, 1)
      const len = Atomics.load(ctrl, 2)
      const resp = JSON.parse(Buffer.from(buf.subarray(0, len)).toString('utf8'))
      if (resp.throw) throw new Error(resp.throw)
      return resp.val
    }
    const ls = {
      getItem: k => call({ op: 'get', k, w: workerId }),
      setItem: (k, v) => call({ op: 'set', k, v: String(v), w: workerId }),
      removeItem: k => call({ op: 'del', k, w: workerId }),
    }
    Date.now = () => nowMs
    ;(async () => {
      const mod = await import(draftKeepUrl + '?r62w=' + workerId + '-' + Math.random())
      let ok = null
      if (op === 'ps-A' || op === 'ps-B' || op === 'ps-D') {
        const reqId = op === 'ps-A' ? 'req-A' : (op === 'ps-B' ? 'req-B' : 'req-D')
        ok = mod.setDraftPendingSend({
          chatId: 'bee',
          part: 'bee-2',
          text: 'seed',
          expectedRev: seedRev,
          pendingSend: { requestId: reqId, phase: 'delivered-unknown' },
        }, ls)
      } else if (op === 'clear') {
        ok = mod.clearDraftIfContentMatches({
          chatId: 'bee',
          part: 'bee-2',
          text: 'seed',
          expectedRev: seedRev,
        }, ls)
      } else if (op === 'rep-B') {
        ok = mod.replaceDraftIfMatches({
          chatId: 'bee',
          part: 'bee-2',
          expectedText: 'seed',
          expectedRev: seedRev,
          nextPart: 'bee-2',
          nextText: 'B-replaced',
        }, ls)
      }
      parentPort.postMessage({ workerId, ok, risk: mod.hasUnpersistedDraftTexts() })
    })().catch(err => parentPort.postMessage({ workerId, error: String(err?.stack ?? err) }))
  `

  const runSchedule = async ({ workerSpecs, onReq }) => {
    const store = new Map()
    const rawSeedLs = {
      getItem: k => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { store.set(k, String(v)) },
      removeItem: k => { store.delete(k) },
    }
    const seedMod = await import(`${draftKeepUrl}?r62seed=${Date.now()}-${Math.random()}`)
    seedMod.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'seed', files: [] }, rawSeedLs)
    const seedRev = seedMod.readDraftRev('bee', rawSeedLs)

    const workers = new Map()
    const results = new Map()
    const paused = new Map()
    const execReq = (req) => {
      let val = null
      if (req.op === 'get') val = store.has(req.k) ? store.get(req.k) : null
      else if (req.op === 'set') store.set(req.k, req.v)
      else if (req.op === 'del') store.delete(req.k)
      return { val }
    }
    const reply = (w, resp) => {
      const { ctrl, buf } = workers.get(w)
      const encoded = Buffer.from(JSON.stringify(resp), 'utf8')
      buf.set(encoded, 0)
      Atomics.store(ctrl, 2, encoded.length)
      Atomics.store(ctrl, 0, 2)
      Atomics.notify(ctrl, 0)
    }
    const resume = (w) => {
      const req = paused.get(w)
      if (!req) return false
      paused.delete(w)
      reply(w, execReq(req))
      return true
    }

    const donePromises = []
    for (const spec of workerSpecs) {
      const sab = new SharedArrayBuffer(65536)
      const ctrl = new Int32Array(sab, 0, 4)
      const buf = new Uint8Array(sab, 16)
      const worker = new Worker(workerCode, {
        eval: true,
        workerData: { sab, draftKeepUrl, workerId: spec.id, op: spec.op, nowMs: spec.nowMs, seedRev },
      })
      workers.set(spec.id, { worker, ctrl, buf, done: false })
      donePromises.push(new Promise((resolve, reject) => {
        worker.on('message', (msg) => {
          workers.get(spec.id).done = true
          if (msg.error) reject(new Error(msg.error))
          else { results.set(spec.id, msg); resolve(msg) }
        })
        worker.on('error', reject)
      }))
    }

    const activeIds = new Set(workerSpecs.filter(s => s.startImmediate !== false).map(s => s.id))
    const allDone = Promise.all(donePromises)
    while (results.size < workerSpecs.length) {
      let progressed = false
      for (const [id, entry] of workers) {
        if (entry.done || !activeIds.has(id) || paused.has(id)) continue
        if (Atomics.load(entry.ctrl, 0) === 1) {
          progressed = true
          const len = Atomics.load(entry.ctrl, 1)
          const req = JSON.parse(Buffer.from(entry.buf.subarray(0, len)).toString('utf8'))
          const action = onReq({ req, id, store, paused, activeIds, results, resume })
          if (action === 'pause') {
            paused.set(id, req)
          } else {
            reply(id, execReq(req))
          }
        }
      }
      onReq({ req: null, id: null, store, paused, activeIds, results, resume })
      if (!progressed) await new Promise(r => setTimeout(r, 2))
    }
    await allDone
    return { results, rawSeedLs, seedRev }
  }

  // 1. R62 P1-1 Variant 1: A pauses BEFORE reading :fe:1 at t=10000; B takes over at t=15001, writes :fe:1, pauses before :ps:f1;
  // A resumes (reads B's :fe:1!) -> MUST abort at post-fence Y check, NEVER sharing B's epoch or overwriting B!
  {
    let step = 0
    const { results, rawSeedLs } = await runSchedule({
      workerSpecs: [
        { id: 'A', op: 'ps-A', nowMs: 10000, startImmediate: true },
        { id: 'B', op: 'ps-B', nowMs: 15001, startImmediate: false },
      ],
      onReq({ req, id, paused, activeIds, results, resume }) {
        if (req && id === 'A' && step === 0 && req.op === 'get' && req.k.endsWith(':fe:1')) {
          step = 1
          activeIds.add('B')
          return 'pause'
        }
        if (req && id === 'B' && step === 1 && req.op === 'set' && req.k.includes(':ps:')) {
          step = 2
          resume('A')
          return 'pause'
        }
        if (step === 2 && results.has('A') && paused.has('B')) {
          step = 3
          resume('B')
        }
      },
    })
    assert.equal(results.get('A').ok, false, 'paused holder A must fail post-fence Y check instead of borrowing B epoch')
    assert.equal(results.get('A').risk, true, 'A must retain reload risk')
    assert.equal(results.get('B').ok, true, 'B takeover must commit cleanly')
    assert.equal(results.get('B').risk, false)
    const cold = await import(`${draftKeepUrl}?r62c1=${Date.now()}`)
    assert.equal(cold.readDraftPendingSend('bee', rawSeedLs)?.pendingSend?.requestId, 'req-B')
  }

  // 2. R62 P1-1 Variant 2a: Cross-op resurrection — A pauses before :ps (f=0), B takes over (f=1) & clears draft;
  // A resumes & writes low-epoch :ps -> B's higher-epoch delete MUST shadow A's :ps (no resurrection!).
  {
    let step = 0
    const { results, rawSeedLs } = await runSchedule({
      workerSpecs: [
        { id: 'A', op: 'ps-A', nowMs: 10000, startImmediate: true },
        { id: 'B', op: 'clear', nowMs: 15001, startImmediate: false },
      ],
      onReq({ req, id, paused, activeIds, results, resume }) {
        if (req && id === 'A' && step === 0 && req.op === 'set' && req.k.includes(':ps:')) {
          step = 1
          activeIds.add('B')
          return 'pause'
        }
        if (step === 1 && results.has('B') && paused.has('A')) {
          step = 2
          resume('A')
        }
      },
    })
    assert.equal(results.get('B').ok, true, 'higher-epoch clear B must succeed')
    assert.equal(results.get('A').ok, false, 'stale low-epoch ps A must fail against higher-epoch delete')
    assert.equal(results.get('A').risk, true, 'A must retain reload risk')
    const cold = await import(`${draftKeepUrl}?r62c2a=${Date.now()}`)
    assert.equal(cold.readDraftText('bee', rawSeedLs), '', 'cleared draft must NEVER resurrect from stale low-epoch ps')
    assert.equal(cold.readDraftPendingSend('bee', rawSeedLs), null)
  }

  // 3. R62 P1-1 Variant 2b (reverse): A pauses before :del (f=0), B takes over (f=1) & attaches :ps (req-B);
  // A resumes & writes low-epoch :del -> B's higher-epoch :ps MUST shadow A's :del!
  {
    let step = 0
    const { results, rawSeedLs } = await runSchedule({
      workerSpecs: [
        { id: 'A', op: 'clear', nowMs: 10000, startImmediate: true },
        { id: 'B', op: 'ps-B', nowMs: 15001, startImmediate: false },
      ],
      onReq({ req, id, paused, activeIds, results, resume }) {
        if (req && id === 'A' && step === 0 && req.op === 'set' && req.k.includes(':del:')) {
          step = 1
          activeIds.add('B')
          return 'pause'
        }
        if (step === 1 && results.has('B') && paused.has('A')) {
          step = 2
          resume('A')
        }
      },
    })
    assert.equal(results.get('B').ok, true, 'higher-epoch ps B must succeed')
    assert.equal(results.get('A').ok, false, 'stale low-epoch clear A must fail against higher-epoch ps')
    const cold = await import(`${draftKeepUrl}?r62c2b=${Date.now()}`)
    assert.equal(cold.readDraftText('bee', rawSeedLs), 'seed')
    assert.equal(cold.readDraftPendingSend('bee', rawSeedLs)?.pendingSend?.requestId, 'req-B')
  }

  // 4. R62 P1-1 Variant 3: B takes over (f=1) & pauses BEFORE writing :ps:f1; A wakes up, writes :ps:f0 & finishes BEFORE B writes :ps:f1;
  // A's post-check MUST fail closed (Y !== A && maxFence !== 0) so only B returns true!
  {
    let step = 0
    const { results, rawSeedLs } = await runSchedule({
      workerSpecs: [
        { id: 'A', op: 'ps-A', nowMs: 10000, startImmediate: true },
        { id: 'B', op: 'ps-B', nowMs: 15001, startImmediate: false },
      ],
      onReq({ req, id, paused, activeIds, results, resume }) {
        if (req && id === 'A' && step === 0 && req.op === 'set' && req.k.includes(':ps:')) {
          step = 1
          activeIds.add('B')
          return 'pause'
        }
        if (req && id === 'B' && step === 1 && req.op === 'set' && req.k.includes(':ps:')) {
          step = 2
          resume('A')
          return 'pause'
        }
        if (step === 2 && results.has('A') && paused.has('B')) {
          step = 3
          resume('B')
        }
      },
    })
    assert.equal(results.get('A').ok, false, 'A must fail closed when lock was stolen even before B writes target')
    assert.equal(results.get('A').risk, true)
    assert.equal(results.get('B').ok, true)
    assert.equal(results.get('B').risk, false)
    const cold = await import(`${draftKeepUrl}?r62c3=${Date.now()}`)
    assert.equal(cold.readDraftPendingSend('bee', rawSeedLs)?.pendingSend?.requestId, 'req-B')
  }

  // 5. R62 P2-1: 3-competitor X overwrite (B reads empty Y & pauses -> A enters CS -> D writes X & aborts -> A releases -> B writes Y & aborts -> C clears immediately at t=10000!).
  const realNow = Date.now
  try {
    let step = 0
    const { results, rawSeedLs } = await runSchedule({
      workerSpecs: [
        { id: 'B', op: 'ps-B', nowMs: 10000, startImmediate: true },
        { id: 'A', op: 'rep-B', nowMs: 10000, startImmediate: false },
        { id: 'D', op: 'ps-D', nowMs: 10000, startImmediate: false },
      ],
      onReq({ req, id, paused, activeIds, results, resume }) {
        if (req && id === 'B' && step === 0 && req.op === 'set' && req.k.endsWith(':ly')) {
          step = 1
          activeIds.add('A')
          return 'pause'
        }
        if (req && id === 'A' && step === 1 && req.op === 'set' && req.k.includes(':rep:')) {
          step = 2
          activeIds.add('D')
          return 'pause'
        }
        if (step === 2 && results.has('D') && paused.has('A')) {
          step = 3
          resume('A')
        }
        if (step === 3 && results.has('A') && paused.has('B')) {
          step = 4
          resume('B')
        }
      },
    })
    assert.equal(results.get('A').ok, true, 'A commits replacement')
    assert.equal(results.get('D').ok, false, 'D fast-path aborts while A holds Y')
    assert.equal(results.get('B').ok, false, 'B late-aborts after seeing X=D')
    Date.now = () => 10000
    const modC = await import(`${draftKeepUrl}?r62c5=${Date.now()}`)
    const revAfterA = modC.readDraftRev('bee', rawSeedLs)
    assert.equal(modC.clearDraftIfContentMatches({
      chatId: 'bee',
      part: 'bee-2',
      text: 'B-replaced',
      expectedRev: revAfterA,
    }, rawSeedLs), true, 'C must immediately clear A draft at t=10000 without 5s TTL stall after D overwrote X')
    assert.equal(modC.readDraftText('bee', rawSeedLs), '')
  } finally {
    Date.now = realNow
  }
})

test('PR #3128 R63 P1-1, P2-1 & P2-2: 3-window f0/f1/f2 request-scoped delete non-resurrection, 4-participant Y=B/X=D release, and constant-space lock metadata + pruneDrafts cleanup', async () => {
  const { Worker } = await import('node:worker_threads')
  const draftKeepUrl = new URL('../src/client/draft-keep.js', import.meta.url).href

  const workerCode = `
    const { workerData, parentPort } = require('node:worker_threads')
    const { sab, draftKeepUrl, workerId, op, nowMs, seedRev } = workerData
    const ctrl = new Int32Array(sab, 0, 4)
    const buf = new Uint8Array(sab, 16)
    const call = (req) => {
      const encoded = Buffer.from(JSON.stringify(req), 'utf8')
      Atomics.store(ctrl, 1, encoded.length)
      buf.set(encoded, 0)
      Atomics.store(ctrl, 0, 1)
      Atomics.notify(ctrl, 0)
      while (Atomics.load(ctrl, 0) === 1) Atomics.wait(ctrl, 0, 1)
      const len = Atomics.load(ctrl, 2)
      const resp = JSON.parse(Buffer.from(buf.subarray(0, len)).toString('utf8'))
      if (resp.throw) throw new Error(resp.throw)
      return resp.val
    }
    const ls = {
      getItem: k => call({ op: 'get', k, w: workerId }),
      setItem: (k, v) => call({ op: 'set', k, v: String(v), w: workerId }),
      removeItem: k => call({ op: 'del', k, w: workerId }),
    }
    Date.now = () => nowMs
    ;(async () => {
      const mod = await import(draftKeepUrl + '?r63w=' + workerId + '-' + Math.random())
      let ok = null
      if (op === 'ps-A' || op === 'ps-B' || op === 'ps-D') {
        const reqId = op === 'ps-A' ? 'req-A' : (op === 'ps-B' ? 'req-B' : 'req-D')
        ok = mod.setDraftPendingSend({
          chatId: 'bee',
          part: 'bee-2',
          text: 'seed',
          expectedRev: seedRev,
          pendingSend: { requestId: reqId, phase: 'delivered-unknown' },
        }, ls)
      } else if (op === 'clear-req-A') {
        ok = mod.clearDraftIfMatches({
          chatId: 'bee',
          part: 'bee-2',
          text: 'seed',
          requestId: 'req-A',
          expectedRev: seedRev,
        }, ls)
      } else if (op === 'rep-A') {
        ok = mod.replaceDraftIfMatches({
          chatId: 'bee',
          part: 'bee-2',
          expectedText: 'seed',
          expectedRev: seedRev,
          nextPart: 'bee-2',
          nextText: 'A-replaced',
        }, ls)
      }
      parentPort.postMessage({ workerId, ok, risk: mod.hasUnpersistedDraftTexts() })
    })().catch(err => parentPort.postMessage({ workerId, error: String(err?.stack ?? err) }))
  `

  const runSchedule = async ({ workerSpecs, onReq }) => {
    const store = new Map()
    const rawSeedLs = {
      get length() { return store.size },
      key: i => Array.from(store.keys())[i] ?? null,
      getItem: k => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { store.set(k, String(v)) },
      removeItem: k => { store.delete(k) },
    }
    const seedMod = await import(`${draftKeepUrl}?r63seed=${Date.now()}-${Math.random()}`)
    seedMod.keepDraft({ chatId: 'bee', part: 'bee-2', text: 'seed', files: [] }, rawSeedLs)
    const seedRev = seedMod.readDraftRev('bee', rawSeedLs)

    const workers = new Map()
    const results = new Map()
    const paused = new Map()
    const execReq = (req) => {
      let val = null
      if (req.op === 'get') val = store.has(req.k) ? store.get(req.k) : null
      else if (req.op === 'set') store.set(req.k, req.v)
      else if (req.op === 'del') store.delete(req.k)
      return { val }
    }
    const reply = (w, resp) => {
      const { ctrl, buf } = workers.get(w)
      const encoded = Buffer.from(JSON.stringify(resp), 'utf8')
      buf.set(encoded, 0)
      Atomics.store(ctrl, 2, encoded.length)
      Atomics.store(ctrl, 0, 2)
      Atomics.notify(ctrl, 0)
    }
    const resume = (w) => {
      const req = paused.get(w)
      if (!req) return false
      paused.delete(w)
      reply(w, execReq(req))
      return true
    }

    const donePromises = []
    for (const spec of workerSpecs) {
      const sab = new SharedArrayBuffer(65536)
      const ctrl = new Int32Array(sab, 0, 4)
      const buf = new Uint8Array(sab, 16)
      const worker = new Worker(workerCode, {
        eval: true,
        workerData: { sab, draftKeepUrl, workerId: spec.id, op: spec.op, nowMs: spec.nowMs, seedRev },
      })
      workers.set(spec.id, { worker, ctrl, buf, done: false })
      donePromises.push(new Promise((resolve, reject) => {
        worker.on('message', (msg) => {
          workers.get(spec.id).done = true
          if (msg.error) reject(new Error(msg.error))
          else { results.set(spec.id, msg); resolve(msg) }
        })
        worker.on('error', reject)
      }))
    }

    const activeIds = new Set(workerSpecs.filter(s => s.startImmediate !== false).map(s => s.id))
    const allDone = Promise.all(donePromises)
    while (results.size < workerSpecs.length) {
      let progressed = false
      for (const [id, entry] of workers) {
        if (entry.done || !activeIds.has(id) || paused.has(id)) continue
        if (Atomics.load(entry.ctrl, 0) === 1) {
          progressed = true
          const len = Atomics.load(entry.ctrl, 1)
          const req = JSON.parse(Buffer.from(entry.buf.subarray(0, len)).toString('utf8'))
          const action = onReq({ req, id, store, paused, activeIds, results, resume, rawSeedLs, seedRev })
          if (action === 'pause') {
            paused.set(id, req)
          } else {
            reply(id, execReq(req))
          }
        }
      }
      onReq({ req: null, id: null, store, paused, activeIds, results, resume, rawSeedLs, seedRev })
      if (!progressed) await new Promise(r => setTimeout(r, 2))
    }
    await allDone
    return { results, rawSeedLs, store, seedRev }
  }

  // 1. R63 P1-1: 3-window f0/f1/f2 schedule — A (f0) writes ps:R(req-A) after B (f1) pauses before ps:R:f1(req-B);
  // C (f2) confirms delete by req-A & R (del:R:req:req-A:f2); B wakes up and writes ps:R:f1(req-B).
  // B must NOT resurrect the deleted draft; cold read must stay empty!
  {
    let step = 0
    const { results, rawSeedLs, store } = await runSchedule({
      workerSpecs: [
        { id: 'A', op: 'ps-A', nowMs: 10000, startImmediate: true },
        { id: 'B', op: 'ps-B', nowMs: 15001, startImmediate: false },
        { id: 'C', op: 'clear-req-A', nowMs: 20002, startImmediate: false },
      ],
      onReq({ req, id, paused, activeIds, results, resume }) {
        if (req && id === 'A' && step === 0 && req.op === 'set' && req.k.includes(':ps:')) {
          step = 1
          activeIds.add('B')
          return 'pause'
        }
        if (req && id === 'B' && step === 1 && req.op === 'set' && req.k.includes(':ps:')) {
          step = 2
          resume('A')
          return 'pause'
        }
        if (step === 2 && results.has('A')) {
          step = 3
          activeIds.add('C')
        }
        if (step === 3 && results.has('C') && paused.has('B')) {
          step = 4
          resume('B')
        }
      },
    })
    assert.equal(results.get('A').ok, false)
    assert.equal(results.get('C').ok, true, 'C (f2) must commit confirmed delete for req-A')
    assert.equal(results.get('B').ok, false, 'stale B (f1) waking up after C (f2) delete must return false')
    assert.equal(results.get('B').risk, true, 'B must keep reload risk')
    const cold = await import(`${draftKeepUrl}?r63c1=${Date.now()}`)
    assert.equal(cold.readDraftSnapshot('bee', rawSeedLs), null, 'deleted draft must NEVER resurrect from stale intermediate-epoch ps')
    assert.equal(cold.readDraftText('bee', rawSeedLs), '')
    assert.equal(cold.readDraftPendingSend('bee', rawSeedLs), null)
    const f1PsKeys = Array.from(store.keys()).filter(k => k.includes(':ps:') && k.endsWith(':f1'))
    assert.equal(f1PsKeys.length, 0, 'B must clean up its shadowed ps:R:f1 key')
  }

  // 2. R63 P2-1: 4-participant schedule — B reads empty Y & pauses -> A enters CS -> B writes Y=B & pauses BEFORE reading X ->
  // D writes X=D, sees Y=B held, exits -> A commits & releases (writes lr:B via :lh === A!) -> B reads X=D & aborts (sees lr:B -> sets ld:B!) ->
  // C clears A's new rev immediately at t=10000 without 5s TTL stall!
  const realNow = Date.now
  try {
    let step = 0
    const { results, rawSeedLs } = await runSchedule({
      workerSpecs: [
        { id: 'B', op: 'ps-B', nowMs: 10000, startImmediate: true },
        { id: 'A', op: 'rep-A', nowMs: 10000, startImmediate: false },
        { id: 'D', op: 'ps-D', nowMs: 10000, startImmediate: false },
      ],
      onReq({ req, id, paused, activeIds, results, resume }) {
        if (req && id === 'B' && step === 0 && req.op === 'set' && req.k.endsWith(':ly')) {
          step = 1
          activeIds.add('A')
          return 'pause'
        }
        if (req && id === 'A' && step === 1 && req.op === 'set' && req.k.includes(':rep:')) {
          step = 2
          resume('B')
          return 'pause'
        }
        if (req && id === 'B' && step === 2 && req.op === 'get' && req.k.endsWith(':lx')) {
          step = 3
          activeIds.add('D')
          return 'pause'
        }
        if (step === 3 && results.has('D') && paused.has('A')) {
          step = 4
          resume('A')
        }
        if (step === 4 && results.has('A') && paused.has('B')) {
          step = 5
          resume('B')
        }
      },
    })
    assert.equal(results.get('A').ok, true)
    assert.equal(results.get('D').ok, false)
    assert.equal(results.get('B').ok, false)
    Date.now = () => 10000
    const modC = await import(`${draftKeepUrl}?r63c2=${Date.now()}`)
    const revAfterA = modC.readDraftRev('bee', rawSeedLs)
    assert.equal(modC.clearDraftIfContentMatches({
      chatId: 'bee',
      part: 'bee-2',
      text: 'A-replaced',
      expectedRev: revAfterA,
    }, rawSeedLs), true, 'C must acquire immediately at t=10000 even when D saw un-aborted Y=B')
    assert.equal(modC.readDraftText('bee', rawSeedLs), '')
  } finally {
    Date.now = realNow
  }

  // 3. R63 P2-2: 100 failed contenders while A holds lock must NOT leak per-attempt :ls: keys,
  // and pruneDrafts(['bee']) after clearing must reclaim ALL per-chat lock & sidecar metadata.
  {
    let step = 0
    let failedCount = 0
    const modContender = await import(`${draftKeepUrl}?r63contend=${Date.now()}`)
    const { results, rawSeedLs, store } = await runSchedule({
      workerSpecs: [{ id: 'A', op: 'rep-A', nowMs: 10000, startImmediate: true }],
      onReq({ req, id, paused, resume, rawSeedLs: ls, seedRev }) {
        if (req && id === 'A' && step === 0 && req.op === 'set' && req.k.includes(':rep:')) {
          step = 1
          const savedNow = Date.now
          Date.now = () => 10000
          try {
            for (let i = 0; i < 100; i += 1) {
              const ok = modContender.clearDraftIfContentMatches({
                chatId: 'bee',
                part: 'bee-2',
                text: 'seed',
                expectedRev: seedRev,
              }, ls)
              if (!ok) failedCount += 1
            }
          } finally {
            Date.now = savedNow
          }
          return 'pause'
        }
        if (step === 1 && paused.has('A')) {
          step = 2
          resume('A')
        }
      },
    })
    assert.equal(results.get('A').ok, true)
    assert.equal(failedCount, 100)
    const lsKeysBeforePrune = Array.from(store.keys()).filter(k => k.includes(':ls'))
    assert.ok(lsKeysBeforePrune.length <= 1, `expected constant-space <=1 :ls key after 100 failed attempts, got ${lsKeysBeforePrune.length}`)

    const modPrune = await import(`${draftKeepUrl}?r63prune=${Date.now()}`)
    const revAfterA = modPrune.readDraftRev('bee', rawSeedLs)
    assert.equal(modPrune.clearDraftIfContentMatches({
      chatId: 'bee',
      part: 'bee-2',
      text: 'A-replaced',
      expectedRev: revAfterA,
    }, rawSeedLs), true)
    modPrune.pruneDrafts(['bee'], rawSeedLs)
    const leftover = Array.from(store.keys()).filter(k => k.startsWith('ds-bot:drafts:slot:bee'))
    assert.deepEqual(leftover, [], 'pruneDrafts must remove all per-chat lock & sidecar keys even after draft was already cleared')
  }
})
