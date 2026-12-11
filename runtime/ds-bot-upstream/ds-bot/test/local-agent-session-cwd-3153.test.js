// #3153 review: `sessionCwd` answers "where is the CLI that is running now". The saved record is
// where the last run started, and a process that died on its own keeps its live entry until the
// idle sweep reaps it — both used to answer with a folder no process was in.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { AcpEngine } from '../src/host/local-agents/acp.js'

const FIXTURE = fileURLToPath(new URL('./fixtures/fake-acp.mjs', import.meta.url))

async function boot(t, { args = [], cwdFor, idleCloseMs } = {}) {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  const records = {}
  const adapter = new LocalAgentAdapter({
    rt: { warn: () => {}, ctx },
    customAgents: () => [{ id: 'fake', name: 'Fake ACP', command: 'x', args: [] }],
    findExecutable: path => path,
    spawnEngine: (kind, route, spec) => new AcpEngine(route, { ...spec, command: process.execPath, args: [FIXTURE, ...args] }, { findExecutable: path => path }),
    record: sessionId => records[sessionId],
    saveRecord: (sessionId, record) => { records[sessionId] = record },
    presetFor: () => 'workspace-write',
    cwdFor,
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    toolsFor: () => [],
    ...(idleCloseMs === undefined ? {} : { idleCloseMs }),
  })
  ctx.llm.registerAdapter(['local-acp-fake'], adapter)
  await mountAgentLoopTestHarness(ctx)
  t.after(() => ctx.fiber.dispose())
  const agent = await ctx.agentLoop.create(SessionId('s1'), { provider: 'local-acp-fake', model: 'default' })
  return { ctx, agent, adapter, records }
}

const send = (agent, text) => agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))

function waitForIdle(ctx, agent) {
  return new Promise((resolve) => {
    const dispose = ctx.on('agent/status', ({ agent: subject, status }) => {
      if (subject === agent && status === 'idle') { dispose(); resolve() }
    })
  })
}

const until = async (check, ms = 10_000) => {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('until: the condition did not hold')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

test('sessionCwd answers with the folder of the process that is running (#3153)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-cwd-running-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  const { ctx, agent, adapter } = await boot(t, { cwdFor: async () => dir })
  send(agent, 'hello')
  await waitForIdle(ctx, agent)
  assert.equal(adapter.live.get('s1')?.engineSession?.dead ?? false, false, 'the process is still up')
  assert.equal(adapter.sessionCwd('s1', 'local-acp-fake'), dir)
})

test('sessionCwd says nothing once the CLI exited on its own (#3153)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-cwd-exited-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  const { ctx, agent, adapter } = await boot(t, { args: ['--exit-after-turn'], cwdFor: async () => dir })
  send(agent, 'hello')
  await waitForIdle(ctx, agent)
  // The CLI leaves by itself; its live entry stays until the idle sweep reaps it.
  await until(() => adapter.live.get('s1')?.engineSession?.dead === true)
  assert.equal(adapter.live.get('s1')?.engineSession?.dead, true, 'the engine session reports dead')
  assert.equal(adapter.sessionCwd('s1', 'local-acp-fake'), undefined, 'a dead process has no folder to report')
})

// #3153 review: `this.live` is keyed by the Session id, and callers hand it over in several
// shapes (a DSH SessionId is string-like, not always a primitive string). Every access
// normalizes, so one Session is one entry however it is named.
test('a Session id in another shape reads the same live entry (#3153)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-cwd-shape-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  const { ctx, agent, adapter } = await boot(t, { cwdFor: async () => dir })
  send(agent, 'hello')
  await waitForIdle(ctx, agent)
  assert.equal(adapter.live.has('s1'), true, 'the entry is keyed by the plain id')
  assert.equal(adapter.sessionCwd(new String('s1'), 'local-acp-fake'), dir, 'a boxed id finds the same entry')
  assert.equal(adapter.sessionCwd({ toString: () => 's1' }, 'local-acp-fake'), dir, 'and so does a string-like one')
})

test('sessionCwd says nothing once the idle sweep closed the process (#3153)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-cwd-idle-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  const { ctx, agent, adapter } = await boot(t, { cwdFor: async () => dir, idleCloseMs: 40 })
  send(agent, 'hello')
  await waitForIdle(ctx, agent)
  await until(() => adapter.live.get('s1') === undefined)
  assert.equal(adapter.sessionCwd('s1', 'local-acp-fake'), undefined, 'the saved record is not the running folder')
})
