import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openCoordinationDb } from '../src/host/coordination-db.js'
import { install as installHandoffs } from '../src/host/handoffs.js'
import { install as installInbox } from '../src/host/inbox.js'
import { normalizeFileLinks } from '../src/client/text.js'

test('coordination-db idle reconcileRuntimeInvariants skips write tx when clean and heals immediately when dirty', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-perf100x-coord-'))
  let db
  t.after(() => {
    db?.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  db = openCoordinationDb({ path: join(dir, 'coord.sqlite') })

  db.ensureForegroundWork({ botId: 'bot-a', sessionId: 'sess-a', logicalAddress: 'bot:bot-a:own' })
  // Clean idle reconcile returns zero changes via read-only fast path.
  const idleRes = db.reconcileRuntimeInvariants({ reason: 'periodic_reconcile', busySessionIds: new Set() })
  assert.equal(idleRes.swept, 0)
  assert.equal(idleRes.cancelledWaits, 0)
  assert.equal(idleRes.archivedCalls, 0)

  // Introduce a queued work missing its ready entry -> reconcile must enter write tx and heal it.
  const { work } = db.createWork({
    kind: 'task',
    botId: 'bot-a',
    sessionId: 'sess-child',
    logicalAddress: 'bot:bot-a:task:t1',
    status: 'waiting',
    priority: 'interactive',
    goal: 'verify healing',
  })
  // A task left in `waiting` with zero open required waits must be detected & healed immediately.
  const healed = db.reconcileRuntimeInvariants({ reason: 'periodic_reconcile', busySessionIds: new Set() })
  assert.equal(healed.swept, 1, 'starved waiting task must be healed despite idle fast path')
  assert.equal(db.getWork(work.workId).status, 'queued')
})

test('inboxView reuses precomputed subviews without double-calling live view providers', () => {
  let approvalsCalls = 0
  let learningCalls = 0
  let computerCalls = 0
  const rt = {
    ctx: { effect() {} },
    state: {
      bots: { b1: { id: 'b1', name: 'Alpha', sessionId: 's1', createdAt: 1 } },
      rooms: {},
      questions: {},
      views: {},
      secretRequests: {},
      connectorRequests: {},
      mailRequests: {},
    },
    botOf: id => (id === 'b1' ? rt.state.bots.b1 : undefined),
    roomOf: () => undefined,
    chatOf: () => 's1',
    selfOf: () => 'b1',
    cachedCatalog: () => [],
    approvalsView: () => { approvalsCalls += 1; return [{ id: 'ap1', tool: 'bash', botId: 'b1', sessionId: 's1', at: 100 }] },
    learningView: () => { learningCalls += 1; return { b1: [{ id: 'l1', kind: 'skill', name: 'fast', at: 300 }] } },
    computerLive: () => { computerCalls += 1; return { asks: {}, holds: {} } },
    browserChannel: { holdSnapshot: () => ({}) },
  }
  installInbox(rt)

  // Direct call evaluates providers once.
  const direct = rt.inboxView()
  assert.equal(direct.count, 2)
  assert.equal(approvalsCalls, 1)
  assert.equal(learningCalls, 1)
  assert.equal(computerCalls, 1)

  // Shared precomputed subviews produce byte-identical output with ZERO extra provider calls.
  const shared = rt.inboxView({
    approvals: [{ id: 'ap1', tool: 'bash', botId: 'b1', sessionId: 's1', at: 100 }],
    learning: { b1: [{ id: 'l1', kind: 'skill', name: 'fast', at: 300 }] },
    computerLive: { asks: {}, holds: {} },
    browserHolds: {},
  })
  assert.deepEqual(shared, direct)
  assert.equal(approvalsCalls, 1, 'approvalsView not called again')
  assert.equal(learningCalls, 1, 'learningView not called again')
  assert.equal(computerCalls, 1, 'computerLive not called again')
})

test('normalizeFileLinks fast-paths non-Windows text and still normalizes drive-letter links', () => {
  const latex = 'See [docs](https://example.com) and $\\frac{a}{b}$ with \\n escape'
  assert.equal(normalizeFileLinks(latex), latex)
  assert.equal(normalizeFileLinks('[report.md](C:\\work\\.dsh\\report.md)'), '[report.md](C:/work/.dsh/report.md)')
})

test('handoffs keepResult preserves full body in unbackedWhole when mkdirSync fails', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-perf100x-handoff-'))
  let db
  t.after(() => {
    db?.close()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  // Block handoff-results/ directory creation with a regular file.
  writeFileSync(join(home, 'handoff-results'), 'blocker')
  db = openCoordinationDb({ path: join(home, 'coord.sqlite') })

  const warnings = []
  const rt = {
    ctx: { effect() {} },
    home,
    coordDb: db,
    state: { bots: { chief: { id: 'chief', name: 'Chief' }, worker: { id: 'worker', name: 'Worker' } }, rooms: {} },
    botOf: id => rt.state.bots[id],
    readOnly: () => undefined,
    warn: (...args) => warnings.push(args),
  }
  installHandoffs(rt)

  const { work: parent } = db.ensureForegroundWork({ botId: 'chief', sessionId: 's-chief', logicalAddress: 'bot:chief:own' })
  const body = `FULL-START-${'x'.repeat(2500)}-FULL-END`
  const { work: child } = db.createWork({
    kind: 'task',
    botId: 'worker',
    sessionId: 's-worker',
    logicalAddress: 'bot:worker:task:1',
    parentWorkId: parent.workId,
    status: 'running',
    goal: 'long result',
    apiMeta: { resultLength: body.length },
  })
  db.createCall({
    parentWorkId: parent.workId,
    childWorkId: child.workId,
    callerBotId: 'chief',
    calleeBotId: 'worker',
    meta: { resultLength: body.length },
  })

  const kept = rt.keepResultFile(child.workId, body)
  assert.equal(kept, undefined, 'mkdirSync failure must not claim disk persistence')
  assert.ok(warnings.length > 0, 'mkdirSync failure must emit warning')

  db.settleWork({
    workId: child.workId,
    outcome: 'done',
    summary: body.slice(0, 200),
    resultRef: kept,
  })

  const combined = rt.answerText(parent.workId, 'summary', 'Chief')
  assert.ok(combined.includes(body), 'answerText must recover full un-truncated body from unbackedWhole')
  assert.ok(!combined.includes('[cut;'), 'answerText must not emit cut marker while full body is held in unbackedWhole')
})
