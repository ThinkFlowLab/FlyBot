import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

test('plugin-kill-list.json and ui-plugin-consent.json stay protected from Bots even in a single-Bot team with no private Bots', async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ds-bot-ui-gate-priv-')))
  const dsh = join(root, 'dsh')
  const home = join(dsh, 'bot')
  const team = join(home, 'workspace')
  mkdirSync(team, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['a'],
    privateArchives: [],
    workspaceId: 'w1',
    bots: {
      a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 },
    },
    rooms: {},
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    prefs: {},
    revision: 0,
  }))
  writeFileSync(join(home, 'plugin-kill-list.json'), JSON.stringify({ schemaVersion: 1, sources: {} }))
  writeFileSync(join(home, 'ui-plugin-consent.json'), JSON.stringify({ schemaVersion: 1, plugins: {} }))

  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = dsh
  const ctx = fakeContext()
  const agent = {
    id: 'a',
    session: { id: 'a', header: { cwd: team }, requestHeader: () => undefined, deriveMessages: () => [] },
    status: 'idle',
    followup() {},
    steer() {},
    inject() {},
    cancel() {},
    async whenIdle() {},
    inbox: { nextStep: [], nextTurn: [], remove() {} },
  }
  const registry = new Map([['w1', { id: 'w1', path: team, title: 'DS Bot' }]])
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: id => registry.get(id),
      list: () => [...registry.values()],
      resolveByPath: async p => [...registry.values()].find(w => w.path === p),
      create: async (p) => {
        const w = { id: 'w-new', path: p, title: 'DS Bot' }
        registry.set(w.id, w)
        return w
      },
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: '00000001-1111-4222-8333-444444444444' }),
      resolveAgent: async () => ({ agent }),
      selectModel: async () => {},
    },
    sessions: { flush: async () => {} },
    agents: { get: id => (id === 'a' ? agent : undefined) },
  })

  const rt = createRuntime(ctx, { home, github: false, diagnosticsFile: false })
  await rt.load()
  const guard = ctx.listeners.get('tools/execute')[0]
  const runTool = async (name, args) => {
    let ran = false
    await guard({ name, arguments: args, agent, callId: 'c1', signal: AbortSignal.timeout(60_000) }, async () => { ran = true })
    return { ran }
  }

  try {
    for (const file of ['plugin-kill-list.json', 'ui-plugin-consent.json']) {
      const target = join(home, file)
      await assert.rejects(() => runTool('read', { file_path: target }), /cannot read or modify/i)
      await assert.rejects(() => runTool('write', { file_path: target, content: '{}' }), /cannot read or modify/i)
      await assert.rejects(
        () => runTool('apply_patch', { input: `*** Begin Patch\n*** Update File: ${target}\n@@\n-{}\n+{}\n*** End Patch` }),
        /cannot read or modify/i,
      )
      await assert.rejects(() => runTool('bash', { command: `cat "${target}"` }), /cannot read or modify/i)
      await assert.rejects(() => runTool('glob', { path: home, pattern: `*${file}*` }), /cannot read or modify/i)
      await assert.rejects(() => runTool('run_code', { code: `fs.readFileSync("${target}")` }), /cannot read or modify/i)
    }
  } finally {
    ctx.dispose()
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    rmSync(root, { recursive: true, force: true })
  }
})
