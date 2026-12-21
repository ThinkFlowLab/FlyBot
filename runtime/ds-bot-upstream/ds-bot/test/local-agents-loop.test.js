// A real DSH agent turn through the local-agent adapter: the loop, its tool
// dispatch and its steering deliver to the fake ACP CLI, not stubs.
import assert from 'node:assert/strict'
import { request as httpRequest } from 'node:http'
import { test } from 'node:test'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { LocalAttachmentStore } from '@deepseek-ai/dsh-attachment-local'
import { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as Present from '@deepseek-ai/dsh-tool-present'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness, provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { ClaudeEngine } from '../src/host/local-agents/claude.js'
import { CodexEngine } from '../src/host/local-agents/codex.js'
import { output } from '../src/host/tools.js'
import { install as installCoordDb } from '../src/host/coordination-db.js'
import { install as installDshAdapter } from '../src/host/dsh-adapter.js'
import { install as installLocalAgents } from '../src/host/local-agents/index.js'
import { install as installParts } from '../src/host/parts.js'
import { install as installSteer } from '../src/host/steer.js'
import { REPLY_KIND, SOURCE_KIND, STEER_CUT } from '../src/host/constants.js'

const FIXTURE = fileURLToPath(new URL('./fixtures/fake-acp.mjs', import.meta.url))
const CLAUDE_FIXTURE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url))
const CODEX_FIXTURE = fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url))
const TEAM = ['message_bot', 'approve_agent_action', 'request_secret', 'ask_user', 'show_view', 'mail_send']
// Plain catalog entries for the bridged MCP server when a test drives the adapter
// under a PTC root: the model-facing request carries run_code alone, so the team
// tools are served by name from the registration, as the host's toolsFor() does.
const TEAM_SCHEMAS = () => TEAM.map(name => ({
  name,
  description: `Team tool ${name}`,
  parameters: { type: 'object', properties: {} },
}))

function makeAdapter(ctx, records = {}, { args = [], ...deps } = {}) {
  return new LocalAgentAdapter({
    rt: { warn: () => {}, ctx },
    customAgents: () => [{ id: 'fake', name: 'Fake ACP', command: 'x', args: [] }],
    findExecutable: path => path,
    spawnEngine: (kind, route, spec) => new AcpEngine(route, { ...spec, command: process.execPath, args: [FIXTURE, ...args] }, { findExecutable: path => path }),
    record: sessionId => records[sessionId],
    saveRecord: (sessionId, record) => { records[sessionId] = record },
    presetFor: () => 'workspace-write',
    cwdFor: async () => mkdtempSync(join(tmpdir(), 'dsb-cwd-')),
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    toolsFor: options => (options.tools ?? []).filter(tool => TEAM.includes(tool.name)),
    ...deps,
  })
}

async function boot({ approval, attachmentsHome } = {}) {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  if (attachmentsHome !== undefined) ctx.plugin(LocalAttachmentStore, { dshHome: attachmentsHome })
  const adapter = makeAdapter(ctx)
  ctx.llm.registerAdapter(['local-acp-fake'], adapter)
  if (approval !== undefined) ctx.provide('approval', approval)
  await mountAgentLoopTestHarness(ctx)
  const agent = await ctx.agentLoop.create(SessionId('s1'), { provider: 'local-acp-fake', model: 'default' })
  return { ctx, agent, adapter }
}

const send = (agent, text) => agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))

function waitForIdle(ctx, agent) {
  return new Promise((resolve) => {
    const dispose = ctx.on('agent/status', ({ agent: subject, status }) => {
      if (subject === agent && status === 'idle') { dispose(); resolve() }
    })
  })
}

const texts = agent => agent.session.snapshotEvents()
  .filter(event => event.type === 'assistant/message')
  .map(event => (event.data.message.content ?? []).map(block => block.text ?? '').join('')).join('\n')
const eventTypes = agent => agent.session.snapshotEvents().map(event => event.type)

test('a stored Bot on a taken local route fails without calling the owning adapter (#1390)', async (t) => {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  t.after(() => ctx.fiber.dispose())
  let calls = 0
  const other = new LlmAdapter()
  other.stream = async function* () {
    calls++
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  ctx.llm.registerAdapter(['local-acp-taken'], other)
  const bot = { id: 's1', model: 'local-acp-taken/default' }
  const rt = {
    ctx, state: { bots: { s1: bot } }, teamTools: [], warn() {},
    selfOf: id => id, botOf: id => id === bot.id ? bot : undefined,
    config: {}, load: async () => {}, readOnly: () => undefined,
    pastOwners: new Map(), chatOwners: new Map(), groupOwners: new Map(), roomOwners: new Map(),
    isBotSession: () => false, ownRequest: () => true,
  }
  installLocalAgents(rt)
  installParts(rt)
  await mountAgentLoopTestHarness(ctx)
  const agent = await ctx.agentLoop.create(SessionId('s1'), { provider: 'local-acp-taken', model: 'default' })
  send(agent, 'Do not send my input to another adapter')
  await waitForIdle(ctx, agent)
  const reason = agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')?.data.reason
  assert.equal(calls, 0)
  assert.equal(reason.kind, 'error')
  assert.equal(reason.error.code, 'LOCAL_AGENT_MISSING')
  assert.match(reason.error.message, /local agent.*unavailable/i)
  const external = await ctx.agentLoop.create(SessionId('external'), { provider: 'local-acp-taken', model: 'default' })
  send(external, 'An unrelated Session can still use its adapter')
  await waitForIdle(ctx, external)
  assert.equal(calls, 1)
  assert.equal(external.session.snapshotEvents().findLast(event => event.type === 'turn/end')?.data.reason.kind, 'completed')
})

test('a real loop turn streams the CLI answer and ends completed', async (t) => {
  const { ctx, agent, adapter } = await boot()
  t.after(async () => { await adapter.dispose(); await ctx.fiber.dispose() })
  // The first turn replays the conversation (system section first); the next
  // message goes out as a delta prompt carrying the new text verbatim.
  send(agent, 'kick off')
  await waitForIdle(ctx, agent)
  send(agent, 'hello there')
  await waitForIdle(ctx, agent)
  assert.match(texts(agent), /ok: hello there/)
  assert.equal(agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')?.data.reason.kind, 'completed')
})

test('a real OpenCode turn validates the saved level in its own workspace', async (t) => {
  const first = mkdtempSync(join(tmpdir(), 'dsb-opencode-workspace-'))
  const second = mkdtempSync(join(tmpdir(), 'dsb-opencode-workspace-'))
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  const adapter = makeAdapter(ctx, {}, {
    args: ['--opencode-thoughts', `--opencode-workspace=${second}`],
    cwdFor: async id => id === 'first' ? first : second,
  })
  t.after(async () => {
    await adapter.dispose()
    await ctx.fiber.dispose()
    rmSync(first, { recursive: true, force: true })
    rmSync(second, { recursive: true, force: true })
  })
  const provider = 'local-opencode'
  const model = 'fake-large'
  ctx.llm.registerAdapter([provider], adapter)
  await mountAgentLoopTestHarness(ctx)
  const a = await ctx.agentLoop.create(SessionId('first'), { provider, model: 'default' }, { cwd: first })
  const b = await ctx.agentLoop.create(SessionId('second'), { provider, model: 'default' }, { cwd: second })
  send(a, 'Open the first workspace')
  await waitForIdle(ctx, a)
  const cached = await adapter.resolveModel(provider, model)
  assert.deepEqual(cached.reasoning?.efforts.map(effort => effort.id), ['low', 'high', 'max'])
  const saved = await adapter.modelsInWorkspace(provider, model, second)
  assert.ok(saved.find(entry => entry.id === model).reasoning.efforts.some(effort => effort.id === 'medium'))
  b.model.select({ provider, model, reasoningEffort: 'medium' })
  send(b, 'Use the saved level')
  await waitForIdle(ctx, b)
  const reason = b.session.snapshotEvents().findLast(event => event.type === 'turn/end')?.data.reason
  assert.equal(reason?.kind, 'completed', JSON.stringify(reason))
  assert.match(texts(b), /ok:/)
})

test('a bridged team tool round-trips through real DSH dispatch', async (t) => {
  const { ctx, agent, adapter } = await boot()
  t.after(async () => { await adapter.dispose(); await ctx.fiber.dispose() })
  const calls = []
  ctx.tools.register({
    name: 'message_bot',
    description: 'Message another Bot',
    parameters: { type: 'object', properties: { bot: { type: 'string' }, text: { type: 'string' } } },
    output,
    async execute(args) { calls.push(args); return `delivered to ${args.to ?? args.bot}` },
  })
  send(agent, 'call-tool please')
  await waitForIdle(ctx, agent)
  assert.equal(calls.length, 1)
  assert.match(texts(agent), /tool said: delivered to Chief/)
  const types = eventTypes(agent)
  assert.ok(types.includes('tool/call') && types.includes('tool/result'))
})

test('input during a running turn reaches the CLI as the next prompt', async (t) => {
  const { ctx, agent, adapter } = await boot()
  t.after(async () => { await adapter.dispose(); await ctx.fiber.dispose() })
  send(agent, 'first turn')
  send(agent, 'and this too')
  await waitForIdle(ctx, agent)
  const all = texts(agent)
  // Both inputs reached the CLI as prompts in order — never two prompts at once.
  assert.match(all, /ok: and this too/)
  assert.equal((all.match(/ok: /g) ?? []).length, 2)
  for (const event of agent.session.snapshotEvents().filter(event => event.type === 'turn/end'))
    assert.equal(event.data.reason.kind, 'completed')
})

test('a permission prompt reaches the approval service and fails closed', async (t) => {
  const requests = []
  const { ctx, agent, adapter } = await boot({
    approval: { request: (req) => { requests.push(req); return Promise.resolve('allowed-once') } },
  })
  t.after(async () => { await adapter.dispose(); await ctx.fiber.dispose() })
  ctx.tools.register({
    name: 'approve_agent_action',
    description: 'Ask the user to approve an action',
    parameters: { type: 'object', properties: { action: { type: 'string' }, detail: { type: 'string' } } },
    output,
    async execute(args, exec) {
      const outcome = await ctx.get('approval').request({ agent: exec.agent, toolName: exec.name, callId: exec.callId, reason: args.action })
      return JSON.stringify({ decision: outcome === 'allowed-once' ? 'allow' : 'deny' })
    },
  })
  send(agent, 'ask-permission')
  await waitForIdle(ctx, agent)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].toolName, 'approve_agent_action')
  assert.match(texts(agent), /allowed via allow-once/)
})

test('user image saved in LocalAttachmentStore reaches the local agent through the real loop', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-att-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const { ctx, agent, adapter } = await boot({ attachmentsHome: home })
  t.after(async () => { await adapter.dispose(); await ctx.fiber.dispose() })

  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==', 'base64')
  const ref = await ctx.get('attachments').saveImage({ mediaType: 'image/png', data: png, name: 'image.png' })
  const stored = await ctx.get('attachments').readImage(ref)
  const expectedBase64 = Buffer.from(stored.data).toString('base64')

  agent.followup(createUserMessage({
    content: [{ type: 'text', text: 'inspect attached image' }, { type: 'image', attachment: ref }],
    source: { kind: 'user' },
  }))
  await waitForIdle(ctx, agent)
  assert.match(texts(agent), new RegExp(`"mimeType":"${stored.ref.mediaType}","data":"${expectedBase64}"`))
})

// An ordinary DSH Session (no Bot) on a custom local-agent route: install()
// alone must serve the CLI's permission prompt, as it does for a Bot (#2466).
async function bootWithoutBot(t, { approval, preset, spec, catalogDefault, args = [], cwd } = {}) {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: cwd !== undefined })
  t.after(() => ctx.fiber.dispose())
  if (approval !== undefined) ctx.provide('approval', approval)
  const presets = { preset, spec }
  if (preset !== undefined) {
    ctx.provide('permissionPresets', {
      current: () => presets.preset,
      resolve: name => {
        if (presets.spec instanceof Error) throw presets.spec
        return presets.spec ?? { sandbox: name, approval: name === 'danger-full-access' ? 'never' : 'ask' }
      },
      catalog: () => ({ options: [], defaultPreset: 'workspace-write' }),
    })
  }
  const rt = {
    ctx, state: { bots: {}, localAgents: { custom: [{ id: 'fake', name: 'Fake ACP', command: process.execPath, args: [FIXTURE, ...args] }], profiles: [], sessions: {} } },
    teamTools: [], warn() {}, save: async () => {},
    selfOf: () => undefined, botOf: () => undefined, roomOf: () => undefined,
    config: {}, load: async () => {}, readOnly: () => undefined,
    pastOwners: new Map(), chatOwners: new Map(), groupOwners: new Map(), roomOwners: new Map(), taskOwners: new Map(),
    isBotSession: () => false, ownRequest: () => true,
    ...(catalogDefault !== undefined ? { permissionCatalog: () => ({ defaultPreset: catalogDefault }) } : {}),
  }
  installLocalAgents(rt, { probeSignIn: async () => ({ signedIn: true }), probeVersion: async () => '1.0.0' })
  await mountAgentLoopTestHarness(ctx)
  const agent = await ctx.agentLoop.create(SessionId('plain'), { provider: 'local-acp-fake', model: 'default' }, { cwd })
  return { ctx, agent, presets }
}

test('the local-agent bridge calls scoped DSH present in the originating Session', async (t) => {
  const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsb-present-')))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  writeFileSync(join(cwd, 'report.md'), '# Report')
  const { ctx, agent } = await bootWithoutBot(t, { cwd })
  const plugin = ctx.plugin(Present, { maxFiles: 8 })
  await plugin

  send(agent, 'present-report')
  await waitForIdle(ctx, agent)
  const events = agent.session.snapshotEvents()
  const call = events.find(event => event.type === 'tool/call' && event.data.name === 'present')
  assert.ok(call, 'the MCP call reaches the native tool')
  const deliveries = events.filter(event => event.type === 'deliverables/presented')
  assert.equal(deliveries.length, 1)
  assert.equal(deliveries[0].data.callId, call.data.callId)
  assert.deepEqual(deliveries[0].data.files, [{ path: join(cwd, 'report.md') }])
  assert.match(texts(agent), /Presented .*report\.md/)

  await plugin.dispose()
  send(agent, 'present-report again')
  await waitForIdle(ctx, agent)
  assert.match(texts(agent), /present unavailable/)
  assert.equal(agent.session.snapshotEvents().filter(event => event.type === 'deliverables/presented').length, 1)
})

test('a Session with no Bot on a local route asks for the CLI permission prompt (#2466)', async (t) => {
  const requests = []
  const { ctx, agent } = await bootWithoutBot(t, {
    preset: 'workspace-write',
    approval: { request: (req) => { requests.push(req); return Promise.resolve('allowed-once') } },
  })
  send(agent, 'ask-permission')
  await waitForIdle(ctx, agent)
  const result = agent.session.snapshotEvents().find(event => event.type === 'tool/result')
  assert.equal(result?.data.error?.code, undefined, result?.data.message.content[0]?.text)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].toolName, 'approve_agent_action')
  assert.match(texts(agent), /allowed via allow-once/)
})

test('a Session with no Bot on a local route follows its own full-access preset (#2466)', async (t) => {
  const requests = []
  const { ctx, agent } = await bootWithoutBot(t, {
    preset: 'danger-full-access',
    approval: { request: (req) => { requests.push(req); return Promise.resolve('denied') } },
  })
  send(agent, 'ask-permission')
  await waitForIdle(ctx, agent)
  assert.equal(requests.length, 0)
  assert.match(texts(agent), /allowed via allow-once/)
})

test('a Session with no Bot on Auto review still asks for the CLI permission prompt (#2466)', async (t) => {
  const requests = []
  const { ctx, agent } = await bootWithoutBot(t, {
    preset: 'auto',
    spec: { sandbox: 'danger-full-access', approval: 'ask' },
    approval: { request: (req) => { requests.push(req); return Promise.resolve('allowed-once') } },
  })
  send(agent, 'ask-permission')
  await waitForIdle(ctx, agent)
  assert.equal(requests.length, 1)
  assert.match(texts(agent), /allowed via allow-once/)
})

test('a Session with no Bot follows the sandbox its preset writes through (#2466)', async (t) => {
  const requests = []
  const { ctx, agent } = await bootWithoutBot(t, {
    preset: 'workspace-write',
    spec: { sandbox: 'danger-full-access', approval: 'never' },
    approval: { request: (req) => { requests.push(req); return Promise.resolve('denied') } },
  })
  send(agent, 'ask-permission')
  await waitForIdle(ctx, agent)
  assert.equal(requests.length, 0)
  assert.match(texts(agent), /allowed via allow-once/)
})

test('a local agent refuses to review its own pending action instead of stalling (#2466)', async () => {
  const adapter = makeAdapter(new Context())
  const stream = adapter.stream({ provider: 'local-acp-fake', model: 'default', sessionId: 's-review', purpose: 'auto-review', messages: [] })
  await assert.rejects(stream.next(), /cannot review its own actions/)
})

for (const [name, options] of [
  ['an unresolvable preset', { preset: 'custom', spec: new Error('custom knobs resolve to no preset') }],
  ['no preset service', {}],
]) {
  test(`a Session with no Bot and ${name} runs read-only, not on the profile default (#2466)`, async (t) => {
    const requests = []
    const { ctx, agent } = await bootWithoutBot(t, {
      ...options,
      catalogDefault: 'danger-full-access',
      approval: { request: (req) => { requests.push(req); return Promise.resolve('allowed-once') } },
    })
    send(agent, 'ask-permission')
    await waitForIdle(ctx, agent)
    assert.equal(requests.length, 0)
    assert.doesNotMatch(texts(agent), /allowed via allow-once/)
  })
}

test('a Session with no Bot does not start its turn when the CLI refuses the read-only fallback (#2466)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-refuse-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const recordPath = join(dir, 'calls.jsonl')
  const { ctx, agent } = await bootWithoutBot(t, { args: ['--refuse-modes', '--record', recordPath] })
  send(agent, 'ask-permission')
  await waitForIdle(ctx, agent)
  const end = agent.session.snapshotEvents().find(event => event.type === 'turn/end')
  assert.equal(end?.data.reason.error?.code, 'LOCAL_AGENT_MODE')
  const calls = existsSync(recordPath) ? readFileSync(recordPath, 'utf8') : ''
  assert.doesNotMatch(calls, /session\/prompt/)
  assert.match(calls, /session\/close/)
})

test('a Session with no Bot on an explicit read-only preset does not start its turn when the CLI refuses the mode (#2466)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-refuse-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const recordPath = join(dir, 'calls.jsonl')
  const { ctx, agent } = await bootWithoutBot(t, { preset: 'read-only', args: ['--refuse-modes', '--record', recordPath] })
  send(agent, 'hello')
  await waitForIdle(ctx, agent)
  const end = agent.session.snapshotEvents().filter(event => event.type === 'turn/end').at(-1)
  assert.equal(end?.data.reason.error?.code, 'LOCAL_AGENT_MODE')
  assert.doesNotMatch(readFileSync(recordPath, 'utf8'), /session\/prompt/)
})

test('a maintenance note does not prompt a CLI that lacks the required mode (#2466)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-refuse-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const recordPath = join(dir, 'calls.jsonl')
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  t.after(() => ctx.fiber.dispose())
  let required
  const adapter = makeAdapter(ctx, {}, { presetFor: () => 'read-only', requiredPresetFor: () => required, args: ['--refuse-modes', '--record', recordPath] })
  t.after(() => adapter.dispose())
  ctx.llm.registerAdapter(['local-acp-fake'], adapter)
  await mountAgentLoopTestHarness(ctx)
  const agent = await ctx.agentLoop.create(SessionId('s1'), { provider: 'local-acp-fake', model: 'default' })
  send(agent, 'hello')
  await waitForIdle(ctx, agent)
  required = 'read-only'
  await assert.rejects(adapter.note('s1', 'show-mode', AbortSignal.timeout(10_000)), /did not switch/)
  assert.equal(readFileSync(recordPath, 'utf8').match(/session\/prompt/g)?.length, 1)
})

async function openRequired(t, args) {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-mode-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const recordPath = join(dir, 'calls.jsonl')
  const engine = new AcpEngine('local-acp-fake', { name: 'Fake ACP', command: process.execPath, args: [FIXTURE, '--record', recordPath, ...args] }, { findExecutable: path => path })
  t.after(() => engine.close?.())
  const open = () => engine.open('s1', { cwd: dir, preset: 'read-only', requiredPreset: () => 'read-only' })
  // The mode the CLI was in when each prompt reached it.
  const prompted = () => (existsSync(recordPath) ? readFileSync(recordPath, 'utf8') : '').split('\n').filter(Boolean)
    .map(line => JSON.parse(line)).filter(call => call.method === 'session/prompt').map(call => call.params.mode)
  const until = async (count) => {
    for (let i = 0; i < 300 && prompted().length < count; i++) await new Promise(resolve => setTimeout(resolve, 10))
  }
  return { engine, open, prompted, until }
}

test('a required ACP mode is checked after the thinking level switch, right before the prompt (#2466)', async (t) => {
  const { engine, open, prompted, until } = await openRequired(t, ['--thought-levels', '--flip-mode-on-thought'])
  const session = await open()
  await engine.prompt(session, [{ type: 'text', text: 'hello' }], { effort: 'high' })
  await until(1)
  assert.deepEqual(prompted(), ['ask'])
})

test('a mode notice that comes with the switch acknowledgement is kept (#2466)', async (t) => {
  const { engine, open, prompted, until } = await openRequired(t, ['--flip-mode-on-switch=2'])
  const session = await open()
  await engine.prompt(session, [{ type: 'text', text: 'switch-mode' }])
  await until(1)
  await engine.prompt(session, [{ type: 'text', text: 'hello' }])
  await until(2)
  assert.deepEqual(prompted(), ['ask', 'ask'])
})

test('a mode switch counts as the mode its reply reports (#2466)', async (t) => {
  const { open, prompted } = await openRequired(t, ['--switch-reports-other'])
  await assert.rejects(open(), { code: 'LOCAL_AGENT_MODE' })
  assert.deepEqual(prompted(), [])
})

test('a mode notice after a cancel still counts for the next prompt (#2466)', async (t) => {
  const { engine, open, prompted, until } = await openRequired(t, ['--flip-mode-on-cancel'])
  const session = await open()
  const control = new AbortController()
  const first = engine.prompt(session, [{ type: 'text', text: 'hang' }], { signal: control.signal }).catch(() => {})
  await until(1)
  control.abort()
  engine.cancel(session)
  await first
  await engine.prompt(session, [{ type: 'text', text: 'hello' }])
  await until(2)
  assert.deepEqual(prompted(), ['ask', 'ask'])
})

test('a switch reply that confirms the mode wins over an older notice (#2466)', async (t) => {
  const { engine, open, prompted, until } = await openRequired(t, ['--stale-notice-on-switch'])
  const session = await open()
  await engine.prompt(session, [{ type: 'text', text: 'hello' }])
  await until(1)
  assert.deepEqual(prompted(), ['ask'])
})

test('a notice that arrives after the switch reply wins over it (#2466)', async (t) => {
  const { open, prompted } = await openRequired(t, ['--notice-after-switch-reply'])
  await assert.rejects(open(), { code: 'LOCAL_AGENT_MODE' })
  assert.deepEqual(prompted(), [])
})

test('a thinking-level reply that reports the mode counts before the prompt (#2466)', async (t) => {
  const { engine, open, prompted, until } = await openRequired(t, ['--thought-levels', '--thought-reply-mode'])
  const session = await open()
  await engine.prompt(session, [{ type: 'text', text: 'hello' }], { effort: 'high' })
  await until(1)
  assert.deepEqual(prompted(), ['ask'])
})

test('a Session with no Bot stops the turn when the CLI leaves read-only mid-turn (#2466)', async (t) => {
  const { ctx, agent } = await bootWithoutBot(t, { preset: 'custom', spec: new Error('custom knobs resolve to no preset') })
  send(agent, 'flip-mid-turn')
  await waitForIdle(ctx, agent)
  const end = agent.session.snapshotEvents().filter(event => event.type === 'turn/end').at(-1)
  assert.equal(end?.data.reason.error?.code, 'LOCAL_AGENT_MODE')
  assert.doesNotMatch(texts(agent), /went on/)
})

test('a required ACP mode comes back after the CLI switches itself (#2466)', async (t) => {
  const { engine, open, prompted, until } = await openRequired(t, [])
  const session = await open()
  await engine.prompt(session, [{ type: 'text', text: 'switch-mode' }])
  await until(1)
  await engine.prompt(session, [{ type: 'text', text: 'hello' }])
  await until(2)
  assert.deepEqual(prompted(), ['ask', 'ask'])
})

test('a mode notice right after the turn replied does not fail that turn (#2466)', async (t) => {
  const { ctx, agent } = await bootWithoutBot(t, { preset: 'custom', spec: new Error('custom knobs resolve to no preset') })
  send(agent, 'flip-after-reply')
  await waitForIdle(ctx, agent)
  const end = agent.session.snapshotEvents().filter(event => event.type === 'turn/end').at(-1)
  assert.equal(end?.data.reason.error, undefined)
  assert.match(texts(agent), /replied/)
})

for (const [name, text] of [['a reject option', 'ask-permission'], ['no reject option', 'ask-permission no-reject']]) {
  test(`a pending approval is refused once the Session turned read-only, with ${name} (#2466)`, async (t) => {
    const requests = []
    let booted
    booted = await bootWithoutBot(t, {
      preset: 'workspace-write',
      approval: { request: (req) => { requests.push(req); booted.presets.preset = 'read-only'; return Promise.resolve('allowed-once') } },
    })
    const { ctx, agent } = booted
    send(agent, text)
    await waitForIdle(ctx, agent)
    assert.equal(requests.length, 1)
    assert.doesNotMatch(texts(agent), /allowed via allow-once/)
  })
}

test('an error reply followed by a mode notice reports the error, not the mode (#2466)', async (t) => {
  const { ctx, agent } = await bootWithoutBot(t, { preset: 'custom', spec: new Error('custom knobs resolve to no preset') })
  send(agent, 'error-then-flip')
  await waitForIdle(ctx, agent)
  const error = agent.session.snapshotEvents().filter(event => event.type === 'turn/end').at(-1)?.data.reason.error
  assert.notEqual(error?.code, 'LOCAL_AGENT_MODE')
  assert.match(error?.message ?? '', /the agent crashed/)
})

test('a legacy set_mode switch counts even after a notice came before it (#2466)', async (t) => {
  const { engine, open, prompted, until } = await openRequired(t, ['--legacy-mode-notice'])
  const session = await open()
  await engine.prompt(session, [{ type: 'text', text: 'hello' }])
  await until(1)
  assert.deepEqual(prompted(), ['ask'])
})

async function bootLocalSteerLoop(t, { provider, spawnEngine, customAgents = [], adapterDeps = {} }) {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  const live = new Map()
  const sessionId = SessionId('s-steer')
  const rt = {
    ctx,
    state: { bots: { bot1: { id: 'bot1', name: 'LocalBot', model: `${provider}/default` } }, prefs: {} },
    live,
    chatOwners: new Map([[sessionId, 'bot1']]),
    groupOwners: new Map(),
    taskOwners: new Map(),
    chatOf: botId => (botId === 'bot1' ? sessionId : undefined),
    botOf: botId => (botId === 'bot1' ? rt.state.bots.bot1 : undefined),
    isBotSession: id => id === sessionId,
    isLocalCliSession: id => id === sessionId,
    readOnly: () => undefined,
    waitsForApproval: () => false,
    switchJobs: () => [],
    steerCutMarks: 0,
    markSteerCut: () => { rt.steerCutMarks += 1 },
    warn: () => {},
  }
  ctx.on('session/event', (session, event) => {
    if (session?.id !== sessionId) return
    let entry = live.get(sessionId)
    if (entry === undefined) {
      entry = { calls: new Map() }
      live.set(sessionId, entry)
    }
    if (event.type === 'turn/start') {
      entry.turn = event.data?.turn ?? 1
      entry.calls = new Map()
    } else if (event.type === 'tool/call') {
      entry.calls.set(event.data?.callId ?? 'call', { name: event.data?.name })
    } else if (event.type === 'tool/result') {
      entry.calls.delete(event.data?.message?.toolCallId ?? 'call')
    } else if (event.type === 'turn/end') {
      entry.turn = undefined
      entry.calls = new Map()
    }
  })
  installSteer(rt)
  const adapter = makeAdapter(ctx, {}, { customAgents: () => customAgents, spawnEngine, ...adapterDeps })
  ctx.llm.registerAdapter([provider], adapter)
  await mountAgentLoopTestHarness(ctx)
  const agent = await ctx.agentLoop.create(sessionId, { provider, model: 'default' })
  t.after(async () => {
    await adapter.dispose()
    await ctx.fiber.dispose()
  })
  return { ctx, agent, adapter, rt, sessionId }
}

test('local ACP Bot: user steer immediately cancels a running hung turn and answers the steer', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-acp-steer-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const recordPath = join(dir, 'calls.jsonl')
  const { agent, rt } = await bootLocalSteerLoop(t, {
    provider: 'local-acp-fake',
    customAgents: [{ id: 'fake', name: 'Fake ACP', command: 'x', args: [] }],
    spawnEngine: (_kind, route, spec) => new AcpEngine(
      route,
      { ...spec, command: process.execPath, args: [FIXTURE, '--record', recordPath] },
      { findExecutable: path => path },
    ),
  })
  const prompts = () => (existsSync(recordPath) ? readFileSync(recordPath, 'utf8') : '')
    .split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(call => call.method === 'session/prompt')

  send(agent, 'hang forever')
  for (let i = 0; i < 300 && prompts().length < 1; i++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(prompts().length, 1)

  agent.steer(createUserMessage({ content: [{ type: 'text', text: 'switch to stable release' }], source: { kind: 'user' } }))
  await Promise.race([agent.whenIdle(), new Promise((_, reject) => setTimeout(() => reject(new Error('steer did not cut hung ACP turn')), 5_000))])

  assert.equal(rt.steerCutMarks, 1)
  const ends = agent.session.snapshotEvents().filter(event => event.type === 'turn/end')
  assert.equal(ends[0]?.data?.reason?.kind, 'aborted')
  assert.equal(ends[0]?.data?.reason?.reason?.reason, STEER_CUT)
  assert.equal(ends.at(-1)?.data?.reason?.kind, 'completed')
  assert.match(texts(agent), /ok: switch to stable release/)
})

test('local ACP Bot: user steer arriving during a bridged MCP tool cancels the stale ACP turn immediately', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-acp-bridged-steer-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const recordPath = join(dir, 'calls.jsonl')
  const { ctx, agent } = await bootLocalSteerLoop(t, {
    provider: 'local-acp-fake',
    customAgents: [{ id: 'fake', name: 'Fake ACP', command: 'x', args: [] }],
    spawnEngine: (_kind, route, spec) => new AcpEngine(
      route,
      { ...spec, command: process.execPath, args: [FIXTURE, '--record', recordPath] },
      { findExecutable: path => path },
    ),
  })
  const toolEntered = Promise.withResolvers()
  const releaseTool = Promise.withResolvers()
  ctx.tools.register({
    name: 'message_bot',
    description: 'Message another Bot',
    parameters: { type: 'object', properties: { to: { type: 'string' }, message: { type: 'string' } } },
    output,
    async execute() {
      toolEntered.resolve()
      await releaseTool.promise
      return 'delivered to Chief'
    },
  })

  send(agent, 'call-tool-stall')
  await toolEntered.promise
  // User interjects while the bridged MCP tool is running: Step 2 claims the
  // steer while the ACP turn is suspended and would otherwise hang forever if
  // the steer were parked in `live.queue`.
  agent.steer(createUserMessage({ content: [{ type: 'text', text: 'stop checking alpha' }], source: { kind: 'user' } }))
  releaseTool.resolve()
  await Promise.race([agent.whenIdle(), new Promise((_, reject) => setTimeout(() => reject(new Error('steered suspended ACP turn hung')), 5_000))])

  const recordedPrompts = (existsSync(recordPath) ? readFileSync(recordPath, 'utf8') : '')
    .split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(call => call.method === 'session/prompt')
  assert.equal(recordedPrompts.length, 2, 'suspended ACP turn must cancel and immediately send the user steer as prompt #2')
  const secondPromptText = (recordedPrompts[1]?.params?.prompt ?? []).map(block => block.text ?? '').join('\n')
  assert.match(secondPromptText, /stop checking alpha/)
  assert.match(secondPromptText, /delivered to Chief/)
  const end = agent.session.snapshotEvents().filter(event => event.type === 'turn/end').at(-1)
  assert.equal(end?.data?.reason?.kind, 'completed')
})

test('local ACP Bot: a chained loopback tool call fired before session/cancel lands is refused instead of entering the replacement turn', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-acp-chain-cancel-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const recordPath = join(dir, 'calls.jsonl')
  const { ctx, agent } = await bootLocalSteerLoop(t, {
    provider: 'local-acp-fake',
    customAgents: [{ id: 'fake', name: 'Fake ACP', command: 'x', args: [] }],
    spawnEngine: (_kind, route, spec) => new AcpEngine(
      route,
      { ...spec, command: process.execPath, args: [FIXTURE, '--record', recordPath] },
      { findExecutable: path => path },
    ),
  })
  const toolEntered = Promise.withResolvers()
  const releaseTool = Promise.withResolvers()
  let messageBotCalls = 0
  let showViewCalls = 0
  ctx.tools.register({
    name: 'message_bot',
    description: 'Message another Bot',
    parameters: { type: 'object', properties: { to: { type: 'string' }, message: { type: 'string' } } },
    output,
    async execute() {
      messageBotCalls += 1
      toolEntered.resolve()
      await releaseTool.promise
      return 'delivered to Chief'
    },
  })
  ctx.tools.register({
    name: 'show_view',
    description: 'Show a view card',
    parameters: { type: 'object', properties: { view: { type: 'object' } } },
    output,
    async execute() {
      showViewCalls += 1
      return 'View shown.'
    },
  })

  // The CLI blocks on `message_bot`; when the user steers, the interrupt cancels
  // the turn. The CLI's first tool result and the cancel travel on different
  // channels, so it fires a chained `show_view` from the dead turn before the
  // cancel lands: that call must be refused at the loopback, never admitted as
  // a DSH tool call of the replacement turn.
  send(agent, 'call-tool-chain-after-cancel')
  await toolEntered.promise
  agent.steer(createUserMessage({ content: [{ type: 'text', text: 'stop and replan' }], source: { kind: 'user' } }))
  // DSH completes the step before claiming the steer, so the CLI necessarily
  // receives its first tool result with the replacement input already waiting:
  // it fires the chained call inside the cancel window, exactly the race a real
  // CLI hits when its result lands before session/cancel is noticed.
  releaseTool.resolve()
  await Promise.race([agent.whenIdle(), new Promise((_, reject) => setTimeout(() => reject(new Error('steered chained-call ACP turn hung')), 8_000))])

  assert.equal(showViewCalls, 0, 'a chained loopback call of the cancelled turn must never reach DSH')
  const verdict = (existsSync(recordPath) ? readFileSync(recordPath, 'utf8') : '')
    .split('\n').filter(Boolean).map(line => JSON.parse(line)).find(entry => entry.method === 'verdict')?.params?.chain
  assert.match(verdict ?? '', /^chain refused: /, 'the chained call must be refused at the loopback')
  assert.match(verdict ?? '', /belongs to the cancelled turn/, 'the refusal must tell the CLI why its chained call was not run')
  const recorded = (existsSync(recordPath) ? readFileSync(recordPath, 'utf8') : '')
    .split('\n').filter(Boolean).map(line => JSON.parse(line))
  assert.ok(recorded.some(entry => entry.method === 'session/cancel'), 'the interrupt must cancel the stale ACP turn')
  const recordedPrompts = recorded.filter(call => call.method === 'session/prompt')
  assert.equal(recordedPrompts.length, 2, 'the user steer still becomes replacement prompt #2')
  assert.match((recordedPrompts[1]?.params?.prompt ?? []).map(block => block.text ?? '').join('\n'), /stop and replan/)
  const end = agent.session.snapshotEvents().filter(event => event.type === 'turn/end').at(-1)
  assert.equal(end?.data?.reason?.kind, 'completed')
})

test('local Claude Bot: user steer immediately interrupts a stalled turn and delivers the next prompt cleanly', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-claude-steer-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const stdinPath = join(dir, 'stdin.jsonl')
  const { agent, rt } = await bootLocalSteerLoop(t, {
    provider: 'local-claude-code',
    spawnEngine: (_kind, route, spec) => new ClaudeEngine(
      route,
      { ...spec, command: process.execPath, args: [CLAUDE_FIXTURE, '--record-stdin', stdinPath] },
      { findExecutable: path => path },
    ),
  })
  const stdinLines = () => (existsSync(stdinPath) ? readFileSync(stdinPath, 'utf8') : '')
    .split('\n').filter(Boolean).map(line => JSON.parse(line))

  send(agent, 'stall-claude-tool')
  for (let i = 0; i < 300 && !stdinLines().some(line => line.type === 'user'); i++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(stdinLines().filter(line => line.type === 'user').length, 1)

  agent.steer(createUserMessage({ content: [{ type: 'text', text: 'need stable build' }], source: { kind: 'user' } }))
  await Promise.race([agent.whenIdle(), new Promise((_, reject) => setTimeout(() => reject(new Error('steer did not cut stalled Claude turn')), 5_000))])

  assert.equal(rt.steerCutMarks, 1)
  assert.ok(stdinLines().some(line => line.type === 'control_request' && line.request?.subtype === 'interrupt'))
  assert.match(texts(agent), /ok: need stable build/)
  assert.equal(agent.session.snapshotEvents().filter(event => event.type === 'turn/end').at(-1)?.data?.reason?.kind, 'completed')
})

test('local Codex Bot: user steer immediately interrupts a held turn and starts the steered turn cleanly', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-codex-steer-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const recordPath = join(dir, 'calls.jsonl')
  const { agent, rt } = await bootLocalSteerLoop(t, {
    provider: 'local-codex-cli',
    spawnEngine: (_kind, route, spec) => new CodexEngine(
      route,
      { ...spec, command: process.execPath, args: [CODEX_FIXTURE, '--folder-handoff', '--record', recordPath] },
      { findExecutable: path => path },
    ),
  })
  const calls = () => (existsSync(recordPath) ? readFileSync(recordPath, 'utf8') : '')
    .split('\n').filter(Boolean).map(line => JSON.parse(line))

  send(agent, 'hold')
  for (let i = 0; i < 300 && !calls().some(call => call.method === 'turn/start'); i++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(calls().filter(call => call.method === 'turn/start').length, 1)

  agent.steer(createUserMessage({ content: [{ type: 'text', text: 'need stable build' }], source: { kind: 'user' } }))
  await Promise.race([agent.whenIdle(), new Promise((_, reject) => setTimeout(() => reject(new Error('steer did not cut held Codex turn')), 5_000))])

  assert.equal(rt.steerCutMarks, 1)
  assert.ok(calls().some(call => call.method === 'turn/interrupt'))
  assert.match(texts(agent), /need stable build/)
  assert.equal(agent.session.snapshotEvents().filter(event => event.type === 'turn/end').at(-1)?.data?.reason?.kind, 'completed')
})

test('local ACP Bot: aborting before dispatch during cancel-ack wait rolls back handed cursor so no steer is dropped', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-acp-rollback-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const records = {}
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  const adapter = makeAdapter(ctx, records, {
    spawnEngine: (_kind, route, spec) => new AcpEngine(
      route,
      { ...spec, command: process.execPath, args: [FIXTURE, '--no-cancel-ack'] },
      { findExecutable: path => path, cancelAckTimeoutMs: 10_000 },
    ),
  })
  t.after(async () => {
    await adapter.dispose()
    await ctx.fiber.dispose()
  })
  const collect = async (stream) => {
    let text = ''
    let finish
    for await (const chunk of stream) {
      if (chunk.type === 'text-delta') text += chunk.text
      else if (chunk.type === 'finish') finish = chunk.reason
    }
    return { text, finish }
  }
  const msg = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
  const m0 = msg('m0', 'warm up')
  assert.equal((await collect(adapter.stream({ provider: 'local-acp-fake', model: 'default', sessionId: 's-rb', messages: [m0] }))).finish?.kind, 'stop')

  const c1 = new AbortController()
  const m1 = msg('m1', 'hang')
  const s1 = collect(adapter.stream({ provider: 'local-acp-fake', model: 'default', sessionId: 's-rb', messages: [m0, m1], signal: c1.signal }))
  for (let i = 0; i < 300 && !adapter.live.get('s-rb')?.engineSession?.running; i++) await new Promise(resolve => setTimeout(resolve, 10))
  c1.abort()
  assert.equal((await s1).finish?.kind, 'aborted')
  assert.equal(records['s-rb'].handedId, 'm1')

  // Second turn blocks inside waitForPrompt (no cancel ack) and is aborted
  // before session/prompt ever dispatches: handedId must roll back to m1.
  const c2 = new AbortController()
  const m2 = msg('m2', 'first steer')
  const s2 = collect(adapter.stream({ provider: 'local-acp-fake', model: 'default', sessionId: 's-rb', messages: [m0, m1, m2], signal: c2.signal }))
  await new Promise(resolve => setTimeout(resolve, 30))
  c2.abort()
  assert.equal((await s2).finish?.kind, 'aborted')
  assert.equal(records['s-rb'].handedId, 'm1', 'un-dispatched steer must roll back handedId so the next turn still delivers it')
})

test('local ACP Bot: cancel-ack timeout isolates the next turn so late updates and permissions from the old peer cannot leak', async (t) => {
  const records = {}
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  const adapter = makeAdapter(ctx, records, {
    spawnEngine: (_kind, route, spec) => new AcpEngine(
      route,
      { ...spec, command: process.execPath, args: [FIXTURE, '--no-cancel-ack'] },
      { findExecutable: path => path, cancelAckTimeoutMs: 20 },
    ),
  })
  t.after(async () => {
    await adapter.dispose()
    await ctx.fiber.dispose()
  })
  const collect = async (stream) => {
    let text = ''
    let finish
    const calls = []
    for await (const chunk of stream) {
      if (chunk.type === 'text-delta') text += chunk.text
      else if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') calls.push(chunk.block)
      else if (chunk.type === 'finish') finish = chunk.reason
    }
    return { text, finish, calls }
  }
  const msg = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
  const m0 = msg('m0', 'warm up')
  assert.equal((await collect(adapter.stream({ provider: 'local-acp-fake', model: 'default', sessionId: 's-iso', messages: [m0] }))).finish?.kind, 'stop')

  const engine = adapter.engine('local-acp-fake')
  const oldPeer = engine.peer
  const oldSessionId = records['s-iso'].cliSessionId
  const c1 = new AbortController()
  const m1 = msg('m1', 'hang')
  const s1 = collect(adapter.stream({ provider: 'local-acp-fake', model: 'default', sessionId: 's-iso', messages: [m0, m1], signal: c1.signal }))
  for (let i = 0; i < 300 && !adapter.live.get('s-iso')?.engineSession?.running; i++) await new Promise(resolve => setTimeout(resolve, 10))
  c1.abort()
  assert.equal((await s1).finish?.kind, 'aborted')

  // Next turn times out waiting for cancel ack on the old session, isolates onto
  // a fresh recovery worker, and completes cleanly.
  const m2 = msg('m2', 'fresh steer')
  const s2 = collect(adapter.stream({ provider: 'local-acp-fake', model: 'default', sessionId: 's-iso', messages: [m0, m1, m2] }))
  // Inject a late update and late permission request on the old wedged peer.
  oldPeer.notificationHandler?.('session/update', {
    sessionId: oldSessionId,
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'STALE_LEAK' } },
  })
  const permRes = await oldPeer.requestHandler?.('session/request_permission', {
    sessionId: oldSessionId,
    toolCall: { toolCallId: 'stale-perm', title: 'bash', kind: 'execute' },
    options: [{ optionId: 'allow-once', kind: 'allow_once', name: 'Allow' }],
  }).catch(() => ({ rejected: true }))
  const r2 = await s2
  assert.equal(r2.finish?.kind, 'stop')
  assert.equal(r2.text, 'ok: fresh steer')
  assert.doesNotMatch(r2.text, /STALE_LEAK/)
  assert.equal(r2.calls.length, 0)
  assert.ok(permRes?.outcome?.outcome === 'cancelled' || permRes?.rejected === true)
})

test('local Codex Bot: aborting after turn/start reaches the wire marks the steer handed and does not duplicate it', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-codex-wire-abort-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const records = {}
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  const adapter = makeAdapter(ctx, records, {
    spawnEngine: (_kind, route, spec) => new CodexEngine(
      route,
      { ...spec, command: process.execPath, args: [CODEX_FIXTURE, '--folder-handoff'] },
      { findExecutable: path => path },
    ),
  })
  t.after(async () => {
    await adapter.dispose()
    await ctx.fiber.dispose()
  })
  const collect = async (stream) => {
    let text = ''
    let finish
    for await (const chunk of stream) {
      if (chunk.type === 'text-delta') text += chunk.text
      else if (chunk.type === 'finish') finish = chunk.reason
    }
    return { text, finish }
  }
  const msg = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
  const m0 = msg('m0', 'warm up')
  assert.equal((await collect(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 's-cx', messages: [m0] }))).finish?.kind, 'stop')

  const engine = adapter.live.get('s-cx').engine
  const origRequest = engine.peer.request.bind(engine.peer)
  let releaseReply
  const sentOnWire = Promise.withResolvers()
  let intercepted = false
  engine.peer.request = (method, params, opts) => {
    if (method === 'turn/start' && !intercepted) {
      intercepted = true
      const real = origRequest(method, params, opts)
      // Simulate `turn/started` arriving while `turn/start` RPC reply is still pending.
      engine.onNotice('turn/started', { threadId: params.threadId, turn: { id: 'turn-in-flight' } })
      sentOnWire.resolve()
      return new Promise((resolve, reject) => {
        releaseReply = () => real.then(resolve, reject)
      })
    }
    return origRequest(method, params, opts)
  }

  const c1 = new AbortController()
  const m1 = msg('m1', 'hold first steer')
  const s1 = collect(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 's-cx', messages: [m0, m1], signal: c1.signal }))
  await sentOnWire.promise
  c1.abort()
  releaseReply?.()
  assert.equal((await s1).finish?.kind, 'aborted')
  assert.equal(records['s-cx'].handedId, 'm1', 'already-sent Codex steer must stay marked handed so Turn 2 never duplicates it')

  const m2 = msg('m2', 'second steer only')
  const r2 = await collect(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 's-cx', messages: [m0, m1, m2] }))
  assert.equal(r2.finish?.kind, 'stop')
  assert.match(r2.text, /ok: second steer only/)
  assert.doesNotMatch(r2.text, /hold first steer/)
})

test('local Codex Bot: interrupt timeout recovers seamlessly on a fresh process and delivers the steer without failing', async (t) => {
  const records = {}
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  const adapter = makeAdapter(ctx, records, {
    spawnEngine: (_kind, route, spec) => new CodexEngine(
      route,
      // Without --folder-handoff, fake-codex replies {} to turn/interrupt and
      // never emits turn/completed, triggering the cancel-ack timeout path.
      { ...spec, command: process.execPath, args: [CODEX_FIXTURE] },
      { findExecutable: path => path, cancelAckTimeoutMs: 25 },
    ),
  })
  t.after(async () => {
    await adapter.dispose()
    await ctx.fiber.dispose()
  })
  const collect = async (stream) => {
    let text = ''
    let finish
    for await (const chunk of stream) {
      if (chunk.type === 'text-delta') text += chunk.text
      else if (chunk.type === 'finish') finish = chunk.reason
    }
    return { text, finish }
  }
  const msg = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
  const m0 = msg('m0', 'warm up')
  assert.equal((await collect(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 's-cx-to', messages: [m0] }))).finish?.kind, 'stop')
  const firstChild = adapter.live.get('s-cx-to').engine.child

  const c1 = new AbortController()
  const m1 = msg('m1', 'hold')
  const s1 = collect(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 's-cx-to', messages: [m0, m1], signal: c1.signal }))
  for (let i = 0; i < 300 && adapter.live.get('s-cx-to')?.engineSession?.turnId === undefined; i++) await new Promise(resolve => setTimeout(resolve, 10))
  c1.abort()
  assert.equal((await s1).finish?.kind, 'aborted')

  // Next steer hits interrupt-ack timeout, recovers onto a fresh Codex process
  // resuming the thread, and delivers cleanly without surfacing an error.
  const m2 = msg('m2', 'recovered steer')
  const r2 = await collect(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 's-cx-to', messages: [m0, m1, m2] }))
  assert.equal(r2.finish?.kind, 'stop')
  assert.match(r2.text, /ok: recovered steer/)
  assert.notEqual(adapter.live.get('s-cx-to').engine.child, firstChild)
})

test('local ACP Bot: secret card answer folds into the suspended request_secret call instead of emitting a stale waiting reply', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-acp-secret-card-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const recordPath = join(dir, 'calls.jsonl')
  const { ctx, agent } = await bootLocalSteerLoop(t, {
    provider: 'local-acp-fake',
    customAgents: [{ id: 'fake', name: 'Fake ACP', command: 'x', args: [] }],
    spawnEngine: (_kind, route, spec) => new AcpEngine(
      route,
      { ...spec, command: process.execPath, args: [FIXTURE, '--record', recordPath] },
      { findExecutable: path => path },
    ),
  })
  let capturedCallId
  ctx.tools.register({
    name: 'request_secret',
    description: 'Ask the user for a secret through a secure card',
    parameters: { type: 'object', properties: { name: { type: 'string' }, purpose: { type: 'string' }, delivery: { type: 'string' } } },
    output,
    async execute(args, exec) {
      capturedCallId = exec.callId
      exec.concludeTurn()
      return `The card asking the user for ${args.name} is on screen. A note arrives when the user saves or cancels; you will not see the value.`
    },
  })

  send(agent, 'call-card:request_secret')
  await waitForIdle(ctx, agent)
  assert.ok(capturedCallId)
  assert.match(texts(agent), /Opening request_secret card\./)
  assert.doesNotMatch(texts(agent), /STALE_WAIT/)

  agent.followup(createUserMessage({
    content: [{ type: 'text', text: '[Secret card]\nThe user provided PPIO_PARTNER_KEY in a private temporary file (0600): /tmp/ppio-partner.key' }],
    source: { kind: SOURCE_KIND, role: 'secret', callId: capturedCallId },
  }))
  await waitForIdle(ctx, agent)

  const recordedPrompts = (existsSync(recordPath) ? readFileSync(recordPath, 'utf8') : '')
    .split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(call => call.method === 'session/prompt')
  assert.equal(recordedPrompts.length, 1, 'secret card answer must resolve the suspended MCP call without a stale wrap-up or queued second prompt')
  const allText = texts(agent)
  assert.doesNotMatch(allText, /STALE_WAIT/, 'CLI must never emit a stale "card is on screen" reply after the user already saved the secret')
  assert.match(allText, /CARD_CONTINUED:[\s\S]*\/tmp\/ppio-partner\.key/)
})

test('local ACP Bot: ask_user answer folds into the suspended ask_user call via callId without a stale waiting reply', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-acp-ask-user-card-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const recordPath = join(dir, 'calls.jsonl')
  const { ctx, agent } = await bootLocalSteerLoop(t, {
    provider: 'local-acp-fake',
    customAgents: [{ id: 'fake', name: 'Fake ACP', command: 'x', args: [] }],
    spawnEngine: (_kind, route, spec) => new AcpEngine(
      route,
      { ...spec, command: process.execPath, args: [FIXTURE, '--record', recordPath] },
      { findExecutable: path => path },
    ),
  })
  let capturedCallId
  ctx.tools.register({
    name: 'ask_user',
    description: 'Ask the user a question through a card',
    parameters: { type: 'object', properties: { questions: { type: 'array' } } },
    output,
    async execute(_args, exec) {
      capturedCallId = exec.callId
      exec.concludeTurn()
      return 'The question is on screen. The user\'s answer arrives as their next message.'
    },
  })

  send(agent, 'call-card:ask_user')
  await waitForIdle(ctx, agent)
  assert.ok(capturedCallId)

  agent.followup(createUserMessage({
    content: [{ type: 'text', text: 'The user answered your question:\n- Pick one → A' }],
    source: { kind: REPLY_KIND, callId: capturedCallId, outcome: 'answered' },
  }))
  await waitForIdle(ctx, agent)

  const recordedPrompts = (existsSync(recordPath) ? readFileSync(recordPath, 'utf8') : '')
    .split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(call => call.method === 'session/prompt')
  assert.equal(recordedPrompts.length, 1)
  const allText = texts(agent)
  assert.doesNotMatch(allText, /STALE_WAIT/)
  assert.match(allText, /CARD_CONTINUED:[\s\S]*Pick one → A/)
})

test('local ACP Bot: image-bearing user reply after request_secret cancels cleanly and forwards the image without a stale reply', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-acp-card-img-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const recordPath = join(home, 'calls.jsonl')
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  ctx.plugin(LocalAttachmentStore, { dshHome: home })
  const adapter = makeAdapter(ctx, {}, {
    spawnEngine: (_kind, route, spec) => new AcpEngine(
      route,
      { ...spec, command: process.execPath, args: [FIXTURE, '--record', recordPath] },
      { findExecutable: path => path },
    ),
  })
  ctx.llm.registerAdapter(['local-acp-fake'], adapter)
  await mountAgentLoopTestHarness(ctx)
  t.after(async () => {
    await adapter.dispose()
    await ctx.fiber.dispose()
  })
  ctx.tools.register({
    name: 'request_secret',
    description: 'Ask the user for a secret through a secure card',
    parameters: { type: 'object', properties: { name: { type: 'string' }, purpose: { type: 'string' }, delivery: { type: 'string' } } },
    output,
    async execute(args, exec) {
      exec.concludeTurn()
      return `The card asking the user for ${args.name} is on screen. A note arrives when the user saves or cancels; you will not see the value.`
    },
  })
  const agent = await ctx.agentLoop.create(SessionId('s-card-img'), { provider: 'local-acp-fake', model: 'default' })

  send(agent, 'call-card:request_secret')
  await waitForIdle(ctx, agent)

  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==', 'base64')
  const ref = await ctx.get('attachments').saveImage({ mediaType: 'image/png', data: png, name: 'screenshot.png' })
  const stored = await ctx.get('attachments').readImage(ref)
  const expectedBase64 = Buffer.from(stored.data).toString('base64')

  agent.followup(createUserMessage({
    content: [{ type: 'text', text: 'check this error screenshot instead' }, { type: 'image', attachment: ref }],
    source: { kind: 'user' },
  }))
  await waitForIdle(ctx, agent)

  const allText = texts(agent)
  assert.doesNotMatch(allText, /STALE_WAIT/, 'interrupting a suspended card with an image message must not leak a stale waiting reply')
  assert.match(allText, new RegExp(`"mimeType":"${stored.ref.mediaType}","data":"${expectedBase64}"`))
})

test('local Claude Bot: secret card answer folds into the suspended request_secret call without a stale waiting reply', async (t) => {
  const { ctx, agent } = await bootLocalSteerLoop(t, {
    provider: 'local-claude-code',
    spawnEngine: (_kind, route, spec) => new ClaudeEngine(
      route,
      { ...spec, command: process.execPath, args: [CLAUDE_FIXTURE, '--drop-mid-tool-input'] },
      { findExecutable: path => path },
    ),
  })
  let capturedCallId
  ctx.tools.register({
    name: 'request_secret',
    description: 'Ask the user for a secret through a secure card',
    parameters: { type: 'object', properties: { name: { type: 'string' }, purpose: { type: 'string' }, delivery: { type: 'string' } } },
    output,
    async execute(args, exec) {
      capturedCallId = exec.callId
      exec.concludeTurn()
      return `The card asking the user for ${args.name} is on screen. A note arrives when the user saves or cancels; you will not see the value.`
    },
  })

  send(agent, 'call-secret-card')
  await waitForIdle(ctx, agent)
  assert.ok(capturedCallId)

  agent.followup(createUserMessage({
    content: [{ type: 'text', text: '[Secret card]\nThe user provided PPIO_PARTNER_KEY in a private temporary file (0600): /tmp/claude-ppio.key' }],
    source: { kind: SOURCE_KIND, role: 'secret', callId: capturedCallId },
  }))
  await waitForIdle(ctx, agent)

  const allText = texts(agent)
  assert.doesNotMatch(allText, /STALE_WAIT/)
  assert.match(allText, /CARD_CONTINUED:[\s\S]*\/tmp\/claude-ppio\.key/)
})

test('local ACP Bot: plain text user steer during non-concluding show_view still cancels immediately instead of folding', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-acp-show-view-steer-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const recordPath = join(dir, 'calls.jsonl')
  const { ctx, agent } = await bootLocalSteerLoop(t, {
    provider: 'local-acp-fake',
    customAgents: [{ id: 'fake', name: 'Fake ACP', command: 'x', args: [] }],
    spawnEngine: (_kind, route, spec) => new AcpEngine(
      route,
      { ...spec, command: process.execPath, args: [FIXTURE, '--record', recordPath] },
      { findExecutable: path => path },
    ),
  })
  const toolEntered = Promise.withResolvers()
  const releaseTool = Promise.withResolvers()
  ctx.tools.register({
    name: 'show_view',
    description: 'Show a display-only view',
    parameters: { type: 'object', properties: { view: { type: 'object' } } },
    output,
    async execute() {
      toolEntered.resolve()
      await releaseTool.promise
      return 'View shown.'
    },
  })

  send(agent, 'call-show-view-stall')
  await toolEntered.promise
  agent.steer(createUserMessage({ content: [{ type: 'text', text: 'stop immediately' }], source: { kind: 'user' } }))
  releaseTool.resolve()
  await Promise.race([agent.whenIdle(), new Promise((_, reject) => setTimeout(() => reject(new Error('plain steer during display-only show_view hung')), 5_000))])

  const recordedPrompts = (existsSync(recordPath) ? readFileSync(recordPath, 'utf8') : '')
    .split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(call => call.method === 'session/prompt')
  assert.equal(recordedPrompts.length, 2, 'plain user steer on non-concluding show_view must interrupt and start prompt #2')
  const secondPromptText = (recordedPrompts[1]?.params?.prompt ?? []).map(block => block.text ?? '').join('\n')
  assert.match(secondPromptText, /stop immediately/)
  assert.match(secondPromptText, /View shown\./)
})

test('local ACP Bot: multiple ask_user cards route each callId answer to its own call and never fall back from an errored callId', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-acp-two-cards-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const records = {}
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  const adapter = makeAdapter(ctx, records, {
    spawnEngine: (_kind, route, spec) => new AcpEngine(
      route,
      { ...spec, command: process.execPath, args: [FIXTURE] },
      { findExecutable: path => path },
    ),
  })
  t.after(async () => {
    await adapter.dispose()
    await ctx.fiber.dispose()
  })
  const collect = async (stream) => {
    let text = ''
    let finish
    const calls = []
    for await (const chunk of stream) {
      if (chunk.type === 'text-delta') text += chunk.text
      else if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') calls.push(chunk.block)
      else if (chunk.type === 'finish') finish = chunk.reason
    }
    return { text, finish, calls }
  }
  const userMsg = (id, text, source = { kind: 'user' }) => ({ id, role: 'user', content: [{ type: 'text', text }], source })
  const toolMsg = (id, toolCallId, text, isError = false) => ({ id, role: 'tool', toolCallId, content: [{ type: 'text', text }], isError })

  // Case 1: two succeeding ask_user cards receive distinct callId answers in one delta.
  const m1 = userMsg('m1', 'call-two-ask-cards')
  const first = await collect(adapter.stream({ provider: 'local-acp-fake', model: 'default', sessionId: 's-two-ok', messages: [m1] }))
  assert.equal(first.finish?.kind, 'tool-calls')
  assert.equal(first.calls.length, 2)
  const askCall1 = first.calls.find(call => JSON.parse(call.arguments).questions?.[0]?.question === 'First?')
  const askCall2 = first.calls.find(call => JSON.parse(call.arguments).questions?.[0]?.question === 'Second?')
  assert.ok(askCall1 && askCall2)
  const second = await collect(adapter.stream({
    provider: 'local-acp-fake',
    model: 'default',
    sessionId: 's-two-ok',
    messages: [
      m1,
      toolMsg('t1', askCall1.id, 'First card on screen'),
      toolMsg('t2', askCall2.id, 'Second card on screen'),
      userMsg('a1', 'Answer-1', { kind: REPLY_KIND, callId: askCall1.id, outcome: 'answered' }),
      userMsg('a2', 'Answer-2', { kind: REPLY_KIND, callId: askCall2.id, outcome: 'answered' }),
    ],
  }))
  assert.equal(second.finish?.kind, 'stop')
  assert.match(second.text, /c1=First card on screen[\s\S]*Answer-1 \|\| c2=Second card on screen[\s\S]*Answer-2/)

  // Case 2: call 1 errored while call 2 succeeded; an answer naming call 1's callId
  // must NOT fall back onto call 2, and stays in remaining instead.
  const m2 = userMsg('m2', 'call-two-ask-cards')
  const third = await collect(adapter.stream({ provider: 'local-acp-fake', model: 'default', sessionId: 's-two-err', messages: [m2] }))
  assert.equal(third.finish?.kind, 'tool-calls')
  assert.equal(third.calls.length, 2)
  const errCall1 = third.calls.find(call => JSON.parse(call.arguments).questions?.[0]?.question === 'First?')
  const okCall2 = third.calls.find(call => JSON.parse(call.arguments).questions?.[0]?.question === 'Second?')
  assert.ok(errCall1 && okCall2)
  const fourth = await collect(adapter.stream({
    provider: 'local-acp-fake',
    model: 'default',
    sessionId: 's-two-err',
    messages: [
      m2,
      toolMsg('t3', errCall1.id, 'card 1 failed', true),
      toolMsg('t4', okCall2.id, 'Second card on screen', false),
      userMsg('a3', 'Answer-for-failed-1', { kind: REPLY_KIND, callId: errCall1.id, outcome: 'answered' }),
    ],
  }))
  assert.equal(fourth.finish?.kind, 'stop')
  const [twoCardsPart, followUpPart = ''] = fourth.text.split('ok: ')
  assert.doesNotMatch(twoCardsPart, /Answer-for-failed-1/, 'answer targeting an errored callId must never be folded into another call')
  assert.match(followUpPart, /Answer-for-failed-1/, 'unmatched answer must continue through remaining input')
})

test('local Codex Bot: secret card answer folds into the suspended request_secret call without a stale waiting reply', async (t) => {
  const { ctx, agent } = await bootLocalSteerLoop(t, {
    provider: 'local-codex-cli',
    spawnEngine: (_kind, route, spec) => new CodexEngine(
      route,
      { ...spec, command: process.execPath, args: [CODEX_FIXTURE] },
      { findExecutable: path => path },
    ),
  })
  let capturedCallId
  ctx.tools.register({
    name: 'request_secret',
    description: 'Ask the user for a secret through a secure card',
    parameters: { type: 'object', properties: { name: { type: 'string' }, purpose: { type: 'string' }, delivery: { type: 'string' } } },
    output,
    async execute(args, exec) {
      capturedCallId = exec.callId
      exec.concludeTurn()
      return `The card asking the user for ${args.name} is on screen. A note arrives when the user saves or cancels; you will not see the value.`
    },
  })

  send(agent, 'call-secret-card')
  await waitForIdle(ctx, agent)
  assert.ok(capturedCallId)

  agent.followup(createUserMessage({
    content: [{ type: 'text', text: '[Secret card]\nThe user provided PPIO_PARTNER_KEY in a private temporary file (0600): /tmp/codex-ppio.key' }],
    source: { kind: SOURCE_KIND, role: 'secret', callId: capturedCallId },
  }))
  await waitForIdle(ctx, agent)

  const allText = texts(agent)
  assert.doesNotMatch(allText, /STALE_WAIT/)
  assert.match(allText, /CARD_CONTINUED:[\s\S]*\/tmp\/codex-ppio\.key/)
})

test('local ACP Bot: warm worker exit after folding a secret card answer reconnects once and preserves the answer', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-acp-card-exit-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const marker = join(dir, 'crashed-once')
  const { ctx, agent } = await bootLocalSteerLoop(t, {
    provider: 'local-acp-fake',
    customAgents: [{ id: 'fake', name: 'Fake ACP', command: 'x', args: [] }],
    spawnEngine: (_kind, route, spec) => new AcpEngine(
      route,
      { ...spec, command: process.execPath, args: [FIXTURE, `--crash-after-tool-once=${marker}`] },
      { findExecutable: path => path },
    ),
  })
  let capturedCallId
  ctx.tools.register({
    name: 'request_secret',
    description: 'Ask the user for a secret through a secure card',
    parameters: { type: 'object', properties: { name: { type: 'string' }, purpose: { type: 'string' }, delivery: { type: 'string' } } },
    output,
    async execute(args, exec) {
      capturedCallId = exec.callId
      exec.concludeTurn()
      return `The card asking the user for ${args.name} is on screen. A note arrives when the user saves or cancels; you will not see the value.`
    },
  })

  send(agent, 'call-card:request_secret exit-after-card-once')
  await waitForIdle(ctx, agent)
  assert.ok(capturedCallId)

  agent.followup(createUserMessage({
    content: [{ type: 'text', text: '[Secret card]\nThe user provided PPIO_PARTNER_KEY in a private temporary file (0600): /tmp/retry-ppio.key' }],
    source: { kind: SOURCE_KIND, role: 'secret', callId: capturedCallId },
  }))
  await waitForIdle(ctx, agent)

  const allText = texts(agent)
  assert.match(allText, /resumed after tool crash:[\s\S]*\/tmp\/retry-ppio\.key/)
  assert.equal(agent.session.snapshotEvents().filter(event => event.type === 'turn/end').at(-1)?.data?.reason?.kind, 'completed')
})

test('local ACP Bot: two request_secret cards route strictly by callId and refuse to guess when callId is absent', async (t) => {
  const records = {}
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  const adapter = makeAdapter(ctx, records, {
    spawnEngine: (_kind, route, spec) => new AcpEngine(
      route,
      { ...spec, command: process.execPath, args: [FIXTURE] },
      { findExecutable: path => path },
    ),
  })
  t.after(async () => {
    await adapter.dispose()
    await ctx.fiber.dispose()
  })
  const collect = async (stream) => {
    let text = ''
    let finish
    const calls = []
    for await (const chunk of stream) {
      if (chunk.type === 'text-delta') text += chunk.text
      else if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') calls.push(chunk.block)
      else if (chunk.type === 'finish') finish = chunk.reason
    }
    return { text, finish, calls }
  }
  const userMsg = (id, text, source = { kind: 'user' }) => ({ id, role: 'user', content: [{ type: 'text', text }], source })
  const toolMsg = (id, toolCallId, text) => ({ id, role: 'tool', toolCallId, content: [{ type: 'text', text }], isError: false })

  // Case 1: answering card #2 first with its explicit callId folds ONLY into call #2.
  const m1 = userMsg('m1', 'call-two-secret-cards')
  const first = await collect(adapter.stream({ provider: 'local-acp-fake', model: 'default', sessionId: 's-sec-id', messages: [m1] }))
  assert.equal(first.finish?.kind, 'tool-calls')
  assert.equal(first.calls.length, 2)
  const secCall1 = first.calls.find(call => JSON.parse(call.arguments).name === 'KEY_ONE')
  const secCall2 = first.calls.find(call => JSON.parse(call.arguments).name === 'KEY_TWO')
  assert.ok(secCall1 && secCall2)
  const second = await collect(adapter.stream({
    provider: 'local-acp-fake',
    model: 'default',
    sessionId: 's-sec-id',
    messages: [
      m1,
      toolMsg('t1', secCall1.id, 'The card asking the user for KEY_ONE is on screen.'),
      toolMsg('t2', secCall2.id, 'The card asking the user for KEY_TWO is on screen.'),
      userMsg('a2', '[Secret card]\nProvided KEY_TWO at /tmp/k2', { kind: SOURCE_KIND, role: 'secret', callId: secCall2.id }),
    ],
  }))
  assert.equal(second.finish?.kind, 'stop')
  const [s1Part, s2Part = ''] = second.text.split(' || ')
  assert.doesNotMatch(s1Part, /\/tmp\/k2/, 'card #2 secret must never fold into card #1')
  assert.match(s2Part, /KEY_TWO[\s\S]*\/tmp\/k2/)

  // Case 2: without callId, two same-role cards in one batch are ambiguous and must not fold into card #1.
  const m2 = userMsg('m2', 'call-two-secret-cards')
  const third = await collect(adapter.stream({ provider: 'local-acp-fake', model: 'default', sessionId: 's-sec-ambig', messages: [m2] }))
  assert.equal(third.finish?.kind, 'tool-calls')
  assert.equal(third.calls.length, 2)
  const ambigCall1 = third.calls.find(call => JSON.parse(call.arguments).name === 'KEY_ONE')
  const ambigCall2 = third.calls.find(call => JSON.parse(call.arguments).name === 'KEY_TWO')
  assert.ok(ambigCall1 && ambigCall2)
  const fourth = await collect(adapter.stream({
    provider: 'local-acp-fake',
    model: 'default',
    sessionId: 's-sec-ambig',
    messages: [
      m2,
      toolMsg('t3', ambigCall1.id, 'The card asking the user for KEY_ONE is on screen.'),
      toolMsg('t4', ambigCall2.id, 'The card asking the user for KEY_TWO is on screen.'),
      userMsg('a3', '[Secret card]\nProvided KEY_TWO at /tmp/k2-ambig', { kind: SOURCE_KIND, role: 'secret' }),
    ],
  }))
  assert.equal(fourth.finish?.kind, 'stop')
  const [twoSecretsPart, followUpPart = ''] = fourth.text.split('ok: ')
  assert.doesNotMatch(twoSecretsPart, /\/tmp\/k2-ambig/, 'ambiguous secret note without callId must not guess card #1')
  assert.match(followUpPart, /\/tmp\/k2-ambig/)
})

test('local ACP Bot: an unrelated still-open MCP call never steals a callId card answer or a plain human steer', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-acp-open-call-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const recordPath = join(dir, 'calls.jsonl')
  const records = {}
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  const adapter = makeAdapter(ctx, records, {
    spawnEngine: (_kind, route, spec) => new AcpEngine(
      route,
      { ...spec, command: process.execPath, args: [FIXTURE, '--record', recordPath] },
      { findExecutable: path => path },
    ),
  })
  t.after(async () => {
    await adapter.dispose()
    await ctx.fiber.dispose()
  })
  const collect = async (stream) => {
    let text = ''
    let finish
    const calls = []
    for await (const chunk of stream) {
      if (chunk.type === 'text-delta') text += chunk.text
      else if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') calls.push(chunk.block)
      else if (chunk.type === 'finish') finish = chunk.reason
    }
    return { text, finish, calls }
  }
  const userMsg = (id, text, source = { kind: 'user' }) => ({ id, role: 'user', content: [{ type: 'text', text }], source })
  const toolMsg = (id, toolCallId, text) => ({ id, role: 'tool', toolCallId, content: [{ type: 'text', text }], isError: false })

  // Case 1: call B (ask_user) returns in delta alongside its callId answer while
  // an unrelated MCP call A is still open in live.pending; A must NOT steal B's answer.
  const m1 = userMsg('m1', 'call-card:ask_user')
  const first = await collect(adapter.stream({ provider: 'local-acp-fake', model: 'default', sessionId: 's-open-card', messages: [m1] }))
  assert.equal(first.finish?.kind, 'tool-calls')
  const live1 = adapter.live.get('s-open-card')
  const stolenByOpen = []
  live1.pending.set('other-open-call', { name: 'message_bot', resolve: res => stolenByOpen.push(res) })
  const second = await collect(adapter.stream({
    provider: 'local-acp-fake',
    model: 'default',
    sessionId: 's-open-card',
    messages: [
      m1,
      toolMsg('t1', first.calls[0].id, 'The question is on screen.'),
      userMsg('a1', 'Picked B', { kind: REPLY_KIND, callId: first.calls[0].id, outcome: 'answered' }),
    ],
  }))
  assert.equal(second.finish?.kind, 'stop')
  assert.equal(stolenByOpen.length, 0, 'unrelated open MCP call must not steal a card answer targeting a resolved callId')
  assert.match(second.text, /CARD_CONTINUED:[\s\S]*Picked B/)

  // Case 2: plain human ACP steer while another MCP call is still open must NOT be
  // swallowed by openCall; ACP must cancel the suspended turn and answer the steer.
  const m2 = userMsg('m2', 'call-show-view-stall')
  const third = await collect(adapter.stream({ provider: 'local-acp-fake', model: 'default', sessionId: 's-open-steer', messages: [m2] }))
  assert.equal(third.finish?.kind, 'tool-calls')
  const live2 = adapter.live.get('s-open-steer')
  const openSteerResolutions = []
  live2.pending.set('other-open-call', { name: 'message_bot', resolve: res => openSteerResolutions.push(res) })
  const fourth = await collect(adapter.stream({
    provider: 'local-acp-fake',
    model: 'default',
    sessionId: 's-open-steer',
    messages: [
      m2,
      toolMsg('t2', third.calls[0].id, 'View shown.'),
      userMsg('u2', 'abort and pivot now', { kind: 'user' }),
    ],
  }))
  assert.equal(fourth.finish?.kind, 'stop')
  assert.deepEqual(openSteerResolutions, [{ text: 'interrupted by user', isError: true }], 'plain human ACP steer must interrupt instead of being fed as a tool answer to an open MCP call')
  const recordedPrompts = (existsSync(recordPath) ? readFileSync(recordPath, 'utf8') : '')
    .split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(call => call.method === 'session/prompt')
  const lastPromptText = (recordedPrompts.at(-1)?.params?.prompt ?? []).map(block => block.text ?? '').join('\n')
  assert.match(lastPromptText, /abort and pivot now/)
  assert.match(lastPromptText, /View shown\./)

  // Case 3: ambiguous secret note without callId while an unrelated MCP call is still
  // open must NEVER be swallowed by openCall.
  const m3 = userMsg('m3', 'call-two-secret-cards')
  const fifth = await collect(adapter.stream({ provider: 'local-acp-fake', model: 'default', sessionId: 's-open-ambig', messages: [m3] }))
  assert.equal(fifth.finish?.kind, 'tool-calls')
  const amb1 = fifth.calls.find(call => JSON.parse(call.arguments).name === 'KEY_ONE')
  const amb2 = fifth.calls.find(call => JSON.parse(call.arguments).name === 'KEY_TWO')
  const live3 = adapter.live.get('s-open-ambig')
  const stolenAmbig = []
  live3.pending.set('other-open-call', { name: 'message_bot', resolve: res => stolenAmbig.push(res) })
  const sixth = await collect(adapter.stream({
    provider: 'local-acp-fake',
    model: 'default',
    sessionId: 's-open-ambig',
    messages: [
      m3,
      toolMsg('t3', amb1.id, 'The card asking the user for KEY_ONE is on screen.'),
      toolMsg('t4', amb2.id, 'The card asking the user for KEY_TWO is on screen.'),
      userMsg('a3', '[Secret card]\nProvided KEY_TWO at /tmp/k2-open', { kind: SOURCE_KIND, role: 'secret' }),
    ],
  }))
  assert.equal(sixth.finish?.kind, 'stop')
  assert.equal(stolenAmbig.length, 0, 'ambiguous secret note must never be fed into an unrelated open MCP call')

  // Case 4: display-only show_view still open in live.pending with NO tool result in
  // delta; a plain human ACP steer must still interrupt instead of resolving show_view.
  const m4 = userMsg('m4', 'call-show-view-stall')
  const seventh = await collect(adapter.stream({ provider: 'local-acp-fake', model: 'default', sessionId: 's-open-view', messages: [m4] }))
  assert.equal(seventh.finish?.kind, 'tool-calls')
  const eighth = await collect(adapter.stream({
    provider: 'local-acp-fake',
    model: 'default',
    sessionId: 's-open-view',
    messages: [
      m4,
      userMsg('u4', 'stop and pivot immediately', { kind: 'user' }),
    ],
  }))
  assert.equal(eighth.finish?.kind, 'stop')
  const promptsAfterView = (existsSync(recordPath) ? readFileSync(recordPath, 'utf8') : '')
    .split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(call => call.method === 'session/prompt')
  const finalPromptText = (promptsAfterView.at(-1)?.params?.prompt ?? []).map(block => block.text ?? '').join('\n')
  assert.match(finalPromptText, /stop and pivot immediately/)
})

test('local ACP Bot: mail_send receipt folds only on exact callId match and ignores older/callId-less mail notes', async (t) => {
  const records = {}
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  const adapter = makeAdapter(ctx, records, {
    spawnEngine: (_kind, route, spec) => new AcpEngine(
      route,
      { ...spec, command: process.execPath, args: [FIXTURE] },
      { findExecutable: path => path },
    ),
  })
  t.after(async () => {
    await adapter.dispose()
    await ctx.fiber.dispose()
  })
  const collect = async (stream) => {
    let text = ''
    let finish
    const calls = []
    for await (const chunk of stream) {
      if (chunk.type === 'text-delta') text += chunk.text
      else if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') calls.push(chunk.block)
      else if (chunk.type === 'finish') finish = chunk.reason
    }
    return { text, finish, calls }
  }
  const userMsg = (id, text, source = { kind: 'user' }) => ({ id, role: 'user', content: [{ type: 'text', text }], source })
  const toolMsg = (id, toolCallId, text) => ({ id, role: 'tool', toolCallId, content: [{ type: 'text', text }], isError: false })

  // Old mail receipt with no callId must NOT fold into a new mail_send card.
  const m1 = userMsg('m1', 'call-card:mail_send')
  const first = await collect(adapter.stream({ provider: 'local-acp-fake', model: 'default', sessionId: 's-mail-old', messages: [m1] }))
  assert.equal(first.finish?.kind, 'tool-calls')
  const second = await collect(adapter.stream({
    provider: 'local-acp-fake',
    model: 'default',
    sessionId: 's-mail-old',
    messages: [
      m1,
      toolMsg('t1', first.calls[0].id, 'The send card for "Hello" is on screen.'),
      userMsg('a1', 'The user sent "Older Mail" to old@example.com.', { kind: SOURCE_KIND, role: 'mail' }),
    ],
  }))
  assert.equal(second.finish?.kind, 'stop')
  const [cardPart, queuedPart = ''] = second.text.split('ok: ')
  assert.doesNotMatch(cardPart, /Older Mail/, 'callId-less mail completion must never fold into a new mail_send card')
  assert.match(queuedPart, /Older Mail/)

  // Matching callId mail receipt DOES fold cleanly into its own mail_send card.
  const m2 = userMsg('m2', 'call-card:mail_send')
  const third = await collect(adapter.stream({ provider: 'local-acp-fake', model: 'default', sessionId: 's-mail-match', messages: [m2] }))
  assert.equal(third.finish?.kind, 'tool-calls')
  const fourth = await collect(adapter.stream({
    provider: 'local-acp-fake',
    model: 'default',
    sessionId: 's-mail-match',
    messages: [
      m2,
      toolMsg('t2', third.calls[0].id, 'The send card for "Hello" is on screen.'),
      userMsg('a2', 'The user sent "Hello" to a@example.com.', { kind: SOURCE_KIND, role: 'mail', callId: third.calls[0].id }),
    ],
  }))
  assert.equal(fourth.finish?.kind, 'stop')
  assert.doesNotMatch(fourth.text, /STALE_WAIT/)
  assert.match(fourth.text, /CARD_CONTINUED:[\s\S]*The user sent "Hello"/)

  // Legacy callId-less secret receipt must NOT fold into a new single request_secret card.
  const m3 = userMsg('m3', 'call-card:request_secret')
  const fifth = await collect(adapter.stream({ provider: 'local-acp-fake', model: 'default', sessionId: 's-sec-legacy', messages: [m3] }))
  assert.equal(fifth.finish?.kind, 'tool-calls')
  const sixth = await collect(adapter.stream({
    provider: 'local-acp-fake',
    model: 'default',
    sessionId: 's-sec-legacy',
    messages: [
      m3,
      toolMsg('t3', fifth.calls[0].id, 'The card asking the user for NEW_KEY is on screen.'),
      userMsg('a3', '[Secret card]\nThe user saved LEGACY_KEY.', { kind: SOURCE_KIND, role: 'secret' }),
    ],
  }))
  assert.equal(sixth.finish?.kind, 'stop')
  const [secCardPart, secQueuedPart = ''] = sixth.text.split('ok: ')
  assert.doesNotMatch(secCardPart, /LEGACY_KEY/, 'callId-less secret receipt must never attach to a new request_secret card')
  assert.match(secQueuedPart, /LEGACY_KEY/)
})

test('local ACP Bot: willInterruptAcp defers pending tool resolution past slow async image loading until cancel fires', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-acp-defer-img-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  ctx.plugin(LocalAttachmentStore, { dshHome: home })
  const adapter = makeAdapter(ctx, {}, {
    spawnEngine: (_kind, route, spec) => new AcpEngine(
      route,
      { ...spec, command: process.execPath, args: [FIXTURE] },
      { findExecutable: path => path },
    ),
  })
  ctx.llm.registerAdapter(['local-acp-fake'], adapter)
  await mountAgentLoopTestHarness(ctx)
  const attachments = ctx.get('attachments')
  const origReadImage = attachments.readImage.bind(attachments)
  let imageReadCompleted = false
  attachments.readImage = async (ref, signal) => {
    await new Promise(resolve => setTimeout(resolve, 60))
    imageReadCompleted = true
    return origReadImage(ref, signal)
  }
  t.after(async () => {
    await adapter.dispose()
    await ctx.fiber.dispose()
  })
  ctx.tools.register({
    name: 'request_secret',
    description: 'Ask the user for a secret through a secure card',
    parameters: { type: 'object', properties: { name: { type: 'string' }, purpose: { type: 'string' }, delivery: { type: 'string' } } },
    output,
    async execute(args, exec) {
      exec.concludeTurn()
      return `The card asking the user for ${args.name} is on screen.`
    },
  })
  const agent = await ctx.agentLoop.create(SessionId('s-defer-img'), { provider: 'local-acp-fake', model: 'default' })

  send(agent, 'call-card:request_secret')
  await waitForIdle(ctx, agent)

  const live = adapter.live.get('s-defer-img')
  let resolvedBeforeImageRead = false
  for (const pending of live.pending.values()) {
    const origResolve = pending.resolve
    pending.resolve = (value) => {
      if (!imageReadCompleted) resolvedBeforeImageRead = true
      return origResolve(value)
    }
  }

  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==', 'base64')
  const ref = await attachments.saveImage({ mediaType: 'image/png', data: png, name: 'slow.png' })

  agent.followup(createUserMessage({
    content: [{ type: 'text', text: 'slow image steer' }, { type: 'image', attachment: ref }],
    source: { kind: 'user' },
  }))
  await waitForIdle(ctx, agent)

  assert.equal(resolvedBeforeImageRead, false, 'suspended MCP call must not resolve before async image loading completes and session/cancel is ready')
  const allText = texts(agent)
  assert.doesNotMatch(allText, /STALE_WAIT/)
  assert.match(allText, /"mimeType":"image\/png"/)
})

test('local ACP Bot under a real PtcExecutor: a card answer folds by rootCallId into the suspended outer run_code call', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-acp-ptc-card-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const recordPath = join(dir, 'calls.jsonl')
  const ctx = new Context()
  // The real PTC executor chain: NodePtcRuntime needs fs/subprocess/sandbox/policy.
  const [
    { default: FsLocal },
    { default: SubprocessLocal },
    { default: SandboxLocal },
    { default: SandboxPolicy },
    { default: NodePtcRuntime },
  ] = await Promise.all([
    import('@deepseek-ai/dsh-fs-local'),
    import('@deepseek-ai/dsh-subprocess-local'),
    import('@deepseek-ai/dsh-sandbox-local'),
    import('@deepseek-ai/dsh-sandbox-policy'),
    import('@deepseek-ai/dsh-ptc-runtime-node'),
  ])
  await mountAgentLoopTestDependencies(ctx, { tools: { mode: 'ptc' } })
  await ctx.plugin(FsLocal)
  await ctx.plugin(SubprocessLocal)
  await ctx.plugin(SandboxLocal)
  // Use danger-full-access in this PTC folding test so Linux CI runners without
  // unprivileged bwrap userns can still spawn the real NodePtcRuntime worker.
  await ctx.plugin(SandboxPolicy, { mode: 'danger-full-access' })
  await ctx.plugin(NodePtcRuntime, { executionMode: 'per-call', timeoutMs: 30_000 })
  provideWorkingDirectoryFixture(ctx, dir)
  const adapter = makeAdapter(ctx, {}, {
    customAgents: () => [{ id: 'fake', name: 'Fake ACP', command: 'x', args: [] }],
    spawnEngine: (_kind, route, spec) => new AcpEngine(
      route,
      { ...spec, command: process.execPath, args: [FIXTURE, '--record', recordPath] },
      { findExecutable: path => path },
    ),
    ptcRuntime: () => ctx.get('ptcRuntime'),
    // Under a PTC root the model-facing catalog is run_code alone, so the bridged
    // catalog is served from the team tools by name, as toolsFor() does in the host.
    toolsFor: () => TEAM_SCHEMAS(),
  })
  ctx.llm.registerAdapter(['local-acp-fake'], adapter)
  await mountAgentLoopTestHarness(ctx)
  t.after(async () => {
    await adapter.dispose()
    await ctx.fiber.dispose()
  })
  const executions = []
  ctx.tools.register({
    name: 'ask_user',
    description: 'Ask the user a question through a card',
    parameters: { type: 'object', properties: { questions: { type: 'array' } } },
    output,
    async execute(_args, exec) {
      executions.push({ callId: exec.callId, rootCallId: exec.rootCallId })
      exec.concludeTurn()
      return 'The question is on screen. The user\'s answer arrives as their next message.'
    },
  })
  const agent = await ctx.agentLoop.create(SessionId('s-ptc-card'), { provider: 'local-acp-fake', model: 'default' })

  send(agent, 'call-card:ask_user')
  await waitForIdle(ctx, agent)

  assert.equal(executions.length, 1, 'the bridged ask_user must run once as a PTC sub-call')
  const [{ callId: innerCallId, rootCallId }] = executions
  assert.match(innerCallId, /:ptc:1$/, `PTC pins the inner call id as <outer>:ptc:<n> (got ${innerCallId})`)
  assert.ok(typeof rootCallId === 'string' && rootCallId !== '' && !rootCallId.includes(':ptc:'), 'the executor supplies the outer run_code call id as rootCallId')
  assert.ok(innerCallId.startsWith(`${rootCallId}:`), 'the inner id is derived from the outer id')
  assert.match(texts(agent), /Opening ask_user card\./)
  assert.doesNotMatch(texts(agent), /STALE_WAIT/)

  // The receipt carries the card's own callId AND the outer rootCallId: it must
  // fold into the suspended loopback call keyed by the outer run_code id.
  agent.followup(createUserMessage({
    content: [{ type: 'text', text: 'The user answered your question:\n- Pick one → B' }],
    source: { kind: REPLY_KIND, callId: innerCallId, rootCallId, outcome: 'answered' },
  }))
  await waitForIdle(ctx, agent)

  const allText = texts(agent)
  assert.doesNotMatch(allText, /STALE_WAIT/, 'the card answer must fold by rootCallId instead of emitting a stale waiting reply')
  assert.match(allText, /CARD_CONTINUED:[\s\S]*Pick one → B/)
  const recordedPrompts = (existsSync(recordPath) ? readFileSync(recordPath, 'utf8') : '')
    .split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(call => call.method === 'session/prompt')
  assert.equal(recordedPrompts.length, 1, 'the folded answer resolves the suspended call without a stale wrap-up prompt')
})

test('local ACP Bot: mixed coordination redelivery folds the secret card receipt first without STALE_WAIT and preserves the plain message for the next turn', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-acp-mixed-coord-'))
  let ctx
  let adapter
  let coordDbToClose
  // Register cleanup before boot() and tear down in strict reverse order
  // (adapter -> ctx.fiber -> coordDb -> rmSync) with try/finally so a mid-test
  // failure cannot leak dir/child processes or reopen coordination.sqlite
  // before rmSync on Windows.
  t.after(async () => {
    try {
      await adapter?.dispose?.()
    } finally {
      try {
        await ctx?.fiber?.dispose?.()
      } finally {
        try {
          coordDbToClose?.close?.()
        } finally {
          rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 })
        }
      }
    }
  })
  ;({ ctx, adapter } = await boot())
  const calls = []
  ctx.tools.register({
    name: 'request_secret',
    description: 'Request a secret through a card',
    parameters: { type: 'object', properties: { name: { type: 'string' } } },
    output,
    async execute(_args, exec) {
      calls.push({ callId: exec.callId })
      exec.concludeTurn()
      return 'The request card is on screen. Wait for the user to respond.'
    },
  })
  const sid = SessionId('s-mixed-coord')
  const agent = await ctx.agentLoop.create(sid, { provider: 'local-acp-fake', model: 'default' })

  const rt = {
    ctx,
    home: dir,
    readOnly: () => undefined,
    warn: () => {},
    resolveAgent: async id => (id === sid ? agent : undefined),
    localAgentCapability: () => ({ isLocalAgent: true, supportsSteer: false, serialPerSession: true, exclusiveWorkspace: false }),
  }
  installCoordDb(rt)
  coordDbToClose = rt.coordDb
  installDshAdapter(rt)

  // Mirror turns.js lifecycle forwarding for this real ReactLoopAgent session.
  const turnInfos = new Map()
  const turnHadUserMsg = new Set()
  let activeTurn = 0
  ctx.on('session/event', (session, event) => {
    if (session.id !== sid) return
    if (event.type === 'turn/start') {
      activeTurn = event.data.turn
      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: sid, turn: activeTurn })
    } else if (event.type === 'user/message') {
      turnHadUserMsg.add(activeTurn)
      if (!turnInfos.has(activeTurn)) turnInfos.set(activeTurn, event.data.source)
      rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: sid, turn: activeTurn, source: event.data.source })
    } else if (event.type === 'turn/end') {
      const turn = event.data.turn
      rt.notifyTurnLifecycle({
        type: 'turn/ended',
        sessionId: sid,
        turn,
        info: turnInfos.get(turn),
        hadUserMessage: turnHadUserMsg.has(turn),
      })
    }
  })

  send(agent, 'call-card:request_secret')
  await waitForIdle(ctx, agent)
  assert.equal(calls.length, 1)
  const secretCallId = calls[0].callId

  // Queue a plain note (seq 1) ahead of the secret card receipt (seq 2) in coordDb.
  const { work: fg } = rt.coordDb.ensureForegroundWork({ botId: 'botA', sessionId: sid })
  rt.coordDb.addWait({ workId: fg.workId, kind: 'secret', targetId: 'plain:note', required: false })
  rt.coordDb.resolveWait({
    workId: fg.workId,
    kind: 'secret',
    targetId: 'plain:note',
    inboxMessage: {
      kind: 'answer',
      senderAddress: 'user',
      bodyPreview: 'Unrelated follow-up note',
      payload: {
        text: 'Unrelated follow-up note',
        renderedText: '[Note]\nUnrelated follow-up note',
      },
    },
    wake: false,
  })
  rt.coordDb.addWait({ workId: fg.workId, kind: 'secret', targetId: 'secret:req-mixed', required: false })
  rt.coordDb.resolveWait({
    workId: fg.workId,
    kind: 'secret',
    targetId: 'secret:req-mixed',
    inboxMessage: {
      kind: 'answer',
      senderAddress: 'user',
      dedupKey: 'secret:req-mixed',
      bodyPreview: '[Secret card]\nThe user provided API_KEY',
      payload: {
        text: 'The user provided API_KEY in a private temporary file (0600): /tmp/secret-key',
        renderedText: '[Secret card]\nThe user provided API_KEY in a private temporary file (0600): /tmp/secret-key',
        role: 'secret',
        callId: secretCallId,
      },
    },
    wake: true,
  })

  await rt.kickScheduler()
  await agent.whenIdle()
  // Give the post-turn microtask kickScheduler a moment to dispatch and finish Turn 2.
  for (let i = 0; i < 40; i += 1) {
    await agent.whenIdle()
    if (rt.coordDb.listInbox(fg.workId, { unreadOnly: true, includeNotes: false }).length === 0 && rt.coordDb.getWork(fg.workId).status === 'idle') break
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  await agent.whenIdle()

  const allText = texts(agent)
  assert.doesNotMatch(allText, /STALE_WAIT/, 'card receipt must fold into the suspended request_secret call without being deferred behind the plain message')
  assert.match(allText, /CARD_CONTINUED:[\s\S]*\/tmp\/secret-key/)
  assert.equal(rt.coordDb.listInbox(fg.workId, { unreadOnly: true, includeNotes: false }).length, 0, 'both the receipt and the plain message must be delivered and acknowledged')
})

test('local ACP Bot: a tools/call HTTP request started before stopTurn is refused even after startTurn dispatches the replacement prompt', async (t) => {
  const { ctx, adapter } = await boot()
  t.after(async () => {
    await adapter.dispose()
    await ctx.fiber.dispose()
  })
  const sid = SessionId('s-pre-cancel-http')
  const agent = await ctx.agentLoop.create(sid, { provider: 'local-acp-fake', model: 'default' })

  // Run one quick turn to establish the live session and its LoopbackMcp server.
  send(agent, 'hello')
  await waitForIdle(ctx, agent)
  const live = adapter.live.get(String(sid))
  assert.ok(live?.mcp, 'live session must have a LoopbackMcp server')

  const pushedBefore = live.events.length
  const url = new URL(live.mcp.url)
  let sawFirstChunkResolve
  const sawFirstChunk = new Promise((resolve) => { sawFirstChunkResolve = resolve })
  live.mcp.server.once('request', (srvReq) => {
    srvReq.once('data', () => sawFirstChunkResolve())
  })

  const staleBody = JSON.stringify({
    jsonrpc: '2.0',
    id: 901,
    method: 'tools/call',
    params: { name: 'message_bot', arguments: { to: 'other', message: 'stale-before-cancel' } },
  })
  const splitAt = Math.floor(staleBody.length / 2)
  const req = httpRequest({
    hostname: url.hostname,
    port: url.port,
    path: '/mcp',
    method: 'POST',
    agent: false,
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${live.mcp.token}`,
      'transfer-encoding': 'chunked',
    },
  })
  const responseDone = new Promise((resolve, reject) => {
    req.on('response', (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { body += chunk })
      res.on('end', () => resolve({ status: res.statusCode, body }))
      res.on('error', reject)
    })
    req.on('error', reject)
  })

  // Start streaming the stale request BEFORE stopTurn cancels the turn.
  req.write(staleBody.slice(0, splitAt))
  await sawFirstChunk

  // Cancel the turn and dispatch a replacement prompt BEFORE the stale body finishes.
  adapter.stopTurn(live, 'interrupted by user')
  const dispatched = Promise.withResolvers()
  adapter.startTurn(live, 'replacement prompt', undefined, undefined, { onDispatch: () => dispatched.resolve() })
  await dispatched.promise

  // Now complete the stale request's body: it must be refused immediately with
  // isError: true and must never push a 'call' event into the replacement turn.
  req.end(staleBody.slice(splitAt))
  const res = await Promise.race([
    responseDone,
    new Promise((_resolve, reject) => setTimeout(() => {
      req.destroy()
      reject(new Error('stale pre-cancel request leaked into live.pending instead of being refused immediately'))
    }, 1500)),
  ])
  assert.equal(res.status, 200)
  const dataLine = res.body.split('\n').find(line => line.startsWith('data: '))
  assert.ok(dataLine, `expected SSE data line, got: ${res.body}`)
  const payload = JSON.parse(dataLine.slice('data: '.length))
  assert.equal(payload.id, 901)
  assert.equal(payload.result?.isError, true, 'stale HTTP request started before stopTurn must be rejected with isError: true')
  const addedCalls = live.events.slice(pushedBefore).filter(ev => ev?.type === 'call')
  assert.equal(addedCalls.length, 0, 'stale pre-cancel request must not emit a call event into the replacement turn')
})

test('local ACP Bot: late async stdin.write callback from a cancelled turn must not reopen loopback admission', async (t) => {
  const { ctx, adapter } = await boot()
  t.after(async () => {
    await adapter.dispose()
    await ctx.fiber.dispose()
  })
  const sid = SessionId('s-late-write-cb-gate')
  const agent = await ctx.agentLoop.create(sid, { provider: 'local-acp-fake', model: 'default' })

  send(agent, 'hello')
  await waitForIdle(ctx, agent)
  const live = adapter.live.get(String(sid))
  assert.ok(live?.mcp, 'live session must have a LoopbackMcp server')
  const peer = live.engineSession?._peer
  assert.ok(peer, 'ACP session must expose its JsonRpcPeer')

  const origWrite = peer.write
  const heldWrite = Promise.withResolvers()
  let flushWriteCb
  peer.write = function interceptedWrite(line, onWritten) {
    if (line?.method === 'session/prompt' && flushWriteCb === undefined) {
      let realCb
      origWrite.call(this, line, (err) => { realCb = () => onWritten?.(err) })
      flushWriteCb = () => {
        if (realCb !== undefined) realCb()
        else onWritten?.(undefined)
      }
      heldWrite.resolve()
      return
    }
    return origWrite.call(this, line, onWritten)
  }
  t.after(() => { peer.write = origWrite })

  const ctrl = new AbortController()
  adapter.startTurn(live, 'turn 1 prompt', ctrl.signal)
  await heldWrite.promise

  // Cancel Turn 1 BEFORE its async stdin.write callback fires.
  adapter.stopTurn(live, 'interrupted by user')
  ctrl.abort(new Error('interrupted by user'))
  assert.ok(live.mcpGate !== undefined, 'stopTurn must set mcpGate')
  assert.ok(live.mcp.admissionClosedReason !== undefined, 'stopTurn must close loopback admission')

  // Now deliver the late async stdin.write callback from cancelled Turn 1.
  await new Promise(resolve => setImmediate(resolve))
  flushWriteCb()
  await new Promise(resolve => setImmediate(resolve))

  assert.ok(live.mcpGate !== undefined, 'late async stdin.write callback from cancelled turn must NOT clear mcpGate')
  assert.ok(live.mcp.admissionClosedReason !== undefined, 'late async stdin.write callback from cancelled turn must NOT reopen admission')

  // Verify a real POST /mcp call is still rejected by the closed gate.
  const res = await fetch(live.mcp.url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${live.mcp.token}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 902,
      method: 'tools/call',
      params: { name: 'message_bot', arguments: { to: 'other', message: 'should-be-blocked' } },
    }),
  })
  const body = await res.text()
  const dataLine = body.split('\n').find(line => line.startsWith('data: '))
  assert.ok(dataLine, `expected SSE data line, got: ${body}`)
  const payload = JSON.parse(dataLine.slice('data: '.length))
  assert.equal(payload.result?.isError, true, 'tool call after cancelled turn late write callback must still be rejected')
})

test('local ACP Bot: replacement turn admits POST /mcp arriving before async stdin.write callback fires', async (t) => {
  const { ctx, adapter } = await boot()
  t.after(async () => {
    await adapter.dispose()
    await ctx.fiber.dispose()
  })
  const sid = SessionId('s-early-mcp-before-write-cb')
  const agent = await ctx.agentLoop.create(sid, { provider: 'local-acp-fake', model: 'default' })

  send(agent, 'hello')
  await waitForIdle(ctx, agent)
  const live = adapter.live.get(String(sid))
  assert.ok(live?.mcp, 'live session must have a LoopbackMcp server')
  const peer = live.engineSession?._peer
  assert.ok(peer, 'ACP session must expose its JsonRpcPeer')

  // Close admission just as a cancelled turn does.
  adapter.stopTurn(live, 'interrupted by user')
  assert.ok(live.mcpGate !== undefined)
  assert.ok(live.mcp.admissionClosedReason !== undefined)

  // Delay the replacement prompt's async stdin.write callback (simulating write backpressure).
  const origWrite = peer.write
  const writeStarted = Promise.withResolvers()
  let flushWriteCb
  peer.write = function interceptedWrite(line, onWritten) {
    if (line?.method === 'session/prompt' && flushWriteCb === undefined) {
      let settledErr
      origWrite.call(this, line, (err) => { settledErr = err })
      flushWriteCb = () => onWritten?.(settledErr)
      writeStarted.resolve()
      return
    }
    return origWrite.call(this, line, onWritten)
  }
  t.after(() => { peer.write = origWrite })

  const pushedBefore = live.events.length
  const dispatched = Promise.withResolvers()
  adapter.startTurn(live, 'replacement prompt', undefined, undefined, { onDispatch: () => dispatched.resolve() })
  await writeStarted.promise

  // Before the async stdin.write callback fires, admission must already be open
  // so a legitimate POST /mcp from the replacement turn is accepted.
  assert.equal(live.dispatched, false, 'async stdin.write callback has not fired yet')
  assert.equal(live.mcpGate, undefined, 'mcpGate must already be opened synchronously before stdin.write')
  assert.equal(live.mcp.admissionClosedReason, undefined, 'loopback admission must already be open before stdin.write')

  const mcpPromise = fetch(live.mcp.url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${live.mcp.token}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 903,
      method: 'tools/call',
      params: { name: 'message_bot', arguments: { to: 'other', message: 'legit-replacement-call' } },
    }),
  }).then(r => r.text())

  // Wait for the call event to land in live.pending (proving it was admitted, not rejected).
  const deadline = Date.now() + 1500
  while (live.pending.size === 0 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(live.pending.size, 1, 'legitimate POST /mcp before stdin.write callback must be admitted into live.pending')
  const addedCalls = live.events.slice(pushedBefore).filter(ev => ev?.type === 'call')
  assert.equal(addedCalls.length, 1, 'legitimate POST /mcp must emit a call event for the replacement turn')

  // Resolve the admitted call and release the held stdin.write callback for clean shutdown.
  for (const pending of live.pending.values()) pending.resolve({ text: 'ok', isError: false })
  live.pending.clear()
  const body = await mcpPromise
  const dataLine = body.split('\n').find(line => line.startsWith('data: '))
  assert.ok(dataLine, `expected SSE data line, got: ${body}`)
  const payload = JSON.parse(dataLine.slice('data: '.length))
  assert.equal(payload.result?.isError, false, 'admitted tool call must return its real result')

  flushWriteCb()
  await dispatched.promise
  assert.equal(live.dispatched, true)
})
