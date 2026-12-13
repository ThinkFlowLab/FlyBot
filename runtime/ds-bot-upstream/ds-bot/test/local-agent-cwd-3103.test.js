// #3103 review: a Session that ran once keeps the folder an earlier run saved
// (`state.localAgents.sessions[id].cwd`), and the adapter used to trust it over DS Bot's own
// answer — so a Bot that now resolves to its own folder kept starting in the team folder.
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

function makeAdapter(ctx, records, cwdFor, opened = []) {
  return new LocalAgentAdapter({
    rt: { warn: () => {}, ctx },
    customAgents: () => [{ id: 'fake', name: 'Fake ACP', command: 'x', args: [] }],
    findExecutable: path => path,
    spawnEngine: (kind, route, spec) => {
      const engine = new AcpEngine(route, { ...spec, command: process.execPath, args: [FIXTURE] }, { findExecutable: path => path })
      const open = engine.open.bind(engine)
      engine.open = async (sessionId, args) => { opened.push(args?.cwd); return open(sessionId, args) }
      return engine
    },
    record: sessionId => records[sessionId],
    saveRecord: (sessionId, record) => { records[sessionId] = record },
    presetFor: () => 'workspace-write',
    cwdFor,
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    toolsFor: () => [],
  })
}

async function boot(t, { records, cwdFor }) {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  const opened = []
  const adapter = makeAdapter(ctx, records, cwdFor, opened)
  ctx.llm.registerAdapter(['local-acp-fake'], adapter)
  await mountAgentLoopTestHarness(ctx)
  t.after(() => ctx.fiber.dispose())
  const agent = await ctx.agentLoop.create(SessionId('s1'), { provider: 'local-acp-fake', model: 'default' })
  return { ctx, agent, adapter, opened }
}

const send = (agent, text) => agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))

function waitForIdle(ctx, agent) {
  return new Promise((resolve) => {
    const dispose = ctx.on('agent/status', ({ agent: subject, status }) => {
      if (subject === agent && status === 'idle') { dispose(); resolve() }
    })
  })
}

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-cwd-record-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  return dir
}

test('a saved folder from an earlier run does not pin the CLI to the team folder (#3103)', async (t) => {
  const team = tempDir(t)
  const mine = tempDir(t)
  const records = { s1: { route: 'local-acp-fake', model: 'default', cwd: team } }
  const { ctx, agent, adapter, opened } = await boot(t, { records, cwdFor: async () => mine })

  send(agent, 'hello')
  await waitForIdle(ctx, agent)

  const live = adapter.live.get('s1')
  assert.equal(live?.cwd, mine, 'the running Session follows the folder DS Bot resolves now')
  assert.deepEqual(opened, [mine], 'and the CLI was opened in it')
  assert.equal(records.s1.cwd, mine, 'the stale record is replaced')
})

// A CLI that moved on inside its own Session is where it says it is; the next turn must not drag
// it back to the configured folder while its process is still open.
test('a folder the running CLI moved to is kept by the next turn (#3103)', async (t) => {
  const team = tempDir(t)
  const mine = tempDir(t)
  const moved = tempDir(t)
  const records = { s1: { route: 'local-acp-fake', model: 'default', cwd: team } }
  const { ctx, agent, adapter } = await boot(t, { records, cwdFor: async () => mine })

  send(agent, 'hello')
  await waitForIdle(ctx, agent)
  const live = adapter.live.get('s1')
  assert.equal(live?.cwd, mine)

  // The CLI reports a folder of its own while its process stays open.
  live.cwd = moved
  send(agent, 'again')
  await waitForIdle(ctx, agent)

  assert.equal(live.cwd, moved, 'the open process keeps the folder it moved to')
  assert.equal(records.s1.cwd, moved)
})
