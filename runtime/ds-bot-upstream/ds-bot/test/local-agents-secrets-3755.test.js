import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { after, test } from 'node:test'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { CodexEngine } from '../src/host/local-agents/codex.js'
import { ClaudeEngine } from '../src/host/local-agents/claude.js'
import { ENGINES, engineOf, supportsSecretEnv, validateCustom } from '../src/host/local-agents/engines.js'
import { LoopbackMcp } from '../src/host/local-agents/mcp.js'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const FIXTURE = name => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url))
const tempDirs = []
const trackTempDir = (dir) => {
  tempDirs.push(dir)
  return dir
}
after(() => {
  // Remove temp directories after all per-test `t.after()` hooks have closed child
  // processes and SQLite handles (`t.after()` runs FIFO, so early `rmSync` hooks race
  // with later `engine.close()` / `adapter.dispose()` / `ctx.dispose()` on Windows).
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 })
  }
})
const FIXTURES = {
  acp: FIXTURE('fake-acp.mjs'),
  codex: FIXTURE('fake-codex.mjs'),
  claude: FIXTURE('fake-claude.mjs'),
}

const user = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
const system = (id, text) => ({ id, role: 'system', content: [{ type: 'text', text }], source: { kind: 'system-prompt' } })
const toolResult = (id, callId, text, isError = false) => ({
  id, role: 'tool', content: [{ type: 'text', text }], toolCallId: callId, isError, source: { kind: 'tool', callId },
})

const options = (sessionId, messages, extra = {}) => ({
  provider: 'local-antigravity',
  model: 'default',
  sessionId,
  messages,
  tools: [{ name: 'message_bot' }],
  signal: AbortSignal.timeout(30_000),
  ...extra,
})

async function collect(stream) {
  const out = { text: '', thinking: '', calls: [], textBlocks: [], blockStartIndices: [], finish: undefined }
  for await (const chunk of stream) {
    if (chunk.type === 'block-start') out.blockStartIndices.push(chunk.index)
    else if (chunk.type === 'text-delta') out.text += chunk.text
    else if (chunk.type === 'reasoning-delta') out.thinking += chunk.text
    else if (chunk.type === 'block-end' && chunk.block?.type === 'text') out.textBlocks.push(chunk.block.text)
    else if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') out.calls.push(chunk.block)
    else if (chunk.type === 'finish') out.finish = chunk.reason
  }
  return out
}

async function waitForChildExit(child, timeoutMs = 5_000) {
  if (child === undefined || child === null) return
  if (child.exitCode !== null || child.signalCode !== null) return
  await new Promise((resolve, reject) => {
    const onDone = () => {
      clearTimeout(timer)
      child.off?.('exit', onDone)
      child.off?.('close', onDone)
      resolve()
    }
    const timer = setTimeout(() => {
      child.off?.('exit', onDone)
      child.off?.('close', onDone)
      reject(new Error(`child pid ${child.pid} did not exit within ${timeoutMs}ms`))
    }, timeoutMs)
    child.once?.('exit', onDone)
    child.once?.('close', onDone)
    if (child.exitCode !== null || child.signalCode !== null) onDone()
  })
}

function withHostProbeEnv(t) {
  const saved = {
    DSH_SECRET_ENV_PROBE: process.env.DSH_SECRET_ENV_PROBE,
    DSH_SECRET_OTHER_PROBE: process.env.DSH_SECRET_OTHER_PROBE,
    DSH_INTERNAL_PROBE: process.env.DSH_INTERNAL_PROBE,
  }
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  process.env.DSH_SECRET_ENV_PROBE = 'unscoped-test-value'
  process.env.DSH_SECRET_OTHER_PROBE = 'unscoped-other-value'
  process.env.DSH_INTERNAL_PROBE = 'host-test-value'
}

function makeAdapter({
  records = {},
  preset = 'workspace-write',
  acpArgs = [],
  claudeArgs = [],
  codexArgs = [],
  customAgents = [{ id: 'fake', name: 'Fake ACP', command: 'x', args: [] }],
  secretEnvForSession,
  prepareSecretEnvForSession,
  isGroupSession,
  rt,
  specPatch,
  acpOptions,
} = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'dsb-3755-cwd-'))
  const probeDir = mkdtempSync(join(tmpdir(), 'dsb-3755-probe-'))
  const adapter = new LocalAgentAdapter({
    rt: rt ?? { warn: () => {} },
    customAgents: () => customAgents,
    findExecutable: path => path,
    prepareSecretEnvForSession,
    secretEnvForSession,
    isGroupSession,
    spawnEngine: (kind, route, spec) => {
      const merged = specPatch ? { ...spec, ...specPatch(spec, route) } : spec
      if (kind === 'acp') {
        return new AcpEngine(route, { ...merged, command: process.execPath, args: [FIXTURES.acp, ...acpArgs] }, { findExecutable: path => path, ...acpOptions })
      }
      if (kind === 'codex') {
        return new CodexEngine(route, { ...merged, command: process.execPath, args: [FIXTURES.codex, ...codexArgs] }, { findExecutable: path => path })
      }
      return new ClaudeEngine(route, { ...merged, command: process.execPath, args: [FIXTURES.claude, ...claudeArgs] }, { findExecutable: path => path })
    },
    record: sessionId => records[sessionId],
    saveRecord: (sessionId, record) => { records[sessionId] = record },
    presetFor: () => preset,
    reviewFor: () => false,
    cwdFor: async () => cwd,
    probeCwd: () => probeDir,
    toolsFor: () => [{ name: 'message_bot', description: 'Message another Bot', parameters: { type: 'object', properties: {} } }],
  })
  const origDispose = adapter.dispose.bind(adapter)
  adapter.dispose = async () => {
    try { await origDispose() } finally {
      rmSync(cwd, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 })
      rmSync(probeDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 })
    }
  }
  return adapter
}

test('supportsSecretEnv declares explicit per-engine capability, disables shared external daemons, and preserves custom opt-out', () => {
  assert.equal(supportsSecretEnv(ENGINES['local-codex-cli']), true)
  assert.equal(supportsSecretEnv(ENGINES['local-claude-code']), true)
  assert.equal(supportsSecretEnv(ENGINES['local-antigravity']), true)
  assert.equal(supportsSecretEnv(ENGINES['local-devin-cli']), true)
  assert.equal(supportsSecretEnv(ENGINES['local-cursor-cli']), true)
  // Engines delegating to external shared daemons fail closed.
  assert.equal(supportsSecretEnv(ENGINES['local-grok-cli']), false)
  assert.equal(supportsSecretEnv(ENGINES['local-factory-droid']), false)
  const grokProfile = engineOf('local-grok-cli@work', [], [{ id: 'work', baseRoute: 'local-grok-cli', name: 'Work' }], { home: '/tmp/dsb-home' })
  assert.equal(supportsSecretEnv(grokProfile), false)
  // Custom agents preserve explicit supportsSecretEnv: false through validateCustom and engineOf.
  const customClean = validateCustom({ name: 'Daemon ACP', command: 'foo', args: ['acp'], supportsSecretEnv: false })
  assert.equal(customClean.supportsSecretEnv, false)
  const customSpec = engineOf('local-acp-daemon', [{ id: 'daemon', ...customClean }])
  assert.equal(customSpec.supportsSecretEnv, false)
  assert.equal(supportsSecretEnv(customSpec), false)
  assert.equal(supportsSecretEnv({ kind: 'acp', name: 'Custom ACP' }), true)
  assert.equal(supportsSecretEnv(undefined), false)
})

test('Antigravity ACP injects scoped secrets per session, blocks host leaks, isolates cross-Bot, and refreshes on grant/rotate/revoke (#3755)', async (t) => {
  withHostProbeEnv(t)
  const secretDir = mkdtempSync(join(tmpdir(), 'dsb-3755-sf-'))
  trackTempDir(secretDir)
  const secretFile = join(secretDir, 'env.secret')
  writeFileSync(secretFile, 'scoped-file-value', { mode: 0o600 })

  const records = {}
  const prepared = []
  const envBySession = {
    'bot-a': {},
    'bot-b': { DSH_SECRET_OTHER_PROBE: 'other-bot-value' },
    denied: {},
  }
  const adapter = makeAdapter({
    records,
    acpArgs: ['--agy-modes'],
    prepareSecretEnvForSession: async (sessionId) => { prepared.push(sessionId) },
    secretEnvForSession: sessionId => ({ ...envBySession[sessionId] }),
  })
  t.after(() => adapter.dispose())

  const probe = async (sessionId, messageId) => {
    const out = await collect(adapter.stream(options(sessionId, [user(messageId, 'show-shell-env')], { provider: 'local-antigravity' })))
    return JSON.parse(out.text)
  }

  // Starts unauthorized: no secret granted and host DSH_SECRET_* / DSH_* never leak.
  const deniedInitial = await probe('denied', 'm1')
  assert.equal(deniedInitial.granted, false)
  assert.equal(deniedInitial.inherited, false)
  assert.equal(deniedInitial.internal, false)
  assert.equal(deniedInitial.otherBot, false)

  const aBefore = await probe('bot-a', 'm1')
  assert.equal(aBefore.granted, false)
  assert.equal(aBefore.inherited, false)
  assert.equal(aBefore.internal, false)
  assert.equal(aBefore.otherBot, false)
  assert.ok(prepared.includes('bot-a'), 'prepareSecretEnvForSession ran for Antigravity ACP')

  // Cross-Bot isolation: Bot B gets ONLY Bot B's secret, never Bot A's or host's.
  const bProbe = await probe('bot-b', 'm1')
  assert.equal(bProbe.granted, false)
  assert.equal(bProbe.otherBot, true)
  assert.equal(bProbe.inherited, false)
  assert.equal(bProbe.internal, false)
  assert.notEqual(bProbe.pid, aBefore.pid, 'Bot A and Bot B run in distinct Antigravity processes')

  // Mid-conversation grant (no restart): Bot A sees its new env secret and file-mode secret immediately.
  envBySession['bot-a'] = {
    DSH_SECRET_ENV_PROBE: 'scoped-test-value',
    DSH_SECRET_FILE_ENV_PROBE: secretFile,
  }
  const aGranted = await probe('bot-a', 'm2')
  assert.equal(aGranted.granted, true)
  assert.equal(aGranted.fileGranted, true)
  assert.equal(aGranted.inherited, false)
  assert.equal(aGranted.internal, false)
  assert.equal(aGranted.otherBot, false)
  assert.notEqual(aGranted.pid, aBefore.pid, 'process recycled on mid-conversation grant')

  // Secrets must never leak into persisted session records.
  const serializedRecords = JSON.stringify(records)
  assert.equal(serializedRecords.includes('scoped-test-value'), false)
  assert.equal(serializedRecords.includes('other-bot-value'), false)

  // Rotation: Bot A picks up rotated value without restart.
  envBySession['bot-a'] = { DSH_SECRET_ENV_PROBE: 'rotated-test-value' }
  const aRotated = await probe('bot-a', 'm3')
  assert.equal(aRotated.granted, false)
  assert.equal(aRotated.rotated, true)
  assert.equal(aRotated.inherited, false)
  assert.notEqual(aRotated.pid, aGranted.pid)

  // Revocation + secretsChanged(): idle Bot A child exits immediately; unaffected Bot B stays alive.
  const agyEngine = adapter.live.get('bot-a').engine
  const aWorker = agyEngine.workerOf(adapter.live.get('bot-a').engineSession)
  const bWorker = agyEngine.workerOf(adapter.live.get('bot-b').engineSession)
  const aChild = aWorker.child
  const bChild = bWorker.child

  envBySession['bot-a'] = {}
  await adapter.secretsChanged()
  assert.equal(adapter.live.has('bot-a'), false, 'revoked idle Antigravity live was removed')
  await waitForChildExit(aChild)
  assert.equal(adapter.live.has('bot-b'), true, 'unaffected Bot B stayed live')
  assert.equal(bChild.exitCode, null, 'unaffected Bot B child stayed running')

  // Next note() and stream() on Bot A both observe revoked state.
  const note = JSON.parse(await adapter.note('bot-a', 'show-shell-env', AbortSignal.timeout(30_000)))
  assert.equal(note.granted, false)
  assert.equal(note.rotated, false)
  assert.equal(note.inherited, false)
  const aAfterRevoke = await probe('bot-a', 'm4')
  assert.equal(aAfterRevoke.granted, false)
  assert.equal(aAfterRevoke.rotated, false)
  assert.equal(aAfterRevoke.inherited, false)
  assert.equal(aAfterRevoke.otherBot, false)
})

test('shared-process ACP isolates secret-bearing sessions away from shared peer, preserves sibling peer, and handles grant/revoke cleanly (#3755)', async (t) => {
  withHostProbeEnv(t)
  const records = {}
  const envBySession = {
    'bot-a': {},
    'bot-b': { DSH_SECRET_OTHER_PROBE: 'other-bot-value' },
    'sibling-nosecret': {},
  }
  const adapter = makeAdapter({
    records,
    secretEnvForSession: sessionId => ({ ...envBySession[sessionId] }),
  })
  t.after(() => adapter.dispose())

  const probe = async (sessionId, messageId) => {
    const out = await collect(adapter.stream(options(sessionId, [user(messageId, 'show-shell-env')], { provider: 'local-acp-fake' })))
    return JSON.parse(out.text)
  }

  // Two non-secret sessions share the route's shared ACP peer as before.
  const sibling1 = await probe('sibling-nosecret', 'm1')
  const aInitial = await probe('bot-a', 'm1')
  assert.equal(sibling1.granted, false)
  assert.equal(sibling1.inherited, false)
  assert.equal(sibling1.internal, false)
  assert.equal(aInitial.pid, sibling1.pid, 'non-secret sessions still share the route peer')
  const sharedPid = sibling1.pid

  // Bot B has a secret -> isolated in its own worker process, NEVER polluting the shared peer.
  const bProbe = await probe('bot-b', 'm1')
  assert.equal(bProbe.otherBot, true)
  assert.equal(bProbe.granted, false)
  assert.equal(bProbe.inherited, false)
  assert.notEqual(bProbe.pid, sharedPid, 'secret-bearing session must not share the route peer')

  // Sibling on shared peer still sees zero secrets.
  const sibling2 = await probe('sibling-nosecret', 'm2')
  assert.equal(sibling2.pid, sharedPid)
  assert.equal(sibling2.otherBot, false)
  assert.equal(sibling2.granted, false)

  // Mid-conversation grant to Bot A: Bot A leaves shared peer into its own isolated worker; sibling stays on shared peer!
  envBySession['bot-a'] = { DSH_SECRET_ENV_PROBE: 'scoped-test-value' }
  const aGranted = await probe('bot-a', 'm2')
  assert.equal(aGranted.granted, true)
  assert.equal(aGranted.otherBot, false)
  assert.equal(aGranted.inherited, false)
  assert.equal(aGranted.internal, false)
  assert.notEqual(aGranted.pid, sharedPid)
  assert.notEqual(aGranted.pid, bProbe.pid, 'Bot A and Bot B have separate isolated workers')

  const sharedEngine = adapter.live.get('bot-a').engine
  const aSecretWorker = sharedEngine.workerOf(adapter.live.get('bot-a').engineSession)
  const aSecretChild = aSecretWorker.child
  assert.ok(aSecretChild, 'secret worker owns its own child process')

  // Revoking Bot A's secret closes Bot A's secret worker via secretsChanged() without disturbing sibling or Bot B.
  envBySession['bot-a'] = {}
  await adapter.secretsChanged()
  assert.equal(adapter.live.has('bot-a'), false)
  await waitForChildExit(aSecretChild)
  assert.equal(adapter.live.has('sibling-nosecret'), true)
  assert.equal(adapter.live.has('bot-b'), true)

  // note() on Bot A sees revoked env; next stream() on Bot A sees revoked env; sibling still on original sharedPid.
  const note = JSON.parse(await adapter.note('bot-a', 'show-shell-env', AbortSignal.timeout(30_000)))
  assert.equal(note.granted, false)
  assert.equal(note.inherited, false)

  const aAfter = await probe('bot-a', 'm3')
  assert.equal(aAfter.granted, false)
  assert.equal(aAfter.otherBot, false)
  assert.equal(aAfter.inherited, false)

  const sibling3 = await probe('sibling-nosecret', 'm3')
  assert.equal(sibling3.pid, sharedPid, 'sibling on shared peer stayed undisturbed across grant and revoke')
  assert.equal(sibling3.granted, false)
  assert.equal(sibling3.otherBot, false)
})

test('shared-process ACP without session/close transitions cleanly between shared peer and isolated secret worker (#3755)', async (t) => {
  withHostProbeEnv(t)
  const records = {}
  let granted = false
  const adapter = makeAdapter({
    records,
    acpArgs: ['--no-session-close'],
    secretEnvForSession: sessionId => (granted && sessionId === 's1' ? { DSH_SECRET_ENV_PROBE: 'scoped-test-value' } : {}),
  })
  t.after(() => adapter.dispose())

  const probe = async (sessionId, messageId) => {
    const out = await collect(adapter.stream(options(sessionId, [user(messageId, 'show-shell-env')], { provider: 'local-acp-fake' })))
    return JSON.parse(out.text)
  }

  const keepAlive = await probe('keeper', 'm1')
  const before = await probe('s1', 'm1')
  assert.equal(before.pid, keepAlive.pid)
  assert.equal(before.granted, false)

  granted = true
  const during = await probe('s1', 'm2')
  assert.equal(during.granted, true)
  assert.notEqual(during.pid, keepAlive.pid)

  granted = false
  const after = await probe('s1', 'm3')
  assert.equal(after.granted, false)
  assert.equal(after.inherited, false)
  // Shared peer could not unload s1, so s1 must recover in a clean worker rather than reusing stale shared state.
  assert.notEqual(after.pid, during.pid)
  assert.notEqual(after.pid, keepAlive.pid)
})

test('ACP replaces its process cleanly when secrets change while suspended on a bridged call (#3755)', async (t) => {
  withHostProbeEnv(t)
  let granted = true
  const records = {}
  const adapter = makeAdapter({
    records,
    acpArgs: ['--agy-modes'],
    secretEnvForSession: sessionId => (granted && sessionId === 's1' ? { DSH_SECRET_ENV_PROBE: 'scoped-test-value' } : {}),
  })
  t.after(() => adapter.dispose())

  const messages = [user('m1', 'ask-permission')]
  const first = await collect(adapter.stream(options('s1', messages, { provider: 'local-antigravity' })))
  const call = first.calls.find(entry => entry.name === 'approve_agent_action')
  assert.ok(call, 'approval came as a card')
  const firstLive = adapter.live.get('s1')
  const firstWorker = firstLive.engine.workerOf(firstLive.engineSession)
  const firstChild = firstWorker.child
  assert.equal(firstLive.state, 'suspended')

  // Revoke secret while suspended, then settle the tool call.
  granted = false
  const resumed = await collect(adapter.stream(options(
    's1',
    [...messages, toolResult('t1', call.id, '{"decision":"allow"}', false)],
    { provider: 'local-antigravity' },
  )))
  assert.equal(resumed.finish?.kind, 'stop')
  await waitForChildExit(firstChild)

  const envCheck = await collect(adapter.stream(options(
    's1',
    [...messages, toolResult('t1', call.id, '{"decision":"allow"}', false), user('m2', 'show-shell-env')],
    { provider: 'local-antigravity' },
  )))
  const parsed = JSON.parse(envCheck.text)
  assert.equal(parsed.granted, false)
  assert.equal(parsed.inherited, false)
  assert.equal(parsed.internal, false)
})

test('Claude Code injects scoped secrets per session, blocks host leaks, isolates cross-Bot, and refreshes on grant/rotate/revoke (#3755)', async (t) => {
  withHostProbeEnv(t)
  const secretDir = mkdtempSync(join(tmpdir(), 'dsb-3755-claude-sf-'))
  trackTempDir(secretDir)
  const secretFile = join(secretDir, 'env.secret')
  writeFileSync(secretFile, 'scoped-file-value', { mode: 0o600 })

  const records = {}
  const prepared = []
  const envBySession = {
    'bot-a': {},
    'bot-b': { DSH_SECRET_OTHER_PROBE: 'other-bot-value' },
    denied: {},
  }
  const adapter = makeAdapter({
    records,
    prepareSecretEnvForSession: async (sessionId) => { prepared.push(sessionId) },
    secretEnvForSession: sessionId => ({ ...envBySession[sessionId] }),
  })
  t.after(() => adapter.dispose())

  const probe = async (sessionId, messageId) => {
    const out = await collect(adapter.stream(options(sessionId, [user(messageId, 'show-shell-env')], { provider: 'local-claude-code' })))
    return JSON.parse(out.text)
  }

  const deniedInitial = await probe('denied', 'm1')
  assert.equal(deniedInitial.granted, false)
  assert.equal(deniedInitial.inherited, false)
  assert.equal(deniedInitial.internal, false)

  const aBefore = await probe('bot-a', 'm1')
  assert.equal(aBefore.granted, false)
  assert.equal(aBefore.inherited, false)
  assert.equal(aBefore.otherBot, false)
  assert.ok(prepared.includes('bot-a'), 'prepareSecretEnvForSession ran for Claude Code')

  const bProbe = await probe('bot-b', 'm1')
  assert.equal(bProbe.granted, false)
  assert.equal(bProbe.otherBot, true)
  assert.equal(bProbe.inherited, false)
  assert.notEqual(bProbe.pid, aBefore.pid)

  // Mid-conversation grant (env + file mode).
  envBySession['bot-a'] = {
    DSH_SECRET_ENV_PROBE: 'scoped-test-value',
    DSH_SECRET_FILE_ENV_PROBE: secretFile,
  }
  const aGranted = await probe('bot-a', 'm2')
  assert.equal(aGranted.granted, true)
  assert.equal(aGranted.fileGranted, true)
  assert.equal(aGranted.inherited, false)
  assert.equal(aGranted.internal, false)
  assert.equal(aGranted.otherBot, false)
  assert.notEqual(aGranted.pid, aBefore.pid)

  // Rotation.
  envBySession['bot-a'] = { DSH_SECRET_ENV_PROBE: 'rotated-test-value' }
  const aRotated = await probe('bot-a', 'm3')
  assert.equal(aRotated.granted, false)
  assert.equal(aRotated.rotated, true)
  assert.notEqual(aRotated.pid, aGranted.pid)

  // Revocation + secretsChanged(): closes idle Bot A process immediately without disturbing Bot B.
  const aChild = adapter.live.get('bot-a').engineSession.child
  const bChild = adapter.live.get('bot-b').engineSession.child
  envBySession['bot-a'] = {}
  await adapter.secretsChanged()
  assert.equal(adapter.live.has('bot-a'), false)
  await waitForChildExit(aChild)
  assert.equal(adapter.live.has('bot-b'), true)
  assert.equal(bChild.exitCode, null)

  // note() and subsequent turn on Bot A see revoked state.
  const note = JSON.parse(await adapter.note('bot-a', 'show-shell-env', AbortSignal.timeout(30_000)))
  assert.equal(note.granted, false)
  assert.equal(note.rotated, false)
  assert.equal(note.inherited, false)
  const aAfter = await probe('bot-a', 'm4')
  assert.equal(aAfter.granted, false)
  assert.equal(aAfter.rotated, false)
  assert.equal(aAfter.inherited, false)
  assert.equal(aAfter.otherBot, false)
})

test('Claude Code replaces its process cleanly when secrets change while suspended on a bridged call (#3755)', async (t) => {
  withHostProbeEnv(t)
  let granted = true
  const records = {}
  const adapter = makeAdapter({
    records,
    secretEnvForSession: sessionId => (granted && sessionId === 's1' ? { DSH_SECRET_ENV_PROBE: 'scoped-test-value' } : {}),
  })
  t.after(() => adapter.dispose())

  const messages = [user('m1', 'ask-claude-perm')]
  const first = await collect(adapter.stream(options('s1', messages, { provider: 'local-claude-code' })))
  const call = first.calls.find(entry => entry.name === 'approve_agent_action')
  assert.ok(call, 'Claude permission came as a card')
  const firstLive = adapter.live.get('s1')
  const firstChild = firstLive.engineSession.child
  assert.equal(firstLive.state, 'suspended')

  granted = false
  const resumed = await collect(adapter.stream(options(
    's1',
    [...messages, toolResult('t1', call.id, '{"decision":"allow"}', false)],
    { provider: 'local-claude-code' },
  )))
  assert.equal(resumed.finish?.kind, 'stop')
  await waitForChildExit(firstChild)

  const envCheck = await collect(adapter.stream(options(
    's1',
    [...messages, toolResult('t1', call.id, '{"decision":"allow"}', false), user('m2', 'show-shell-env')],
    { provider: 'local-claude-code' },
  )))
  const parsed = JSON.parse(envCheck.text)
  assert.equal(parsed.granted, false)
  assert.equal(parsed.inherited, false)
  assert.equal(parsed.internal, false)
})

test('an engine opting out with supportsSecretEnv: false never receives secret env and list_secrets reports unavailability truthfully', async (t) => {
  withHostProbeEnv(t)
  const recDir = mkdtempSync(join(tmpdir(), 'dsb-3755-rec-'))
  trackTempDir(recDir)
  const recordPath = join(recDir, 'acp.jsonl')
  const records = {}
  const adapter = makeAdapter({
    records,
    acpArgs: ['--record', recordPath],
    customAgents: [{ id: 'noshare', name: 'No Secret Env ACP', command: 'x', args: [] }],
    specPatch: (spec) => ({ ...spec, supportsSecretEnv: false }),
    secretEnvForSession: () => ({ DSH_SECRET_ENV_PROBE: 'scoped-test-value' }),
  })
  t.after(() => adapter.dispose())

  // Override specOf so adapter itself sees supportsSecretEnv: false.
  const origSpecOf = adapter.specOf.bind(adapter)
  adapter.specOf = (route) => {
    const spec = origSpecOf(route)
    return spec === undefined ? undefined : { ...spec, supportsSecretEnv: false }
  }

  const out = await collect(adapter.stream(options(
    's1',
    [system('sys', 'Base instructions'), user('m1', 'show-shell-env')],
    { provider: 'local-acp-noshare' },
  )))
  const parsed = JSON.parse(out.text)
  assert.equal(parsed.granted, false, 'opted-out engine must never receive secret env')
  assert.equal(parsed.inherited, false)

  const rpcLog = readFileSync(recordPath, 'utf8')
  assert.match(rpcLog, /Shell environment injection for DS Bot Secrets.*unavailable on this local agent/i)

  // list_secrets must truthfully state shell env injection is unavailable when capability says supportsSecretEnv: false.
  const home = mkdtempSync(join(tmpdir(), 'dsb-3755-secrets-'))
  trackTempDir(home)
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['m1'],
    revision: 1,
    bots: {
      m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief', lab: 'deepseek', instructions: '', createdAt: 1 },
      b1: { id: 'b1', sessionId: 'b1', name: 'Worker', role: 'Dev', lab: 'deepseek', instructions: '', createdAt: 2 },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))
  const ctx = fakeContext()
  t.after(() => ctx.dispose())
  const rt = createRuntime(ctx, { home })
  await rt.load()
  const saved = await rt.secretEndpoint('secret-set', { name: 'MY_TOKEN', value: 'real-secret-value-1234', scope: ['b1'], purpose: 'API access' })
  assert.equal(saved.name, 'MY_TOKEN')
  const listTool = rt.teamTools.find(tool => tool.name === 'list_secrets')

  rt.localAgentCapability = () => ({ isLocalAgent: true, engineKind: 'acp', supportsSecretEnv: false })
  const listed = await listTool.execute({}, { agent: { id: 'b1', session: { id: 'b1' } } })
  assert.match(listed, /unavailable on this local agent/i)
  assert.doesNotMatch(listed, /you may use it as \$DSH_SECRET_MY_TOKEN/)
  assert.equal(listed.includes('real-secret-value-1234'), false)

  // Flip capability to supported -> list_secrets promises $DSH_SECRET_MY_TOKEN again.
  rt.localAgentCapability = () => ({ isLocalAgent: true, engineKind: 'acp', supportsSecretEnv: true })
  const listedSupported = await listTool.execute({}, { agent: { id: 'b1', session: { id: 'b1' } } })
  assert.match(listedSupported, /you may use it as \$DSH_SECRET_MY_TOKEN/)
})

test('ephemeral ask() and cwdPerProcess ACP never borrow secret-isolated workers or leak session secrets (#3755)', async (t) => {
  withHostProbeEnv(t)
  const records = {}
  const adapter = makeAdapter({
    records,
    customAgents: [
      { id: 'fake', name: 'Fake ACP', command: 'x', args: [] },
      { id: 'cwdshared', name: 'Cwd Shared ACP', command: 'x', args: [] },
    ],
    specPatch: (spec, route) => (route === 'local-acp-cwdshared' ? { ...spec, cwdPerProcess: true, sessionPerProcess: false } : spec),
    secretEnvForSession: sessionId => (sessionId === 'authorized' ? { DSH_SECRET_ENV_PROBE: 'scoped-test-value' } : {}),
  })
  t.after(() => adapter.dispose())

  const origSpecOf = adapter.specOf.bind(adapter)
  adapter.specOf = (route) => {
    const spec = origSpecOf(route)
    if (spec !== undefined && route === 'local-acp-cwdshared') return { ...spec, cwdPerProcess: true, sessionPerProcess: false }
    return spec
  }

  for (const provider of ['local-antigravity', 'local-acp-fake', 'local-acp-cwdshared', 'local-claude-code']) {
    const out = await collect(adapter.stream(options('authorized', [user('m1', 'show-shell-env')], { provider })))
    const liveProbe = JSON.parse(out.text)
    assert.equal(liveProbe.granted, true, `${provider}: authorized session receives secret`)
    assert.equal(liveProbe.inherited, false, `${provider}: host env never leaks`)

    const sideText = await adapter.ask('authorized', { system: 'System prompt', prompt: 'show-shell-env', signal: AbortSignal.timeout(30_000) })
    const sideProbe = JSON.parse(sideText)
    assert.equal(sideProbe.granted, false, `${provider}: ephemeral ask() must never receive Bot secrets`)
    assert.equal(sideProbe.inherited, false, `${provider}: ephemeral ask() must never inherit host secrets`)
    assert.notEqual(sideProbe.pid, liveProbe.pid, `${provider}: ephemeral ask() must not share secret-bearing process`)

    await adapter.closeSession('authorized')
  }
})

test('idle-closed shared-process ACP session with retained MCP cleanly evicts retained entry when granted a secret (#3755)', async (t) => {
  withHostProbeEnv(t)
  const records = {}
  let granted = false
  const adapter = makeAdapter({
    records,
    secretEnvForSession: sessionId => (granted && sessionId === 's1' ? { DSH_SECRET_ENV_PROBE: 'scoped-test-value' } : {}),
  })
  t.after(() => adapter.dispose())

  const probe = async (sessionId, messageId) => {
    const out = await collect(adapter.stream(options(sessionId, [user(messageId, 'show-shell-env')], { provider: 'local-acp-fake' })))
    return JSON.parse(out.text)
  }

  const keeper = await probe('keeper', 'm1')
  const before = await probe('s1', 'm1')
  assert.equal(before.pid, keeper.pid)
  assert.equal(before.granted, false)

  // Idle-close s1 while keeper keeps the shared peer warm -> s1 retains its MCP on the shared peer.
  const liveS1 = adapter.live.get('s1')
  const sharedEngine = liveS1.engine
  await adapter.closeLive(liveS1, { idle: true })
  assert.equal(adapter.live.has('s1'), false)
  assert.equal(sharedEngine.retainedMcps.has('s1'), true, 's1 retained its MCP while idle on shared peer')
  const oldRetainedMcp = sharedEngine.retainedMcps.get('s1').mcp

  // Grant secret while s1 is idle-closed; next turn must evict the retained MCP and spawn an isolated secret worker.
  granted = true
  const after = await probe('s1', 'm2')
  assert.equal(after.granted, true)
  assert.equal(after.inherited, false)
  assert.notEqual(after.pid, keeper.pid)
  assert.equal(sharedEngine.retainedMcps.has('s1'), false, 'old retained MCP entry was evicted')
  assert.equal(oldRetainedMcp.closed, true, 'old retained MCP server was closed')
})

test('P1-1a: secretsChanged() immediately terminates suspended secret sessions without waiting for a future stream()', async (t) => {
  withHostProbeEnv(t)
  for (const { provider, promptText, acpArgs = [] } of [
    { provider: 'local-antigravity', promptText: 'ask-permission', acpArgs: ['--agy-modes'] },
    { provider: 'local-acp-fake', promptText: 'ask-permission' },
    { provider: 'local-claude-code', promptText: 'ask-claude-perm' },
  ]) {
    let granted = true
    const records = {}
    const adapter = makeAdapter({
      records,
      acpArgs,
      secretEnvForSession: sessionId => (granted && sessionId === 's1' ? { DSH_SECRET_ENV_PROBE: 'scoped-test-value' } : {}),
    })
    t.after(() => adapter.dispose())

    const messages = [user('m1', promptText)]
    const first = await collect(adapter.stream(options('s1', messages, { provider })))
    const call = first.calls.find(entry => entry.name === 'approve_agent_action')
    assert.ok(call, `${provider}: approval came as a card`)
    const suspendedLive = adapter.live.get('s1')
    assert.equal(suspendedLive.state, 'suspended', `${provider}: live is suspended`)
    const child = provider === 'local-claude-code'
      ? suspendedLive.engineSession.child
      : suspendedLive.engine.workerOf(suspendedLive.engineSession).child
    assert.ok(child, `${provider}: suspended child exists`)
    assert.equal(child.exitCode, null)
    assert.equal(child.signalCode, null)

    // Revoke secret and notify adapter WITHOUT calling stream().
    granted = false
    await adapter.secretsChanged()

    assert.equal(adapter.live.has('s1'), false, `${provider}: suspended live removed immediately on secretsChanged()`)
    assert.ok(child.exitCode !== null || child.signalCode !== null, `${provider}: suspended secret child exited immediately on secretsChanged()`)

    // Later settling the approval card still works on a fresh process with revoked secrets.
    const settled = await collect(adapter.stream(options(
      's1',
      [...messages, toolResult('t1', call.id, '{"decision":"allow"}', false)],
      { provider },
    )))
    assert.equal(settled.finish?.kind, 'stop', `${provider}: settled approval completed on fresh process`)

    const envCheck = await collect(adapter.stream(options(
      's1',
      [...messages, toolResult('t1', call.id, '{"decision":"allow"}', false), user('m2', 'show-shell-env')],
      { provider },
    )))
    const parsed = JSON.parse(envCheck.text)
    assert.equal(parsed.granted, false, `${provider}: fresh process has no revoked secret`)
    assert.equal(parsed.inherited, false, `${provider}: host env never leaked`)
  }
})

test('P1-1b: secretsChanged() during a running turn recycles before queued Turn 2 and closes immediately when queue is empty', async (t) => {
  withHostProbeEnv(t)
  const gateDir = mkdtempSync(join(tmpdir(), 'dsb-3755-gate-'))
  trackTempDir(gateDir)

  // Sub-case 1: running turn WITH queued follow-up message -> Turn 2 MUST run on a fresh process with updated secrets.
  for (const { provider, extraArgs } of [
    { provider: 'local-antigravity', extraArgs: ['--agy-modes'] },
    { provider: 'local-acp-fake', extraArgs: [] },
  ]) {
    const gateFile = join(gateDir, `perm-gate-${provider}`)
    let granted = true
    const records = {}
    const adapter = makeAdapter({
      records,
      acpArgs: [...extraArgs, `--wait-file-after-permission=${gateFile}`],
      secretEnvForSession: sessionId => (granted && sessionId === 's1' ? { DSH_SECRET_ENV_PROBE: 'scoped-test-value' } : {}),
    })
    t.after(() => adapter.dispose())

    const first = user('m1', 'ask-permission')
    const ask = await collect(adapter.stream(options('s1', [first], { provider })))
    const call = ask.calls.find(entry => entry.name === 'approve_agent_action')
    assert.ok(call, `${provider}: permission card emitted`)

    const live1 = adapter.live.get('s1')
    const turn1Worker = live1.engine.workerOf(live1.engineSession)
    const turn1Child = turn1Worker.child
    const turn1Pid = turn1Child.pid
    assert.ok(turn1Pid > 0)

    const approval = toolResult('m2', call.id, JSON.stringify({ decision: 'allow' }), false)
    const followup = user('m3', 'show-shell-env')
    const runningStream = collect(adapter.stream(options('s1', [first, approval, followup], { provider })))

    for (let i = 0; (live1.state !== 'running' || live1.queue.length !== 1) && i < 200; i += 1) await delay(10)
    assert.equal(live1.state, 'running', `${provider}: Turn 1 is running`)
    assert.equal(live1.queue.length, 1, `${provider}: Turn 2 is queued`)

    // Revoke secret while Turn 1 is running.
    granted = false
    await adapter.secretsChanged()
    assert.equal(live1.secretsStale, true, `${provider}: running live marked secretsStale`)
    assert.equal(live1.dead, false, `${provider}: running Turn 1 allowed to complete`)
    assert.equal(turn1Child.exitCode, null)

    // Release Turn 1; drain must close stale live1 and execute queued Turn 2 on a fresh process.
    writeFileSync(gateFile, 'go')
    const combined = await runningStream
    assert.equal(combined.finish?.kind, 'stop')
    assert.ok(turn1Child.exitCode !== null || turn1Child.signalCode !== null, `${provider}: stale Turn 1 child exited`)

    // Verify monotonic block indices (no duplicate index 0) and both Turn 1 + Turn 2 outputs present.
    for (let i = 1; i < combined.blockStartIndices.length; i += 1) {
      assert.ok(combined.blockStartIndices[i] > combined.blockStartIndices[i - 1], `${provider}: block indices strictly increase`)
    }
    const turn2Block = combined.textBlocks.find(block => block.trim().startsWith('{'))
    assert.ok(turn2Block, `${provider}: queued Turn 2 executed and produced output`)
    assert.match(combined.text, /allowed via allow-once/, `${provider}: Turn 1 output preserved`)
    const turn2Probe = JSON.parse(turn2Block)
    assert.notEqual(turn2Probe.pid, turn1Pid, `${provider}: queued Turn 2 ran on a NEW process, not stale Turn 1 process`)
    assert.equal(turn2Probe.granted, false, `${provider}: queued Turn 2 did NOT receive revoked secret`)
    assert.equal(turn2Probe.inherited, false, `${provider}: host env never leaked`)
    assert.equal(records.s1.handedId, 'm3', `${provider}: handed cursor advanced cleanly to queued message`)
  }

  // Sub-case 2: running turn with EMPTY queue -> old secret process exits immediately upon Turn 1 completion.
  {
    const gateFile = join(gateDir, 'empty-queue-gate')
    let granted = true
    const adapter = makeAdapter({
      acpArgs: ['--agy-modes'],
      secretEnvForSession: sessionId => (granted && sessionId === 's1' ? { DSH_SECRET_ENV_PROBE: 'scoped-test-value' } : {}),
    })
    t.after(() => adapter.dispose())

    const pending = collect(adapter.stream(options('s1', [user('m1', `wait-file:${gateFile}`)], { provider: 'local-antigravity' })))
    for (let i = 0; adapter.live.get('s1')?.state !== 'running' && i < 200; i += 1) await delay(10)
    const live = adapter.live.get('s1')
    assert.equal(live.state, 'running')
    const child = live.engine.workerOf(live.engineSession).child
    assert.ok(child)

    granted = false
    await adapter.secretsChanged()
    assert.equal(live.secretsStale, true)
    assert.equal(live.dead, false)

    writeFileSync(gateFile, 'go')
    const out = await pending
    assert.equal(out.finish?.kind, 'stop')
    assert.match(out.text, /waited-ok/)
    assert.equal(adapter.live.has('s1'), false, 'stale live closed immediately on Turn 1 completion instead of lingering idle')
    assert.ok(child.exitCode !== null || child.signalCode !== null, 'revoked-secret child exited immediately after Turn 1')
  }

  // Sub-case 3: running turn aborted while secretsStale -> stale child closes immediately upon abort.
  {
    const gateFile = join(gateDir, 'abort-gate')
    let granted = true
    const adapter = makeAdapter({
      acpArgs: ['--agy-modes'],
      secretEnvForSession: sessionId => (granted && sessionId === 's1' ? { DSH_SECRET_ENV_PROBE: 'scoped-test-value' } : {}),
    })
    t.after(() => adapter.dispose())

    const controller = new AbortController()
    const pending = collect(adapter.stream(options('s1', [user('m1', `wait-file:${gateFile}`)], { provider: 'local-antigravity', signal: controller.signal })))
    for (let i = 0; adapter.live.get('s1')?.state !== 'running' && i < 200; i += 1) await delay(10)
    const live = adapter.live.get('s1')
    const child = live.engine.workerOf(live.engineSession).child
    assert.ok(child)

    granted = false
    await adapter.secretsChanged()
    assert.equal(live.secretsStale, true)

    controller.abort(new Error('user stopped'))
    const out = await pending
    assert.equal(out.finish?.kind, 'aborted')
    assert.equal(adapter.live.has('s1'), false, 'stale live closed immediately on abort')
    assert.ok(child.exitCode !== null || child.signalCode !== null, 'revoked-secret child exited immediately on abort')
  }
})

test('P1-2: closeRetainedSession honors forceRelease during concurrent closing, stale generation, and fires onUnloaded once', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'dsb-3755-p12-'))
  trackTempDir(cwd)

  // Case 1: concurrent non-force + forceRelease while session/close is slow (times out, then later succeeds).
  {
    const engine = new AcpEngine(
      'local-acp-fake',
      { name: 'Fake ACP', kind: 'acp', command: process.execPath, args: [FIXTURES.acp, '--delay-session-close=250'] },
      { findExecutable: path => path, closeTimeoutMs: 60 },
    )
    t.after(() => engine.close())

    const mcp = new LoopbackMcp(() => [], async () => ({ text: 'ok' }))
    await mcp.listen()
    t.after(() => mcp.close())

    const session = await engine.open('s1', { cwd, mcp, preset: 'workspace-write', model: 'default' })
    assert.equal(engine.retainMcp('s1', session, mcp, { cliSessionId: session.acpSessionId }), true)

    let cb1 = 0
    let cb2 = 0
    const p1 = engine.closeRetainedSession('s1', { forceRelease: false, onUnloaded: () => { cb1 += 1 } })
    // Second call arrives while entry.closing is in flight.
    assert.notEqual(engine.retainedMcps.get('s1')?.closing, undefined)
    const p2 = engine.closeRetainedSession('s1', { forceRelease: true, onUnloaded: () => { cb2 += 1 } })

    const [r1, r2] = await Promise.all([p1, p2])
    assert.equal(r1, false, 'non-force timed out as expected')
    assert.equal(r2, true, 'concurrent forceRelease evicted retained entry')
    assert.equal(engine.retainedMcps.has('s1'), false, 'retained entry removed')
    assert.equal(mcp.closed, true, 'retained MCP server closed')
    assert.equal(engine.isUnloadWedged(engine.peer, session.acpSessionId), true, 'current generation marked wedged')
    assert.equal(cb1, 1, 'cb1 fired once on eviction')
    assert.equal(cb2, 1, 'cb2 fired once on eviction')

    // Wait past delayed session/close completion -> onUnloaded MUST NOT double-fire and wedged clears.
    await delay(320)
    assert.equal(cb1, 1, 'cb1 did not double-fire on late session/close')
    assert.equal(cb2, 1, 'cb2 did not double-fire on late session/close')
    assert.equal(engine.isUnloadWedged(engine.peer, session.acpSessionId), false, 'late session/close cleared wedged marker')
  }

  // Case 2: stale generation with forceRelease: true evicts cleanly without poisoning newer generation.
  {
    const engine = new AcpEngine(
      'local-acp-fake',
      { name: 'Fake ACP', kind: 'acp', command: process.execPath, args: [FIXTURES.acp] },
      { findExecutable: path => path },
    )
    t.after(() => engine.close())

    const mcp = new LoopbackMcp(() => [], async () => ({ text: 'ok' }))
    await mcp.listen()
    t.after(() => mcp.close())

    const session = await engine.open('s1', { cwd, mcp, preset: 'workspace-write', model: 'default' })
    assert.equal(engine.retainMcp('s1', session, mcp, { cliSessionId: session.acpSessionId }), true)

    // Advance generation to make the retained entry stale.
    engine.bumpSessionGeneration(engine.peer, session.acpSessionId)

    let cbNonForce = 0
    assert.equal(await engine.closeRetainedSession('s1', { forceRelease: false, onUnloaded: () => { cbNonForce += 1 } }), false)
    assert.equal(cbNonForce, 0)
    assert.equal(engine.retainedMcps.has('s1'), true)

    let cbForce = 0
    assert.equal(await engine.closeRetainedSession('s1', { forceRelease: true, onUnloaded: () => { cbForce += 1 } }), true)
    assert.equal(cbForce, 1, 'onUnloaded fired once on stale-generation forceRelease')
    assert.equal(engine.retainedMcps.has('s1'), false, 'stale retained entry evicted')
    assert.equal(mcp.closed, true, 'stale retained MCP closed')
    assert.equal(engine.isUnloadWedged(engine.peer, session.acpSessionId), false, 'stale generation did NOT poison newer session with wedged flag')
  }
})

test('P1-3: late forget(id, { expectedSession }) never poisons a concurrent in-flight secret open', async (t) => {
  withHostProbeEnv(t)
  const cwd = mkdtempSync(join(tmpdir(), 'dsb-3755-p13-'))
  trackTempDir(cwd)

  for (const { label, spec } of [
    {
      label: 'shared-process ACP (openInSecretWorker)',
      spec: { name: 'Fake ACP', kind: 'acp', command: process.execPath, args: [FIXTURES.acp, '--delay-new=180'] },
    },
    {
      label: 'sessionPerProcess ACP (openInWorker)',
      spec: { name: 'Fake Agy', kind: 'acp', sessionPerProcess: true, cwdPerProcess: true, command: process.execPath, args: [FIXTURES.acp, '--delay-new=180'] },
    },
  ]) {
    const engine = new AcpEngine('local-acp-fake', spec, { findExecutable: path => path })
    t.after(() => engine.close())

    // Simulate an earlier slow open that already completed with lateSession.
    const lateSession = await engine.open('s1', { cwd, preset: 'workspace-write', model: 'default' })

    // Immediately start a second secret-bearing open on the same sessionId.
    const secondOpen = engine.open('s1', {
      cwd,
      preset: 'workspace-write',
      model: 'default',
      env: { DSH_SECRET_ENV_PROBE: 'scoped-test-value' },
    })
    for (let i = 0; !engine.pendingOpens.has('s1') && i < 100; i += 1) await delay(5)
    assert.equal(engine.pendingOpens.has('s1'), true, `${label}: second open registered in pendingOpens`)

    // Late abort cleanup for the first open calls forget with expectedSession: lateSession.
    await engine.forget('s1', { expectedSession: lateSession })

    // Second open MUST succeed unaffected and hold its scoped secret env.
    const freshSession = await secondOpen
    assert.ok(freshSession, `${label}: concurrent second secret open completed cleanly`)
    assert.notEqual(freshSession, lateSession)
    await engine.prompt(freshSession, [{ type: 'text', text: 'show-shell-env' }])
    let text = ''
    for (;;) {
      const event = await freshSession.next()
      if (event.type === 'text') text += event.text
      if (event.type === 'done') break
      if (event.type === 'error') throw event.error
    }
    const probe = JSON.parse(text)
    assert.equal(probe.granted, true, `${label}: second secret open retained scoped secret env`)
    assert.equal(probe.inherited, false)
  }
})

test('P1-4: revoking secrets mid-open immediately kills hanging dedicated secret child and dispose() awaits closingWorkers', async (t) => {
  withHostProbeEnv(t)

  for (const { provider, hangArg, extraArgs = [] } of [
    { provider: 'local-acp-fake', hangArg: '--hang-init' },
    { provider: 'local-acp-fake', hangArg: '--hang-new' },
    { provider: 'local-antigravity', hangArg: '--hang-new', extraArgs: ['--agy-modes'] },
  ]) {
    let granted = true
    const adapter = makeAdapter({
      acpArgs: [...extraArgs, hangArg],
      secretEnvForSession: sessionId => (granted && sessionId === 's1' ? { DSH_SECRET_ENV_PROBE: 'scoped-test-value' } : {}),
    })
    t.after(() => adapter.dispose())

    const streamAttempt = collect(adapter.stream(options('s1', [user('m1', 'hello')], { provider }))).catch(error => ({ error }))

    let secretChild
    for (let i = 0; i < 300; i += 1) {
      const engine = adapter.engines.get(provider)
      const workers = engine === undefined ? [] : [...engine.secretWorkers, ...engine.workers.values()]
      secretChild = workers.find(w => w.child !== undefined)?.child
      if (secretChild !== undefined) break
      await delay(10)
    }
    assert.ok(secretChild, `${provider} (${hangArg}): dedicated secret child spawned`)
    assert.equal(secretChild.exitCode, null)

    const startedAt = Date.now()
    granted = false
    await adapter.secretsChanged()
    const elapsedMs = Date.now() - startedAt

    assert.ok(elapsedMs < 5_000, `${provider} (${hangArg}): mid-open revocation completed quickly (${elapsedMs}ms), not waiting for 30s/60s RPC timeout`)
    assert.ok(secretChild.exitCode !== null || secretChild.signalCode !== null, `${provider} (${hangArg}): hanging secret child exited before secretsChanged() resolved`)

    const outcome = await streamAttempt
    assert.ok(outcome.error, `${provider} (${hangArg}): aborted mid-open stream rejected cleanly`)
  }

  // Verify AcpEngine.close() / adapter.dispose() waits for previously retired closingWorkers.
  {
    const adapter = makeAdapter({
      secretEnvForSession: sessionId => (sessionId === 's1' ? { DSH_SECRET_ENV_PROBE: 'scoped-test-value' } : {}),
    })
    const out = await collect(adapter.stream(options('s1', [user('m1', 'show-shell-env')], { provider: 'local-acp-fake' })))
    assert.equal(JSON.parse(out.text).granted, true)

    const engine = adapter.engines.get('local-acp-fake')
    let slowCloseFinished = false
    let releaseSlowClose
    const slowPromise = new Promise((resolve) => {
      releaseSlowClose = () => {
        slowCloseFinished = true
        resolve()
      }
    })
    engine.trackClosing(slowPromise)

    const disposing = adapter.dispose()
    await delay(30)
    assert.equal(slowCloseFinished, false)
    releaseSlowClose()
    await disposing
    assert.equal(slowCloseFinished, true, 'dispose() waited for tracked closingWorkers before resolving')
  }
})

test('P2-2: openInSecretWorker drains and automatically retires a superseded recovery worker with active session or in-flight open', async (t) => {
  withHostProbeEnv(t)
  const cwd = mkdtempSync(join(tmpdir(), 'dsb-3755-p22-'))
  trackTempDir(cwd)

  // Sub-case A: recovery worker has an active session (sessions.size === 1) + retained MCP when superseded.
  {
    const engine = new AcpEngine(
      'local-acp-fake',
      { name: 'Fake ACP', kind: 'acp', command: process.execPath, args: [FIXTURES.acp] },
      { findExecutable: path => path },
    )
    t.after(() => engine.close())

    const s1Shared = await engine.open('s1', { cwd, preset: 'workspace-write', model: 'default' })
    engine.markUnloadWedged(engine.peer, s1Shared.acpSessionId)

    const mcp = new LoopbackMcp(() => [], async () => ({ text: 'ok' }))
    await mcp.listen()
    t.after(() => mcp.close())

    const s1Recovery = await engine.open('s1', { cwd, mcp, resumeId: s1Shared.acpSessionId, preset: 'workspace-write', model: 'default' })
    const recoveryWorker = engine.sessionWorkers.get('s1')
    assert.ok(recoveryWorker && engine.recoveryWorkers.has(recoveryWorker), 's1 opened in recoveryWorker')
    assert.equal(recoveryWorker.sessions.size, 1, 'recoveryWorker holds active session')
    assert.equal(recoveryWorker.keepWarm, true)
    assert.equal(engine.retainMcp('s1', s1Recovery, mcp, { cliSessionId: s1Recovery.acpSessionId }), true)
    assert.equal(recoveryWorker.retainedMcps.size, 1)
    const recoveryChild = recoveryWorker.child
    assert.ok(recoveryChild && recoveryChild.exitCode === null)

    // Supersede recoveryWorker with a secret-isolated worker while s1Recovery is still active.
    const s1Secret = await engine.open('s1', {
      cwd,
      preset: 'workspace-write',
      model: 'default',
      env: { DSH_SECRET_ENV_PROBE: 'scoped-test-value' },
    })
    assert.ok(s1Secret)
    assert.equal(s1Recovery._aborted, true, 'active recovery session was aborted on supersession')
    assert.equal(recoveryWorker.keepWarm, false, 'superseded recoveryWorker had keepWarm cleared')
    assert.equal(recoveryWorker.sessions.size, 0, 'superseded recoveryWorker forgot active sessions')
    assert.equal(recoveryWorker.retainedMcps.size, 0, 'superseded recoveryWorker closed retained MCPs')
    assert.equal(mcp.closed, true, 'retained MCP on superseded recoveryWorker was closed')
    assert.equal(engine.recoveryWorkers.has(recoveryWorker), false, 'superseded recoveryWorker retired without engine.close()')
    await waitForChildExit(recoveryChild)
  }

  // Sub-case B: real in-flight openInRecoveryWorker racing with openInSecretWorker.
  {
    const engine = new AcpEngine(
      'local-acp-fake',
      { name: 'Fake ACP', kind: 'acp', command: process.execPath, args: [FIXTURES.acp, '--delay-load=300'] },
      { findExecutable: path => path },
    )
    t.after(() => engine.close())

    const s1Shared = await engine.open('s1', { cwd, preset: 'workspace-write', model: 'default' })
    engine.markUnloadWedged(engine.peer, s1Shared.acpSessionId)

    // Start a real slow recovery open (session/load delayed by 300ms).
    const recoveryOpen = engine.open('s1', { cwd, resumeId: s1Shared.acpSessionId, preset: 'workspace-write', model: 'default' })
    let recoveryWorker
    for (let i = 0; i < 200; i += 1) {
      const candidate = engine.sessionWorkers.get('s1')
      if (candidate !== undefined && engine.recoveryWorkers.has(candidate) && candidate.inFlight > 0 && candidate.child !== undefined) {
        recoveryWorker = candidate
        break
      }
      await delay(5)
    }
    assert.ok(recoveryWorker, 'in-flight recoveryWorker spawned and waiting on session/load')
    const recoveryChild = recoveryWorker.child
    assert.equal(recoveryChild.exitCode, null)

    // Supersede with openInSecretWorker while recoveryOpen is still in flight.
    const s1Secret = await engine.open('s1', {
      cwd,
      preset: 'workspace-write',
      model: 'default',
      env: { DSH_SECRET_ENV_PROBE: 'scoped-test-value' },
    })
    assert.ok(s1Secret)
    assert.equal(recoveryWorker.superseded, true)
    assert.equal(recoveryWorker.keepWarm, false)

    // In-flight recoveryOpen must reject with LOCAL_AGENT_EXIT and auto-retire recoveryWorker without engine.close().
    await assert.rejects(recoveryOpen, err => err?.code === 'LOCAL_AGENT_EXIT')
    assert.equal(recoveryWorker.inFlight, 0)
    assert.equal(recoveryWorker.sessions.size, 0)
    assert.equal(engine.recoveryWorkers.has(recoveryWorker), false, 'in-flight superseded recoveryWorker auto-retired')
    await waitForChildExit(recoveryChild)

    // Secret worker session remains intact and holds its scoped secret.
    await engine.prompt(s1Secret, [{ type: 'text', text: 'show-shell-env' }])
    let text = ''
    for (;;) {
      const event = await s1Secret.next()
      if (event.type === 'text') text += event.text
      if (event.type === 'done') break
      if (event.type === 'error') throw event.error
    }
    const probe = JSON.parse(text)
    assert.equal(probe.granted, true)
    assert.equal(probe.inherited, false)
  }
})

test('createRuntime end-to-end secret-set, file-mode 0600 creation, onSecretPrefsChanged, and secret-delete cleanup', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-3755-e2e-'))
  trackTempDir(home)
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['m1'],
    revision: 1,
    bots: {
      m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief', lab: 'deepseek', instructions: '', createdAt: 1 },
      b1: { id: 'b1', sessionId: 'b1', name: 'Worker', role: 'Dev', lab: 'deepseek', model: 'local-antigravity/default', instructions: '', createdAt: 2 },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))
  const ctx = fakeContext()
  t.after(() => ctx.dispose())
  const rt = createRuntime(ctx, { home })
  await rt.load()

  let secretChangeNotifications = 0
  const origSecretsChanged = rt.secretsChanged
  rt.secretsChanged = () => {
    secretChangeNotifications += 1
    return origSecretsChanged?.()
  }

  // Env mode: secret-set exposes $DSH_SECRET_ENV_PROBE to b1 and triggers secretsChanged.
  await rt.secretEndpoint('secret-set', { name: 'ENV_PROBE', value: 'scoped-test-value', scope: ['b1'], purpose: 'API key' })
  assert.ok(secretChangeNotifications >= 1)
  assert.deepEqual(rt.secretEnvForSession('b1'), { DSH_SECRET_ENV_PROBE: 'scoped-test-value' })
  assert.deepEqual(rt.secretEnvForSession('m1'), {})

  // Switch to file mode via onSecretPrefsChanged({ shellModeChanged: true }).
  const beforeSwitch = secretChangeNotifications
  rt.state.prefs = { ...rt.state.prefs, secretShellMode: 'file' }
  rt.onSecretPrefsChanged({ shellModeChanged: true })
  assert.ok(secretChangeNotifications > beforeSwitch, 'shellModeChanged notified secretsChanged')

  const fileEnv = rt.secretEnvForSession('b1')
  const filePath = fileEnv.DSH_SECRET_FILE_ENV_PROBE
  assert.equal(typeof filePath, 'string')
  assert.ok(filePath.startsWith(join(home, 'secret-files')), 'secret file lives under <home>/secret-files/')
  assert.equal(existsSync(filePath), true)
  if (process.platform !== 'win32') {
    assert.equal(statSync(filePath).mode & 0o777, 0o600, 'secret file permissions are 0600')
  }
  assert.equal(readFileSync(filePath, 'utf8'), 'scoped-test-value')

  // Revoking via secret-delete removes the 0600 file and clears secretEnvForSession.
  const beforeDelete = secretChangeNotifications
  await rt.secretEndpoint('secret-delete', { name: 'ENV_PROBE' })
  assert.ok(secretChangeNotifications > beforeDelete, 'secret-delete notified secretsChanged')
  assert.equal(existsSync(filePath), false, 'revoked 0600 secret file was cleaned up from disk')
  assert.deepEqual(rt.secretEnvForSession('b1'), {})
})

test('probeModels() / listModels() never borrow secret-isolated workers or receive secret env', async (t) => {
  withHostProbeEnv(t)
  const logDir = mkdtempSync(join(tmpdir(), 'dsb-3755-probe-env-'))
  trackTempDir(logDir)

  for (const { provider, isCwdShared } of [
    { provider: 'local-acp-fake', isCwdShared: false },
    { provider: 'local-acp-cwdshared', isCwdShared: true },
  ]) {
    const envLog = join(logDir, `env-${provider}.jsonl`)
    const adapter = makeAdapter({
      acpArgs: [`--record-env=${envLog}`],
      customAgents: [
        { id: 'fake', name: 'Fake ACP', command: 'x', args: [] },
        { id: 'cwdshared', name: 'Cwd Shared ACP', command: 'x', args: [] },
      ],
      specPatch: (spec, route) => (route === 'local-acp-cwdshared' ? { ...spec, cwdPerProcess: true, sessionPerProcess: false } : spec),
      secretEnvForSession: sessionId => (sessionId === 'authorized' ? { DSH_SECRET_ENV_PROBE: 'scoped-test-value' } : {}),
    })
    t.after(() => adapter.dispose())

    if (isCwdShared) {
      const origSpecOf = adapter.specOf.bind(adapter)
      adapter.specOf = (route) => {
        const spec = origSpecOf(route)
        return spec !== undefined && route === 'local-acp-cwdshared' ? { ...spec, cwdPerProcess: true, sessionPerProcess: false } : spec
      }
    }

    // Activate ONLY a secret-isolated session on this route.
    const out = await collect(adapter.stream(options('authorized', [user('m1', 'show-shell-env')], { provider })))
    const liveProbe = JSON.parse(out.text)
    assert.equal(liveProbe.granted, true)

    // Probe models while ONLY the secret-isolated worker is active.
    adapter.dropModelCache(provider)
    const probed = await adapter.probeModels(provider)
    assert.ok(probed.some(model => model.id === 'fake-large'), `${provider}: probeModels discovered models`)
    const listed = await adapter.listModels(provider)
    assert.ok(listed.some(model => model.id === 'fake-large'))

    const entries = readFileSync(envLog, 'utf8').trim().split('\n').map(JSON.parse)
    const probeEntries = entries.filter(entry => entry.pid !== liveProbe.pid)
    assert.ok(probeEntries.length >= 1, `${provider}: probe spawned its own isolated process instead of borrowing secret worker`)
    for (const entry of probeEntries) {
      assert.equal(entry.granted, false, `${provider}: probe process must never receive session secret`)
      assert.equal(entry.inherited, false, `${provider}: probe process must never inherit host secret`)
      assert.equal(entry.otherBot, false)
    }
  }
})

test('P2-1: list_secrets, request_secret, savedNote, and adapter instructions stay truthful for supportsSecretEnv: false and group local-agent sessions', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-3755-p21-'))
  trackTempDir(home)
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['m1'],
    revision: 1,
    bots: {
      m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief', lab: 'deepseek', instructions: '', createdAt: 1 },
      b1: { id: 'b1', sessionId: 'b1', name: 'Worker', role: 'Dev', lab: 'deepseek', instructions: '', createdAt: 2 },
    },
    rooms: {
      r1: { id: 'r1', name: 'Room', customName: true, members: ['m1', 'b1'], sessions: { m1: 'g-m1', b1: 'g-b1' } },
    },
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))
  const ctx = fakeContext()
  t.after(() => ctx.dispose())
  const rt = createRuntime(ctx, { home })
  await rt.load()
  rt.chatOwners.set('b1', 'b1')
  rt.groupOwners.set('g-b1', { botId: 'b1', roomId: 'r1' })
  rt.groupOwners.set('g-m1', { botId: 'm1', roomId: 'r1' })

  const deliveredNotes = []
  rt.deliver = async (payload) => { deliveredNotes.push(payload) }

  await rt.secretEndpoint('secret-set', { name: 'ALREADY_TOKEN', value: 'secret-value-already', scope: ['b1', 'm1'], purpose: 'API' })
  await rt.secretEndpoint('secret-set', { name: 'ALLOW_TOKEN', value: 'secret-value-allow', scope: ['m1'], purpose: 'Allow me' })

  const listTool = rt.teamTools.find(tool => tool.name === 'list_secrets')
  const reqTool = rt.teamTools.find(tool => tool.name === 'request_secret')

  // 1) Engine with supportsSecretEnv: false -> list_secrets, request_secret (already-granted), and savedNote all stay honest.
  rt.localAgentCapability = (botId) => (botId === 'b1'
    ? { isLocalAgent: true, engineKind: 'acp', supportsSecretEnv: false }
    : { isLocalAgent: false, engineKind: null, supportsSecretEnv: true })

  const listedNoEnv = await listTool.execute({}, { agent: { id: 'b1', session: { id: 'b1' } } })
  assert.match(listedNoEnv, /unavailable on this local agent/i)
  assert.doesNotMatch(listedNoEnv, /you may use it as \$DSH_SECRET_ALREADY_TOKEN/)

  const alreadyNoEnv = await reqTool.execute({ name: 'ALREADY_TOKEN', purpose: 'use it' }, { agent: { id: 'b1', session: { id: 'b1' } } })
  assert.match(alreadyNoEnv, /unavailable on this local agent/i)
  assert.doesNotMatch(alreadyNoEnv, /may use it: \$DSH_SECRET_ALREADY_TOKEN/)

  // Pending fill card -> secret-set -> savedNote must NOT promise $DSH_SECRET_NEW_TOKEN.
  await reqTool.execute({ name: 'NEW_TOKEN', purpose: 'need new token' }, { agent: { id: 'b1', session: { id: 'b1' } } })
  const fillReq = rt.state.secretRequests.b1.find(req => req.name === 'NEW_TOKEN' && req.status === 'pending')
  assert.ok(fillReq)
  await rt.secretEndpoint('secret-set', { requestId: fillReq.id, value: 'brand-new-secret-val', scope: 'bot' })
  const fillNote = deliveredNotes.at(-1)?.text ?? ''
  assert.match(fillNote, /unavailable on this local agent/i)
  assert.doesNotMatch(fillNote, /Use it as \$DSH_SECRET_NEW_TOKEN/)

  // Pending allow card -> secret-allow -> savedNote must NOT promise $DSH_SECRET_ALLOW_TOKEN.
  await reqTool.execute({ name: 'ALLOW_TOKEN', purpose: 'need allow token' }, { agent: { id: 'b1', session: { id: 'b1' } } })
  const allowReq = rt.state.secretRequests.b1.find(req => req.name === 'ALLOW_TOKEN' && req.status === 'pending')
  assert.ok(allowReq)
  await rt.secretEndpoint('secret-allow', { requestId: allowReq.id })
  const allowNote = deliveredNotes.at(-1)?.text ?? ''
  assert.match(allowNote, /unavailable on this local agent/i)
  assert.doesNotMatch(allowNote, /Use it as \$DSH_SECRET_ALLOW_TOKEN/)

  // 2) Group local-agent session (even when engine supportsSecretEnv: true) must NOT promise $DSH_SECRET_*.
  rt.localAgentCapability = (botId) => (botId === 'b1'
    ? { isLocalAgent: true, engineKind: 'acp', supportsSecretEnv: true }
    : { isLocalAgent: false, engineKind: null, supportsSecretEnv: true })

  const groupLocalListed = await listTool.execute({}, { agent: { id: 'g-b1', session: { id: 'g-b1' } } })
  assert.match(groupLocalListed, /unavailable for local agents in group sessions/i)
  assert.doesNotMatch(groupLocalListed, /you may use it as \$DSH_SECRET_ALREADY_TOKEN/)

  // Model-backed Bot in the same group still uses $DSH_SECRET_* (via run_vault_command).
  const groupModelListed = await listTool.execute({}, { agent: { id: 'g-m1', session: { id: 'g-m1' } } })
  assert.match(groupModelListed, /you may use it as \$DSH_SECRET_ALREADY_TOKEN/)

  // 2b) Group background task calling request_secret on an already-saved key must respect group local-agent status.
  rt.taskOwners.set('task-g-b1', { botId: 'b1', taskId: 'task-1', roomId: 'r1' })
  rt.chatOwners.set('task-g-b1', 'b1')
  rt.taskOwners.set('task-g-m1', { botId: 'm1', taskId: 'task-2', roomId: 'r1' })
  rt.chatOwners.set('task-g-m1', 'm1')

  const groupTaskLocalReq = await reqTool.execute(
    { name: 'ALREADY_TOKEN', purpose: 'use in group task' },
    { agent: { id: 'task-g-b1', session: { id: 'task-g-b1' } } },
  )
  assert.match(groupTaskLocalReq, /unavailable for local agents in group sessions/i)
  assert.doesNotMatch(groupTaskLocalReq, /may use it: \$DSH_SECRET_ALREADY_TOKEN/)

  const groupTaskModelReq = await reqTool.execute(
    { name: 'ALREADY_TOKEN', purpose: 'use in group task' },
    { agent: { id: 'task-g-m1', session: { id: 'task-g-m1' } } },
  )
  assert.match(groupTaskModelReq, /may use it: \$DSH_SECRET_ALREADY_TOKEN/)

  // 3) Adapter instructions for a group local-agent session explicitly append group no-secret-env rule.
  const recDir = mkdtempSync(join(tmpdir(), 'dsb-3755-grp-rec-'))
  trackTempDir(recDir)
  const recordPath = join(recDir, 'acp.jsonl')
  const adapter = makeAdapter({
    acpArgs: ['--record', recordPath],
    isGroupSession: sid => sid === 'g-b1',
    secretEnvForSession: () => ({}),
  })
  t.after(() => adapter.dispose())

  await collect(adapter.stream(options(
    'g-b1',
    [system('sys', 'Base team instructions'), user('m1', 'hello')],
    { provider: 'local-acp-fake' },
  )))
  const rpcLog = readFileSync(recordPath, 'utf8')
  assert.match(rpcLog, /Shell environment injection for DS Bot Secrets.*unavailable for local agents in group sessions/i)
})

test('secretsChangedPending re-entrancy processes mutations arriving during an in-flight secretsChanged() pass', async (t) => {
  withHostProbeEnv(t)
  const envBySession = {
    s1: { DSH_SECRET_ENV_PROBE: 'scoped-test-value' },
    s2: { DSH_SECRET_OTHER_PROBE: 'other-bot-value' },
  }
  const adapter = makeAdapter({
    acpArgs: ['--agy-modes'],
    secretEnvForSession: sessionId => ({ ...envBySession[sessionId] }),
  })
  t.after(() => adapter.dispose())

  await collect(adapter.stream(options('s1', [user('m1', 'show-shell-env')], { provider: 'local-antigravity' })))
  await collect(adapter.stream(options('s2', [user('m1', 'show-shell-env')], { provider: 'local-antigravity' })))
  const s1Child = adapter.live.get('s1').engine.workerOf(adapter.live.get('s1').engineSession).child
  const s2Child = adapter.live.get('s2').engine.workerOf(adapter.live.get('s2').engineSession).child

  // Hold the first closeLive briefly so a second secretsChanged() call lands re-entrantly.
  let releaseFirstClose
  const origCloseLive = adapter.closeLive.bind(adapter)
  let heldOnce = false
  adapter.closeLive = async (live, opts) => {
    if (!heldOnce && live.sessionId === 's1') {
      heldOnce = true
      await new Promise((resolve) => { releaseFirstClose = resolve })
    }
    return origCloseLive(live, opts)
  }

  envBySession.s1 = {}
  const p1 = adapter.secretsChanged()
  for (let i = 0; releaseFirstClose === undefined && i < 100; i += 1) await delay(5)
  assert.equal(adapter.syncingSecrets, true)

  // While pass 1 is awaiting s1 close, revoke s2 and call secretsChanged() re-entrantly.
  envBySession.s2 = {}
  const p2 = adapter.secretsChanged()
  assert.equal(adapter.secretsChangedPending, true, 're-entrant secretsChanged() armed secretsChangedPending')

  releaseFirstClose()
  await Promise.all([p1, p2])

  assert.equal(adapter.live.has('s1'), false, 's1 closed in pass 1')
  assert.equal(adapter.live.has('s2'), false, 's2 closed in re-entrant pass 2 before p2 resolved')
  assert.ok(s1Child.exitCode !== null || s1Child.signalCode !== null)
  assert.ok(s2Child.exitCode !== null || s2Child.signalCode !== null)
})

test('R2 P1-2: aborting during slow openEngineSession or before sendInput inside reopenStaleLive preserves queued m3 and retries cleanly', async (t) => {
  withHostProbeEnv(t)
  const gateDir = mkdtempSync(join(tmpdir(), 'dsb-3755-r2-p12-'))
  trackTempDir(gateDir)

  // Sub-case 1: abort options.signal while openEngineSession() is slow inside reopenStaleLive().
  {
    const gateFile = join(gateDir, 'perm-gate-slow-open')
    let granted = true
    const records = {}
    const adapter = makeAdapter({
      records,
      acpArgs: ['--agy-modes', `--wait-file-after-permission=${gateFile}`],
      secretEnvForSession: sessionId => (granted && sessionId === 's1' ? { DSH_SECRET_ENV_PROBE: 'scoped-test-value' } : {}),
    })
    t.after(() => adapter.dispose())

    const first = user('m1', 'ask-permission')
    const ask = await collect(adapter.stream(options('s1', [first], { provider: 'local-antigravity' })))
    const call = ask.calls.find(entry => entry.name === 'approve_agent_action')
    assert.ok(call)
    const live1 = adapter.live.get('s1')
    const turn1Child = live1.engine.workerOf(live1.engineSession).child
    const turn1Pid = turn1Child.pid

    // Intercept the second engine.open() call (inside reopenStaleLive) with a slow gate.
    const agyEngine = live1.engine
    const origEngineOpen = agyEngine.open.bind(agyEngine)
    let holdReopen = true
    let reopenEntered
    let reopenOpenArgs
    let releaseSlowOpen
    const slowOpenReady = new Promise((resolve) => { reopenEntered = resolve })
    agyEngine.open = (sid, openArgs) => {
      if (holdReopen) {
        holdReopen = false
        reopenOpenArgs = openArgs
        reopenEntered()
        return new Promise((resolve) => { releaseSlowOpen = resolve }).then(() => origEngineOpen(sid, openArgs))
      }
      return origEngineOpen(sid, openArgs)
    }

    const controller = new AbortController()
    const approval = toolResult('m2', call.id, JSON.stringify({ decision: 'allow' }), false)
    const followup = user('m3', 'show-shell-env')
    const runningStream = collect(adapter.stream(options('s1', [first, approval, followup], {
      provider: 'local-antigravity',
      signal: controller.signal,
    })))

    for (let i = 0; (live1.state !== 'running' || live1.queue.length !== 1) && i < 200; i += 1) await delay(10)
    assert.equal(live1.state, 'running')
    assert.equal(live1.queue.length, 1)

    // Revoke secret while Turn 1 runs, then release Turn 1 so drain() enters reopenStaleLive().
    granted = false
    await adapter.secretsChanged()
    assert.equal(live1.secretsStale, true)
    writeFileSync(gateFile, 'go')

    await slowOpenReady
    assert.equal(reopenOpenArgs?.signal, controller.signal, 'reopenStaleLive forwarded options.signal into openEngineSession')

    // Abort while slow openEngineSession() is pending -> must finish aborted immediately without advancing handedId.
    const abortStart = Date.now()
    controller.abort(new Error('user stopped during reopen'))
    const aborted = await runningStream
    assert.ok(Date.now() - abortStart < 3_000, 'abort during slow openEngineSession returned promptly')
    assert.equal(aborted.finish?.kind, 'aborted')
    assert.notEqual(records.s1?.handedId, 'm3', 'records.s1.handedId must NOT advance to m3 when aborted before dispatch')
    await waitForChildExit(turn1Child)

    // Release the orphaned slow open promise so late cleanup can finish cleanly.
    releaseSlowOpen?.()
    await delay(30)

    // Retrying with the same message list must deliver m3 on a fresh process with revoked secrets.
    const retried = await collect(adapter.stream(options('s1', [first, approval, followup], {
      provider: 'local-antigravity',
    })))
    assert.equal(retried.finish?.kind, 'stop')
    const probe = JSON.parse(retried.text)
    assert.notEqual(probe.pid, turn1Pid)
    assert.equal(probe.granted, false)
    assert.equal(probe.inherited, false)
    assert.equal(records.s1?.handedId, 'm3', 'retrying delivered m3 and advanced handedId')
  }

  // Sub-case 2: abort right before sendInput() inside reopenStaleLive() leaves no bogus dispatched/turnConfirmed flags and preserves m3.
  {
    const gateFile = join(gateDir, 'perm-gate-pre-send')
    let granted = true
    const records = {}
    const adapter = makeAdapter({
      records,
      acpArgs: ['--agy-modes', `--wait-file-after-permission=${gateFile}`],
      secretEnvForSession: sessionId => (granted && sessionId === 's1' ? { DSH_SECRET_ENV_PROBE: 'scoped-test-value' } : {}),
    })
    t.after(() => adapter.dispose())

    const first = user('m1', 'ask-permission')
    const ask = await collect(adapter.stream(options('s1', [first], { provider: 'local-antigravity' })))
    const call = ask.calls.find(entry => entry.name === 'approve_agent_action')
    assert.ok(call)
    const live1 = adapter.live.get('s1')

    const controller = new AbortController()
    const origOpenEngineSession = adapter.openEngineSession.bind(adapter)
    let intercepted = false
    let sendInputCallsAfterAbort = 0
    const origSendInput = adapter.sendInput.bind(adapter)
    adapter.sendInput = (...args) => {
      if (controller.signal.aborted) sendInputCallsAfterAbort += 1
      return origSendInput(...args)
    }
    adapter.openEngineSession = async (...args) => {
      const result = await origOpenEngineSession(...args)
      if (!intercepted) {
        intercepted = true
        controller.abort(new Error('aborted right before sendInput'))
      }
      return result
    }

    const approval = toolResult('m2', call.id, JSON.stringify({ decision: 'allow' }), false)
    const followup = user('m3', 'show-shell-env')
    const runningStream = collect(adapter.stream(options('s1', [first, approval, followup], {
      provider: 'local-antigravity',
      signal: controller.signal,
    })))

    for (let i = 0; (live1.state !== 'running' || live1.queue.length !== 1) && i < 200; i += 1) await delay(10)
    granted = false
    await adapter.secretsChanged()
    writeFileSync(gateFile, 'go')

    const aborted = await runningStream
    assert.equal(aborted.finish?.kind, 'aborted')
    assert.equal(sendInputCallsAfterAbort, 0, 'sendInput must not be called when already aborted')
    assert.notEqual(records.s1?.handedId, 'm3', 'handedId must not advance when aborted before sendInput')
    const freshLive = adapter.live.get('s1')
    if (freshLive !== undefined) {
      assert.equal(freshLive.dispatched, false, 'freshLive must not retain bogus dispatched: true')
      assert.equal(freshLive.turnConfirmed, false, 'freshLive must not retain bogus turnConfirmed: true')
    }

    const retried = await collect(adapter.stream(options('s1', [first, approval, followup], {
      provider: 'local-antigravity',
    })))
    assert.equal(retried.finish?.kind, 'stop')
    const probe = JSON.parse(retried.text)
    assert.equal(probe.granted, false)
    assert.equal(records.s1?.handedId, 'm3')
  }
})

test('R2 P1-3: non-fatal prompt error on a secretsStale live with pending calls still closes stale process immediately', async (t) => {
  withHostProbeEnv(t)
  const gateDir = mkdtempSync(join(tmpdir(), 'dsb-3755-r2-p13-'))
  trackTempDir(gateDir)
  const gateFile = join(gateDir, 'error-pending-gate')

  let granted = true
  const records = {}
  const adapter = makeAdapter({
    records,
    acpArgs: ['--agy-modes'],
    secretEnvForSession: sessionId => (granted && sessionId === 's1' ? { DSH_SECRET_ENV_PROBE: 'scoped-test-value' } : {}),
  })
  t.after(() => adapter.dispose())

  const pendingStream = collect(adapter.stream(options('s1', [user('m1', `wait-file:${gateFile}`)], { provider: 'local-antigravity' })))
  for (let i = 0; adapter.live.get('s1')?.state !== 'running' && i < 200; i += 1) await delay(10)
  const live = adapter.live.get('s1')
  assert.equal(live.state, 'running')
  const child = live.engine.workerOf(live.engineSession).child
  assert.ok(child && child.exitCode === null)

  // Attach an active pending bridged call while the turn is running.
  let pendingResolution
  live.pending.set('call-stale-1', {
    name: 'message_bot',
    resolve: (result) => { pendingResolution = result },
  })
  assert.equal(live.pending.size, 1)

  // Revoke secret while running -> marked secretsStale, allowed to finish current turn.
  granted = false
  await adapter.secretsChanged()
  assert.equal(live.secretsStale, true)
  assert.equal(live.dead, false)

  // Inject a non-fatal prompt error while live.pending.size > 0.
  live.push({ type: 'error', error: Object.assign(new Error('non-fatal prompt failure'), { code: 'LOCAL_AGENT_ERROR' }) })

  await assert.rejects(pendingStream, err => err?.code === 'LOCAL_AGENT_ERROR')
  assert.equal(adapter.live.has('s1'), false, 'stale live with pending.size > 0 must be closed immediately on error')
  assert.ok(child.exitCode !== null || child.signalCode !== null, 'old secret-bearing process exited immediately on error')
  assert.deepEqual(pendingResolution, { text: 'secret access changed for this conversation', isError: true })
  assert.equal(adapter.carriedSessionState.get('s1')?.orphanedPending?.has('call-stale-1'), true, 'pending call was stashed into carriedSessionState before stopTurn')
  assert.equal(records.s1?.handedId, undefined, 'unread turn rolled back on error')

  // Next turn opens a fresh process without the revoked secret.
  const next = await collect(adapter.stream(options('s1', [user('m2', 'show-shell-env')], { provider: 'local-antigravity' })))
  assert.equal(next.finish?.kind, 'stop')
  const probe = JSON.parse(next.text)
  assert.equal(probe.granted, false)
  assert.equal(probe.inherited, false)
})

test('R2 P2-2: synchronous re-entrant secretsChanged() during secretEnvForSession() awaits full completion', async (t) => {
  withHostProbeEnv(t)
  const envBySession = {
    s1: { DSH_SECRET_ENV_PROBE: 'scoped-test-value' },
    s2: { DSH_SECRET_OTHER_PROBE: 'other-bot-value' },
  }
  let triggerReentrant = false
  let reentrantPromise
  const adapter = makeAdapter({
    acpArgs: ['--agy-modes'],
    secretEnvForSession: (sessionId) => {
      if (triggerReentrant && sessionId === 's1') {
        triggerReentrant = false
        // Mutate s2 and re-enter secretsChanged() SYNCHRONOUSLY during pass 1.
        envBySession.s2 = {}
        reentrantPromise = adapter.secretsChanged()
      }
      return { ...envBySession[sessionId] }
    },
  })
  t.after(() => adapter.dispose())

  await collect(adapter.stream(options('s1', [user('m1', 'show-shell-env')], { provider: 'local-antigravity' })))
  await collect(adapter.stream(options('s2', [user('m1', 'show-shell-env')], { provider: 'local-antigravity' })))
  const s1Child = adapter.live.get('s1').engine.workerOf(adapter.live.get('s1').engineSession).child
  const s2Child = adapter.live.get('s2').engine.workerOf(adapter.live.get('s2').engineSession).child

  let releaseClose
  const origCloseLive = adapter.closeLive.bind(adapter)
  let held = false
  adapter.closeLive = async (live, opts) => {
    if (!held && live.sessionId === 's1') {
      held = true
      await new Promise((resolve) => { releaseClose = resolve })
    }
    return origCloseLive(live, opts)
  }

  envBySession.s1 = {}
  triggerReentrant = true
  const outerPromise = adapter.secretsChanged()
  assert.ok(reentrantPromise && typeof reentrantPromise.then === 'function', 'synchronous re-entrant secretsChanged() returned a real completion promise')

  let reentrantSettled = false
  void reentrantPromise.then(() => { reentrantSettled = true })
  for (let i = 0; releaseClose === undefined && i < 100; i += 1) await delay(5)
  await delay(30)
  assert.equal(reentrantSettled, false, 'synchronous re-entrant caller must not resolve before in-flight passes complete')

  releaseClose()
  await Promise.all([outerPromise, reentrantPromise])
  assert.equal(reentrantSettled, true)
  assert.equal(adapter.live.has('s1'), false)
  assert.equal(adapter.live.has('s2'), false)
  assert.ok(s1Child.exitCode !== null || s1Child.signalCode !== null)
  assert.ok(s2Child.exitCode !== null || s2Child.signalCode !== null)
})

test('closeLive rechecks engineInUse after awaiting worker exit so a sibling turn on the same cached route survives', async (t) => {
  withHostProbeEnv(t)
  const gateDir = mkdtempSync(join(tmpdir(), 'dsb-3755-sibling-'))
  trackTempDir(gateDir)
  const siblingGate = join(gateDir, 'sibling-gate')

  let grantedA = true
  const adapter = makeAdapter({
    acpArgs: ['--agy-modes'],
    secretEnvForSession: sessionId => (grantedA && sessionId === 'bot-a' ? { DSH_SECRET_ENV_PROBE: 'scoped-test-value' } : {}),
  })
  t.after(() => adapter.dispose())

  // Bot A is the sole active session on the cached local-antigravity route.
  const firstA = await collect(adapter.stream(options('bot-a', [user('a1', 'show-shell-env')], { provider: 'local-antigravity' })))
  assert.equal(firstA.finish?.kind, 'stop')
  assert.equal(JSON.parse(firstA.text).granted, true)

  const engine = adapter.live.get('bot-a').engine
  let releaseForget
  let engineCloseCalls = 0
  const origForget = engine.forget.bind(engine)
  engine.forget = (sessionId, opts) => {
    const inner = origForget(sessionId, opts)
    if (sessionId !== 'bot-a') return inner
    return new Promise((resolve) => {
      releaseForget = async () => {
        await Promise.resolve(inner)
        resolve()
      }
    })
  }
  const origClose = engine.close.bind(engine)
  engine.close = async (...args) => {
    engineCloseCalls += 1
    return origClose(...args)
  }

  // Revoke Bot A's secret: closeLive deletes bot-a from adapter.live, sees engineInUse === false,
  // and suspends on awaiting engine.forget().
  grantedA = false
  const revokePromise = adapter.secretsChanged()
  for (let i = 0; releaseForget === undefined && i < 100; i += 1) await delay(5)
  assert.ok(releaseForget, 'closeLive must reach and await engine.forget()')

  // While Bot A's worker exit is still pending, Bot B starts an active turn on the same cached route.
  const botBStream = collect(adapter.stream(options('bot-b', [user('b1', `wait-file:${siblingGate}`)], { provider: 'local-antigravity' })))
  for (let i = 0; adapter.live.get('bot-b')?.state !== 'running' && i < 200; i += 1) await delay(10)
  assert.equal(adapter.live.get('bot-b')?.state, 'running', 'Bot B started on the cached route while Bot A was closing')
  assert.equal(adapter.live.get('bot-b')?.engine, engine, 'Bot B shares the same cached engine instance')

  // Now let Bot A's worker exit finish. closeLive must recheck engineInUse() and NOT close the engine.
  await releaseForget()
  await revokePromise
  assert.equal(engineCloseCalls, 0, 'closeLive must not call engine.close() once a sibling Bot has acquired the engine')

  // Release Bot B's gate and confirm Bot B finishes its turn cleanly.
  writeFileSync(siblingGate, 'go')
  const botBOut = await botBStream
  assert.equal(botBOut.finish?.kind, 'stop')
  assert.match(botBOut.text, /^waited-ok: pid=\d+$/)
})
