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
import { output } from '../src/host/tools.js'
import { install as installLocalAgents } from '../src/host/local-agents/index.js'
import { install as installParts } from '../src/host/parts.js'

const FIXTURE = fileURLToPath(new URL('./fixtures/fake-acp.mjs', import.meta.url))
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
