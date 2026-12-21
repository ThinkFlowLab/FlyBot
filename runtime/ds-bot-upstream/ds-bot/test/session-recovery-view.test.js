import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { constants as zlibConstants, zstdCompressSync } from 'node:zlib'
import { createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { releasedV4SessionFormatCodec } from '@deepseek-ai/dsh-session-format-v3-to-v4'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { apply } from '../index.js'
import {
  OFFLINE_REPAIR_DOCS_URL,
  REMOTE_CORRUPT_SESSION_MESSAGE,
  buildOfflineRepairCommand,
  buildSessionRecoveryCommands,
  isCorruptSessionError,
} from '../src/shared/session-corruption.js'
import { SessionRecoveryCard, SessionRecoveryTail } from '../src/client/session-recovery-card.js'
import { TAIL_ORDER, defineRequestKinds, makeTailContext, probeSessionRecovery, visibleKinds } from '../src/client/request-registry.js'
import { SESSION_ROUTE } from '../src/host/session-follow.js'
import { fakeContext } from './fake-ctx.js'

const PLUGIN = resolve(import.meta.dirname, '..')
const { JSDOM } = createRequire(join(process.env.DSH_HARNESS ?? join(PLUGIN, 'dev', 'harness'), 'package.json'))('jsdom')

globalThis.IS_REACT_ACT_ENVIRONMENT = true

function zstdFrame(text) {
  return zstdCompressSync(Buffer.from(text, 'utf8'), {
    params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 },
  })
}

function writeV4ZstdLog(filePath, header, rawRows) {
  const headerLine = `${JSON.stringify(releasedV4SessionFormatCodec.encodeHeader(header, 0))}\n`
  const encodedRows = rawRows.map(ev => JSON.stringify(releasedV4SessionFormatCodec.encodeEvent(ev))).join('\n') + '\n'
  writeFileSync(filePath, Buffer.concat([zstdFrame(headerLine), zstdFrame(encodedRows)]))
}

function makeRepairableOutOfTurnRows() {
  return [
    { seq: 0, type: 'turn/start', time: 1, data: { turn: 1 } },
    { seq: 1, type: 'user/message', time: 2, surfaceOp: 'append', data: { turn: 1, source: { kind: 'user' }, message: createUserMessage('hi') } },
    { seq: 2, type: 'step/start', time: 3, data: { turn: 1, step: 1 } },
    {
      seq: 3,
      type: 'assistant/message',
      time: 4,
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 1,
        message: {
          role: 'assistant',
          content: [{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' }],
        },
      },
    },
    { seq: 4, type: 'tool/call', time: 5, data: { turn: 1, step: 1, callId: 'c1', name: 'read', arguments: '{}' } },
    { seq: 5, type: 'tool/result', time: 6, surfaceOp: 'append', sourceEventSeqs: [4], data: { turn: 1, step: 1, message: createToolResultMessage({ callId: 'c1', content: [{ type: 'text', text: 'original tool output' }], isError: false }) } },
    { seq: 6, type: 'step/end', time: 7, data: { turn: 1, step: 1 } },
    { seq: 7, type: 'turn/end', time: 8, data: { turn: 1, reason: { kind: 'completed' } } },
    { seq: 8, type: 'compaction/prune', time: 9, data: { shadowedRange: { start: 5, end: 5 }, shadowedSeqs: [5], shadowedTokenCount: 10 } },
    { seq: 9, type: 'tool/result', time: 10, sourceEventSeqs: [5], surfaceOp: { op: 'replace', startSeq: 5, endSeq: 5 }, data: { turn: 1, step: 1, message: createToolResultMessage({ callId: 'c1', content: [{ type: 'text', text: '[pruned]' }], isError: false }) } },
  ]
}

function makeDom(t) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Node: globalThis.Node,
    MutationObserver: globalThis.MutationObserver,
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
  }
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.HTMLElement = dom.window.HTMLElement
  globalThis.Node = dom.window.Node
  globalThis.MutationObserver = dom.window.MutationObserver
  Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true })
  const container = dom.window.document.getElementById('root')
  const root = createRoot(container)
  t.after(async () => {
    await act(async () => { root.unmount() })
    globalThis.window = prev.window
    globalThis.document = prev.document
    globalThis.HTMLElement = prev.HTMLElement
    globalThis.Node = prev.Node
    globalThis.MutationObserver = prev.MutationObserver
    if (prev.navigator) Object.defineProperty(globalThis, 'navigator', prev.navigator)
    dom.window.close()
  })
  return { dom, container, root }
}

test('offline repair command builder safely quotes POSIX and PowerShell paths and rejects control chars', () => {
  const posixPath = "/tmp/my $HOME `id` 'session'/session.v4.jsonl.zstd"
  const posix = buildSessionRecoveryCommands(posixPath, { platform: 'darwin' })
  assert.equal(posix.shell, 'posix')
  assert.equal(posix.hasPath, true)
  assert.ok(posix.repairCommand.includes('-- ds-bot repair-session --in-place '))
  assert.ok(posix.repairCommand.endsWith("'/tmp/my $HOME `id` '\\''session'\\''/session.v4.jsonl.zstd'"))
  assert.ok(posix.checkCommand.includes('-- ds-bot repair-session --check '))

  const winPath = "C:\\Users\\O'Neil\\O\u2019Brien\u2018test\u201a\u201b\\%TEMP%\\$env\\session.v4.jsonl.zstd"
  const win = buildSessionRecoveryCommands(winPath, { platform: 'win32' })
  assert.equal(win.shell, 'powershell')
  assert.equal(win.hasPath, true)
  assert.ok(win.repairCommand.endsWith("'C:\\Users\\O''Neil\\O\u2019\u2019Brien\u2018\u2018test\u201a\u201a\u201b\u201b\\%TEMP%\\$env\\session.v4.jsonl.zstd'"))

  assert.equal(buildOfflineRepairCommand({ args: ['--check'], paths: ['/tmp/bad\npath'], platform: 'linux' }), null)
  const unsafe = buildSessionRecoveryCommands('/tmp/bad\u202epath', { platform: 'linux' })
  assert.equal(unsafe.hasPath, false)
  assert.equal(unsafe.docsUrl, OFFLINE_REPAIR_DOCS_URL)
})

test('host session-recovery endpoint ignores client paths, marks structurally clean logs unverified, and enforces generation & remote boundaries', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-3093-recovery-host-'))
  let ctx
  t.after(async () => {
    await ctx?.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    workspaceId: 'ws-1',
    mainBotIds: ['m1'],
    revision: 1,
    bots: { m1: { id: 'm1', sessionId: 's-main', name: 'Chief', createdAt: 1 } },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))

  // Log A: real repairable out-of-turn replacement (exact #3093 / #2832 shape)
  const repairablePath = join(home, 's-main.v4.jsonl.zstd')
  const headerA = { version: 4, id: 's-main', createdAt: 1000, cwd: home, isSeeded: false, delegationDepth: 0 }
  writeV4ZstdLog(repairablePath, headerA, makeRepairableOutOfTurnRows())

  // Log B: structurally clean v4 log (simulating both a genuinely healthy session AND a
  // DSH-only format rejection where DSH fails with SessionFormatError while structural
  // inspection sees 0 violations -> must stay healthy for healthy sessions, `unverified` when DSH rejects).
  const unverifiedPath = join(home, 's-unverified.v4.jsonl.zstd')
  const headerB = { version: 4, id: 's-unverified', createdAt: 1000, cwd: home, isSeeded: false, delegationDepth: 0 }
  writeV4ZstdLog(unverifiedPath, headerB, [
    { seq: 0, type: 'turn/start', time: 1, data: { turn: 1 } },
    { seq: 1, type: 'user/message', time: 2, surfaceOp: 'append', data: { turn: 1, source: { kind: 'user' }, message: createUserMessage('hello') } },
    { seq: 2, type: 'turn/end', time: 3, data: { turn: 1, reason: { kind: 'completed' } } },
  ])
  const healthyPath = join(home, 's-healthy.v4.jsonl.zstd')
  const headerC = { version: 4, id: 's-healthy', createdAt: 1000, cwd: home, isSeeded: false, delegationDepth: 0 }
  writeV4ZstdLog(healthyPath, headerC, [
    { seq: 0, type: 'turn/start', time: 1, data: { turn: 1 } },
    { seq: 1, type: 'user/message', time: 2, surfaceOp: 'append', data: { turn: 1, source: { kind: 'user' }, message: createUserMessage('ok') } },
    { seq: 2, type: 'turn/end', time: 3, data: { turn: 1, reason: { kind: 'completed' } } },
  ])

  let releaseSlowStat
  const slowStatGate = new Promise((resolve) => { releaseSlowStat = resolve })
  let slowStatEntered
  const slowStatStarted = new Promise((resolve) => { slowStatEntered = resolve })

  const localFeedEvents = []
  ctx = fakeContext()
  ctx.sessionPersistence = {
    stat: async (id) => {
      if (id === 's-main') return { header: headerA, location: { kind: 'jsonl', path: repairablePath } }
      if (id === 's-unverified') return { header: headerB, location: { kind: 'jsonl', path: unverifiedPath } }
      if (id === 's-healthy') return { header: headerC, location: { kind: 'jsonl', path: healthyPath } }
      if (id === 's-race') {
        slowStatEntered()
        await slowStatGate
        return { header: headerA, location: { kind: 'jsonl', path: repairablePath } }
      }
      return undefined
    },
  }
  ctx.sessionController = {
    events: async ({ address }) => {
      const id = address?.sessionId
      if (id === 's-main' || id === 's-race') {
        throw Object.assign(
          new Error(`stored log is corrupt: SessionFormatError: tool/result is outside an open turn (raw log: ${repairablePath})`),
          { name: 'SessionFormatError' },
        )
      }
      if (id === 's-unverified') {
        throw Object.assign(
          new Error(`stored log is corrupt: SessionFormatError: unrecognized turn/end reason (raw log: ${unverifiedPath})`),
          { name: 'SessionFormatError' },
        )
      }
      if (id === 's-healthy') {
        return { cursor: 2, records: [], hasMore: false }
      }
      throw Object.assign(new Error(`session "${id}" not found`), { code: 'session/not-found' })
    },
    prompt: async ({ sessionId }) => {
      if (sessionId === 's-main') {
        throw Object.assign(
          new Error(`stored log is corrupt: SessionFormatError: tool/result is outside an open turn (raw log: ${repairablePath})`),
          { name: 'SessionFormatError' },
        )
      }
    },
    resolveAgent: async (id) => {
      if (id === 's-main') {
        return {
          error: Object.assign(
            new Error(`stored log is corrupt: SessionFormatError: tool/result is outside an open turn (raw log: ${repairablePath})`),
            { name: 'SessionFormatError' },
          ),
        }
      }
      return { agent: { id, session: { id } } }
    },
  }

  const rt = apply(ctx, { home })
  const origPublishLocal = rt.publishLocalFeed
  rt.publishLocalFeed = (event, data) => {
    localFeedEvents.push({ event, data })
    return origPublishLocal?.(event, data)
  }

  // 1) Local `session-recovery` inspects via DSH stat and ignores client-injected path/error text.
  const localRes = await rt.channelCall('session-recovery', {
    sessionId: 's-main',
    logPath: '/etc/passwd',
    error: '(raw log: /etc/passwd)',
  })
  assert.equal(localRes.ok, true)
  assert.equal(localRes.value.record.status, 'repairable')
  assert.equal(localRes.value.record.repairable, true)
  assert.equal(localRes.value.record.logPath, repairablePath)
  assert.match(localRes.value.record.repairCommand, /npm exec --legacy-peer-deps .*-- ds-bot repair-session --in-place /)
  assert.ok(localFeedEvents.some(e => e.event === 'live'))

  // 2) Healthy and unknown sessions probed via `session-recovery` are NEVER quarantined,
  //    and client-crafted `(raw log: ...)` error text is ignored.
  const healthyRes = await rt.channelCall('session-recovery', { sessionId: 's-healthy' })
  assert.equal(healthyRes.ok, true)
  assert.equal(healthyRes.value.record, null)
  assert.equal(rt.corruptSessionOf('s-healthy'), undefined, 'healthy session must never be quarantined')

  const spoofRes = await rt.channelCall('session-recovery', {
    sessionId: 's-unknown',
    error: `stored log is corrupt (raw log: ${repairablePath})`,
  })
  assert.equal(spoofRes.ok, true)
  assert.equal(spoofRes.value.record, null)
  assert.equal(rt.corruptSessionOf('s-unknown'), undefined, 'unknown session must never be quarantined')

  // 3) Structurally clean log that DSH rejected stays quarantined as `unverified` (never cleared).
  const unverifiedRes = await rt.channelCall('session-recovery', { sessionId: 's-unverified' })
  assert.equal(unverifiedRes.ok, true)
  assert.equal(unverifiedRes.value.record.status, 'unverified')
  assert.equal(unverifiedRes.value.record.repairable, false)
  assert.ok(rt.corruptSessionOf('s-unverified'), 'unverified session must stay quarantined')

  // 4) Generation guard: a slow in-flight check cannot re-quarantine after clearCorruptSession.
  const slowCheck = rt.inspectCorruptSession('s-race')
  await slowStatStarted
  rt.clearCorruptSession('s-race')
  releaseSlowStat()
  const staleResult = await slowCheck
  assert.equal(staleResult, undefined)
  assert.equal(rt.corruptSessionOf('s-race'), undefined, 'stale check must not write back after clear')

  // 5) Remote boundary: `session-recovery` refused, `state` strips `corruptSessions`, and
  //    remote `send` never leaks local filesystem paths or shell commands.
  const remoteRecovery = await rt.channelCall('session-recovery', { sessionId: 's-main' }, undefined, { remote: true })
  assert.equal(remoteRecovery.ok, false)
  assert.equal(remoteRecovery.error.code, 'bot/refused')

  const localState = await rt.channelCall('state', {})
  assert.equal(localState.ok, true)
  assert.equal(localState.value.corruptSessions['s-main']?.status, 'repairable')

  const remoteState = await rt.channelCall('state', {}, undefined, { remote: true })
  assert.equal(remoteState.ok, true)
  assert.equal(remoteState.value.corruptSessions, undefined, 'remoteLive must strip corruptSessions')

  const remoteSend = await rt.channelCall('send', { sessionId: 's-main', text: 'ping' }, undefined, { remote: true })
  assert.equal(remoteSend.ok, false)
  assert.equal(remoteSend.error.code, 'bot/session-corrupt')
  assert.equal(remoteSend.error.message, REMOTE_CORRUPT_SESSION_MESSAGE)
  assert.equal(remoteSend.error.message.includes(home), false, 'remote send error must never leak local paths')
})

test('SessionRecoveryTail triggers host inspection on DSH plugin openError and renders all conditional DeepView states', async (t) => {
  const { container, root } = makeDom(t)
  const copied = []
  const copyText = (text) => { copied.push(text); return true }

  // 1) Repairable state via SessionRecoveryCard
  const repairableRecord = {
    sessionId: 's-1',
    status: 'repairable',
    repairable: true,
    violationCount: 4,
    violationSummary: '4x tool-result-outside-turn',
    logPath: '/var/tmp/demo/.dsh/sessions/s-1/session.v4.jsonl.zstd',
    shell: 'posix',
    hasPath: true,
    checkCommand: "npm exec --legacy-peer-deps --package=ds-bot -- ds-bot repair-session --check '/var/tmp/demo/.dsh/sessions/s-1/session.v4.jsonl.zstd'",
    repairCommand: "npm exec --legacy-peer-deps --package=ds-bot -- ds-bot repair-session --in-place '/var/tmp/demo/.dsh/sessions/s-1/session.v4.jsonl.zstd'",
    docsUrl: OFFLINE_REPAIR_DOCS_URL,
  }
  let startedNewChats = 0
  await act(async () => {
    root.render(React.createElement(SessionRecoveryCard, {
      record: repairableRecord,
      onStartNewChat: async () => { startedNewChats += 1 },
      copyText,
    }))
  })
  const card = container.querySelector('[data-session-recovery]')
  assert.ok(card, 'DeepView recovery card must render')
  assert.equal(card.getAttribute('data-status'), 'repairable')
  assert.equal(card.getAttribute('data-repairable'), 'true')
  assert.equal(card.getAttribute('data-expanded'), 'false')
  assert.match(card.textContent, /This chat history can’t be opened/)
  assert.equal(card.querySelector('[data-sr-drawer]'), null, 'CLI details must be collapsed by default')
  assert.doesNotMatch(card.textContent, /--in-place/, 'raw CLI command must stay hidden until expanded')

  // Primary 1-click CTA starts a new chat cleanly
  const startBtn = card.querySelector('.bt-q-foot .bt-q-submit')
  assert.ok(startBtn, 'primary Start a new chat button must render when recoverable')
  await act(async () => { startBtn.click() })
  assert.equal(startedNewChats, 1)

  // Expanding reveals offline repair details, command, path, and copy actions
  const toggleBtn = card.querySelector('[data-sr-toggle]')
  assert.ok(toggleBtn, 'Recover old history toggle must render')
  await act(async () => { toggleBtn.click() })
  assert.equal(card.getAttribute('data-expanded'), 'true')
  const drawer = card.querySelector('[data-sr-drawer]')
  assert.ok(drawer, 'offline repair drawer must open on toggle click')
  assert.match(drawer.textContent, /4x tool-result-outside-turn/)
  assert.match(drawer.textContent, /--in-place/)
  const drawerBtns = [...drawer.querySelectorAll('.bt-sr-drawer-btns button')]
  assert.equal(drawerBtns.length, 2)
  await act(async () => { drawerBtns[1].click() })
  assert.equal(copied[0], repairableRecord.repairCommand)
  await act(async () => { drawerBtns[0].click() })
  assert.equal(copied[1], repairableRecord.checkCommand)
  const copyPathBtn = card.querySelector('.bt-sr-path button')
  assert.ok(copyPathBtn, 'log path row must expose a copy button')
  await act(async () => { copyPathBtn.click() })
  assert.equal(copied[2], repairableRecord.logPath)

  // 2) Unverified state via SessionRecoveryCard (no onStartNewChat -> only toggle button)
  await act(async () => {
    root.render(React.createElement(SessionRecoveryCard, {
      record: { ...repairableRecord, sessionId: 's-unverified', status: 'unverified', repairable: false, violationSummary: 'none', reason: 'DSH rejected an unknown event.' },
      copyText,
    }))
  })
  const unverifiedCard = container.querySelector('[data-session-recovery]')
  assert.equal(unverifiedCard.getAttribute('data-status'), 'unverified')
  assert.equal(unverifiedCard.getAttribute('data-expanded'), 'false', 'switching sessions must collapse drawer')
  assert.equal(unverifiedCard.querySelector('.bt-q-submit'), null, 'non-recoverable view must omit Start a new chat')
  const unverifiedToggle = unverifiedCard.querySelector('.bt-q-foot button')
  await act(async () => { unverifiedToggle.click() })
  assert.match(unverifiedCard.textContent, /DSH rejected an unknown event\./)

  // 3) DSH Desktop plugin flow (#3093): roster has no quarantine record yet, DSH `useSession`
  //    reports openState === 'error' with `stored log is corrupt: SessionFormatError: ...`.
  //    SessionRecoveryTail inside RequestTail automatically calls inspectSessionRecovery(sessionId)
  //    and wires Start a new chat -> actions.recoverOpening(botId) when sessionId is the Bot's current chat.
  const inspectedIds = []
  const recoveredBotIds = []
  const ctx = makeTailContext({
    sessionId: 's-main',
    botId: 'm1',
    actions: {
      inspectSessionRecovery: async (id) => {
        inspectedIds.push(id)
        return { sessionId: id, record: repairableRecord }
      },
      recoverOpening: async (id) => {
        recoveredBotIds.push(id)
      },
    },
    hooks: {
      useRoster: sel => sel({
        byId: { m1: { id: 'm1', sessionId: 's-main', name: 'Chief' } },
        corruptSessions: {},
      }),
      useSession: sel => sel({
        openState: 'error',
        openError: {
          code: 'gateway/internal',
          message: 'stored log is corrupt: SessionFormatError: tool/result is outside an open turn',
        },
      }),
    },
  })
  assert.equal(isCorruptSessionError({ code: 'gateway/internal', message: 'stored log is corrupt: SessionFormatError: tool/result is outside an open turn' }), true)
  assert.equal(probeSessionRecovery({ corruptSessions: { 's-main': repairableRecord } }, 's-main'), true)
  assert.equal(probeSessionRecovery({ corruptSessions: {} }, 's-main'), false)

  const entries = defineRequestKinds([
    {
      kind: 'session-recovery',
      order: TAIL_ORDER.SESSION_RECOVERY,
      scope: 'any',
      render: tailCtx => React.createElement(SessionRecoveryTail, { ctx: tailCtx }),
    },
  ])
  const shownKinds = visibleKinds(entries, ctx)
  assert.equal(shownKinds.length, 1)
  assert.equal(shownKinds[0].kind, 'session-recovery')
  await act(async () => {
    root.render(shownKinds[0].render(ctx))
  })
  assert.deepEqual(inspectedIds, ['s-main'])
  const pluginCard = container.querySelector('[data-session-recovery]')
  assert.ok(pluginCard)
  assert.equal(pluginCard.getAttribute('data-status'), 'repairable')
  const pluginStartBtn = pluginCard.querySelector('.bt-q-foot .bt-q-submit')
  assert.ok(pluginStartBtn, 'active Bot foreground session must expose Start a new chat')
  await act(async () => { pluginStartBtn.click() })
  assert.deepEqual(recoveredBotIds, ['m1'])
  assert.ok(TAIL_ORDER.SESSION_RECOVERY < TAIL_ORDER.MODEL_CHOICE)

  // 4) Probe cancellation recovery (P2-1): if rosterRecord arrives while an initial probe is
  //    in flight and later clears while DSH still reports openError, SessionRecoveryTail must
  //    not stay stuck in loading=true and must retry inspection cleanly.
  let resolveFirstProbe
  let probeCalls = 0
  const openCorruptErr = { code: 'gateway/internal', message: 'stored log is corrupt: SessionFormatError: tool/result is outside an open turn' }
  const makeRetryCtx = (rosterMap) => makeTailContext({
    sessionId: 's-retry',
    botId: 'm1',
    actions: {
      inspectSessionRecovery: async () => {
        probeCalls += 1
        if (probeCalls === 1) {
          return await new Promise((resolve) => { resolveFirstProbe = resolve })
        }
        return { sessionId: 's-retry', record: { ...repairableRecord, sessionId: 's-retry' } }
      },
    },
    hooks: {
      useRoster: sel => sel({ corruptSessions: rosterMap }),
      useSession: sel => sel({ openState: 'error', openError: openCorruptErr }),
    },
  })
  await act(async () => {
    root.render(React.createElement(SessionRecoveryTail, { ctx: makeRetryCtx({}) }))
  })
  assert.equal(probeCalls, 1)
  assert.equal(container.querySelector('[data-session-recovery]')?.getAttribute('aria-busy'), 'true')
  // Roster record arrives before first probe resolves -> cancels effect cleanly
  await act(async () => {
    root.render(React.createElement(SessionRecoveryTail, { ctx: makeRetryCtx({ 's-retry': { ...repairableRecord, sessionId: 's-retry' } }) }))
  })
  assert.equal(container.querySelector('[data-session-recovery]')?.getAttribute('aria-busy'), null)
  // Roster record clears while DSH openError persists -> must re-probe and settle (not stuck loading)
  await act(async () => {
    root.render(React.createElement(SessionRecoveryTail, { ctx: makeRetryCtx({}) }))
  })
  assert.equal(probeCalls, 2)
  assert.equal(container.querySelector('[data-session-recovery]')?.getAttribute('aria-busy'), null)
  assert.equal(container.querySelector('[data-session-recovery]')?.getAttribute('data-status'), 'repairable')
  resolveFirstProbe?.({ sessionId: 's-retry', record: null })
})

test('session-follow quarantines corrupt logs with bot/session-corrupt and clears quarantine once a clean snapshot loads', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-3093-follow-corrupt-'))
  let ctx
  t.after(async () => {
    await ctx?.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    workspaceId: 'ws-1',
    mainBotIds: ['m1'],
    revision: 1,
    bots: { m1: { id: 'm1', sessionId: 's-follow', name: 'Chief', createdAt: 1 } },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))

  const logPath = join(home, 's-follow.v4.jsonl.zstd')
  const header = { version: 4, id: 's-follow', createdAt: 1000, cwd: home, isSeeded: false, delegationDepth: 0 }
  writeV4ZstdLog(logPath, header, makeRepairableOutOfTurnRows())

  let healthy = false
  const fetchRoutes = new Map()
  ctx = fakeContext()
  const origRegister = ctx.connection.fetch.register
  ctx.connection.fetch.register = (route) => {
    fetchRoutes.set(route.path, route)
    return origRegister(route)
  }
  ctx.sessionPersistence = {
    stat: async (id) => (id === 's-follow' ? { header, location: { kind: 'jsonl', path: logPath } } : undefined),
  }
  ctx.sessionController = {
    follow: async function* () {
      if (!healthy) {
        throw Object.assign(
          new Error(`stored log is corrupt: SessionFormatError: tool/result is outside an open turn (raw log: ${logPath})`),
          { name: 'SessionFormatError' },
        )
      }
      yield { type: 'snapshot', cursor: 1, records: [], hasMore: false }
    },
    events: async () => ({ cursor: 1, records: [], hasMore: false }),
  }

  const rt = apply(ctx, { home })
  const route = fetchRoutes.get(SESSION_ROUTE)
  assert.ok(route, 'session follow route must be registered')

  // 1) Corrupt follow emits `bot/session-corrupt` and quarantines the session in host state.
  const corruptRes = await route.fetch(new Request(`http://localhost${SESSION_ROUTE}?id=s-follow`))
  const corruptSse = await corruptRes.text()
  assert.match(corruptSse, /event: error\ndata: .*"code":"bot\/session-corrupt"/)
  assert.equal(rt.corruptSessionOf('s-follow')?.status, 'repairable')

  // 2) Once repaired and DSH returns a snapshot, quarantine is cleared automatically.
  healthy = true
  const healthyRes = await route.fetch(new Request(`http://localhost${SESSION_ROUTE}?id=s-follow`))
  const healthySse = await healthyRes.text()
  assert.match(healthySse, /event: frame\ndata: .*"type":"snapshot"/)
  assert.equal(rt.corruptSessionOf('s-follow'), undefined)
})

test('inspectCorruptSession fallback without sessionController.events ignores read-error/unsupported-version/ok and reuses its scan', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-3093-fallback-probe-'))
  let ctx
  t.after(async () => {
    await ctx?.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  const missingPath = join(home, 'vanished.v4.jsonl.zstd')
  const v3Path = join(home, 'legacy-v3.jsonl.zstd')
  writeFileSync(v3Path, zstdFrame(`${JSON.stringify({ type: 'session', version: 3, id: 's-v3', createdAt: 1, cwd: home })}\n`))

  const corruptPath = join(home, 's-corrupt-fallback.v4.jsonl.zstd')
  const corruptHeader = { version: 4, id: 's-corrupt-fallback', createdAt: 1000, cwd: home, isSeeded: false, delegationDepth: 0 }
  writeV4ZstdLog(corruptPath, corruptHeader, makeRepairableOutOfTurnRows())

  let statCalls = 0
  ctx = fakeContext()
  ctx.sessionController = {}
  ctx.sessionPersistence = {
    stat: async (id) => {
      statCalls += 1
      if (id === 's-missing') return { location: { kind: 'jsonl', path: missingPath } }
      if (id === 's-v3') return { location: { kind: 'jsonl', path: v3Path } }
      if (id === 's-corrupt-fallback') return { header: corruptHeader, location: { kind: 'jsonl', path: corruptPath } }
      return undefined
    },
  }
  const rt = apply(ctx, { home })

  assert.equal(await rt.inspectCorruptSession('s-missing'), undefined)
  assert.equal(rt.corruptSessionOf('s-missing'), undefined, 'read-error after stat must not quarantine')

  assert.equal(await rt.inspectCorruptSession('s-v3'), undefined)
  assert.equal(rt.corruptSessionOf('s-v3'), undefined, 'unsupported-version legacy log must not quarantine')

  statCalls = 0
  const rec = await rt.inspectCorruptSession('s-corrupt-fallback')
  assert.equal(rec?.status, 'repairable')
  assert.equal(statCalls, 1, 'fallback probe must reuse its stat/scan result without a second read')
})

test('recover-session replaces a corrupt Bot foreground session with a fresh chat, clears quarantine, and leaves raw log bytes untouched', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-3093-recover-corrupt-'))
  let ctx
  t.after(async () => {
    await ctx?.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    workspaceId: 'ws-1',
    mainBotIds: ['m1'],
    revision: 1,
    bots: {
      m1: {
        id: 'm1',
        sessionId: 's-corrupt-bot',
        name: 'Chief',
        role: 'Lead researcher',
        createdAt: 1,
      },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))

  const logPath = join(home, 's-corrupt-bot.v4.jsonl.zstd')
  const header = { version: 4, id: 's-corrupt-bot', createdAt: 1000, cwd: home, isSeeded: false, delegationDepth: 0 }
  writeV4ZstdLog(logPath, header, makeRepairableOutOfTurnRows())
  const bytesBefore = readFileSync(logPath)

  const corruptErr = Object.assign(
    new Error(`stored log is corrupt: SessionFormatError: tool/result is outside an open turn (raw log: ${logPath})`),
    { name: 'SessionFormatError' },
  )
  ctx = fakeContext()
  const workspaces = new Map([['ws-1', { id: 'ws-1', path: home }]])
  let createdSeq = 0
  ctx.workspaceRegistry = {
    get: id => workspaces.get(id),
    resolveByPath: async path => [...workspaces.values()].find(ws => ws.path === path),
    create: async (path) => {
      const ws = { id: `ws-${workspaces.size + 1}`, path }
      workspaces.set(ws.id, ws)
      return ws
    },
    archiveSession: async () => {},
  }
  ctx.sessionController = {
    create: async () => ({ sessionId: `s-fresh-${++createdSeq}` }),
    resolveAgent: async (id) => {
      if (id === 's-corrupt-bot') return { error: corruptErr }
      return {
        agent: {
          session: { id },
          inbox: { nextStep: [], nextTurn: [] },
          followup: () => {},
          inject: () => {},
        },
      }
    },
    selectModel: async () => {},
  }
  ctx.sessionTitle = { rename: async () => {} }
  ctx.sessionPersistence = {
    stat: async (id) => (id === 's-corrupt-bot' ? { header, location: { kind: 'jsonl', path: logPath } } : undefined),
  }

  const rt = apply(ctx, { home })
  await rt.load()
  await rt.noteCorruptSession('s-corrupt-bot', corruptErr)
  assert.equal(rt.corruptSessionOf('s-corrupt-bot')?.status, 'repairable')

  const res = await rt.channelCall('recover-session', { botId: 'm1' })
  assert.equal(res.ok, true, res.error?.message)
  assert.equal(res.value.recovered, true)
  assert.ok(res.value.sessionId && res.value.sessionId !== 's-corrupt-bot')
  assert.equal(rt.chatOf('m1'), res.value.sessionId)
  assert.equal(rt.botOf('m1')?.name, 'Chief')
  assert.equal(rt.botOf('m1')?.role, 'Lead researcher')
  assert.equal(rt.corruptSessionOf('s-corrupt-bot'), undefined, 'quarantine must clear once replaced by a fresh session')
  assert.deepEqual(readFileSync(logPath), bytesBefore, 'raw corrupt log file must remain untouched on disk')
})
