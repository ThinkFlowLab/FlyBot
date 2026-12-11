import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { install as installApprovals } from '../src/host/approvals.js'
import { install as installCoordDb } from '../src/host/coordination-db.js'
import { install as installResume } from '../src/host/resume.js'

// A host that stopped gracefully, as the startup sweep sees it: `queryDeliveryStatus` reports an
// aborted, consumed turn with no interrupted tools. That shape only comes from a shutdown — a hard
// crash leaves the tool list behind — so this file covers the graceful-restart path only
// (PR #3145 is `Part of #3144`; the crash half is not in scope).
function host(t, { home }) {
  const listeners = new Map()
  const disposers = []
  const ctx = {
    on: (name, fn) => {
      const list = listeners.get(name) ?? []
      list.push(fn)
      listeners.set(name, list)
      return () => {}
    },
    effect: (fn) => { disposers.push(fn()) },
    get: () => undefined,
    sessionController: { page: async () => ({ records: [], hasMore: false }) },
    sessions: { flush: async () => {} },
  }
  const bot = { id: 'dm-appr', name: 'ApprovalBot', sessionId: 'dm-appr', permission: 'ask' }
  const rt = {
    ctx,
    home,
    state: { bots: { 'dm-appr': bot }, rooms: {}, prefs: {} },
    load: async () => {},
    readOnly: () => undefined,
    chatOf: id => (id === 'dm-appr' ? 'dm-appr' : undefined),
    chatOwners: new Map([['dm-appr', 'dm-appr']]),
    groupOwners: new Map(),
    botOf: id => (id === 'dm-appr' ? bot : undefined),
    roomOf: () => undefined,
    selfOf: id => (id === 'dm-appr' ? 'dm-appr' : undefined),
    warn: () => {},
    callDetail: () => ({}),
    redactGroupVault: value => value,
    save: async () => {},
  }
  // `node:sqlite` keeps `coordination.sqlite` open for the life of the process, and Windows refuses
  // to delete a file another handle holds open. Close the connection first, then remove the folder;
  // Linux unlinks the open file either way, so only the Windows and Nightly runs notice the order.
  // `rt.coordDb` is a getter that reopens a closed handle, so close the captured one.
  t.after(() => {
    const db = rt.coordDb
    db?.close?.()
    assert.equal(db?.isClosed?.(), true, 'the coordination database is closed before its folder is removed')
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  return { rt, listeners, disposers, bot }
}

const history = [
  { type: 'turn/start', data: { turn: 1 } },
  { type: 'user/message', data: { source: { kind: 'user' } } },
  { type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'disposed' } } } },
]

function resumeHost(t, home) {
  const built = host(t, { home })
  built.rt.eventsBackwards = async function* () { yield* [...history].reverse() }
  built.rt.kickScheduler = async () => {}
  built.rt.queryDeliveryStatus = async () => ({ status: 'aborted', consumed: true, turn: 1, cancelCause: 'disposed', interruptedTools: [] })
  installCoordDb(built.rt)
  installResume(built.rt)
  built.db = built.rt.coordDb
  built.db.ensureForegroundWork({ botId: 'dm-appr', sessionId: 'dm-appr' })
  built.db.noteForegroundTurn('dm-appr', 'dm-appr', 1)
  built.work = built.db.getForegroundWork('dm-appr')
  return built
}

const tempHome = () => mkdtempSync(join(tmpdir(), 'dsb-resume-approval-'))

test('a graceful restart continuation names the approval the sweep cancelled (#3144)', async (t) => {
  const built = resumeHost(t, tempHome())
  built.db.addWait({
    workId: built.work.workId,
    kind: 'approval',
    targetId: 'approval:dead-appr-3144',
    required: true,
    meta: { approvalId: 'dead-appr-3144', tool: 'bash', reason: 'needs sudo', sessionId: 'dm-appr' },
  })

  await built.rt.adoptLiveWork()

  assert.equal(built.db.listWaits({ workId: built.work.workId, kind: 'approval', status: 'open' }).length, 0, 'the orphan wait is cancelled')
  const requests = built.db.listInbox(built.work.workId, { unreadOnly: true }).filter(message => message.kind === 'request')
  assert.equal(requests.length, 1, 'the work gets exactly one restart continuation')
  const text = requests[0].payload?.text ?? ''
  assert.match(text, /approval to run bash/, 'the continuation names the tool the approval was for')
  assert.match(text, /needs sudo/, 'and the reason the user was shown')
})

// The work id is fixed per Bot and outlives its parts, so a wait left by an older Session must not
// be handed to the one being resumed.
test('a wait from another Session is not injected into this restart (#3144)', async (t) => {
  const built = resumeHost(t, tempHome())
  built.db.addWait({
    workId: built.work.workId,
    kind: 'approval',
    targetId: 'approval:old-part-3144',
    required: true,
    meta: { approvalId: 'old-part-3144', tool: 'write_file', reason: 'old chat', sessionId: 'dm-appr-old-part' },
  })

  await built.rt.adoptLiveWork()

  const requests = built.db.listInbox(built.work.workId, { unreadOnly: true }).filter(message => message.kind === 'request')
  assert.equal(requests.length, 1, 'the work is still resumed')
  assert.doesNotMatch(requests[0].payload?.text ?? '', /write_file/, 'but the older Session\'s approval is not named')
  assert.doesNotMatch(requests[0].payload?.text ?? '', /old chat/)
})

// A subagent asks for the approval, its parent Session owns it. The restart resumes the parent, so
// the wait has to be counted against the owner, or a real approval goes unnamed.
test('an approval asked by a subagent is named to the Session that owns it (#3144)', async (t) => {
  const built = resumeHost(t, tempHome())
  built.db.addWait({
    workId: built.work.workId,
    kind: 'approval',
    targetId: 'approval:child-appr-3144',
    required: true,
    meta: {
      approvalId: 'child-appr-3144',
      tool: 'bash',
      reason: 'needs sudo',
      sessionId: 'dm-appr-child',
      ownerSessionId: 'dm-appr',
    },
  })

  await built.rt.adoptLiveWork()

  const requests = built.db.listInbox(built.work.workId, { unreadOnly: true }).filter(message => message.kind === 'request')
  assert.equal(requests.length, 1, 'the work is resumed')
  const text = requests[0].payload?.text ?? ''
  assert.match(text, /approval to run bash/, 'the parent Session is told which approval its subagent lost')
  assert.match(text, /needs sudo/)
})

// #3144 review: a graceful shutdown used to settle its approval waits as `cancelled` on the way
// out, so the next start found nothing open and the hint never appeared on the ordinary restart.
test('a shutdown leaves its approval wait open for the next start (#3144)', async (t) => {
  const built = host(t, { home: tempHome() })
  installCoordDb(built.rt)
  // Only the approvals teardown runs below: the real shutdown disposes approvals before the
  // coordination database closes, and the wait has to survive that order.
  const beforeApprovals = built.disposers.length
  installApprovals(built.rt)
  const approvalDisposers = built.disposers.slice(beforeApprovals)
  const db = built.rt.coordDb
  db.ensureForegroundWork({ botId: 'dm-appr', sessionId: 'dm-appr' })

  const request = {
    agent: { id: 'dm-appr', session: { id: 'dm-appr' } },
    toolName: 'bash',
    callId: 'call-1',
    reason: 'needs sudo',
    signal: new AbortController().signal,
  }
  built.listeners.get('approval/request')[0](request, async () => 'rejected').catch(() => {})
  assert.equal(db.listWaits({ workId: 'fg:dm-appr', kind: 'approval', status: 'open' }).length, 1, 'the request opened a coord wait')

  for (const dispose of approvalDisposers) dispose?.()

  assert.equal(db.listWaits({ workId: 'fg:dm-appr', kind: 'approval', status: 'open' }).length, 1, 'a shutdown keeps the wait open')
  assert.equal(db.listWaits({ workId: 'fg:dm-appr', kind: 'approval', status: 'cancelled' }).length, 0, 'and does not record it as cancelled')
})

// The signal can be aborted before the teardown runs: DSH cancels the turn with `{ kind: 'disposed' }`.
test('an abort that arrives before the teardown keeps the approval wait open (#3144)', async (t) => {
  const built = host(t, { home: tempHome() })
  installCoordDb(built.rt)
  // Only the approvals teardown runs below: the real shutdown disposes approvals before the
  // coordination database closes, and the wait has to survive that order.
  const beforeApprovals = built.disposers.length
  installApprovals(built.rt)
  const approvalDisposers = built.disposers.slice(beforeApprovals)
  const db = built.rt.coordDb
  db.ensureForegroundWork({ botId: 'dm-appr', sessionId: 'dm-appr' })

  const controller = new AbortController()
  const request = {
    agent: { id: 'dm-appr', session: { id: 'dm-appr' } },
    toolName: 'bash',
    callId: 'call-1',
    reason: 'needs sudo',
    signal: controller.signal,
  }
  built.listeners.get('approval/request')[0](request, async () => 'rejected').catch(() => {})
  assert.equal(db.listWaits({ workId: 'fg:dm-appr', kind: 'approval', status: 'open' }).length, 1)

  controller.abort({ kind: 'disposed' })
  await Promise.resolve()
  for (const dispose of approvalDisposers) dispose?.()

  assert.equal(db.listWaits({ workId: 'fg:dm-appr', kind: 'approval', status: 'open' }).length, 1, 'an aborted shutdown keeps the wait open')
  assert.equal(db.listWaits({ workId: 'fg:dm-appr', kind: 'approval', status: 'cancelled' }).length, 0, 'and does not record it as cancelled')
})
