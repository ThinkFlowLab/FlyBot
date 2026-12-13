// A real DSH agent turn through the local-agent adapter: the loop, its tool
// dispatch and its steering deliver to the fake ACP CLI, not stubs.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { LocalAttachmentStore } from '@deepseek-ai/dsh-attachment-local'
import { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { ClaudeEngine } from '../src/host/local-agents/claude.js'
import { CodexEngine } from '../src/host/local-agents/codex.js'
import { output } from '../src/host/tools.js'
import { install as installLocalAgents } from '../src/host/local-agents/index.js'
import { install as installParts } from '../src/host/parts.js'
import { install as installSteer } from '../src/host/steer.js'
import { STEER_CUT } from '../src/host/constants.js'

const FIXTURE = fileURLToPath(new URL('./fixtures/fake-acp.mjs', import.meta.url))
const CLAUDE_FIXTURE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url))
const CODEX_FIXTURE = fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url))
const TEAM = ['message_bot', 'approve_agent_action']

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
async function bootWithoutBot(t, { approval, preset, spec, catalogDefault, args = [] } = {}) {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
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
  const agent = await ctx.agentLoop.create(SessionId('plain'), { provider: 'local-acp-fake', model: 'default' })
  return { ctx, agent, presets }
}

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
