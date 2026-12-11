import { describe, it, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRuntime } from '../index.js'
import { SOURCE_KIND } from '../src/host/constants.js'
import { install as installCoordDb } from '../src/host/coordination-db.js'
import { install as installAdapter } from '../src/host/dsh-adapter.js'
import { fakeContext } from './fake-ctx.js'

const tempDirs = []

function makeHome() {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-transient-retry-test-'))
  tempDirs.push(dir)
  return dir
}

function makeFakeAgent(sessionId) {
  const followups = []
  return {
    id: sessionId,
    status: 'idle',
    session: { id: sessionId, snapshotEvents: () => [] },
    inbox: {
      nextStep: [],
      nextTurn: [],
      remove(id) {
        for (const list of [this.nextStep, this.nextTurn]) {
          const at = list.findIndex(m => m.id === id)
          if (at !== -1) {
            list.splice(at, 1)
            return true
          }
        }
        return false
      },
    },
    capabilities: {},
    followup(msg, opts) { followups.push({ msg, opts }) },
    followups,
    cancelled: [],
    cancel(reason) { this.cancelled.push(reason) },
  }
}

function makeFakeCtx(agent) {
  const listeners = new Map()
  const cleanups = []
  return {
    sessionController: { capabilities: {} },
    sessions: { async flush() {} },
    on(event, handler) {
      const list = listeners.get(event) ?? []
      list.push(handler)
      listeners.set(event, list)
      return () => {
        const arr = listeners.get(event)
        const at = arr?.indexOf(handler) ?? -1
        if (at !== -1) arr.splice(at, 1)
      }
    },
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
      return () => cleanup?.()
    },
    get(service) {
      if (service === 'agents') {
        return {
          get: id => (id === agent.id ? agent : undefined),
          list: () => [agent],
        }
      }
      return undefined
    },
    dispose() {
      while (cleanups.length > 0) cleanups.pop()()
    },
  }
}

function makeHarness(home = makeHome(), backoffMs = 5) {
  const agent = makeFakeAgent('sess-child')
  const ctx = makeFakeCtx(agent)
  const rt = {
    ctx,
    home,
    readOnly: () => undefined,
    warn: () => {},
    coordinationTransientRetryBackoffMs: backoffMs,
    resolveAgent: async id => (id === agent.id ? agent : undefined),
    botOf: id => (id === 'botB' ? { id: 'botB', name: 'Builder' } : undefined),
  }
  installCoordDb(rt)
  installAdapter(rt)
  const settled = []
  rt.onWorkSettled(event => settled.push(event))
  return { home, agent, ctx, rt, settled }
}

function createDelegatedWork(rt, { botId = 'botB', text = 'Build report' } = {}) {
  const { work } = rt.coordDb.createWork({
    botId,
    kind: 'task',
    sessionId: 'sess-child',
    priority: 'interactive',
  })
  rt.coordDb.receiveMessage({
    workId: work.workId,
    kind: 'request',
    bodyPreview: text,
    payload: { text },
    wake: true,
  })
  return rt.coordDb.getWork(work.workId)
}

async function waitUntil(check, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await new Promise(resolve => setTimeout(resolve, 2))
  }
  assert.equal(check(), true)
}

function failSentTurn(rt, sessionId, turn, sent, failure) {
  rt.notifyTurnLifecycle({ type: 'turn/started', sessionId, turn })
  rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId, turn, source: sent.msg.source })
  rt.notifyTurnLifecycle({
    type: 'turn/failed',
    sessionId,
    turn,
    reasonKind: 'error',
    failure,
    text: '',
    hadUserMessage: true,
    toolCount: 0,
  })
}

function completeSentTurn(rt, sessionId, turn, sent, text) {
  rt.notifyTurnLifecycle({ type: 'turn/started', sessionId, turn })
  rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId, turn, source: sent.msg.source })
  rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId, turn, reasonKind: 'completed', text })
}

after(async () => {
  await new Promise(resolve => setTimeout(resolve, 30))
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true })
  }
})

describe('dsh-adapter transient turn failure retry', () => {
  it('retries HTTP 429, HTTP 529, overloaded, and TRANSPORT failures once without settling failed first', async () => {
    const cases = [
      ['http-429', { code: 'HTTP_429', status: 429, message: 'rate limited' }],
      ['http-529', { code: 'HTTP_529', status: 529, message: 'provider overloaded' }],
      ['overloaded-message', { code: 'UNKNOWN', message: 'Provider is at capacity right now' }],
      ['transport', { code: 'TRANSPORT', message: 'network socket closed' }],
      ['local-agent-busy', { code: 'LOCAL_AGENT_BUSY', message: 'the local agent is in the middle of a turn' }],
    ]
    for (const [name, failure] of cases) {
      const { agent, ctx, rt, settled } = makeHarness()
      try {
        const work = createDelegatedWork(rt)
        await rt.kickScheduler({ workId: work.workId })
        assert.equal(agent.followups.length, 1, name)
        assert.match(agent.followups[0].msg.content[0].text, /Build report/)

        failSentTurn(rt, 'sess-child', 1, agent.followups[0], failure)
        const paused = rt.coordDb.getWork(work.workId)
        assert.equal(paused.status, 'paused', name)
        assert.equal(paused.pauseReason, 'transient_failure_retry', name)
        assert.equal(paused.pauseDetail.transientRetryCount, 1, name)
        assert.equal(settled.length, 0, name)

        await waitUntil(() => agent.followups.length === 2)
        assert.equal(agent.followups[1].msg.content[0].text, '(continue work)', name)
        assert.notEqual(agent.followups[1].opts.idempotencyKey, agent.followups[0].opts.idempotencyKey, name)

        completeSentTurn(rt, 'sess-child', 2, agent.followups[1], 'Report ready')
        assert.equal(rt.coordDb.getWork(work.workId).status, 'done', name)
        assert.deepEqual(settled.map(event => event.outcome), ['done'], name)
      } finally {
        ctx.dispose()
      }
    }
  })

  it('redelivers the original input when the transient failure happened before user message commit', async () => {
    const { agent, ctx, rt, settled } = makeHarness()
    try {
      const work = createDelegatedWork(rt)
      await rt.kickScheduler({ workId: work.workId })
      assert.equal(agent.followups.length, 1)

      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-child', turn: 1 })
      const sent = agent.followups[0]
      const failure = { code: 'TRANSPORT', message: 'connection reset before commit' }
      agent.session.snapshotEvents = () => [
        { seq: 1, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [{ id: 'm1', source: sent.msg.source }] } },
        { seq: 2, type: 'turn/start', data: { turn: 1 } },
        { seq: 3, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'claimed' } },
        { seq: 4, type: 'turn/end', data: { reason: { kind: 'error', error: failure } } },
      ]
      rt.notifyTurnLifecycle({
        type: 'turn/failed',
        sessionId: 'sess-child',
        turn: 1,
        reasonKind: 'error',
        failure,
        text: '',
        hadUserMessage: false,
      })
      assert.equal(settled.length, 0)
      await waitUntil(() => rt.coordDb.getWork(work.workId).pauseDetail?.inputCommitted === false)

      await waitUntil(() => agent.followups.length === 2)
      assert.match(agent.followups[1].msg.content[0].text, /Build report/)
    } finally {
      ctx.dispose()
    }
  })

  it('re-arms an unrestored transient retry after restart without duplicating the input', async () => {
    const home = makeHome()
    const first = makeHarness(home, 30)
    const work = createDelegatedWork(first.rt)
    await first.rt.kickScheduler({ workId: work.workId })
    failSentTurn(first.rt, 'sess-child', 1, first.agent.followups[0], { code: 'SERVER', status: 503, message: 'temporary 503' })
    assert.equal(first.rt.coordDb.getWork(work.workId).status, 'paused')
    first.ctx.dispose()

    const second = makeHarness(home, 5)
    try {
      await waitUntil(() => second.agent.followups.length === 1)
      assert.equal(second.agent.followups[0].msg.content[0].text, '(continue work)')
      assert.equal(second.rt.coordDb.getWork(work.workId).status, 'running')
    } finally {
      second.ctx.dispose()
    }
  })

  it('stops retrying after the bounded budget and fails visibly as transient retry exhausted', async () => {
    const { agent, ctx, rt, settled } = makeHarness()
    try {
      const work = createDelegatedWork(rt)
      await rt.kickScheduler({ workId: work.workId })
      const failure = { code: 'RATE_LIMIT', status: 429, message: 'rate limited' }

      failSentTurn(rt, 'sess-child', 1, agent.followups[0], failure)
      await waitUntil(() => agent.followups.length === 2)
      assert.equal(rt.coordDb.getWork(work.workId).status, 'running')

      failSentTurn(rt, 'sess-child', 2, agent.followups[1], failure)
      await waitUntil(() => agent.followups.length === 3)
      assert.equal(rt.coordDb.getWork(work.workId).status, 'running')

      failSentTurn(rt, 'sess-child', 3, agent.followups[2], failure)
      const failed = rt.coordDb.getWork(work.workId)
      assert.equal(failed.status, 'failed')
      assert.equal(failed.error.code, 'TRANSIENT_RETRY_EXHAUSTED')
      assert.equal(failed.error.transientCode, 'RATE_LIMIT')
      assert.match(failed.error.message, /after 3 attempts/)
      assert.deepEqual(settled.map(event => event.outcome), ['failed'])

      await new Promise(resolve => setTimeout(resolve, 20))
      assert.equal(agent.followups.length, 3)
    } finally {
      ctx.dispose()
    }
  })

  it('keeps blocking auth and quota failures immediate and sweeps queued works unchanged', async () => {
    for (const failure of [
      { code: 'AUTH', status: 401, message: '' },
      { code: 'QUOTA', status: 402, message: 'insufficient balance' },
      { code: 'LOCAL_AGENT_QUOTA', message: 'local agent quota exhausted' },
    ]) {
      const { agent, ctx, rt, settled } = makeHarness()
      try {
        const active = createDelegatedWork(rt, { text: 'Active work' })
        const queued = createDelegatedWork(rt, { text: 'Queued peer work' })
        await rt.kickScheduler({ workId: active.workId })
        assert.equal(agent.followups.length, 1)

        failSentTurn(rt, 'sess-child', 1, agent.followups[0], failure)
        assert.equal(rt.coordDb.getWork(active.workId).status, 'failed', failure.code)
        assert.equal(rt.coordDb.getWork(active.workId).error.code, failure.code, failure.code)
        assert.equal(rt.coordDb.getWork(queued.workId).status, 'failed', failure.code)
        assert.equal(rt.coordDb.getWork(queued.workId).error.code, failure.code, failure.code)
        assert.deepEqual(settled.map(event => event.outcome), ['failed', 'failed'], failure.code)

        await new Promise(resolve => setTimeout(resolve, 15))
        assert.equal(agent.followups.length, 1, failure.code)
      } finally {
        ctx.dispose()
      }
    }
  })

  it('does not retry context overflow as transient', async () => {
    const { agent, ctx, rt, settled } = makeHarness()
    try {
      const active = createDelegatedWork(rt, { text: 'Active work' })
      const queued = createDelegatedWork(rt, { text: 'Queued peer work' })
      await rt.kickScheduler({ workId: active.workId })

      failSentTurn(rt, 'sess-child', 1, agent.followups[0], { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'context is full' })
      assert.equal(rt.coordDb.getWork(active.workId).status, 'failed')
      assert.equal(rt.coordDb.getWork(active.workId).error.code, 'CONTEXT_WINDOW_EXCEEDED')
      assert.equal(rt.coordDb.getWork(queued.workId).status, 'queued')
      assert.deepEqual(settled.map(event => event.outcome), ['failed'])

      await new Promise(resolve => setTimeout(resolve, 15))
      assert.equal(agent.followups.length, 2)
      assert.match(agent.followups[1].msg.content[0].text, /Queued peer work/)
    } finally {
      ctx.dispose()
    }
  })

  it('stop during retry backoff keeps the work stopped and does not redispatch', async () => {
    const { agent, ctx, rt } = makeHarness()
    try {
      const work = createDelegatedWork(rt)
      await rt.kickScheduler({ workId: work.workId })
      failSentTurn(rt, 'sess-child', 1, agent.followups[0], { code: 'SERVER', status: 503, message: 'temporary 503' })
      assert.equal(rt.coordDb.getWork(work.workId).status, 'paused')

      await rt.abortWorkExecution(work.workId, { reason: 'Stopped by test' })
      assert.equal(rt.coordDb.getWork(work.workId).status, 'stopped')
      await new Promise(resolve => setTimeout(resolve, 20))
      assert.equal(agent.followups.length, 1)
      assert.equal(rt.coordDb.getWork(work.workId).status, 'stopped')
    } finally {
      ctx.dispose()
    }
  })

  it('dispose during retry backoff clears the pending retry without redispatch', async () => {
    const { agent, ctx, rt } = makeHarness()
    const work = createDelegatedWork(rt)
    await rt.kickScheduler({ workId: work.workId })
    failSentTurn(rt, 'sess-child', 1, agent.followups[0], { code: 'TRANSPORT', message: 'connection reset' })
    assert.equal(rt.coordDb.getWork(work.workId).status, 'paused')

    ctx.dispose()
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(agent.followups.length, 1)
  })
  it('never attributes an unrelated user-turn failure on the same session to delegated work', async () => {
    const { agent, ctx, rt, settled } = makeHarness()
    try {
      const work = createDelegatedWork(rt)
      await rt.kickScheduler({ workId: work.workId })
      assert.equal(agent.followups.length, 1)

      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-child', turn: 9 })
      rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-child', turn: 9, source: { kind: 'user' } })
      rt.notifyTurnLifecycle({
        type: 'turn/failed',
        sessionId: 'sess-child',
        turn: 9,
        reasonKind: 'error',
        failure: { code: 'TRANSPORT', message: 'user turn network failure' },
        isUserTurn: true,
        hadUserMessage: true,
        toolCount: 0,
      })
      assert.equal(rt.coordDb.getWork(work.workId).status, 'running')
      assert.equal(settled.length, 0)

      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-child', turn: 10 })
      rt.notifyTurnLifecycle({
        type: 'turn/failed',
        sessionId: 'sess-child',
        turn: 10,
        reasonKind: 'error',
        failure: { code: 'TRANSPORT', message: 'unrelated pre-commit user failure' },
        isUserTurn: true,
        hadUserMessage: false,
        toolCount: 0,
      })
      await new Promise(resolve => setTimeout(resolve, 15))
      assert.equal(rt.coordDb.getWork(work.workId).status, 'running')
      assert.equal(agent.followups.length, 1)
      assert.equal(settled.length, 0)
    } finally {
      ctx.dispose()
    }
  })

  it('late D2 ownership proof never overwrites a manual pause', async () => {
    const { agent, ctx, rt, settled } = makeHarness()
    let resolveDeliveryStatus
    ctx.sessionController.deliveryStatus = () => new Promise((resolve) => { resolveDeliveryStatus = resolve })
    try {
      const work = createDelegatedWork(rt)
      await rt.kickScheduler({ workId: work.workId })
      assert.equal(agent.followups.length, 1)

      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-child', turn: 1 })
      rt.notifyTurnLifecycle({
        type: 'turn/failed',
        sessionId: 'sess-child',
        turn: 1,
        reasonKind: 'error',
        failure: { code: 'TRANSPORT', message: 'pre-commit failure' },
        hadUserMessage: false,
        toolCount: 0,
      })
      await waitUntil(() => resolveDeliveryStatus !== undefined)
      rt.coordDb.pauseWork(work.workId, { reason: 'manual_pause', detail: { source: 'test' } })
      resolveDeliveryStatus({ status: 'failed', consumed: false, turn: 1, toolCalls: 0, interruptedTools: [] })

      await new Promise(resolve => setTimeout(resolve, 15))
      const latest = rt.coordDb.getWork(work.workId)
      assert.equal(latest.status, 'paused')
      assert.equal(latest.pauseReason, 'manual_pause')
      assert.equal(agent.followups.length, 1)
      assert.equal(settled.length, 0)
    } finally {
      ctx.dispose()
    }
  })

  it('re-verifies session ownership after stopping subagents before cancelling a turn', async () => {
    const { agent, ctx, rt } = makeHarness()
    try {
      let releaseSubagents
      rt.stopSubagents = () => new Promise((resolve) => { releaseSubagents = resolve })
      const first = createDelegatedWork(rt, { text: 'First work' })
      const second = createDelegatedWork(rt, { text: 'Second work' })
      await rt.kickScheduler({ workId: first.workId })
      assert.equal(agent.followups.length, 1)
      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-child', turn: 1 })
      rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-child', turn: 1, source: agent.followups[0].msg.source })
      agent.status = 'running'
      agent.currentTurn = 1
      const cancelCalls = []
      const originalCancel = agent.cancel.bind(agent)
      agent.cancel = (reason) => {
        cancelCalls.push({ reason, turn: agent.currentTurn })
        originalCancel(reason)
      }

      const stopping = rt.abortWorkExecution(first.workId, { reason: 'Stopped by test' })
      await waitUntil(() => releaseSubagents !== undefined)
      assert.equal(rt.coordDb.getWork(first.workId).status, 'stopped')

      rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-child', turn: 1, reasonKind: 'completed', text: 'First work finished during stop' })
      agent.status = 'idle'
      agent.currentTurn = undefined
      await rt.kickScheduler({ workId: second.workId })
      assert.equal(agent.followups.length, 2)
      assert.equal(rt.coordDb.getWork(second.workId).status, 'running')
      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-child', turn: 2 })
      assert.equal(rt.coordDb.getWork(second.workId).activeTurn, 2)
      agent.status = 'running'
      agent.currentTurn = 2

      releaseSubagents()
      await stopping
      assert.equal(cancelCalls.some(call => call.turn === 2), false)
      assert.equal(rt.coordDb.getWork(second.workId).status, 'running')
    } finally {
      ctx.dispose()
    }
  })

  it('stopping a work in retry backoff does not cancel another work on the same session', async () => {
    const { agent, ctx, rt } = makeHarness(makeHome(), 200)
    try {
      const first = createDelegatedWork(rt, { text: 'First work' })
      const second = createDelegatedWork(rt, { text: 'Second work' })
      await rt.kickScheduler({ workId: first.workId })
      assert.equal(agent.followups.length, 1)

      failSentTurn(rt, 'sess-child', 1, agent.followups[0], { code: 'SERVER', status: 503, message: 'temporary 503' })
      assert.equal(rt.coordDb.getWork(first.workId).status, 'paused')
      await waitUntil(() => agent.followups.length === 2)
      assert.equal(rt.coordDb.getWork(second.workId).status, 'running')
      agent.status = 'running'

      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-child', turn: 2 })
      await rt.abortWorkExecution(first.workId, { reason: 'Stopped by test' })
      assert.equal(rt.coordDb.getWork(first.workId).status, 'stopped')
      assert.equal(rt.coordDb.getWork(second.workId).status, 'running')
      assert.equal(rt.coordDb.getWork(second.workId).activeTurn, 2)
      assert.equal(agent.cancelled.length, 0)
      assert.equal(agent.followups.length, 2)

      completeSentTurn(rt, 'sess-child', 2, agent.followups[1], 'Second work done')
      assert.equal(rt.coordDb.getWork(second.workId).status, 'done')
    } finally {
      ctx.dispose()
    }
  })

  it('rolls back the transient pause when the retry count write fails inside the transaction', async () => {
    const { agent, ctx, rt } = makeHarness()
    const originalUpdateApiMeta = rt.coordDb.updateApiMeta
    rt.coordDb.updateApiMeta = () => { throw new Error('injected meta write failure') }
    try {
      const work = createDelegatedWork(rt)
      await rt.kickScheduler({ workId: work.workId })
      assert.equal(agent.followups.length, 1)

      assert.throws(
        () => failSentTurn(rt, 'sess-child', 1, agent.followups[0], { code: 'SERVER', status: 503, message: 'temporary 503' }),
        /injected meta write failure/,
      )
      const latest = rt.coordDb.getWork(work.workId)
      assert.equal(latest.status, 'running')
      assert.equal(latest.pauseDetail, null)
      assert.equal(latest.apiMeta?.transientRetryCount ?? 0, 0)
    } finally {
      rt.coordDb.updateApiMeta = originalUpdateApiMeta
      ctx.dispose()
    }
  })

  it('rechecks the SQLite claim immediately before sending and never enqueues into stopped work', async () => {
    const agent = makeFakeAgent('sess-child')
    const ctx = makeFakeCtx(agent)
    const rt = {
      ctx,
      home: makeHome(),
      readOnly: () => undefined,
      warn: () => {},
      coordinationTransientRetryBackoffMs: 5,
      resolveAgent: async (id) => {
        if (id === agent.id) {
          rt.coordDb.stopWork(work.workId, { reason: 'stopped during resolve' })
          return agent
        }
        return undefined
      },
      botOf: id => (id === 'botB' ? { id: 'botB', name: 'Builder' } : undefined),
    }
    installCoordDb(rt)
    installAdapter(rt)
    const work = createDelegatedWork(rt)
    try {
      await rt.kickScheduler({ workId: work.workId })
      assert.equal(agent.followups.length, 0)
      assert.equal(rt.coordDb.getWork(work.workId).status, 'stopped')
    } finally {
      ctx.dispose()
    }
  })

  it('pauses for verification instead of retrying when a transient failure follows tool execution', async () => {
    const { agent, ctx, rt, settled } = makeHarness()
    try {
      const work = createDelegatedWork(rt)
      await rt.kickScheduler({ workId: work.workId })
      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-child', turn: 1 })
      rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-child', turn: 1, source: agent.followups[0].msg.source })
      rt.notifyTurnLifecycle({
        type: 'turn/failed',
        sessionId: 'sess-child',
        turn: 1,
        reasonKind: 'error',
        failure: { code: 'SERVER', status: 503, message: 'temporary 503' },
        hadUserMessage: true,
        toolCount: 1,
      })
      const paused = rt.coordDb.getWork(work.workId)
      assert.equal(paused.status, 'needs_verification')
      assert.equal(paused.pauseReason, 'transient_failure_after_tool_execution')
      assert.equal(paused.pauseDetail.toolCalls, 1)
      await new Promise(resolve => setTimeout(resolve, 20))
      assert.equal(agent.followups.length, 1)
      assert.equal(settled.length, 0)
    } finally {
      ctx.dispose()
    }
  })

  it('treats permanent bad-request quota billing key and invalid-model failures as non-transient', async () => {
    const cases = [
      { code: 'BAD_REQUEST', status: 400, message: 'Invalid model name "overloaded"' },
      { code: 'HTTP_429', status: 429, message: 'insufficient_quota: billing hard limit' },
      { code: 'HTTP_400', status: 400, message: 'bad request' },
      { code: 'UNKNOWN', status: 401, message: 'invalid_api_key' },
      { code: 'UNKNOWN', status: 422, message: 'unprocessable' },
    ]
    for (const failure of cases) {
      const { agent, ctx, rt, settled } = makeHarness()
      try {
        const work = createDelegatedWork(rt)
        await rt.kickScheduler({ workId: work.workId })
        failSentTurn(rt, 'sess-child', 1, agent.followups[0], failure)
        assert.equal(rt.coordDb.getWork(work.workId).status, 'failed', failure.message)
        assert.equal(settled.map(event => event.outcome).join(','), 'failed')
        await new Promise(resolve => setTimeout(resolve, 15))
        assert.equal(agent.followups.length, 1)
      } finally {
        ctx.dispose()
      }
    }
  })

  it('preserves provider Retry-After inside the cap and pauses visibly above the cap', async () => {
    {
      const { agent, ctx, rt } = makeHarness(makeHome(), 1)
      try {
        const work = createDelegatedWork(rt)
        await rt.kickScheduler({ workId: work.workId })
        const before = Date.now()
        failSentTurn(rt, 'sess-child', 1, agent.followups[0], {
          code: 'RATE_LIMIT', status: 429, message: 'rate limited', providerRetryAfterMs: 250,
        })
        const paused = rt.coordDb.getWork(work.workId)
        assert.equal(paused.status, 'paused')
        assert.equal(paused.pauseDetail.providerRetryAfterMs, 250)
        assert.ok(paused.pauseDetail.retryAt - before >= 240)
        await new Promise(resolve => setTimeout(resolve, 20))
        assert.equal(agent.followups.length, 1, 'must not fire before provider Retry-After')
      } finally {
        ctx.dispose()
      }
    }
    {
      const { agent, ctx, rt } = makeHarness()
      try {
        const work = createDelegatedWork(rt)
        await rt.kickScheduler({ workId: work.workId })
        failSentTurn(rt, 'sess-child', 1, agent.followups[0], {
          code: 'RATE_LIMIT', status: 429, message: 'rate limited', providerRetryAfterMs: 60_000,
        })
        const paused = rt.coordDb.getWork(work.workId)
        assert.equal(paused.status, 'needs_verification')
        assert.equal(paused.pauseReason, 'transient_failure_retry_after_exceeds_cap')
        await new Promise(resolve => setTimeout(resolve, 15))
        assert.equal(agent.followups.length, 1)
      } finally {
        ctx.dispose()
      }
    }
  })

  it('memory-only runningJobs do not count as a durable wake source after transient failure', async () => {
    const { agent, ctx, rt } = makeHarness()
    rt.runningJobs = () => [{ status: 'running' }]
    rt.waitsForApproval = () => true
    rt.hasSubagents = () => true
    try {
      const work = createDelegatedWork(rt)
      await rt.kickScheduler({ workId: work.workId })
      failSentTurn(rt, 'sess-child', 1, agent.followups[0], { code: 'SERVER', status: 503, message: 'temporary 503' })
      assert.equal(rt.coordDb.getWork(work.workId).status, 'paused')
      assert.equal(rt.coordDb.getWork(work.workId).pauseReason, 'transient_failure_retry')
    } finally {
      ctx.dispose()
    }
  })

  it('a requeued revise outcome is not force-settled failed', async () => {
    const { agent, ctx, rt, settled } = makeHarness()
    try {
      const work = createDelegatedWork(rt)
      await rt.kickScheduler({ workId: work.workId })
      rt.coordDb.addWait({ workId: work.workId, kind: 'approval', targetId: 'approval:test', required: true })
      rt.coordDb.receiveMessage({ workId: work.workId, kind: 'revise', bodyPreview: 'new instructions', wake: true })
      failSentTurn(rt, 'sess-child', 1, agent.followups[0], { code: 'SERVER', status: 503, message: 'temporary 503' })
      const latest = rt.coordDb.getWork(work.workId)
      assert.equal(latest.status, 'queued')
      assert.equal(settled.length, 0)
      await rt.kickScheduler({ workId: work.workId })
      assert.equal(agent.followups.length, 2)
      assert.match(agent.followups[1].msg.content[0].text, /new instructions/)
    } finally {
      ctx.dispose()
    }
  })

  it('restart re-arm scans beyond one thousand unrelated paused works', async () => {
    const home = makeHome()
    const first = makeHarness(home, 20)
    const work = createDelegatedWork(first.rt)
    await first.rt.kickScheduler({ workId: work.workId })
    failSentTurn(first.rt, 'sess-child', 1, first.agent.followups[0], { code: 'SERVER', status: 503, message: 'temporary 503' })
    assert.equal(first.rt.coordDb.getWork(work.workId).status, 'paused')
    first.rt.coordDb.transaction(() => {
      for (let i = 0; i < 1005; i += 1) {
        const extra = first.rt.coordDb.createWork({ botId: 'botB', kind: 'task', sessionId: `sess-extra-${i}` }).work
        first.rt.coordDb.pauseWork(extra.workId, { reason: 'unrelated_pause' })
      }
    })
    first.ctx.dispose()

    const second = makeHarness(home, 5)
    try {
      await waitUntil(() => second.agent.followups.length === 1, 2000)
      assert.equal(second.agent.followups[0].msg.content[0].text, '(continue work)')
    } finally {
      second.ctx.dispose()
    }
  })

  it('pre-commit failure then abort must never cancel a new native turn on the same session', async () => {
    const { agent, ctx, rt } = makeHarness()
    try {
      const work = createDelegatedWork(rt)
      await rt.kickScheduler({ workId: work.workId })
      assert.equal(agent.followups.length, 1)

      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-child', turn: 1 })
      const sent = agent.followups[0]
      const failure = { code: 'TRANSPORT', message: 'connection reset before commit' }
      agent.session.snapshotEvents = () => [
        { seq: 1, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [{ id: 'm1', source: sent.msg.source }] } },
        { seq: 2, type: 'turn/start', data: { turn: 1 } },
        { seq: 3, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'claimed' } },
        { seq: 4, type: 'turn/end', data: { reason: { kind: 'error', error: failure } } },
      ]
      rt.notifyTurnLifecycle({
        type: 'turn/failed', sessionId: 'sess-child', turn: 1, reasonKind: 'error', failure, text: '', hadUserMessage: false,
      })

      // A native (non-coordDb) user turn B starts on the same session before the abort runs.
      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-child', turn: 2 })
      rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-child', turn: 2, source: { kind: 'user' } })
      agent.status = 'running'

      await rt.abortWorkExecution(work.workId, { reason: 'Stopped by test' })
      assert.equal(rt.coordDb.getWork(work.workId).status, 'stopped')
      assert.equal(agent.cancelled.length, 0, 'native turn B must never be cancelled by a stale pre-commit claim')

      agent.status = 'idle'
      rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-child', turn: 2, reasonKind: 'completed', text: 'user done' })
    } finally {
      ctx.dispose()
    }
  })

  it('pre-commit abort releases the claim so a later abort never cancels a new native turn', async () => {
    const { agent, ctx, rt } = makeHarness()
    try {
      const work = createDelegatedWork(rt)
      await rt.kickScheduler({ workId: work.workId })
      assert.equal(agent.followups.length, 1)

      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-child', turn: 1 })
      rt.notifyTurnLifecycle({
        type: 'turn/aborted', sessionId: 'sess-child', turn: 1, reasonKind: 'aborted', text: '', hadUserMessage: false,
      })

      // A native user turn B starts on the same session; the stale pre-commit claim must be gone.
      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-child', turn: 2 })
      rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-child', turn: 2, source: { kind: 'user' } })
      agent.status = 'running'

      await rt.abortWorkExecution(work.workId, { reason: 'Stopped by test' })
      assert.equal(rt.coordDb.getWork(work.workId).status, 'stopped')
      assert.equal(agent.cancelled.length, 0, 'pre-commit aborted claim must release before it can hit native turn B')
    } finally {
      ctx.dispose()
    }
  })

  it('committed mid-turn abort still cancels the running turn', async () => {
    const { agent, ctx, rt } = makeHarness()
    try {
      const work = createDelegatedWork(rt)
      await rt.kickScheduler({ workId: work.workId })
      assert.equal(agent.followups.length, 1)

      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-child', turn: 1 })
      rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-child', turn: 1, source: agent.followups[0].msg.source })
      agent.status = 'running'

      await rt.abortWorkExecution(work.workId, { reason: 'Stopped by test' })
      assert.equal(rt.coordDb.getWork(work.workId).status, 'stopped')
      assert.equal(agent.cancelled.length, 1, 'a proven committed turn must still be cancelled')
    } finally {
      ctx.dispose()
    }
  })

  for (const scenario of ['committed', 'group round token', 'competing key', 'competing claim', 'replaced during subagent stop', 'uncommitted']) {
    it(`work cancellation checks direct delivery evidence: ${scenario}`, async () => {
      const { agent, ctx, rt } = makeHarness()
      try {
        const workId = 'rw_call_cancel_target'
        const sessionId = agent.id
        const deliveryKey = `room-call:${workId}:one`
        let competingWork
        if (scenario === 'competing claim') {
          competingWork = createDelegatedWork(rt)
          await rt.kickScheduler({ workId: competingWork.workId })
          assert.equal(rt.hasActiveWorkClaim(competingWork.workId), true)
        }
        rt.coordDb.createWork({ workId, botId: 'botB', kind: 'room_work', sessionId })
        if (scenario === 'group round token') {
          rt.coordDb.receiveMessage({ workId, kind: 'request', bodyPreview: 'Synthesize group results', wake: true })
          rt.coordDb.claimReady({ workId, owner: 'groups:round' })
          assert.equal(typeof rt.coordDb.getWork(workId).claimToken, 'string')
        } else {
          assert.equal(rt.coordDb.getWork(workId).claimToken, null)
        }
        rt.coordDb.recordDirectDeliveryAttempt({ workId, sessionId, idempotencyKey: deliveryKey })
        if (scenario === 'group round token') rt.coordDb.recordActiveTurn(workId, 1)
        const source = { idempotencyKey: deliveryKey }
        agent.status = 'running'
        const startTurn = (turn, turnSource) => {
          rt.notifyTurnLifecycle({ type: 'turn/started', sessionId, turn })
          if (turnSource) rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId, turn, source: turnSource })
        }
        startTurn(1, scenario === 'competing key'
          ? { idempotencyKey: 'room-call:rw_call_other:two' }
          : scenario === 'uncommitted' ? undefined : source)
        if (scenario === 'uncommitted') agent.inbox.nextTurn.push({ id: 'undelivered', source })
        const subagentStops = []
        const claimsDuringStop = []
        rt.stopSubagents = async (...args) => {
          subagentStops.push(args)
          claimsDuringStop.push(rt.hasActiveWorkClaim(workId))
          if (scenario === 'replaced during subagent stop') startTurn(2, { idempotencyKey: 'new-native-turn' })
        }
        await rt.abortWorkExecution(workId, { reason: 'Stopped in direct delivery test' })
        assert.equal(rt.coordDb.getWork(workId).status, 'stopped')
        const cancelled = scenario === 'committed' || scenario === 'group round token'
        assert.equal(agent.cancelled.length, cancelled ? 1 : 0)
        assert.deepEqual(subagentStops, cancelled || scenario === 'replaced during subagent stop' ? [[sessionId]] : [])
        assert.ok(claimsDuringStop.every(active => !active), 'group dispatch must stay outside scheduler claims')
        if (competingWork !== undefined) assert.equal(rt.hasActiveWorkClaim(competingWork.workId), true)
        assert.deepEqual(agent.inbox.nextTurn, [])
      } finally {
        ctx.dispose()
      }
    })
  }

  for (const replaced of [false, true]) {
    it(`work cancellation rechecks input committed during a targeted subagent stop${replaced ? ' before an unrelated turn' : ''}`, async () => {
      const { agent, ctx, rt } = makeHarness()
      const { promise: subagentsStopped, resolve: releaseSubagents } = Promise.withResolvers()
      try {
        const sessionId = agent.id
        const workId = 'rw_call_queued_cancel'
        const childIds = ['owned-subagent']
        const source = { idempotencyKey: `room-call:${workId}:one` }
        const queued = { id: 'queued-work', source }
        const unrelated = { id: 'unrelated-input' }
        agent.inbox.nextTurn.push(queued, unrelated)
        rt.coordDb.createWork({ workId, botId: 'botB', kind: 'room_work', sessionId })
        rt.coordDb.recordDirectDeliveryAttempt({ workId, sessionId, idempotencyKey: source.idempotencyKey })

        const subagentStops = []
        rt.subagentsForWork = () => childIds
        rt.stopSubagents = (...args) => {
          subagentStops.push(args)
          return subagentsStopped
        }
        const cancelCalls = []
        agent.cancel = (...args) => { cancelCalls.push(args) }
        rt.live = new Map()
        const startTurn = (turn, turnSource) => {
          agent.status = 'running'
          rt.live.set(sessionId, { turn })
          rt.notifyTurnLifecycle({ type: 'turn/started', sessionId, turn })
          rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId, turn, source: turnSource })
        }

        const resolved = []
        if (!replaced) {
          const get = ctx.get
          ctx.get = name => name === 'agents' ? undefined : get(name)
          rt.resolveAgent = async id => {
            resolved.push(id)
            return agent
          }
        }

        const snapshot = rt.coordDb.stopWork(workId, { captureExecution: true })
        const stopping = rt.abortWorkExecution(snapshot)
        assert.deepEqual(subagentStops, [[sessionId, { workId, childIds }]])
        assert.deepEqual(agent.inbox.nextTurn, [queued, unrelated])
        assert.equal(agent.inbox.remove(queued.id), true)
        startTurn(1, source)
        if (replaced) startTurn(2, { idempotencyKey: 'new-native-turn' })
        releaseSubagents()

        const result = await stopping
        assert.deepEqual(cancelCalls, replaced ? [] : [[{ kind: 'hook', reason: 'ds-bot/stopped' }, { keepInbox: true }]])
        assert.deepEqual(result.cancelledTurns, replaced ? [] : [{ sessionId, turn: 1 }])
        assert.deepEqual(resolved, replaced ? [] : [sessionId])
        assert.deepEqual(agent.inbox.nextTurn, [unrelated])
      } finally {
        releaseSubagents()
        ctx.dispose()
      }
    })
  }

  for (const scenario of ['resolve', 'registered', 'replaced']) {
    it(`work cancellation rechecks input committed during a cold inbox read: ${scenario}`, async () => {
      const { agent, ctx, rt } = makeHarness()
      try {
        const sessionId = agent.id
        const workId = 'rw_call_cold_commit'
        const source = { idempotencyKey: `room-call:${workId}:one` }
        const unrelated = { id: 'unrelated-input' }
        agent.inbox.nextTurn.push({ id: 'queued-work', source }, unrelated)
        rt.coordDb.createWork({ workId, botId: 'botB', kind: 'room_work', sessionId })
        rt.coordDb.recordDirectDeliveryAttempt({ workId, sessionId, idempotencyKey: source.idempotencyKey })

        let registered = false
        const get = ctx.get
        ctx.get = name => name === 'agents' && !registered ? undefined : get(name)
        const resolved = []
        rt.resolveAgent = async id => {
          resolved.push(id)
          return agent
        }
        const cancelCalls = []
        agent.cancel = (...args) => { cancelCalls.push(args) }
        rt.live = new Map()
        const startTurn = (turn, turnSource) => {
          rt.live.set(sessionId, { turn })
          rt.notifyTurnLifecycle({ type: 'turn/started', sessionId, turn })
          rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId, turn, source: turnSource })
        }

        const inboxReads = []
        let consumed = false
        rt.readSessionInbox = async (...args) => {
          inboxReads.push(args)
          // The cold read found no live agent or matching projection before the turn committed.
          const inbox = { nextTurn: [unrelated] }
          queueMicrotask(() => {
            consumed = agent.inbox.remove('queued-work')
            agent.status = 'running'
            registered = scenario !== 'resolve'
            startTurn(1, source)
            if (scenario === 'replaced') startTurn(2, { idempotencyKey: 'new-native-turn' })
          })
          return inbox
        }

        const snapshot = rt.coordDb.stopWork(workId, { captureExecution: true })
        const result = await rt.abortWorkExecution(snapshot)
        assert.deepEqual(inboxReads, [[sessionId, { allowHydration: false }]])
        assert.equal(consumed, true)
        const replaced = scenario === 'replaced'
        assert.deepEqual(cancelCalls, replaced ? [] : [[{ kind: 'hook', reason: 'ds-bot/stopped' }, { keepInbox: true }]])
        assert.deepEqual(result.cancelledTurns, replaced ? [] : [{ sessionId, turn: 1 }])
        assert.deepEqual(resolved, scenario === 'resolve' ? [sessionId] : [])
        assert.deepEqual(agent.inbox.nextTurn, [unrelated])
      } finally {
        ctx.dispose()
      }
    })
  }

  it('work cancellation aborts direct children after cascading parent settlement', async () => {
    const { agent, ctx, rt } = makeHarness()
    try {
      const parent = rt.coordDb.createWork({ botId: 'botA', kind: 'task' }).work
      const workId = 'rw_call_cancel_child'
      const deliveryKey = `room-call:${workId}:one`
      rt.coordDb.createWork({ workId, botId: 'botB', kind: 'room_work', sessionId: agent.id, parentWorkId: parent.workId })
      rt.coordDb.createCall({
        parentWorkId: parent.workId, childWorkId: workId, callerBotId: 'botA', calleeBotId: 'botB', required: true,
      })
      rt.coordDb.recordDirectDeliveryAttempt({ workId, sessionId: agent.id, idempotencyKey: deliveryKey })
      agent.status = 'running'
      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: agent.id, turn: 1 })
      rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: agent.id, turn: 1, source: { idempotencyKey: deliveryKey } })
      await rt.abortWorkExecution(parent.workId, { cascadeChildren: true })
      assert.equal(rt.coordDb.getWork(parent.workId).status, 'stopped')
      assert.equal(rt.coordDb.getWork(workId).status, 'stopped')
      assert.equal(agent.cancelled.length, 1)
    } finally {
      ctx.dispose()
    }
  })

  it('cancel recovery retains unrelated inbox entries when stopping a committed delivery', async () => {
    const { agent, ctx, rt } = makeHarness()
    try {
      const workId = 'rw_call_inbox_target'
      const key = `room-call:${workId}:one`
      rt.coordDb.createWork({ workId, botId: 'botB', kind: 'room_work', sessionId: agent.id })
      rt.coordDb.recordDirectDeliveryAttempt({ workId, sessionId: agent.id, idempotencyKey: key })
      agent.status = 'running'
      const unrelated = { id: 'user-follow-up', source: { idempotencyKey: 'another-input' } }
      agent.inbox.nextTurn.push({ id: 'same-work', source: { idempotencyKey: key } }, unrelated)
      agent.inbox.nextStep.push({ id: 'unrelated-steer', source: { idempotencyKey: 'another-steer' } })
      const originalCancel = agent.cancel.bind(agent)
      agent.cancel = (cause, options) => {
        if (!options?.keepInbox) {
          agent.inbox.nextTurn.length = 0
          agent.inbox.nextStep.length = 0
        }
        originalCancel(cause)
      }
      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: agent.id, turn: 1 })
      rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: agent.id, turn: 1, source: { idempotencyKey: key } })
      await rt.abortWorkExecution(workId)
      assert.equal(agent.cancelled.length, 1)
      assert.deepEqual(agent.inbox.nextTurn, [unrelated])
      assert.equal(agent.inbox.nextStep[0]?.id, 'unrelated-steer')
    } finally {
      ctx.dispose()
    }
  })

  it('cancel recovery checks a cold queue and loads it only for a matching delivery', async () => {
    for (const matching of [true, false]) {
      const { agent, ctx, rt } = makeHarness()
      try {
        const workId = 'rw_call_cold_inbox'
        const key = `room-call:${workId}:one`
        rt.coordDb.createWork({ workId, botId: 'botB', kind: 'room_work', sessionId: agent.id })
        rt.coordDb.recordDirectDeliveryAttempt({ workId, sessionId: agent.id, idempotencyKey: key })
        const unrelated = { id: 'later', source: { idempotencyKey: 'another-work' } }
        if (matching) agent.inbox.nextStep.push({ id: 'target', source: { idempotencyKey: key } })
        agent.inbox.nextTurn.push(unrelated)
        let loaded = false
        const get = ctx.get
        ctx.get = name => name === 'agents' && !loaded ? { get: () => undefined, list: () => [] } : get(name)
        let reads = 0
        rt.readSessionInbox = async (_id, options) => {
          assert.equal(loaded, false)
          assert.equal(options?.allowHydration, false)
          reads += 1
          return { nextStep: [...agent.inbox.nextStep], nextTurn: [...agent.inbox.nextTurn] }
        }
        let loads = 0
        rt.resolveAgent = async sessionId => {
          assert.equal(sessionId, agent.id)
          loads += 1
          loaded = true
          return agent
        }
        await rt.abortWorkExecution(workId)
        assert.equal(reads, 1)
        assert.equal(loads, matching ? 1 : 0)
        assert.deepEqual(agent.inbox.nextStep, [])
        assert.deepEqual(agent.inbox.nextTurn, [unrelated])
        assert.deepEqual(agent.cancelled, [])
      } finally {
        ctx.dispose()
      }
    }
  })

  it('inbox.remove failure still releases the claim and keeps queued works flowing', async () => {
    const { agent, ctx, rt } = makeHarness()
    try {
      const work = createDelegatedWork(rt, { text: 'First work' })
      const queued = createDelegatedWork(rt, { text: 'Queued peer work' })
      await rt.kickScheduler({ workId: work.workId })
      assert.equal(agent.followups.length, 1)

      // The original input is still parked in the live inbox: abort sweeps it.
      agent.inbox.nextTurn.push({ id: 'parked-1', source: agent.followups[0].msg.source })
      agent.inbox.remove = () => { throw new Error('injected inbox remove failure') }

      const outcome = await rt.abortWorkExecution(work.workId, { reason: 'Stopped by test' })
      assert.equal(outcome.stopped, true)
      assert.equal(rt.coordDb.getWork(work.workId).status, 'stopped')

      // Despite the inbox sweep throwing, the claim must be released and the scheduler must wake,
      // so the queued peer work still dispatches instead of stalling forever.
      await waitUntil(() => agent.followups.length === 2)
      assert.match(agent.followups[1].msg.content[0].text, /Queued peer work/)
      assert.equal(rt.coordDb.getWork(queued.workId).status, 'running')
    } finally {
      ctx.dispose()
    }
  })

  it('stale steer-cut turn A evidence never cancels native turn B on the same session', async () => {
    const { agent, ctx, rt } = makeHarness()
    try {
      const stopCalls = []
      rt.stopSubagents = async () => { stopCalls.push(1) }
      const work = createDelegatedWork(rt)
      await rt.kickScheduler({ workId: work.workId })
      assert.equal(agent.followups.length, 1)

      // Turn A commits the work's input, then is steer-cut: turns.js skips the terminal
      // lifecycle notification entirely, so no turn/ended ever clears turn A's evidence.
      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-child', turn: 1 })
      rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-child', turn: 1, source: agent.followups[0].msg.source })

      // Native user turn B takes over the session while turn A's terminal event never arrives.
      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-child', turn: 2 })
      rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-child', turn: 2, source: { kind: 'user' } })
      agent.status = 'running'

      await rt.abortWorkExecution(work.workId, { reason: 'Stopped by test' })
      assert.equal(rt.coordDb.getWork(work.workId).status, 'stopped')
      assert.equal(agent.cancelled.length, 0, 'stale steer-cut evidence from turn A must never cancel native turn B')
      assert.equal(stopCalls.length, 0, 'stale steer-cut evidence must never stop native turn B subagents')

      agent.status = 'idle'
      rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-child', turn: 2, reasonKind: 'completed', text: 'user done' })
    } finally {
      ctx.dispose()
    }
  })

  it('pre-commit terminated work stop never stops subagents nor cancels native turn B', async () => {
    const { agent, ctx, rt } = makeHarness()
    try {
      const stopCalls = []
      rt.stopSubagents = async () => { stopCalls.push(1) }
      const work = createDelegatedWork(rt)
      await rt.kickScheduler({ workId: work.workId })
      assert.equal(agent.followups.length, 1)

      // Turn A terminates BEFORE committing any user/message (pre-commit), releasing the
      // in-memory claim. The durable row still looks running, so ownership must be proven
      // from open-turn delivery evidence — which does not exist for a pre-commit turn.
      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-child', turn: 1 })
      rt.notifyTurnLifecycle({
        type: 'turn/aborted', sessionId: 'sess-child', turn: 1, reasonKind: 'aborted', text: '', hadUserMessage: false,
      })

      // Native user turn B takes over the same session.
      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-child', turn: 2 })
      rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-child', turn: 2, source: { kind: 'user' } })
      agent.status = 'running'

      await rt.abortWorkExecution(work.workId, { reason: 'Stopped by test' })
      assert.equal(rt.coordDb.getWork(work.workId).status, 'stopped')
      assert.equal(stopCalls.length, 0, 'a work terminated pre-commit must never stop native turn B subagents')
      assert.equal(agent.cancelled.length, 0, 'a work terminated pre-commit must never cancel native turn B')

      agent.status = 'idle'
      rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-child', turn: 2, reasonKind: 'completed', text: 'user done' })
    } finally {
      ctx.dispose()
    }
  })

  it('adopt_live of a running consumed turn seeds evidence so stop cancels the adopted turn', async () => {
    const home = makeHome()
    const first = makeHarness(home)
    const work = createDelegatedWork(first.rt)
    await first.rt.kickScheduler({ workId: work.workId })
    assert.equal(first.agent.followups.length, 1)
    first.rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-child', turn: 1 })
    first.rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-child', turn: 1, source: first.agent.followups[0].msg.source })
    const running = first.rt.coordDb.getWork(work.workId)
    assert.equal(running.status, 'running')
    assert.equal(running.activeTurn, 1)
    first.ctx.dispose()

    // Simulated restart: same SQLite home, fresh adapter with zero in-memory evidence.
    const second = makeHarness(home)
    try {
      const stopCalls = []
      second.rt.stopSubagents = async () => { stopCalls.push(1) }
      const adopted = await second.rt.adoptActiveDelivery(running, 'sess-child', {
        status: 'running',
        consumed: true,
        turn: 1,
        idempotencyKey: running.activeDeliveryKey,
      })
      assert.equal(adopted.adopted, true)
      second.agent.status = 'running'

      await second.rt.abortWorkExecution(work.workId, { reason: 'Stopped by test' })
      assert.equal(second.rt.coordDb.getWork(work.workId).status, 'stopped')
      assert.equal(stopCalls.length, 1, 'an adopted live running turn must stop its subagents')
      assert.equal(second.agent.cancelled.length, 1, 'an adopted live running turn must be cancelled on stop')
    } finally {
      second.ctx.dispose()
    }
  })

  it('stale adopt_live after a newer native turn started never re-seeds turn A evidence or cancels turn B', async () => {
    const home = makeHome()
    const first = makeHarness(home)
    const work = createDelegatedWork(first.rt)
    await first.rt.kickScheduler({ workId: work.workId })
    first.rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-child', turn: 1 })
    first.rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-child', turn: 1, source: first.agent.followups[0].msg.source })
    const running = first.rt.coordDb.getWork(work.workId)
    first.ctx.dispose()

    const second = makeHarness(home)
    try {
      const stopCalls = []
      second.rt.stopSubagents = async () => { stopCalls.push(1) }
      // Native turn B (turn 2) starts BEFORE the stale async D2 snapshot for turn 1 resolves.
      second.agent.status = 'running'
      second.rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-child', turn: 2 })

      await second.rt.adoptActiveDelivery(running, 'sess-child', {
        status: 'running',
        consumed: true,
        turn: 1,
        idempotencyKey: running.activeDeliveryKey,
      })

      await second.rt.abortWorkExecution(work.workId, { reason: 'Stopped by test' })
      assert.equal(second.rt.coordDb.getWork(work.workId).status, 'stopped')
      assert.equal(stopCalls.length, 0, 'stale adopt_live must never stop subagents of newer turn B')
      assert.equal(second.agent.cancelled.length, 0, 'stale adopt_live must never cancel newer turn B')
    } finally {
      second.ctx.dispose()
    }
  })

  it('direct stopWork during retry backoff clears the armed timer', async () => {
    const { agent, ctx, rt } = makeHarness()
    try {
      const work = createDelegatedWork(rt)
      await rt.kickScheduler({ workId: work.workId })
      failSentTurn(rt, 'sess-child', 1, agent.followups[0], { code: 'SERVER', status: 503, message: 'temporary 503' })
      rt.coordDb.stopWork(work.workId, { reason: 'direct cancel path' })
      assert.equal(rt.coordDb.getWork(work.workId).status, 'stopped')
      await new Promise(resolve => setTimeout(resolve, 20))
      assert.equal(agent.followups.length, 1)
    } finally {
      ctx.dispose()
    }
  })

  it('D2-verified transient pre-commit failure on a foreground work preserves the unread result batch and redelivers it on retry', async () => {
    const { agent, ctx, rt } = makeHarness()
    try {
      const { work: fg } = rt.coordDb.ensureForegroundWork({ botId: 'botB', sessionId: 'sess-child' })
      rt.coordDb.receiveMessage({
        workId: fg.workId,
        kind: 'result',
        bodyPreview: 'Child completed',
        payload: { role: 'reply', text: 'Child completed' },
        wake: true,
      })
      await rt.kickScheduler({ workId: fg.workId })
      assert.equal(agent.followups.length, 1)
      assert.equal(rt.coordDb.getWork(fg.workId).status, 'running')
      const sent = agent.followups[0]

      // Emit real DSH pre-commit inbox splice + turn/start + turn/end without user/message.
      const events = [
        { seq: 1, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [{ id: 'm1', source: sent.msg.source }] } },
        { seq: 2, type: 'turn/start', data: { turn: 1 } },
        { seq: 3, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'claimed' } },
        { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { code: 'SERVER', status: 503, message: 'pre-commit 503' } } } },
      ]
      agent.session.snapshotEvents = () => events

      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-child', turn: 1 })
      rt.notifyTurnLifecycle({
        type: 'turn/failed',
        sessionId: 'sess-child',
        turn: 1,
        reasonKind: 'error',
        failure: { code: 'SERVER', status: 503, message: 'pre-commit 503' },
        text: '',
        hadUserMessage: false,
      })

      // Unconsumed batch must stay unread and be redelivered once the transient retry timer fires.
      await waitUntil(() => agent.followups.length === 2)
      assert.match(agent.followups[1].msg.content[0].text, /Child completed/, 'original result batch must be redelivered, never acked on pre-commit failure')
      assert.equal(rt.coordDb.listInbox(fg.workId, { unreadOnly: true }).length, 1, 'result row must remain unread until committed')

      // Once the retry commits user/message and finishes, the batch is acked and fg:<bot> yields cleanly to idle.
      completeSentTurn(rt, 'sess-child', 2, agent.followups[1], 'Reported to user')
      assert.equal(rt.coordDb.getWork(fg.workId).status, 'idle')
      assert.equal(rt.coordDb.listInbox(fg.workId, { unreadOnly: true }).length, 0)
    } finally {
      ctx.dispose()
    }
  })

  it('D2-verified non-transient pre-commit failure on foreground work keeps batch unread and redeliverable on resume (even with an open sibling wait)', async () => {
    const { agent, ctx, rt } = makeHarness()
    try {
      const { work: fg } = rt.coordDb.ensureForegroundWork({ botId: 'botB', sessionId: 'sess-child' })
      // Open an unrelated required sibling wait on fg:botB AND a second child that finishes,
      // exercising the real production `settleWork` -> foreground result batch path.
      rt.coordDb.createWork({
        workId: 'w-sibling-open',
        botId: 'botA',
        kind: 'task',
        parentWorkId: fg.workId,
        logicalAddress: 'work:w-sibling-open',
        status: 'waiting',
      })
      rt.coordDb.createCall({
        callId: 'c_sibling_open',
        parentWorkId: fg.workId,
        childWorkId: 'w-sibling-open',
        callerBotId: 'botB',
        calleeBotId: 'botA',
        returnAddress: fg.logicalAddress,
      })
      rt.coordDb.createWork({
        workId: 'w-sibling-done',
        botId: 'botA',
        kind: 'task',
        parentWorkId: fg.workId,
        logicalAddress: 'work:w-sibling-done',
        status: 'running',
      })
      rt.coordDb.createCall({
        callId: 'c_sibling_done',
        parentWorkId: fg.workId,
        childWorkId: 'w-sibling-done',
        callerBotId: 'botB',
        calleeBotId: 'botA',
        returnAddress: fg.logicalAddress,
        initialMessage: { bodyPreview: 'Finish quickly' },
      })
      rt.coordDb.settleWork({
        workId: 'w-sibling-done',
        outcome: 'done',
        force: true,
        summary: 'Child completed',
        resultMeta: { role: 'reply', text: 'Child completed' },
      })
      await rt.kickScheduler({ workId: fg.workId })
      assert.equal(agent.followups.length, 1)
      assert.equal(rt.coordDb.getWork(fg.workId).status, 'running')
      const sent = agent.followups[0]

      // Simulate D2 returning `status: 'claimed', consumed: false` for the failed turn.
      ctx.sessionController.deliveryStatus = async () => ({
        status: 'claimed',
        consumed: false,
        turn: 1,
        idempotencyKey: sent.opts.idempotencyKey,
      })

      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-child', turn: 1 })
      rt.notifyTurnLifecycle({
        type: 'turn/failed',
        sessionId: 'sess-child',
        turn: 1,
        reasonKind: 'error',
        failure: { code: 'BAD_REQUEST', status: 400, message: 'bad request before commit' },
        text: '',
        hadUserMessage: false,
      })

      await waitUntil(() => rt.coordDb.getWork(fg.workId).status === 'needs_verification')
      const held = rt.coordDb.getWork(fg.workId)
      assert.equal(held.status, 'needs_verification')
      assert.equal(held.pauseReason, 'pre_commit_delivery_failed')
      assert.equal(held.pauseDetail?.inputCommitted, false)
      assert.equal(held.lastConsumedSeq, 0, 'uncommitted foreground failure must not advance lastConsumedSeq')
      const unread = rt.coordDb.listInbox(fg.workId, { unreadOnly: true })
      assert.equal(unread.length, 1, 'unconsumed result batch must remain unread in inbox')
      assert.equal(unread[0].bodyPreview, 'Child completed')

      // Must not tight-loop on a permanent failure.
      await new Promise(resolve => setTimeout(resolve, 25))
      assert.equal(agent.followups.length, 1)

      // Resuming fg:<bot> queues and redelivers the original unread batch even with an open sibling wait.
      const resumed = rt.coordDb.resumeWork(fg.workId, { resumeChain: false, reason: 'user_resume' })
      assert.equal(resumed.resumed, true)
      assert.ok(resumed.queuedWorkIds.includes(fg.workId))
      await rt.kickScheduler({ workId: fg.workId })
      assert.equal(agent.followups.length, 2)
      assert.match(agent.followups[1].msg.content[0].text, /Child completed/)

      // Committed foreground failure still acks the consumed batch and yields cleanly (to waiting because sibling wait is open).
      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-child', turn: 2 })
      rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-child', turn: 2, source: agent.followups[1].msg.source })
      rt.notifyTurnLifecycle({
        type: 'turn/failed',
        sessionId: 'sess-child',
        turn: 2,
        reasonKind: 'error',
        failure: { code: 'BAD_REQUEST', status: 400, message: 'committed error' },
        text: '',
        hadUserMessage: true,
      })
      assert.equal(rt.coordDb.listInbox(fg.workId, { unreadOnly: true }).length, 0)
      assert.equal(rt.coordDb.getWork(fg.workId).status, 'waiting')
    } finally {
      ctx.dispose()
    }
  })
})

async function makeFullProductionRuntime({ home = makeHome(), preserveState = false, backoffMs = 15, subagentInterrupts = [] } = {}) {
  const workDir = join(home, 'team')
  mkdirSync(workDir, { recursive: true })
  const statePath = join(home, 'state.json')
  if (!preserveState) {
    writeFileSync(statePath, JSON.stringify({
      version: 1,
      mainBotIds: ['a'],
      workspaceId: 'w1',
      bots: {
        a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'dm-a', createdAt: 1 },
        b: { id: 'b', name: 'Helper', role: 'Dev', sessionId: 'dm-b', createdAt: 2 },
      },
      rooms: {},
      agents: {},
      exchanges: [],
      exchangeTurns: {},
      works: {},
      questions: {},
      views: {},
      prefs: {},
      revision: 0,
    }))
  }
  const agentMap = new Map()
  let seqId = 0
  const makeProdAgent = (id, { cwd = workDir, header = {} } = {}) => {
    const events = []
    const followups = []
    const cancelled = []
    const session = {
      id,
      header: { cwd, ...header },
      events,
      requestHeader: () => undefined,
      snapshotEvents: () => [...events],
    }
    const agent = {
      id,
      session,
      status: 'idle',
      ctx: {
        tools: { register: () => () => {}, restrict: () => () => {} },
        on: () => () => {},
        effect: fn => fn?.(),
      },
      inbox: {
        nextStep: [],
        nextTurn: [],
        prepend(m) { this.nextTurn.unshift(m) },
        append(m) { this.nextTurn.push(m) },
        remove(msgId) {
          for (const list of [this.nextStep, this.nextTurn]) {
            const at = list.findIndex(m => m.id === msgId)
            if (at !== -1) { list.splice(at, 1); return true }
          }
          return false
        },
      },
      followup(msg, opts) { followups.push({ msg, opts }) },
      steer(msg, opts) { followups.push({ msg, opts }) },
      inject(msg) { followups.push({ msg }) },
      cancel(cause) { cancelled.push(cause) },
      followups,
      cancelled,
    }
    agentMap.set(id, agent)
    return agent
  }
  makeProdAgent('dm-a')
  makeProdAgent('dm-b')

  const sessionJobs = new Map()
  const killedJobs = []
  const ctx = fakeContext({
    services: {
      jobs: {
        list: sessionId => sessionJobs.get(sessionId) ?? [],
        kill: (jobId, sessionId, reason) => {
          const list = sessionJobs.get(sessionId) ?? []
          const hit = list.find(job => job.id === jobId)
          if (hit) hit.status = 'killed'
          killedJobs.push({ jobId, sessionId, reason })
        },
      },
      sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) },
      approval: { request: async () => 'allowed-once' },
      permissionPresets: { catalog: () => ({ defaultPreset: 'workspace-write', options: [] }), resolve: v => ({ value: v }), set: () => {} },
      subagents: {
        interrupt: async (childId, info) => { subagentInterrupts.push({ childId, info }) },
      },
    },
  })
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: () => ({ id: 'w1', path: workDir }),
      list: () => [{ id: 'w1', path: workDir }],
      resolveByPath: async () => undefined,
      create: async p => ({ id: 'w1', path: p }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async ({ cwd }) => {
        const sessionId = `task-ses-${++seqId}`
        makeProdAgent(sessionId, { cwd })
        return { sessionId }
      },
      fork: async () => {
        const sessionId = `fork-ses-${++seqId}`
        makeProdAgent(sessionId)
        return { sessionId }
      },
      resolveAgent: async (sessionId) => ({ agent: agentMap.get(sessionId) ?? makeProdAgent(sessionId) }),
      selectModel: async () => {},
      inspect: async (sessionId) => ({ events: agentMap.get(sessionId)?.session.snapshotEvents() ?? [] }),
      page: async (sessionId) => ({ records: agentMap.get(sessionId)?.session.snapshotEvents() ?? [], hasMore: false }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => true },
  })
  const origGet = ctx.get
  const agentsService = {
    get: id => agentMap.get(id),
    list: () => [...agentMap.values()],
    entries: () => agentMap.entries(),
  }
  ctx.get = name => (name === 'agents' ? agentsService : origGet(name))

  const rt = createRuntime(ctx, { home })
  rt.coordinationTransientRetryBackoffMs = backoffMs
  await rt.load()

  const emitSessionEvent = (sessionId, event) => {
    const agent = agentMap.get(sessionId)
    assert.ok(agent, `missing agent ${sessionId}`)
    const withSeq = { seq: agent.session.events.length + 1, ...event }
    agent.session.events.push(withSeq)
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      listener(agent.session, withSeq)
    }
  }
  const cleanup = async () => {
    await new Promise(resolve => setTimeout(resolve, 25))
    ctx.dispose()
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  return { home, ctx, rt, agentMap, makeProdAgent, emitSessionEvent, sessionJobs, killedJobs, cleanup }
}

describe('dsh-adapter cross-module production regressions', () => {
  it('delegated work honors transient retry backoff, pre-commit D2 verification, and needs_verification on target chat', async () => {
    const { rt, agentMap, emitSessionEvent, cleanup } = await makeFullProductionRuntime({ backoffMs: 25 })
    try {
      const botA = rt.botOf('a')
      const botB = rt.botOf('b')
      const dmB = agentMap.get('dm-b')
      // 1. Pre-tool transient 503 on a delegated work: must stay paused & retry instead of failing.
      const exchangeId = 'ex-handoff-retry'
      const { work } = rt.openCall({
        workId: exchangeId,
        parentWorkId: rt.coordDb.ensureForegroundWork({ botId: 'a', sessionId: 'dm-a' }).work.workId,
        callerBotId: botA.id,
        calleeBotId: botB.id,
        returnAddr: 'fg:a',
        sessionId: 'dm-b',
        title: 'Build feature on peer chat',
        initialMessage: {
          dedupKey: `call:${exchangeId}:request`,
          senderAddress: 'fg:a',
          senderBotId: botA.id,
          bodyPreview: 'Build feature on peer chat',
          payload: { role: 'request', fromId: 'a', toId: 'b', text: 'Build feature on peer chat', exchangeId },
        },
      })
      await rt.kickScheduler({ botId: 'b', workId: work.workId })

      assert.equal(dmB.followups.length, 1)
      const firstSent = dmB.followups[0].msg

      emitSessionEvent('dm-b', { type: 'turn/start', data: { turn: 1 } })
      emitSessionEvent('dm-b', { type: 'user/message', data: { source: firstSent.source, content: firstSent.content } })
      emitSessionEvent('dm-b', {
        type: 'turn/end',
        data: { turn: 1, reason: { kind: 'error', error: { code: 'SERVER', status: 503, message: 'temporary 503' } } },
      })

      await new Promise(resolve => setTimeout(resolve, 5))
      assert.equal(rt.coordDb.getWork(work.workId).status, 'paused', 'transient 503 before tools must enter retry pause')
      assert.equal(rt.coordDb.getWork(work.workId).pauseReason, 'transient_failure_retry')

      // Backoff timer fires and dispatches attempt 2 cleanly.
      await waitUntil(() => dmB.followups.length === 2, 2000)
      const secondSent = dmB.followups[1].msg
      emitSessionEvent('dm-b', { type: 'turn/start', data: { turn: 2 } })
      emitSessionEvent('dm-b', { type: 'user/message', data: { source: secondSent.source, content: secondSent.content } })
      emitSessionEvent('dm-b', {
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: 'Recovered on attempt 2' }] } },
      })
      emitSessionEvent('dm-b', { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })

      await waitUntil(() => rt.coordDb.getWork(work.workId).status === 'done', 2000)
      assert.equal(rt.coordDb.getWork(work.workId).status, 'done')

      // 2. Post-tool transient 503 on a second delegation: must stay `needs_verification` (not failed).
      const exchange2 = 'ex-handoff-verify'
      const { work: work2 } = rt.openCall({
        workId: exchange2,
        parentWorkId: rt.coordDb.ensureForegroundWork({ botId: 'a', sessionId: 'dm-a' }).work.workId,
        callerBotId: botA.id,
        calleeBotId: botB.id,
        returnAddr: 'fg:a',
        sessionId: 'dm-b',
        title: 'Run mutating tool on peer chat',
        initialMessage: {
          dedupKey: `call:${exchange2}:request`,
          senderAddress: 'fg:a',
          senderBotId: botA.id,
          bodyPreview: 'Run mutating tool on peer chat',
          payload: { role: 'request', fromId: 'a', toId: 'b', text: 'Run mutating tool on peer chat', exchangeId: exchange2 },
        },
      })
      await rt.kickScheduler({ botId: 'b', workId: work2.workId })
      await waitUntil(() => dmB.followups.length === 3, 2000)
      const sent2 = dmB.followups[2].msg

      emitSessionEvent('dm-b', { type: 'turn/start', data: { turn: 3 } })
      emitSessionEvent('dm-b', { type: 'user/message', data: { source: sent2.source, content: sent2.content } })
      emitSessionEvent('dm-b', { type: 'tool/call', data: { callId: 'c1', name: 'bash', arguments: '{"cmd":"touch x"}' } })
      emitSessionEvent('dm-b', {
        type: 'turn/end',
        data: { turn: 3, reason: { kind: 'error', error: { code: 'SERVER', status: 503, message: 'post-tool 503' } } },
      })

      await new Promise(resolve => setTimeout(resolve, 25))
      assert.equal(rt.coordDb.getWork(work2.workId).status, 'needs_verification', 'post-tool 503 must hold in needs_verification')

      // 3. Pre-commit transient 503 on a third delegation (no user/message yet; async D2 verification):
      // must verify via D2 and enter transient retry pause cleanly.
      const exchange3 = 'ex-handoff-precommit'
      const { work: work3 } = rt.openCall({
        workId: exchange3,
        parentWorkId: rt.coordDb.ensureForegroundWork({ botId: 'a', sessionId: 'dm-a' }).work.workId,
        callerBotId: botA.id,
        calleeBotId: botB.id,
        returnAddr: 'fg:a',
        sessionId: 'dm-b',
        title: 'Pre-commit transient retry',
        initialMessage: {
          dedupKey: `call:${exchange3}:request`,
          senderAddress: 'fg:a',
          senderBotId: botA.id,
          bodyPreview: 'Pre-commit transient retry',
          payload: { role: 'request', fromId: 'a', toId: 'b', text: 'Pre-commit transient retry', exchangeId: exchange3 },
        },
      })
      await rt.kickScheduler({ botId: 'b', workId: work3.workId })
      await waitUntil(() => dmB.followups.length === 4, 2000)
      const sent3 = dmB.followups[3].msg

      emitSessionEvent('dm-b', {
        type: 'agent/inbox/spliced',
        data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [{ id: 'm-pre-3', source: sent3.source }] },
      })
      emitSessionEvent('dm-b', { type: 'turn/start', data: { turn: 4 } })
      emitSessionEvent('dm-b', {
        type: 'agent/inbox/spliced',
        data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'claimed' },
      })
      emitSessionEvent('dm-b', {
        type: 'turn/end',
        data: { turn: 4, reason: { kind: 'error', error: { code: 'SERVER', status: 503, message: 'pre-commit 503' } } },
      })

      await waitUntil(() => rt.coordDb.getWork(work3.workId).status === 'paused', 1000)
      await waitUntil(() => dmB.followups.length === 5, 2000)
    } finally {
      await cleanup()
    }
  })

  it('hot-reload adoptLiveTurnMaps preserves real turn number and opener for normal-chat delegations while isolating user turns', async () => {
    const home = makeHome()
    // First process: start a private delegation on normal chat `dm-b` at turn 12.
    const first = await makeFullProductionRuntime({ home })
    const parentFg = first.rt.coordDb.ensureForegroundWork({ botId: 'a', sessionId: 'dm-a' }).work
    const { work: delegWork } = first.rt.openCall({
      workId: 'ex-chat-reload',
      parentWorkId: parentFg.workId,
      callerBotId: 'a',
      calleeBotId: 'b',
      returnAddr: 'fg:a',
      sessionId: 'dm-b',
      title: 'Inspect logs on normal chat',
      initialMessage: {
        dedupKey: 'call:ex-chat-reload:request',
        senderAddress: 'fg:a',
        senderBotId: 'a',
        bodyPreview: 'Inspect logs on normal chat',
        payload: { role: 'request', fromId: 'a', toId: 'b', text: 'Inspect logs on normal chat', exchangeId: 'ex-chat-reload' },
      },
    })
    await first.rt.kickScheduler({ botId: 'b', workId: delegWork.workId })
    const dmBAgent1 = first.agentMap.get('dm-b')
    assert.equal(dmBAgent1.followups.length, 1)
    const sent = dmBAgent1.followups[0].msg
    const preReloadEvents = [
      { seq: 1, type: 'turn/start', time: Date.now() - 1000, data: { turn: 12 } },
      { seq: 2, type: 'user/message', data: { source: sent.source, content: sent.content } },
      { seq: 3, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Checked half the logs' }] } } },
    ]
    first.emitSessionEvent('dm-b', preReloadEvents[0])
    first.emitSessionEvent('dm-b', preReloadEvents[1])
    first.emitSessionEvent('dm-b', preReloadEvents[2])
    const runningBeforeReload = first.rt.coordDb.getWork(delegWork.workId)
    assert.equal(runningBeforeReload.status, 'running')
    assert.equal(runningBeforeReload.activeTurn, 12)
    await first.cleanup()

    // Second process (simulated plugin hot-reload): DSH agent for `dm-b` is still running turn 12.
    const second = await makeFullProductionRuntime({ home, preserveState: true })
    try {
      const dmBAgent2 = second.agentMap.get('dm-b')
      dmBAgent2.status = 'running'
      dmBAgent2.session.events.push(...preReloadEvents)

      await second.rt.adoptLiveTurnMaps()
      const adoptedEntry = second.rt.live.get('dm-b')
      assert.equal(adoptedEntry.turn, 12, 'adoptLiveTurnMaps must recover real turn number instead of -1')
      assert.equal(adoptedEntry.info?.coordWorkId, delegWork.workId)
      assert.equal(adoptedEntry.hadUserMessage, true)

      await second.rt.adoptActiveDelivery(runningBeforeReload, 'dm-b', {
        status: 'running',
        consumed: true,
        turn: 12,
        idempotencyKey: runningBeforeReload.activeDeliveryKey,
      })

      // Adopted turn 12 finishes cleanly through production `turns.js`.
      second.emitSessionEvent('dm-b', {
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: 'All logs clean' }] } },
      })
      dmBAgent2.status = 'idle'
      second.emitSessionEvent('dm-b', { type: 'turn/end', data: { turn: 12, reason: { kind: 'completed' } } })

      await waitUntil(() => second.rt.coordDb.getWork(delegWork.workId).status === 'done', 2000)
      const done = second.rt.coordDb.getWork(delegWork.workId)
      assert.equal(done.status, 'done')
      assert.match(done.resultSummary, /All logs clean/)

      // Mirror check: a user-opened turn with a steered delegation stays `isUserTurn: true` across reload.
      const dmAAgent = second.agentMap.get('dm-a')
      dmAAgent.status = 'running'
      dmAAgent.session.events.push(
        { seq: 1, type: 'turn/start', time: Date.now(), data: { turn: 7 } },
        { seq: 2, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] } },
        { seq: 3, type: 'user/message', data: { source: { kind: SOURCE_KIND, role: 'request', exchangeId: 'ex-joined', coordWorkId: 'w-joined' }, content: [{ type: 'text', text: '[From Helper]\nping' }] } },
      )
      await second.rt.adoptLiveTurnMaps()
      const userEntry = second.rt.live.get('dm-a')
      assert.equal(userEntry.turn, 7)
      assert.equal(userEntry.info, undefined, 'user-opened turn must stay isUserTurn across reload')
      assert.equal(userEntry.joined.length, 1)
    } finally {
      await second.cleanup()
    }
  })

  it('cancelling a waiting delegation stops its owned background subagent without interrupting a newer turn or its subagent', async () => {
    const interrupts = []
    const { rt, agentMap, makeProdAgent, emitSessionEvent, cleanup } = await makeFullProductionRuntime({ subagentInterrupts: interrupts })
    try {
      const parentFg = rt.coordDb.ensureForegroundWork({ botId: 'a', sessionId: 'dm-a' }).work
      const { work } = rt.openCall({
        workId: 'ex-wait-subagent',
        parentWorkId: parentFg.workId,
        callerBotId: 'a',
        calleeBotId: 'b',
        returnAddr: 'fg:a',
        sessionId: 'dm-b',
        title: 'Run helper subagent',
        initialMessage: {
          dedupKey: 'call:ex-wait-subagent:request',
          senderAddress: 'fg:a',
          senderBotId: 'a',
          bodyPreview: 'Run helper subagent',
          payload: { role: 'request', fromId: 'a', toId: 'b', text: 'Run helper subagent', exchangeId: 'ex-wait-subagent' },
        },
      })
      await rt.kickScheduler({ botId: 'b', workId: work.workId })
      const dmB = agentMap.get('dm-b')
      const sent = dmB.followups[0].msg
      const sub1 = makeProdAgent('sub-owned-by-work', { header: { parentSession: 'dm-b', origin: 'subagent' } })
      sub1.status = 'running'

      // Turn 1 (owned by `work`) spawns `sub-owned-by-work` and finishes while helper is still running.
      dmB.status = 'running'
      emitSessionEvent('dm-b', { type: 'turn/start', data: { turn: 1 } })
      emitSessionEvent('dm-b', { type: 'user/message', data: { source: sent.source, content: sent.content } })
      emitSessionEvent('dm-b', { type: 'subagent/catalog', data: { childId: 'sub-owned-by-work', label: 'helper 1' } })
      dmB.status = 'idle'
      emitSessionEvent('dm-b', { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })

      assert.equal(rt.coordDb.getWork(work.workId).status, 'waiting')

      // Native user turn 2 starts on `dm-b` and launches its own unrelated subagent `sub-user-turn`.
      const sub2 = makeProdAgent('sub-user-turn', { header: { parentSession: 'dm-b', origin: 'subagent' } })
      sub2.status = 'running'
      dmB.status = 'running'
      emitSessionEvent('dm-b', { type: 'turn/start', data: { turn: 2 } })
      emitSessionEvent('dm-b', { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'user prompt' }] } })
      emitSessionEvent('dm-b', { type: 'subagent/catalog', data: { childId: 'sub-user-turn', label: 'user helper' } })

      // Cancel the waiting delegation `work`.
      await rt.abortWorkExecution(work.workId, { reason: 'Cancelled by user', by: 'user', cascadeChildren: true })

      assert.equal(rt.coordDb.getWork(work.workId).status, 'stopped')
      assert.deepEqual(interrupts.map(item => item.childId), ['sub-owned-by-work'], 'must interrupt only the subagent owned by the cancelled waiting work')
      assert.equal(sub1.cancelled.length, 1, 'owned subagent must be cancelled')
      assert.equal(sub2.cancelled.length, 0, 'unrelated user-turn subagent must not be cancelled')
      assert.equal(dmB.cancelled.length, 0, 'unrelated user turn on parent session must not be cancelled')
    } finally {
      await cleanup()
    }
  })

  it('production turnFailure preserves provider Retry-After (both below and above automatic retry cap) without forwarding raw headers', async () => {
    const { rt, agentMap, emitSessionEvent, cleanup } = await makeFullProductionRuntime({ backoffMs: 5 })
    try {
      const parentFg = rt.coordDb.ensureForegroundWork({ botId: 'a', sessionId: 'dm-a' }).work
      // 1. Below-cap Retry-After (120ms via retryAfterMs): pauses for transient retry honoring 120ms.
      const { work: wShort } = rt.openCall({
        workId: 'ex-retry-after-short',
        parentWorkId: parentFg.workId,
        callerBotId: 'a',
        calleeBotId: 'b',
        returnAddr: 'fg:a',
        sessionId: 'dm-b',
        title: 'Short retry after',
        initialMessage: {
          dedupKey: 'call:ex-retry-after-short:request',
          senderAddress: 'fg:a',
          senderBotId: 'a',
          bodyPreview: 'Short retry after',
          payload: { role: 'request', fromId: 'a', toId: 'b', text: 'Short retry after', exchangeId: 'ex-retry-after-short' },
        },
      })
      await rt.kickScheduler({ botId: 'b', workId: wShort.workId })
      const dmB = agentMap.get('dm-b')
      const sentShort = dmB.followups[0].msg

      emitSessionEvent('dm-b', { type: 'turn/start', data: { turn: 1 } })
      emitSessionEvent('dm-b', { type: 'user/message', data: { source: sentShort.source, content: sentShort.content } })
      emitSessionEvent('dm-b', {
        type: 'turn/end',
        data: {
          turn: 1,
          reason: {
            kind: 'error',
            error: {
              code: 'RATE_LIMIT',
              status: 429,
              message: 'rate limited',
              headers: { 'Retry-After': '0.12', authorization: 'secret-should-not-leak' },
            },
          },
        },
      })

      const pausedShort = rt.coordDb.getWork(wShort.workId)
      assert.equal(pausedShort.status, 'paused')
      assert.equal(pausedShort.pauseReason, 'transient_failure_retry')
      assert.equal(pausedShort.pauseDetail.providerRetryAfterMs, 120)
      assert.equal(pausedShort.pauseDetail.failure.headers, undefined, 'raw headers must never be forwarded')
      rt.coordDb.stopWork(wShort.workId, { reason: 'done checking short' })

      // 2. Above-cap Retry-After (30s > 10s cap): moves visibly to needs_verification instead of 500ms retry.
      const { work: wLong } = rt.openCall({
        workId: 'ex-retry-after-long',
        parentWorkId: parentFg.workId,
        callerBotId: 'a',
        calleeBotId: 'b',
        returnAddr: 'fg:a',
        sessionId: 'dm-b',
        title: 'Long retry after',
        initialMessage: {
          dedupKey: 'call:ex-retry-after-long:request',
          senderAddress: 'fg:a',
          senderBotId: 'a',
          bodyPreview: 'Long retry after',
          payload: { role: 'request', fromId: 'a', toId: 'b', text: 'Long retry after', exchangeId: 'ex-retry-after-long' },
        },
      })
      await rt.kickScheduler({ botId: 'b', workId: wLong.workId })
      const sentLong = dmB.followups.at(-1).msg

      emitSessionEvent('dm-b', { type: 'turn/start', data: { turn: 2 } })
      emitSessionEvent('dm-b', { type: 'user/message', data: { source: sentLong.source, content: sentLong.content } })
      emitSessionEvent('dm-b', {
        type: 'turn/end',
        data: {
          turn: 2,
          reason: {
            kind: 'error',
            error: {
              code: 'RATE_LIMIT',
              status: 429,
              message: 'rate limited 30s',
              headers: { 'Retry-After': '30' },
            },
          },
        },
      })

      const pausedLong = rt.coordDb.getWork(wLong.workId)
      assert.equal(pausedLong.status, 'needs_verification')
      assert.equal(pausedLong.pauseReason, 'transient_failure_retry_after_exceeds_cap')
      assert.equal(pausedLong.pauseDetail.providerRetryAfterMs, 30_000)
    } finally {
      await cleanup()
    }
  })

  it('local CLI agent tool activity increments toolCount even on failed/team tools so transient 503 pauses for verification', async () => {
    const { rt, agentMap, emitSessionEvent, cleanup } = await makeFullProductionRuntime({ backoffMs: 5 })
    try {
      const parentFg = rt.coordDb.ensureForegroundWork({ botId: 'a', sessionId: 'dm-a' }).work
      const { work } = rt.openCall({
        workId: 'ex-local-cli-tool',
        parentWorkId: parentFg.workId,
        callerBotId: 'a',
        calleeBotId: 'b',
        returnAddr: 'fg:a',
        sessionId: 'dm-b',
        title: 'Local CLI side effect',
        initialMessage: {
          dedupKey: 'call:ex-local-cli-tool:request',
          senderAddress: 'fg:a',
          senderBotId: 'a',
          bodyPreview: 'Local CLI side effect',
          payload: { role: 'request', fromId: 'a', toId: 'b', text: 'Local CLI side effect', exchangeId: 'ex-local-cli-tool' },
        },
      })
      await rt.kickScheduler({ botId: 'b', workId: work.workId })
      const dmB = agentMap.get('dm-b')
      const sent = dmB.followups[0].msg

      emitSessionEvent('dm-b', { type: 'turn/start', data: { turn: 1 } })
      emitSessionEvent('dm-b', { type: 'user/message', data: { source: sent.source, content: sent.content } })
      // Local CLI emits a failed tool activity (unknown side-effect boundary).
      rt.noteLocalAgentEvent('dm-b', { type: 'activity', text: 'bash: deploy.sh', failed: true })
      emitSessionEvent('dm-b', {
        type: 'turn/end',
        data: { turn: 1, reason: { kind: 'error', error: { code: 'SERVER', status: 503, message: 'upstream 503' } } },
      })

      const paused = rt.coordDb.getWork(work.workId)
      assert.equal(paused.status, 'needs_verification', 'local CLI tool activity must block blind transient retry')
      assert.equal(paused.pauseReason, 'transient_failure_after_tool_execution')
      assert.equal(paused.pauseDetail.toolCalls, 1)
    } finally {
      await cleanup()
    }
  })

  it('cancelling a needs_verification delegation via cancelWorkByUser settles cleanly without double-emitting', async () => {
    const { rt, agentMap, emitSessionEvent, cleanup } = await makeFullProductionRuntime({ backoffMs: 25 })
    try {
      const botA = rt.botOf('a')
      const botB = rt.botOf('b')
      const dmB = agentMap.get('dm-b')
      const settledByWorkId = new Map()
      const off = rt.onWorkSettled?.((ev) => {
        const id = ev?.work?.workId
        if (!id) return
        settledByWorkId.set(id, (settledByWorkId.get(id) ?? 0) + 1)
      })

      const exchangeId = 'ex-cancel-verify-task'
      const { work } = rt.openCall({
        workId: exchangeId,
        parentWorkId: rt.coordDb.ensureForegroundWork({ botId: 'a', sessionId: 'dm-a' }).work.workId,
        callerBotId: botA.id,
        calleeBotId: botB.id,
        returnAddr: 'fg:a',
        sessionId: 'dm-b',
        title: 'Run mutating tool then hold',
        initialMessage: {
          dedupKey: `call:${exchangeId}:request`,
          senderAddress: 'fg:a',
          senderBotId: botA.id,
          bodyPreview: 'Run mutating tool then hold',
          payload: { role: 'request', fromId: 'a', toId: 'b', text: 'Run mutating tool then hold', exchangeId },
        },
      })
      await rt.kickScheduler({ botId: 'b', workId: work.workId })
      const sent = dmB.followups[0].msg

      emitSessionEvent('dm-b', { type: 'turn/start', data: { turn: 1 } })
      emitSessionEvent('dm-b', { type: 'user/message', data: { source: sent.source, content: sent.content } })
      emitSessionEvent('dm-b', { type: 'tool/call', data: { callId: 'c1', name: 'bash' } })
      emitSessionEvent('dm-b', { type: 'tool/result', data: { callId: 'c1', message: { content: 'ok' } } })
      emitSessionEvent('dm-b', {
        type: 'turn/end',
        data: { turn: 1, reason: { kind: 'error', error: { code: 'SERVER', status: 503, message: 'post-tool 503' } } },
      })

      await waitUntil(() => rt.coordDb.getWork(work.workId).status === 'needs_verification', 2000)

      // Cancel via the user-facing production entry point (`tools.js` cancelWorkByUser -> handoffs.cancelWork -> abortWorkExecution).
      const cancelled = await rt.cancelWorkByUser(work.workId, 'Cancelled from work panel')
      assert.equal(cancelled, true)

      assert.equal(rt.coordDb.getWork(work.workId).status, 'stopped')
      assert.equal(rt.coordDb.getWork(work.workId).error?.message, 'Cancelled from work panel')
      assert.equal(settledByWorkId.get(work.workId), 1, 'work settlement must fire exactly once even when cancelWork precedes abortWorkExecution')
      off?.()
    } finally {
      await cleanup()
    }
  })

  it('cancelling a parent delegation with cascadeChildren settles cascaded needs_verification and queued child delegations without double-emitting', async () => {
    const { rt, agentMap, makeProdAgent, emitSessionEvent, cleanup } = await makeFullProductionRuntime({ backoffMs: 25 })
    try {
      const botA = rt.botOf('a')
      const botB = rt.botOf('b')
      const dmB = agentMap.get('dm-b')
      // Add a third Bot `c` so the call chain `a -> b -> c` is acyclic.
      const dmC = makeProdAgent('dm-c')
      rt.state.bots.c = { id: 'c', name: 'Worker', role: 'Specialist', sessionId: 'dm-c', createdAt: 3 }
      rt.chatOwners.set('dm-c', 'c')
      await rt.save()
      const botC = rt.botOf('c')
      const settledEvents = []
      const off = rt.onWorkSettled?.(ev => settledEvents.push(ev))

      // Parent delegation on Bot B (`dm-b`).
      const parentEx = 'ex-cascade-parent'
      const { work: parentWork } = rt.openCall({
        workId: parentEx,
        parentWorkId: rt.coordDb.ensureForegroundWork({ botId: 'a', sessionId: 'dm-a' }).work.workId,
        callerBotId: botA.id,
        calleeBotId: botB.id,
        returnAddr: 'fg:a',
        sessionId: 'dm-b',
        title: 'Parent orchestration',
        initialMessage: {
          dedupKey: `call:${parentEx}:request`,
          senderAddress: 'fg:a',
          senderBotId: botA.id,
          bodyPreview: 'Parent orchestration',
          payload: { role: 'request', fromId: 'a', toId: 'b', text: 'Parent orchestration', exchangeId: parentEx },
        },
      })
      await rt.kickScheduler({ botId: 'b', workId: parentWork.workId })
      const parentSent = dmB.followups[0].msg

      // Child 1 on Bot C (`dm-c`): post-tool 503 -> `needs_verification`.
      const child1Ex = 'ex-cascade-child-verify'
      const { work: child1Work } = rt.openCall({
        workId: child1Ex,
        parentWorkId: parentWork.workId,
        callerBotId: botB.id,
        calleeBotId: botC.id,
        returnAddr: parentWork.logicalAddress,
        sessionId: 'dm-c',
        title: 'Child needing verification',
        initialMessage: {
          dedupKey: `call:${child1Ex}:request`,
          senderAddress: parentWork.logicalAddress,
          senderBotId: botB.id,
          bodyPreview: 'Child needing verification',
          payload: { role: 'request', fromId: 'b', toId: 'c', text: 'Child needing verification', exchangeId: child1Ex },
        },
      })

      // Child 2 on Bot C (`dm-c`): stays queued behind Child 1 (`deferSessionBind` holds it unstarted until cancelled).
      const child2Ex = 'ex-cascade-child-queued'
      const { work: child2Work } = rt.openCall({
        workId: child2Ex,
        parentWorkId: parentWork.workId,
        callerBotId: botB.id,
        calleeBotId: botC.id,
        returnAddr: parentWork.logicalAddress,
        sessionId: 'dm-c',
        deferSessionBind: true,
        title: 'Child still queued',
        initialMessage: {
          dedupKey: `call:${child2Ex}:request`,
          senderAddress: parentWork.logicalAddress,
          senderBotId: botB.id,
          bodyPreview: 'Child still queued',
          wake: false,
          payload: { role: 'request', fromId: 'b', toId: 'c', text: 'Child still queued', exchangeId: child2Ex },
        },
      })

      // Parent turn finishes cleanly while waiting on its children -> `waiting`.
      emitSessionEvent('dm-b', { type: 'turn/start', data: { turn: 1 } })
      emitSessionEvent('dm-b', { type: 'user/message', data: { source: parentSent.source, content: parentSent.content } })
      emitSessionEvent('dm-b', { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })

      // Now dispatch Child 1 on `dm-c` and have it hit post-tool 503 -> `needs_verification`.
      await rt.kickScheduler({ botId: 'c', workId: child1Work.workId })
      await waitUntil(() => dmC.followups.length >= 1, 2000)
      const child1Sent = dmC.followups[0].msg
      emitSessionEvent('dm-c', { type: 'turn/start', data: { turn: 1 } })
      emitSessionEvent('dm-c', { type: 'user/message', data: { source: child1Sent.source, content: child1Sent.content } })
      emitSessionEvent('dm-c', { type: 'tool/call', data: { callId: 'c_child1', name: 'bash' } })
      emitSessionEvent('dm-c', { type: 'tool/result', data: { callId: 'c_child1', message: { content: 'done' } } })
      emitSessionEvent('dm-c', {
        type: 'turn/end',
        data: { turn: 1, reason: { kind: 'error', error: { code: 'SERVER', status: 503, message: 'child post-tool 503' } } },
      })

      await waitUntil(() => rt.coordDb.getWork(parentWork.workId).status === 'waiting'
        && rt.coordDb.getWork(child1Work.workId).status === 'needs_verification', 2000)

      // Transaction rollback must NOT emit phantom work settlements.
      const beforeRollbackCount = settledEvents.length
      assert.throws(() => {
        rt.coordDb.transaction(() => {
          rt.coordDb.stopWork(child2Work.workId, { reason: 'should rollback' })
          throw new Error('rollback_sentinel')
        })
      }, /rollback_sentinel/)
      assert.equal(settledEvents.length, beforeRollbackCount, 'rolled-back settleWork must never emit onWorkSettled')
      assert.notEqual(rt.coordDb.getWork(child2Work.workId).status, 'stopped')

      // Cancel parent via `cancelWorkByUser` (cascades to both children).
      const cancelled = await rt.cancelWorkByUser(parentWork.workId, 'Cascade cancel by user')
      assert.equal(cancelled, true)

      for (const workId of [parentWork.workId, child1Work.workId, child2Work.workId]) {
        assert.equal(rt.coordDb.getWork(workId).status, 'stopped', `${workId} must be stopped in coordDb`)
        assert.equal(rt.coordDb.getWork(workId).error?.message, 'Cascade cancel by user', `${workId} must preserve cancellation reason`)
        const count = settledEvents.filter(ev => ev?.work?.workId === workId).length
        assert.equal(count, 1, `${workId} must emit onWorkSettled exactly once`)
      }
      off?.()
    } finally {
      await cleanup()
    }
  })

  it('stop_bot stops open delegated works on a between-turns Bot without waking foreground chat', async () => {
    const { rt, agentMap, emitSessionEvent, sessionJobs, cleanup } = await makeFullProductionRuntime({ backoffMs: 25 })
    try {
      const botA = rt.botOf('a')
      const botB = rt.botOf('b')
      const dmA = agentMap.get('dm-a')
      const dmB = agentMap.get('dm-b')

      // Per-Bot background tasks (`task_start`) are retired (#2808); delegated work runs on `dm-b`.
      assert.equal(rt.teamTools.some(t => t.name === 'task_start'), false, 'task_start must remain retired')

      const exchangeId = 'ex-stop-bot-shell-job'
      const { work: handoffWork } = rt.openCall({
        workId: exchangeId,
        parentWorkId: rt.coordDb.ensureForegroundWork({ botId: 'a', sessionId: 'dm-a' }).work.workId,
        callerBotId: botA.id,
        calleeBotId: botB.id,
        returnAddr: 'fg:a',
        sessionId: 'dm-b',
        title: 'Run peer shell job',
        initialMessage: {
          dedupKey: `call:${exchangeId}:request`,
          senderAddress: 'fg:a',
          senderBotId: botA.id,
          bodyPreview: 'Run peer shell job',
          payload: { role: 'request', fromId: 'a', toId: 'b', text: 'Run peer shell job', exchangeId },
        },
      })
      await rt.kickScheduler({ botId: 'b', workId: handoffWork.workId })
      const sent = dmB.followups[0].msg
      sessionJobs.set('dm-b', [{ id: 'job-handoff-1', status: 'running' }])
      emitSessionEvent('dm-b', { type: 'turn/start', data: { turn: 1 } })
      emitSessionEvent('dm-b', { type: 'user/message', data: { source: sent.source, content: sent.content } })
      emitSessionEvent('dm-b', { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
      await waitUntil(() => rt.coordDb.getWork(handoffWork.workId).status === 'waiting', 2000)
      assert.equal(rt.live.get('dm-b')?.turn, undefined, 'delegation turn must have ended')

      const dmBFollowupsBefore = dmB.followups.length

      // Main Bot A calls `stop_bot` on Bot B.
      const stopBotTool = rt.teamTools.find(t => t.name === 'stop_bot')
      assert.ok(stopBotTool, 'stop_bot tool must be registered')
      const out = await stopBotTool.execute({ bot: botB.name, reason: 'abort open delegation' }, { agent: dmA })
      assert.match(out, new RegExp(`Stopped ${botB.name}`))

      assert.equal(rt.coordDb.getWork(handoffWork.workId).status, 'stopped', 'coordDb delegated work must be stopped')
      await new Promise(resolve => setTimeout(resolve, 25))
      assert.equal(dmB.followups.length, dmBFollowupsBefore, 'stop_bot must not wake stopped Bot foreground chat')
    } finally {
      await cleanup()
    }
  })

  it('cancelWorkByUser settles a between-turns waiting delegation cleanly without double-emitting', async () => {
    const { rt, agentMap, emitSessionEvent, sessionJobs, cleanup } = await makeFullProductionRuntime({ backoffMs: 25 })
    try {
      const botA = rt.botOf('a')
      const botB = rt.botOf('b')
      const dmB = agentMap.get('dm-b')
      const settledByWorkId = new Map()
      const off = rt.onWorkSettled?.((ev) => {
        const id = ev?.work?.workId
        if (!id) return
        settledByWorkId.set(id, (settledByWorkId.get(id) ?? 0) + 1)
      })

      const exchangeId = 'ex-cancel-shell-job'
      const { work } = rt.openCall({
        workId: exchangeId,
        parentWorkId: rt.coordDb.ensureForegroundWork({ botId: 'a', sessionId: 'dm-a' }).work.workId,
        callerBotId: botA.id,
        calleeBotId: botB.id,
        returnAddr: 'fg:a',
        sessionId: 'dm-b',
        title: 'Run cancellable shell job',
        initialMessage: {
          dedupKey: `call:${exchangeId}:request`,
          senderAddress: 'fg:a',
          senderBotId: botA.id,
          bodyPreview: 'Run cancellable shell job',
          payload: { role: 'request', fromId: 'a', toId: 'b', text: 'Run cancellable shell job', exchangeId },
        },
      })
      await rt.kickScheduler({ botId: 'b', workId: work.workId })
      const sent = dmB.followups[0].msg
      sessionJobs.set('dm-b', [{ id: 'job-cancel-1', status: 'running' }])
      emitSessionEvent('dm-b', { type: 'turn/start', data: { turn: 1 } })
      emitSessionEvent('dm-b', { type: 'user/message', data: { source: sent.source, content: sent.content } })
      emitSessionEvent('dm-b', { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
      await waitUntil(() => rt.coordDb.getWork(work.workId).status === 'waiting', 2000)
      assert.equal(rt.live.get('dm-b')?.turn, undefined)

      const cancelled = await rt.cancelWorkByUser(work.workId, 'Stop delegation from work panel')
      assert.equal(cancelled, true)
      assert.equal(rt.coordDb.getWork(work.workId).status, 'stopped')
      assert.equal(rt.coordDb.getWork(work.workId).error?.message, 'Stop delegation from work panel')
      assert.equal(settledByWorkId.get(work.workId), 1, 'onWorkSettled must fire once')
      off?.()
    } finally {
      await cleanup()
    }
  })

  it('onWorkSettled absorbs rejected pair-ledger writes without unhandled rejections', async () => {
    const { rt, cleanup } = await makeFullProductionRuntime({ backoffMs: 25 })
    try {
      const botA = rt.botOf('a')
      const botB = rt.botOf('b')
      const parent = rt.coordDb.ensureForegroundWork({ botId: 'a', sessionId: 'dm-a' }).work
      const { work } = rt.openCall({
        workId: 'ex-pair-ledger-refused',
        parentWorkId: parent.workId,
        callerBotId: botA.id,
        calleeBotId: botB.id,
        returnAddr: 'fg:a',
        title: 'Ledger refusal resilience',
        initialMessage: {
          dedupKey: 'call:ex-pair-ledger-refused:request',
          senderAddress: 'fg:a',
          senderBotId: botA.id,
          bodyPreview: 'Ledger refusal resilience',
          wake: false,
          payload: { role: 'request', fromId: 'a', toId: 'b', text: 'Ledger refusal resilience', exchangeId: 'ex-pair-ledger-refused' },
        },
      })
      const realWritten = rt.ledger.written
      rt.ledger.written = () => Promise.reject(new Error('pair ledger refused'))
      try {
        const res = rt.coordDb.settleWork({ workId: work.workId, outcome: 'done', force: true, summary: 'Done despite ledger error' })
        assert.equal(res.settled, true)
        await new Promise(resolve => setTimeout(resolve, 25))
      } finally {
        rt.ledger.written = realWritten
      }
      assert.equal(rt.coordDb.getWork(work.workId).status, 'done')
    } finally {
      await cleanup()
    }
  })
})
