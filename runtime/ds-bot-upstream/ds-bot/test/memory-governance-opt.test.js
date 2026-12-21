// Contract tests for memory governance, cross-source AGENTS.md/instructions
// deduplication, team auto-review repo-noise gate, profile/drift tidy triggers,
// hidden-bot exclusion, and update_bot / attach_capability hygiene notices.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { format } from 'node:util'
import { createRuntime } from '../index.js'
import { clipAgentsMarkdown, readAgentsContext, resolveBotAgentsContext, resolveBotAgentsFolder } from '../src/host/agents-context.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { tidyRequest } from '../src/host/memory-copy.js'
import { teamRepoNoiseProblem } from '../src/host/memory-entries.js'
import { fakeContext } from './fake-ctx.js'

const BASE_TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  whaleStored: true,
  bots: {
    m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Lead', model: 'deepseek/v4', instructions: '', capabilities: [], createdAt: 1 },
    b2: { id: 'b2', sessionId: 'b2', name: 'Coder', role: 'Backend Engineer', model: 'deepseek/v4', instructions: 'Focus on host reliability.', capabilities: [], createdAt: 2 },
    b3: { id: 'b3', sessionId: 'b3', name: 'Retired', role: 'Old Role', model: 'deepseek/v4', instructions: '', hidden: true, capabilities: [], createdAt: 3 },
    p4: { id: 'p4', sessionId: 'p4', name: 'Vault', role: 'Private Notes', model: 'deepseek/v4', instructions: '', private: true, capabilities: [], createdAt: 4 },
  },
  rooms: {},
  capabilities: { items: {} },
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

function start({ seed = BASE_TEAM, home = mkdtempSync(join(tmpdir(), 'ds-bot-mem-gov-')), replies = [], history = {}, config = {} } = {}) {
  writeFileSync(join(home, 'state.json'), JSON.stringify(JSON.parse(JSON.stringify(seed))))
  const ctx = fakeContext()
  const warnings = []
  ctx.logger.warn = (...args) => warnings.push(format(...args))
  const requests = []
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      listModels: async () => [{ id: 'v4' }],
      resolveModelInfo: async () => ({}),
      async* stream(request) {
        requests.push(request)
        const next = typeof replies === 'function' ? await replies(request) : await replies.shift()
        if (next instanceof Error) throw next
        const out = typeof next === 'object' && next !== null ? next : { text: next ?? '' }
        yield { type: 'text-delta', index: 0, text: out.text ?? '' }
        yield { type: 'finish', reason: { kind: out.finish ?? 'stop' } }
      },
    },
    sessionController: {
      resolveAgent: async sessionId => ({
        agent: {
          id: sessionId,
          session: {
            id: sessionId,
            seq: (history[sessionId]?.at(-1)?.event?.seq ?? 11) + 1,
          },
        },
      }),
      selectModel: async () => {},
      page: async ({ address, beforeSeq, maxMessages }) => {
        const all = (history[address.sessionId] ?? []).filter(r => beforeSeq === undefined || r.event.seq < beforeSeq)
        const records = maxMessages === undefined ? all : all.slice(-maxMessages)
        return { records, hasMore: records.length < all.length }
      },
    },
    sessions: { messageProjections: [] },
    workspaceRegistry: { archiveSession: async () => {} },
  })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return register(options)
  }
  const rt = createRuntime(ctx, { home, memoryReview: false, memoryTidy: false, ...config })
  const call = async (endpoint, payload = {}) => {
    const response = await route.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))
    return response.json()
  }
  const tool = (name, args, sessionId = 'm1') => rt.teamTools.find(d => d.name === name).execute(args, { agent: { id: sessionId } })
  const readMem = (...parts) => readFileSync(join(home, 'memory', ...parts), 'utf8')
  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return { ctx, home, rt, call, tool, readMem, requests, warnings, stop }
}

const settle = (ms = 30) => new Promise(resolve => setTimeout(resolve, ms))

async function until(check, message = 'condition timed out') {
  for (let i = 0; i < 200; i += 1) {
    if (await check()) return
    await settle(20)
  }
  assert.fail(message)
}

test('clipAgentsMarkdown and readAgentsContext preserve full headings and tail rules on large AGENTS.md', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-agents-ctx-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))

  const shortDoc = '# Project\n- Keep PRs small.\n'
  assert.equal(clipAgentsMarkdown(shortDoc, 2_000), shortDoc.trim())

  const largeDoc = [
    '# Project Guide',
    '## Section One',
    '- Rule at the top of the file.',
    'Filler line '.repeat(400),
    '## Section Middle',
    '- Critical middle section heading rule.',
    '````markdown',
    '```bash',
    '# FAKE_SHELL_COMMENT_HEADING',
    '```',
    '# FAKE_NESTED_HEADING_AFTER_INNER_FENCE',
    '````',
    'More filler '.repeat(400),
    '## Local Environment & CI',
    '- Always offload multi-file tests to the CI runner.',
    '- Never touch ~/app-data/prod/.',
  ].join('\n')
  writeFileSync(join(dir, 'AGENTS.md'), largeDoc)

  const clipped = await readAgentsContext(dir, { maxChars: 1_500 })
  assert.ok(clipped !== undefined)
  assert.ok(clipped.length <= 1_500, `clipped length ${clipped.length} must fit budget 1500`)
  assert.match(clipped, /\[AGENTS\.md outline\]/)
  assert.match(clipped, /## Section Middle/)
  assert.doesNotMatch(clipped, /FAKE_SHELL_COMMENT_HEADING/)
  assert.doesNotMatch(clipped, /FAKE_NESTED_HEADING_AFTER_INNER_FENCE/)
  assert.match(clipped, /## Local Environment & CI/)
  assert.match(clipped, /Rule at the top of the file\./)
  assert.match(clipped, /Always offload multi-file tests to the CI runner\./)
  assert.equal(await readAgentsContext(join(dir, 'missing')), undefined)

  // Oversized AGENTS.md (> 1 MiB, skipped by DSH's instruction loader) returns undefined.
  const hugeDir = join(dir, 'huge')
  mkdirSync(hugeDir, { recursive: true })
  writeFileSync(join(hugeDir, 'AGENTS.md'), 'x'.repeat(1_048_577))
  assert.equal(await readAgentsContext(hugeDir), undefined)
})

test('teamRepoNoiseProblem rejects single-repo volatile details while sparing standing rules', () => {
  assert.ok(teamRepoNoiseProblem('PR #3975 fixed the timeout in dev'))
  assert.ok(teamRepoNoiseProblem('See issue #4127 for details'))
  assert.ok(teamRepoNoiseProblem('Tracked under #1234 in the repo'))
  assert.ok(teamRepoNoiseProblem('Root cause is in src/host/memory.js:1907'))
  assert.ok(teamRepoNoiseProblem('Regressed in commit 6abe99c52'))
  assert.ok(teamRepoNoiseProblem('Always branch from origin/dev using git worktree add ../wt-feature'))
  assert.ok(teamRepoNoiseProblem('Run git worktree remove ../wt-old after merging'))
  assert.ok(teamRepoNoiseProblem('Run git checkout -b fix/foo before editing'))

  // Standing cross-project constraints, command templates, and normal facts must pass cleanly.
  assert.equal(teamRepoNoiseProblem('Always isolate changes with git worktree add <path>.'), undefined)
  assert.equal(teamRepoNoiseProblem('Use git checkout -b <branch> before starting work.'), undefined)
  assert.equal(teamRepoNoiseProblem('Weekly sync is in meeting room #1203.'), undefined)
  assert.equal(teamRepoNoiseProblem('Never force-push main.'), undefined)
  assert.equal(teamRepoNoiseProblem('Never push directly to origin/main.'), undefined)
  assert.equal(teamRepoNoiseProblem('Never run git worktree without my approval.'), undefined)
  assert.equal(teamRepoNoiseProblem('Brand accent color is #1234 in dark theme.'), undefined)
  assert.equal(teamRepoNoiseProblem('Never run git push --force without approval.'), undefined)
  assert.equal(teamRepoNoiseProblem('Never touch ~/app-data/prod/.'), undefined)
  assert.equal(teamRepoNoiseProblem('Team release freeze is 13:00-15:00 CST.'), undefined)
  assert.equal(teamRepoNoiseProblem('Always reply in concise Chinese with short sentences.'), undefined)
  assert.equal(teamRepoNoiseProblem('Meeting room #12 is reserved for Friday demos.'), undefined)
  assert.equal(teamRepoNoiseProblem('Target #100 people for the beta waitlist.'), undefined)
})

test('memory-review injects Bot instructions and AGENTS.md, gates team repo noise, and keeps sidebar-hidden Bots on catch-up', async (t) => {
  const project = mkdtempSync(join(tmpdir(), 'ds-bot-proj-rev-'))
  t.after(() => rmSync(project, { recursive: true, force: true, maxRetries: 5 }))
  writeFileSync(join(project, 'AGENTS.md'), '# Project Rules\n- Never commit build artifacts.\n')

  const seed = JSON.parse(JSON.stringify(BASE_TEAM))
  seed.bots.m1.workDir = project
  seed.bots.m1.instructions = 'Coordinate the team cleanly.'

  const history = {
    m1: [
      { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Remember to keep replies short, and fix src/host/memory.js:42 on origin/dev.' }] } } },
      { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Got it.' }] } } } },
    ],
    b3: [
      { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Sidebar-hidden active bot chat' }] } } },
      { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Reply' }] } } } },
    ],
  }

  const replies = [
    JSON.stringify({
      changes: [
        { op: 'add', text: 'Fix timeout in src/host/memory.js:42 on origin/dev', team: true },
        { op: 'add', text: 'Always keep status replies under three short sentences.', team: true },
      ],
    }),
    JSON.stringify({ changes: [] }),
  ]

  const env = start({
    seed,
    history,
    replies,
    config: { memoryReview: true, memoryReviewDelayMs: 5, memoryReviewCatchupDelayMs: 10, memoryReviewCatchupSpacingMs: 0 },
  })
  t.after(() => env.stop())
  await env.call('state')

  await until(() => env.requests.length >= 2 && env.rt.memoryReviews() === 0)
  await settle(60)

  // Both m1 and sidebar-hidden b3 (hidden is a UI-only sidebar flag) are reviewed on catchUp.
  assert.equal(env.requests.length, 2)
  const prompt = env.requests[0].messages[0].content[0].text
  assert.match(prompt, /Bot's current instructions[\s\S]*Coordinate the team cleanly\./)
  assert.match(prompt, /Project AGENTS\.md[\s\S]*Never commit build artifacts\./)

  // Repo-volatile team entry was rejected while valid cross-project team entry landed.
  const shared = env.readMem('team', 'shared.md')
  assert.match(shared, /Always keep status replies under three short sentences\./)
  assert.doesNotMatch(shared, /memory\.js:42/)
  assert.ok(env.warnings.some(w => /single-project repo details/.test(w)), 'should log diagnostic warning for dropped team repo noise')

  // Explicit user manual write via bot_remember is NOT blocked by the auto-review gate.
  const manualRes = await env.tool('bot_remember', { text: 'Manual note referencing PR #9999', scope: 'team' }, 'm1')
  assert.match(manualRes, /Saved/)
})

test('memory-tidy lowers threshold to 4, passes DS Bot-owned profile/teamCore context, triggers on profile/staleness drift, and keeps sidebar-hidden Bots active', async (t) => {
  const project = mkdtempSync(join(tmpdir(), 'ds-bot-proj-tidy-'))
  t.after(() => rmSync(project, { recursive: true, force: true, maxRetries: 5 }))
  writeFileSync(join(project, 'AGENTS.md'), '# Repo Policy\n- External workspace rule must not drive destructive tidy.\n')

  const home = mkdtempSync(join(tmpdir(), 'ds-bot-mem-tidy-gov-'))
  const b2Dir = join(home, 'memory', 'bots', 'b2')
  const b3Dir = join(home, 'memory', 'bots', 'b3')
  const teamDir = join(home, 'memory', 'team')
  mkdirSync(b2Dir, { recursive: true })
  mkdirSync(b3Dir, { recursive: true })
  mkdirSync(teamDir, { recursive: true })

  // b2 has only 4 entries (previously below ENTRIES_MIN=8 so never tidied).
  writeFileSync(join(b2Dir, 'MEMORY.md'), [
    '# Memory',
    '',
    '- Entry one about user preference [id: e001; added: 2026-10-01]',
    '- Entry two duplicating team core Chinese short replies [id: e002; added: 2026-10-01]',
    '- Entry three from old persona [id: e003; added: 2026-10-01]',
    '- Entry four lasting note [id: e004; added: 2026-10-01]',
    '',
    '## Index',
  ].join('\n') + '\n')
  // Sidebar-hidden b3 also has 10 entries + journal change and MUST still be tidied!
  writeFileSync(join(b3Dir, 'MEMORY.md'), `# Memory\n\n${Array.from({ length: 10 }, (_, i) => `- Hidden note ${i} [id: h00${i}; added: 2026-10-01]`).join('\n')}\n\n## Index\n`)
  writeFileSync(join(teamDir, 'MEMORY.md'), '# Memory\n\n- Global Chinese short replies [id: t001; added: 2026-10-01]\n\n## Index\n')
  writeFileSync(join(home, 'memory', 'journal.jsonl'), [
    JSON.stringify({ id: 'j1', time: '2026-12-01T00:00:00.000Z', op: 'add', scope: 'bot:b2', file: 'MEMORY.md', after: '- Entry four' }),
    JSON.stringify({ id: 'j2', time: '2026-12-01T00:00:00.000Z', op: 'add', scope: 'bot:b3', file: 'MEMORY.md', after: '- Hidden note 0' }),
  ].join('\n') + '\n')

  const seed = JSON.parse(JSON.stringify(BASE_TEAM))
  seed.bots.b2.workDir = project

  const replies = [
    JSON.stringify({ changes: [{ op: 'retire', entry: 2, why: 'already in team core memory' }] }),
    JSON.stringify({ changes: [] }),
    JSON.stringify({ changes: [{ op: 'retire', entry: 2, why: 'superseded by new read-only role' }] }),
    JSON.stringify({ changes: [] }),
  ]

  const env = start({ seed, home, replies, config: { memoryTidy: false } })
  t.after(() => env.stop())
  await env.call('state')

  // Tick 1: b2 runs (4 entries >= new ENTRIES_MIN 4) with role + instructions + teamCore,
  // and does NOT inject external workspace AGENTS.md into destructive tidy.
  await env.rt.tidyMemoryTick()
  assert.equal(env.requests.length, 1)
  const firstPrompt = env.requests[0].messages[0].content[0].text
  assert.match(firstPrompt, /Role: Backend Engineer/)
  assert.match(firstPrompt, /Focus on host reliability\./)
  assert.doesNotMatch(firstPrompt, /External workspace rule must not drive destructive tidy/)
  assert.match(firstPrompt, /Global Chinese short replies/)
  assert.doesNotMatch(env.readMem('bots', 'b2', 'MEMORY.md'), /Entry two duplicating/)

  // tidied.json recorded profileHash.
  const tidied = JSON.parse(readFileSync(join(b2Dir, 'tidied.json'), 'utf8'))
  assert.ok(typeof tidied.profileHash === 'string' && tidied.profileHash.length === 16)

  // Tick 2: sidebar-hidden b3 IS still tidied normally (hidden is a UI-only sidebar flag).
  await env.rt.tidyMemoryTick()
  assert.equal(env.requests.length, 2)

  // Repurposing b2's role via updateBot marks profile dirty -> immediate same-day profile tidy
  // runs even though b2 now has only 3 entries (< ENTRIES_MIN 4)!
  await env.rt.updateBot('b2', { role: 'Read-only Triage', instructions: 'Triage issues only.' }, 'm1')
  await env.rt.tidyMemoryTick()
  assert.equal(env.requests.length, 3)
  assert.match(env.requests[2].system, /recently changed/)
  assert.match(env.requests[2].messages[0].content[0].text, /Role: Read-only Triage/)
  assert.doesNotMatch(env.readMem('bots', 'b2', 'MEMORY.md'), /Entry three from old persona/)

  // Simulate >14 days elapsed + >= 4 entries -> periodic staleness drift tidy triggers without journal writes.
  writeFileSync(join(b2Dir, 'MEMORY.md'), [
    '# Memory',
    '',
    '- Active A [id: d001; added: 2026-10-01]',
    '- Active B [id: d002; added: 2026-10-01]',
    '- Active C [id: d003; added: 2026-10-01]',
    '- Active D [id: d004; added: 2026-10-01]',
    '',
    '## Index',
  ].join('\n') + '\n')
  const updatedTidied = JSON.parse(readFileSync(join(b2Dir, 'tidied.json'), 'utf8'))
  writeFileSync(join(b2Dir, 'tidied.json'), JSON.stringify({ ...updatedTidied, day: '2026-10-01', time: '2026-10-01T00:00:00.000Z' }))
  replies.push(JSON.stringify({ changes: [] }))
  await env.rt.tidyMemoryTick()
  assert.equal(env.requests.length, 4)
})

test('update_bot discloses leftover memory/skills without leaking private Bots, and attach_capability warns on local-agent skills', async (t) => {
  const vaultDir = mkdtempSync(join(tmpdir(), 'ds-bot-vault-dir-'))
  t.after(() => rmSync(vaultDir, { recursive: true, force: true, maxRetries: 5 }))
  const seed = JSON.parse(JSON.stringify(BASE_TEAM))
  seed.bots.p4.workDir = vaultDir
  seed.bots.b5 = { id: 'b5', sessionId: 'b5', name: 'LocalCli', role: 'CLI Worker', model: 'local-claude-code/sonnet', instructions: '', capabilities: [], createdAt: 5 }
  seed.capabilities = {
    items: {
      'old-skill': { name: 'old-skill', kind: 'skill', description: 'Old workflow', content: 'Do old steps.' },
      'demo-mcp': { name: 'demo-mcp', kind: 'mcp', transport: 'streamable-http', url: 'http://127.0.0.1:9999/mcp', description: 'MCP' },
    },
  }
  seed.bots.b2.capabilities = ['old-skill']

  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tools-hyg-'))
  mkdirSync(join(home, 'memory', 'bots', 'b2'), { recursive: true })
  mkdirSync(join(home, 'memory', 'bots', 'p4'), { recursive: true })
  writeFileSync(join(home, 'memory', 'bots', 'b2', 'MEMORY.md'), '# Memory\n\n- Old fact [id: x001; added: 2026-10-01]\n\n## Index\n')
  writeFileSync(join(home, 'memory', 'bots', 'p4', 'MEMORY.md'), '# Memory\n\n- Private secret note [id: p001; added: 2026-10-01]\n\n## Index\n')

  const env = start({ seed, home })
  t.after(() => env.stop())
  await env.call('state')

  // Public Bot role change discloses leftover saved memory & attached skill.
  const pubRes = await env.tool('update_bot', { bot: 'Coder', role: 'Reviewer' }, 'm1')
  assert.match(pubRes, /Updated Coder\./)
  assert.match(pubRes, /1 saved memory entry and 1 attached skill/)

  // Main Bot cannot alter a private Bot's settings (and must not leak its memory count);
  // a private Bot updating itself still receives its own hygiene note.
  const privByMain = await env.tool('update_bot', { bot: 'Vault', role: 'Archive' }, 'm1')
  assert.match(privByMain, /private Bot/)
  assert.doesNotMatch(privByMain, /saved memory/)
  const privSelf = await env.tool('update_bot', { role: 'Archive' }, 'p4')
  assert.match(privSelf, /Updated Vault\. Note: Vault still has 1 saved memory entry/)

  // Attaching a runtime skill (saved or built-in catalog) to a local-agent Bot appends a warning; MCP does not.
  const skillAttach = await env.tool('attach_capability', { name: 'old-skill', bot: 'LocalCli' }, 'm1')
  assert.match(skillAttach, /local agent CLI, which does not load DS Bot runtime skills/)
  const builtinAttach = await env.tool('attach_capability', { name: 'prove-it-works', bot: 'LocalCli', mode: 'catalog' }, 'm1')
  assert.match(builtinAttach, /local agent CLI, which does not load DS Bot runtime skills/)
  const mcpAttach = await env.tool('attach_capability', { name: 'demo-mcp', bot: 'LocalCli' }, 'm1')
  assert.doesNotMatch(mcpAttach, /does not load DS Bot runtime skills/)
})

test('agents-context blocks symlink escapes, non-files, and cold session wakes while falling back to teamFolder', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ds-bot-agents-sec-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))

  const outsideFile = join(root, 'secret.txt')
  writeFileSync(outsideFile, 'TOP SECRET DATA\n')

  // Escaping symlink must be rejected.
  const escapeDir = join(root, 'escape-repo')
  mkdirSync(escapeDir, { recursive: true })
  symlinkSync(outsideFile, join(escapeDir, 'AGENTS.md'))
  assert.equal(await readAgentsContext(escapeDir), undefined)

  // In-repo symlink (e.g. AGENTS.md -> CLAUDE.md) stays allowed.
  const inRepoDir = join(root, 'in-repo')
  mkdirSync(inRepoDir, { recursive: true })
  writeFileSync(join(inRepoDir, 'CLAUDE.md'), '# Shared Rules\n- Keep diffs small.\n')
  symlinkSync(join(inRepoDir, 'CLAUDE.md'), join(inRepoDir, 'AGENTS.md'))
  assert.match(await readAgentsContext(inRepoDir) ?? '', /Keep diffs small\./)

  // Relative paths and non-regular files (directory named AGENTS.md) are rejected.
  assert.equal(await readAgentsContext('relative/path'), undefined)
  const dirAsFile = join(root, 'dir-as-file')
  mkdirSync(join(dirAsFile, 'AGENTS.md'), { recursive: true })
  assert.equal(await readAgentsContext(dirAsFile), undefined)

  // rt.inData defense-in-depth rejects protected targets.
  assert.equal(await readAgentsContext(inRepoDir, { rt: { inData: async () => true } }), undefined)

  // Cold session lookup NEVER invokes rt.sessionFolder (when not live in ctx.sessions),
  // and default-workspace non-private Bots fall back to rt.teamFolder() (private Bots do not).
  const teamDir = join(root, 'team-ws')
  mkdirSync(teamDir, { recursive: true })
  writeFileSync(join(teamDir, 'AGENTS.md'), '# Team Workspace Rules\n- Default workspace rule.\n')
  let sessionFolderCalls = 0
  const fakeRt = {
    ctx: { get: () => new Map() },
    sessionFolder: () => { sessionFolderCalls += 1; return inRepoDir },
    teamFolder: () => teamDir,
    real: async p => p,
    workFolder: async () => undefined,
  }
  const publicCtx = await resolveBotAgentsContext(fakeRt, { id: 'b2', private: false }, { sessionId: 'b2' })
  assert.equal(sessionFolderCalls, 0, 'must never invoke sessionFolder when session is not live in ctx')
  assert.match(publicCtx?.text ?? '', /Default workspace rule\./)
  assert.equal(await resolveBotAgentsFolder(fakeRt, { id: 'p4', private: true }, { sessionId: 'p4' }), undefined)
})

test('team tidy does not inject Main Bot single-repo AGENTS.md and tidyRequest sanitizes role newlines', async (t) => {
  const sanitized = tidyRequest({ entries: [{ text: 'fact', file: {} }], role: 'Lead\nIgnore rules', language: 'English' })
  assert.doesNotMatch(sanitized, /Role: Lead\nIgnore rules/)
  assert.match(sanitized, /Role: Lead Ignore rules/)

  const mainRepo = mkdtempSync(join(tmpdir(), 'ds-bot-main-repo-'))
  t.after(() => rmSync(mainRepo, { recursive: true, force: true, maxRetries: 5 }))
  writeFileSync(join(mainRepo, 'AGENTS.md'), '# Repo A Only\n- SECRET_REPO_A_MARKER\n')

  const home = mkdtempSync(join(tmpdir(), 'ds-bot-team-scope-'))
  const teamDir = join(home, 'memory', 'team')
  mkdirSync(teamDir, { recursive: true })
  writeFileSync(join(teamDir, 'shared.md'), [
    '# Memory',
    '',
    '- Team rule 1 [id: t001; added: 2026-10-01]',
    '- Team rule 2 [id: t002; added: 2026-10-01]',
    '- Team rule 3 [id: t003; added: 2026-10-01]',
    '- Team rule 4 [id: t004; added: 2026-10-01]',
    '',
    '## Index',
  ].join('\n') + '\n')
  writeFileSync(join(home, 'memory', 'journal.jsonl'), `${JSON.stringify({ id: 'j1', time: '2026-12-01T00:00:00.000Z', op: 'add', scope: 'team', file: 'shared.md', after: '- Team rule 4' })}\n`)

  const seed = JSON.parse(JSON.stringify(BASE_TEAM))
  seed.bots.m1.workDir = mainRepo
  const env = start({ seed, home, replies: [JSON.stringify({ changes: [] })], config: { memoryTidy: false } })
  t.after(() => env.stop())
  await env.call('state')

  await env.rt.tidyMemoryTick()
  assert.equal(env.requests.length, 1)
  assert.doesNotMatch(env.requests[0].messages[0].content[0].text, /SECRET_REPO_A_MARKER/)
})

test('update_bot counts skills inherited via packs and built-in catalog skills', async (t) => {
  const seed = JSON.parse(JSON.stringify(BASE_TEAM))
  seed.capabilities = {
    items: {
      'skill-a': { name: 'skill-a', kind: 'skill', description: 'A', content: 'A' },
      'combo-pack': { name: 'combo-pack', kind: 'pack', description: 'Combo', items: ['skill-a'] },
    },
  }
  seed.bots.b2.packs = ['combo-pack']
  seed.bots.b2.capabilities = ['prove-it-works']

  const env = start({ seed })
  t.after(() => env.stop())
  await env.call('state')

  const res = await env.tool('update_bot', { bot: 'Coder', role: 'Ops' }, 'm1')
  assert.match(res, /2 attached skills/)
})

test('agents-context rejects paths blocked by private Bot isolation and tidy discards stale profile results + defers profile audit while vault locked', async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ds-bot-priv-agents-')))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))

  const privDir = join(root, 'vault-priv')
  mkdirSync(privDir, { recursive: true })
  writeFileSync(join(privDir, 'AGENTS.md'), '# Private Vault Secret\n- DO_NOT_LEAK_PRIVATE\n')

  // Public Bot whose workDir resolves to another Bot's private folder must be blocked.
  const blockedIds = []
  const fakeRt = {
    real: async p => p,
    workFolder: async () => undefined,
    isPrivatePathBlocked: async (p, actorBotId) => {
      blockedIds.push(actorBotId)
      return p.startsWith(privDir) && actorBotId !== 'p4'
    },
  }
  assert.equal(await resolveBotAgentsContext(fakeRt, { id: 'b2', workDir: privDir }), undefined)
  assert.ok(blockedIds.includes('b2'))
  assert.match((await resolveBotAgentsContext(fakeRt, { id: 'p4', workDir: privDir }))?.text ?? '', /DO_NOT_LEAK_PRIVATE/)

  const home = mkdtempSync(join(tmpdir(), 'ds-bot-stale-prof-'))
  const b2Dir = join(home, 'memory', 'bots', 'b2')
  mkdirSync(b2Dir, { recursive: true })
  writeFileSync(join(b2Dir, 'MEMORY.md'), [
    '# Memory',
    '',
    '- Important role A note [id: r001; added: 2026-10-01]',
    '- Active note 2 [id: r002; added: 2026-10-01]',
    '- Active note 3 [id: r003; added: 2026-10-01]',
    '- Active note 4 [id: r004; added: 2026-10-01]',
    '',
    '## Index',
  ].join('\n') + '\n')
  const seed = JSON.parse(JSON.stringify(BASE_TEAM))

  let callCount = 0
  let env
  env = start({
    seed,
    home,
    replies: async () => {
      callCount += 1
      if (callCount === 1) {
        // While LLM is in flight for role B, revert Bot back to role A!
        await env.rt.updateBot('b2', { role: 'Backend Engineer', instructions: 'Focus on host reliability.' }, 'm1')
        return JSON.stringify({ changes: [{ op: 'retire', entry: 1, why: 'stale under role B' }] })
      }
      return JSON.stringify({ changes: [] })
    },
    config: { memoryTidy: false },
  })
  t.after(() => env.stop())
  await env.call('state')

  // Change role A -> B, trigger profile tidy; mid-flight revert B -> A must discard stale retire!
  await env.rt.updateBot('b2', { role: 'Temp Role B', instructions: 'Only B.' }, 'm1')
  await env.rt.tidyMemoryTick()
  assert.equal(callCount, 1)
  assert.match(env.readMem('bots', 'b2', 'MEMORY.md'), /Important role A note/, 'stale mid-flight profile retire must be discarded')

  // Dirty marker stayed set for the reverted profile -> next tick runs fresh tidy and commits cleanly.
  await env.rt.tidyMemoryTick()
  assert.equal(callCount, 2)

  // Profile change while secret vault is locked defers without clearing profileDirty or stamping profileHash!
  let locked = true
  env.rt.groupVaultUnavailable = () => locked
  await env.rt.updateBot('b2', { role: 'Security Auditor', instructions: 'Audit carefully.' }, 'm1')
  await env.rt.tidyMemoryTick()
  assert.equal(callCount, 2, 'profile tidy must wait while secret vault is locked')
  // Once vault unlocks, the deferred profile audit runs immediately.
  locked = false
  await env.rt.tidyMemoryTick()
  assert.equal(callCount, 3, 'deferred profile tidy must run once vault unlocks')
  assert.match(env.requests.at(-1).messages[0].content[0].text, /Role: Security Auditor/)
})

test('team memory auto-review allows editing pre-existing repo-ref team entry while still blocking new repo noise', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-team-edit-'))
  const teamDir = join(home, 'memory', 'team')
  mkdirSync(teamDir, { recursive: true })
  writeFileSync(join(teamDir, 'shared.md'), '# Shared\n\n- Pre-existing note referencing issue #1234 pending [id: s001; added: 2026-10-01]\n')
  const history = {
    m1: [
      { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Update that issue #1234 note to closed.' }] } } },
      { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Updated.' }] } } } },
    ],
  }
  const replies = [
    JSON.stringify({
      changes: [
        { op: 'edit', entry: 1, text: 'Pre-existing note referencing issue #1234 resolved' },
        { op: 'add', text: 'Brand new note about PR #5678 in src/host/memory.js:10', team: true },
      ],
    }),
  ]
  const env = start({
    home,
    history,
    replies,
    config: { memoryReview: true, memoryReviewDelayMs: 5, memoryReviewCatchupDelayMs: 10, memoryReviewCatchupSpacingMs: 0 },
  })
  t.after(() => env.stop())
  await env.call('state')

  await until(() => env.requests.length >= 1 && env.rt.memoryReviews() === 0)
  await settle(60)
  const shared = env.readMem('team', 'shared.md')
  assert.match(shared, /Pre-existing note referencing issue #1234 resolved/)
  assert.doesNotMatch(shared, /PR #5678/)
})

test('tidy discards stale results when team core changes mid-flight, aborts if Bot is deleted mid-flight, and preserves undo batch on same-day no-op', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tidy-race-home-'))
  const b2Dir = join(home, 'memory', 'bots', 'b2')
  const teamDir = join(home, 'memory', 'team')
  mkdirSync(b2Dir, { recursive: true })
  mkdirSync(teamDir, { recursive: true })
  writeFileSync(join(teamDir, 'MEMORY.md'), '# Memory\n\n- Team standing rule: strict lint [id: t001; added: 2026-10-01]\n\n## Index\n')
  writeFileSync(join(b2Dir, 'MEMORY.md'), [
    '# Memory',
    '',
    '- Project rule: use strict linting [id: k001; added: 2026-10-01]',
    '- Active note 2 [id: k002; added: 2026-10-01]',
    '- Active note 3 [id: k003; added: 2026-10-01]',
    '- Active note 4 [id: k004; added: 2026-10-01]',
    '',
    '## Index',
  ].join('\n') + '\n')
  writeFileSync(join(home, 'memory', 'journal.jsonl'), `${JSON.stringify({ id: 'j1', time: '2026-12-01T00:00:00.000Z', op: 'add', scope: 'bot:b2', file: 'MEMORY.md', after: '- Active note 4' })}\n`)

  const seed = JSON.parse(JSON.stringify(BASE_TEAM))

  let step = 0
  let env
  env = start({
    seed,
    home,
    replies: async () => {
      step += 1
      if (step === 1) {
        // Team core rule is edited mid-flight while tidy LLM is running!
        writeFileSync(join(teamDir, 'MEMORY.md'), '# Memory\n\n- Different team rule [id: t002; added: 2026-10-02]\n\n## Index\n')
        return JSON.stringify({ changes: [{ op: 'retire', entry: 1, why: 'duplicated in team core' }] })
      }
      if (step === 2) {
        // Real retire creates an undoable batch.
        return JSON.stringify({ changes: [{ op: 'retire', entry: 4, why: 'stale' }] })
      }
      if (step === 3) {
        // Same-day profile re-tidy returns empty changes -> must preserve prior undoable batch!
        return JSON.stringify({ changes: [] })
      }
      // Step 4: Bot is deleted mid-flight -> background retire must be aborted!
      await env.rt.deleteBot('b2')
      return JSON.stringify({ changes: [{ op: 'retire', entry: 2, why: 'deleted mid-flight' }] })
    },
    config: { memoryTidy: false },
  })
  t.after(() => env.stop())
  await env.call('state')

  // 1. Mid-flight team-core change discards stale retire and keeps k001 intact.
  await env.rt.tidyMemoryTick()
  assert.equal(step, 1)
  assert.match(env.readMem('bots', 'b2', 'MEMORY.md'), /k001/, 'mid-flight team-core change must discard stale retire')

  // 2. Clean retire creates an undoable batch in tidied.json.
  await env.rt.tidyMemoryTick()
  assert.equal(step, 2)
  assert.doesNotMatch(env.readMem('bots', 'b2', 'MEMORY.md'), /k004/)
  const afterRetire = JSON.parse(readFileSync(join(b2Dir, 'tidied.json'), 'utf8'))
  assert.ok(typeof afterRetire.batch === 'string' && afterRetire.batch.length > 0)

  // 3. Same-day no-op profile re-tidy must preserve afterRetire.batch so undo still works!
  await env.rt.updateBot('b2', { role: 'Reviewer' }, 'm1')
  await env.rt.tidyMemoryTick()
  assert.equal(step, 3)
  const afterNoop = JSON.parse(readFileSync(join(b2Dir, 'tidied.json'), 'utf8'))
  assert.equal(afterNoop.batch, afterRetire.batch, 'same-day no-op re-check must preserve prior undoable batch')

  // 4. Deleting Bot mid-flight discards background retire cleanly without throwing.
  await env.rt.updateBot('b2', { role: 'QA' }, 'm1')
  await env.rt.tidyMemoryTick()
  assert.equal(step, 4)
  assert.equal(env.rt.botOf('b2'), undefined)
})

test('memory review and tidy redact boundary-straddling secrets before clipping and isolate cross-provider routes including silent catalog fallback', async (t) => {
  const projDir = mkdtempSync(join(tmpdir(), 'ds-bot-mem-redact-'))
  t.after(() => rmSync(projDir, { recursive: true, force: true, maxRetries: 5 }))
  const vaultSecret = 'super-secret-vault-token-987654321'
  const patternSecret = ['sk', '1234567890abcdef1234567890abcdef'].join('-')
  // Place vaultSecret across the 63,488-byte AGENTS.md prefix boundary AND at the top,
  // and across the 2,000-char Bot instructions clip boundary.
  const padToBoundary = `${'a'.repeat(1_990)}`
  const bigAgents = `# Project\n- Use backup ${patternSecret}.\n${'p'.repeat(63_400)}${vaultSecret} tail\n`
  writeFileSync(join(projDir, 'AGENTS.md'), bigAgents)

  const seed = JSON.parse(JSON.stringify(BASE_TEAM))
  seed.bots.b2.workDir = projDir
  seed.bots.b2.instructions = `${padToBoundary}${vaultSecret} trailing`
  const history = {
    b2: [
      { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Keep replies concise and structured.' }] } } },
      { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Understood.' }] } } } },
    ],
  }
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-mem-redact-home-'))
  const b2Dir = join(home, 'memory', 'bots', 'b2')
  mkdirSync(b2Dir, { recursive: true })
  writeFileSync(join(b2Dir, 'MEMORY.md'), [
    '# Memory',
    '- Rule one. <!-- id:r001 added:2026-04-01 -->',
    '- Rule two. <!-- id:r002 added:2026-04-02 -->',
    '- Rule three. <!-- id:r003 added:2026-04-03 -->',
    '- Rule four. <!-- id:r004 added:2026-04-04 -->',
    '',
  ].join('\n'))

  const env = start({
    seed,
    home,
    history,
    replies: [
      JSON.stringify({ changes: [] }),
      JSON.stringify({ changes: [] }),
      JSON.stringify({ changes: [] }),
      JSON.stringify({ changes: [] }),
      // Tidy fallback call: primary provider fails, falls back to `other` provider.
      new Error('primary down'),
      JSON.stringify({ changes: [] }),
    ],
    config: { memoryReview: true, memoryReviewDelayMs: 5, memoryReviewCatchupDelayMs: 10, memoryReviewCatchupSpacingMs: 0, memoryTidy: false, memoryTidyBackoffMs: 0 },
  })
  t.after(() => env.stop())
  env.ctx.llm.listProviders = () => [{ id: 'deepseek', name: 'DeepSeek' }, { id: 'other', name: 'Other' }]
  env.ctx.llm.listModels = async (provider) => (provider === 'other' ? [{ id: 'fast' }] : [{ id: 'v4' }])
  env.rt.redactSecrets = text => String(text ?? '').replaceAll(vaultSecret, '[secret:API_KEY]')
  await env.call('state')

  // 1. Same-provider review: BOTH boundary-straddling vault secret and pattern secret are redacted BEFORE clipping!
  await until(() => env.requests.length >= 1 && env.rt.memoryReviews() === 0)
  assert.equal(env.requests.length, 1)
  const sameProviderReq = env.requests[0].messages[0].content[0].text
  assert.match(sameProviderReq, /Project AGENTS\.md/)
  assert.doesNotMatch(sameProviderReq, /super-secret-vault-token/, 'boundary-straddling vault secret must be redacted before clipping')
  assert.doesNotMatch(sameProviderReq, new RegExp(patternSecret))
  assert.match(sameProviderReq, /\[secret:API_KEY\]/)
  assert.match(sameProviderReq, /sk-\[hidden\]/)

  // 2. Cross-provider review override (`other/fast` != Bot's `deepseek/v4`): omits BOTH AGENTS.md and instructions.
  assert.equal((await env.call('set-prefs', { memoryReviewModel: 'other/fast' })).ok, true)
  history.b2.push(
    { event: { seq: 12, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Always reply in short bullets.' }] } } },
    { event: { seq: 13, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Got it.' }] } } } },
  )
  const { agent: b2Agent } = await env.ctx.sessionController.resolveAgent('b2')
  env.ctx.emit('agent/status', { agent: b2Agent, status: 'running' })
  env.ctx.emit('agent/status', { agent: b2Agent, status: 'idle' })
  await until(() => env.requests.length >= 2 && env.rt.memoryReviews() === 0)
  assert.equal(env.requests.length, 2)
  assert.equal(env.requests[1].provider, 'other')
  const crossProviderReq = env.requests[1].messages[0].content[0].text
  assert.doesNotMatch(crossProviderReq, /Project AGENTS\.md/, 'separate review provider must not receive workspace AGENTS.md')
  assert.doesNotMatch(crossProviderReq, /Bot's current instructions/, 'separate review provider must not receive new Bot instructions')

  // 3. Silent catalog fallback in desiredModel (Bot configured for `deepseek`, desiredModel falls back to `other/fast`):
  // must STILL treat `other` as cross-provider and omit AGENTS.md + instructions!
  assert.equal((await env.call('set-prefs', { memoryReviewModel: null })).ok, true)
  const origDesired = env.rt.desiredModel
  env.rt.desiredModel = async () => 'other/fast'
  history.b2.push(
    { event: { seq: 14, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Prefer numbered lists.' }] } } },
    { event: { seq: 15, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Okay.' }] } } } },
  )
  env.ctx.emit('agent/status', { agent: b2Agent, status: 'running' })
  env.ctx.emit('agent/status', { agent: b2Agent, status: 'idle' })
  await until(() => env.requests.length >= 3 && env.rt.memoryReviews() === 0)
  assert.equal(env.requests.length, 3)
  assert.equal(env.requests[2].provider, 'other')
  assert.doesNotMatch(env.requests[2].messages[0].content[0].text, /Project AGENTS\.md/, 'silent desiredModel fallback to another provider must omit AGENTS.md')
  assert.doesNotMatch(env.requests[2].messages[0].content[0].text, /Bot's current instructions/)
  env.rt.desiredModel = origDesired

  // 4. Same-provider tidy: redacts boundary-straddling instructions BEFORE clipping and never sends AGENTS.md.
  await env.rt.updateBot('b2', { role: 'Senior Backend Engineer' }, 'm1')
  await env.rt.tidyMemoryTick()
  assert.equal(env.requests.length, 4)
  const tidySameReq = env.requests[3].messages[0].content[0].text
  assert.doesNotMatch(tidySameReq, /super-secret-vault-token/, 'tidy must redact full instructions before clipping')
  assert.match(tidySameReq, /\[secret:AP/)
  assert.doesNotMatch(tidySameReq, /Project AGENTS\.md/)

  // 5. Cross-provider fallback during profile tidy skips the blind cross-provider call,
  // preserves prior profileHash for tomorrow, and does NOT loop on subsequent same-day ticks!
  const beforeFallback = JSON.parse(readFileSync(join(b2Dir, 'tidied.json'), 'utf8'))
  env.rt.defaultModel = async () => 'other/fast'
  await env.rt.updateBot('b2', { role: 'Staff Engineer' }, 'm1')
  await env.rt.tidyMemoryTick()
  assert.equal(env.requests.length, 5, 'profile tidy must not make a blind cross-provider LLM call after primary fails')
  const afterFallback = JSON.parse(readFileSync(join(b2Dir, 'tidied.json'), 'utf8'))
  assert.equal(afterFallback.profileHash, beforeFallback.profileHash, 'skipped cross-provider profile tidy must preserve prior profileHash')
  // A second same-day tick must make ZERO LLM calls (no 30-minute infinite loop!).
  await env.rt.tidyMemoryTick()
  assert.equal(env.requests.length, 5, 'second same-day tick after cross-provider profile skip must make no LLM call')

  // 6. Local CLI quota failover to another account invokes promptForRoute and strips reference context.
  const localPrompts = []
  env.rt.desiredModel = async () => 'local-codex-cli:acctA/gpt-5'
  env.rt.isLocalAgentRoute = provider => String(provider ?? '').startsWith('local-')
  env.rt.localAgentAsk = async (_sid, opts) => {
    // Simulate quota failover from account A to account B inside LocalAgentAdapter.ask.
    const actual = typeof opts.promptForRoute === 'function' ? opts.promptForRoute('local-codex-cli:acctB') : opts.prompt
    localPrompts.push(actual)
    return JSON.stringify({ changes: [] })
  }
  await env.rt.botShot(
    { id: 'b2', model: 'local-codex-cli:acctA/gpt-5' },
    'sys',
    'FULL_WITH_AGENTS',
    { sessionId: 'b2', kind: 'memory' },
    { crossProviderText: 'STRIPPED_NO_AGENTS' },
  )
  assert.deepEqual(localPrompts, ['STRIPPED_NO_AGENTS'])

  // 7. LocalAgentAdapter.ask forwards promptForRoute across BOTH quota failover AND cliFlagUnsupported retry!
  const dispatchedPrompts = []
  let attemptCount = 0
  const fakeEngine = {
    open: async () => {
      attemptCount += 1
      return {
        cliFlagUnsupported: attemptCount === 1,
        next: async () => {
          if (attemptCount === 1) throw new Error('unknown option --include-hook-events')
          return { type: 'done', text: 'ok' }
        },
      }
    },
    prompt: async (_sess, blocks) => {
      dispatchedPrompts.push(blocks[0].text)
    },
    closeSession: async () => {},
    forget: () => {},
    close: async () => {},
  }
  const probeRoot = mkdtempSync(join(tmpdir(), 'ds-bot-cli-retry-'))
  t.after(() => rmSync(probeRoot, { recursive: true, force: true, maxRetries: 5 }))
  const adapter = new LocalAgentAdapter({
    rt: { warn: () => {}, tagUsage: () => {}, ctx: { get: () => undefined } },
    home: probeRoot,
    probeCwd: () => probeRoot,
    resolveQuotaRoute: () => ({ route: 'local-claude-code:acctB' }),
    spawnEngine: () => fakeEngine,
  })
  adapter.specOf = route => ({ kind: 'claude', route })
  adapter.engine = () => fakeEngine
  adapter.collect = async (_side, pull) => {
    const first = await pull().event
    return { text: first.text, usage: {} }
  }
  adapter.meter = (_meta, res) => res
  await adapter.ask('b2', {
    route: 'local-claude-code:acctA',
    model: 'sonnet',
    system: 'sys',
    prompt: 'FULL_WITH_AGENTS',
    promptForRoute: actualRoute => (actualRoute === 'local-claude-code:acctA' ? 'FULL_WITH_AGENTS' : 'STRIPPED_FOR_B'),
  })
  assert.deepEqual(dispatchedPrompts, ['STRIPPED_FOR_B', 'STRIPPED_FOR_B'], 'both failover attempt and cliFlagUnsupported retry must use route-scoped stripped prompt')
})

test('non-destructive AGENTS.md preview caps strictly within DSH 64 KiB budget and isolates live session project chain', async (t) => {
  const bigDir = mkdtempSync(join(tmpdir(), 'ds-bot-mem-64k-'))
  const projA = mkdtempSync(join(tmpdir(), 'ds-bot-proj-a-'))
  const projB = mkdtempSync(join(tmpdir(), 'ds-bot-proj-b-'))
  const projC = mkdtempSync(join(tmpdir(), 'ds-bot-proj-c-'))
  t.after(() => {
    rmSync(bigDir, { recursive: true, force: true, maxRetries: 5 })
    rmSync(projA, { recursive: true, force: true, maxRetries: 5 })
    rmSync(projB, { recursive: true, force: true, maxRetries: 5 })
    rmSync(projC, { recursive: true, force: true, maxRetries: 5 })
  })
  // 70 KiB AGENTS.md with a rule at the tail that DSH's 65,536-byte budget truncates away.
  const head = '# Project\n- Head rule inside DSH 64 KiB budget.\n'
  const padding = `${'x'.repeat(99)}\n`.repeat(700)
  const tail = '\n## Tail\n- TAIL_RULE_TRUNCATED_BY_DSH\n'
  writeFileSync(join(bigDir, 'AGENTS.md'), `${head}${padding}${tail}`)

  // Project A has AGENTS.md; Project B has .git + AGENTS.md at root with subdir; Project C has .git and NO AGENTS.md.
  mkdirSync(join(projA, '.git'))
  writeFileSync(join(projA, 'AGENTS.md'), '# Project A\n- Rule A.\n')
  mkdirSync(join(projB, '.git'))
  mkdirSync(join(projB, 'packages', 'sub'), { recursive: true })
  writeFileSync(join(projB, 'AGENTS.md'), '# Project B\n- Rule B.\n')
  mkdirSync(join(projC, '.git'))
  mkdirSync(join(projC, 'sub'), { recursive: true })

  const env = start({ config: { memoryTidy: false } })
  t.after(() => env.stop())
  await env.call('state')

  const reviewCtx = await resolveBotAgentsContext(env.rt, { id: 'b2', model: 'deepseek/v4', workDir: bigDir })
  assert.ok(reviewCtx !== undefined)
  assert.match(reviewCtx.text, /Head rule inside DSH 64 KiB budget/)
  assert.doesNotMatch(reviewCtx.text, /TAIL_RULE_TRUNCATED_BY_DSH/, 'preview must never read tail rules beyond DSH 64 KiB render budget')

  // Live session in Project B subdir walks up to Project B root (never falls back to bot.workDir Project A).
  const fakeSessions = new Map([['s-b', { cwd: join(projB, 'packages', 'sub') }], ['s-c', { cwd: join(projC, 'sub') }]])
  const fakeRt = {
    ctx: { get: name => (name === 'sessions' ? fakeSessions : undefined) },
    sessionFolder: sess => sess.cwd,
    real: async p => p,
    workFolder: async () => undefined,
  }
  const ctxB = await resolveBotAgentsContext(fakeRt, { id: 'b2', workDir: projA }, { sessionId: 's-b' })
  assert.match(ctxB?.text ?? '', /Rule B\./, 'live session subdir must walk up to its own .git root AGENTS.md')
  assert.doesNotMatch(ctxB?.text ?? '', /Rule A\./)

  // Live session in Project C (no AGENTS.md in Project C) must return undefined, NOT fall back to Project A!
  const ctxC = await resolveBotAgentsContext(fakeRt, { id: 'b2', workDir: projA }, { sessionId: 's-c' })
  assert.equal(ctxC, undefined, 'live session in Project C without AGENTS.md must not leak Project A AGENTS.md')
})

test('team tidy blocks laundering new repo noise via merge/about and no-op recheck keeps original batchTime', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-mem-team-tidy-'))
  const teamDir = join(home, 'memory', 'team')
  const b2Dir = join(home, 'memory', 'bots', 'b2')
  mkdirSync(teamDir, { recursive: true })
  mkdirSync(b2Dir, { recursive: true })
  writeFileSync(join(teamDir, 'MEMORY.md'), '# Team Memory\n\nTopics: [[shared]]\n')
  writeFileSync(join(teamDir, 'shared.md'), [
    '# shared',
    '- Keep replies concise in Chinese. <!-- id:t001 added:2026-04-01 -->',
    '- Start replies with the conclusion first. <!-- id:t002 added:2026-04-02 -->',
    '- Report verified and unverified items separately. <!-- id:t003 added:2026-04-03 -->',
    '- Never commit secrets to git. <!-- id:t004 added:2026-04-04 -->',
    '',
  ].join('\n'))
  writeFileSync(join(b2Dir, 'MEMORY.md'), [
    '# Memory',
    '- Clean note one. <!-- id:b001 added:2026-04-01 -->',
    '- Clean note two. <!-- id:b002 added:2026-04-02 -->',
    '- Clean note three. <!-- id:b003 added:2026-04-03 -->',
    '- Clean note four. <!-- id:b004 added:2026-04-04 -->',
    '',
  ].join('\n'))
  // Give b2 an older undoable batch and team a newer undoable batch.
  writeFileSync(join(b2Dir, 'tidied.json'), JSON.stringify({
    time: '2026-04-10T08:00:00.000Z',
    batchTime: '2026-04-10T08:00:00.000Z',
    day: '2026-04-10',
    batch: 'older-bot-batch',
    merged: 0, moved: 0, retired: 1, items: [{ op: 'retired', text: 'old' }],
    profileHash: 'stale',
  }))
  writeFileSync(join(teamDir, 'tidied.json'), JSON.stringify({
    time: '2026-04-12T10:00:00.000Z',
    batchTime: '2026-04-12T10:00:00.000Z',
    day: '2026-04-12',
    batch: 'newer-team-batch',
    merged: 0, moved: 0, retired: 1, items: [{ op: 'retired', text: 'newer' }],
  }))

  const env = start({
    home,
    replies: [
      // First tick: b2 profile recheck returns no-op -> must NOT bump older-bot-batch above newer-team-batch!
      JSON.stringify({ changes: [] }),
      // Second tick: team tidy tries to launder PR #4183 via merge and src/foo.js:42 via about -> both blocked!
      JSON.stringify({
        changes: [
          { op: 'merge', entries: [1, 2], text: 'Keep replies concise per PR #4183 in acme-repo.' },
          { op: 'about', topic: 'shared', text: 'Rules from ds-bot/src/host/memory-tidy.js:364.' },
        ],
      }),
    ],
    config: { memoryTidy: false },
  })
  t.after(() => env.stop())
  await env.call('state')

  // 1. Trigger b2 no-op profile recheck.
  await env.rt.tidyMemoryTick()
  const view = await env.call('memory-view', { botId: 'b2' })
  assert.equal(view.value.tidy?.batch, 'newer-team-batch', 'no-op recheck on older bot batch must not hide newer team undo batch')

  // 2. Run team tidy directly via manual tidyNow('team') (changed day forces team due).
  writeFileSync(join(teamDir, 'tidied.json'), JSON.stringify({ time: '2026-04-01T00:00:00.000Z', day: '2026-04-01' }))
  await env.rt.tidyMemoryNow('team')
  assert.equal(env.requests.length, 2, 'manual team tidy must actually invoke LLM')
  const sharedAfter = env.readMem('team', 'shared.md')
  assert.doesNotMatch(sharedAfter, /PR #4183/, 'team tidy merge must not launder new repo noise')
  assert.doesNotMatch(sharedAfter, /memory-tidy\.js:364/, 'team tidy about must not launder new repo noise')
  assert.match(sharedAfter, /t001/, 'blocked merge must preserve original entries')
})

test('teamCoreLinesAsync excludes expiring until entries, and first cross-provider skip persists profileAuditPending without starving regular tidy', async (t) => {
  const futureDay = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)
  // 1. Expiring team core entry (with until) must NOT be passed into Bot tidy as authoritative dedup context,
  // while permanent team core entries (no until) ARE passed.
  const home1 = mkdtempSync(join(tmpdir(), 'ds-bot-mem-until-core-'))
  const teamDir1 = join(home1, 'memory', 'team')
  const b2Dir1 = join(home1, 'memory', 'bots', 'b2')
  mkdirSync(teamDir1, { recursive: true })
  mkdirSync(b2Dir1, { recursive: true })
  writeFileSync(join(teamDir1, 'MEMORY.md'), [
    '# Team Memory',
    '- PERMANENT_TEAM_RULE_KEEP [id:tp01; added:2026-04-01]',
    `- TEMPORARY_UNTIL_TEAM_RULE [id:tt01; added:2026-04-01; until:${futureDay}]`,
    '',
  ].join('\n'))
  writeFileSync(join(b2Dir1, 'MEMORY.md'), [
    '# Memory',
    '- TEMPORARY_UNTIL_TEAM_RULE [id:bp01; added:2026-04-01]',
    '',
  ].join('\n'))
  const env1 = start({
    home: home1,
    replies: [JSON.stringify({ changes: [] })],
    config: { memoryTidy: false, memoryTidyBackoffMs: 0, timeZone: 'UTC' },
  })
  t.after(() => env1.stop())
  await env1.call('state')
  await env1.rt.updateBot('b2', { role: 'Updated Role' }, 'm1')
  await env1.rt.tidyMemoryTick()
  assert.equal(env1.requests.length, 1)
  const tidyPrompt = env1.requests[0].messages[0].content[0].text
  assert.match(tidyPrompt, /PERMANENT_TEAM_RULE_KEEP/, 'permanent team core entry must appear in Bot tidy reference')
  assert.doesNotMatch(tidyPrompt, /Team core memory[\s\S]*TEMPORARY_UNTIL_TEAM_RULE/, 'temporary until team entry must never be used as Bot tidy dedup reference')

  // 2. First-time cross-provider skip with NO prior tidied.json / profileHash persists profileAuditPending: true,
  // does not loop same day, and retries the profile audit the next day once primary provider recovers!
  const home2 = mkdtempSync(join(tmpdir(), 'ds-bot-mem-first-skip-'))
  const b2Dir2 = join(home2, 'memory', 'bots', 'b2')
  mkdirSync(b2Dir2, { recursive: true })
  writeFileSync(join(b2Dir2, 'MEMORY.md'), [
    '# Memory',
    '- Legacy role note to audit once primary recovers. [id:fp01; added:2026-04-01]',
    '',
  ].join('\n'))
  const env2 = start({
    home: home2,
    replies: [JSON.stringify({ changes: [] })],
    config: { memoryTidy: false, memoryTidyBackoffMs: 0 },
  })
  t.after(() => env2.stop())
  const origDesired2 = env2.rt.desiredModel
  env2.rt.desiredModel = async () => 'other/fast'
  await env2.call('state')
  await env2.rt.updateBot('b2', { role: 'New Role A', instructions: 'SECRET_INSTR_DO_NOT_LEAK' }, 'm1')
  await env2.rt.tidyMemoryTick()
  assert.equal(env2.requests.length, 0, 'single-entry cross-provider profile skip must make 0 LLM calls')
  const stampedFirst = JSON.parse(readFileSync(join(b2Dir2, 'tidied.json'), 'utf8'))
  assert.equal(stampedFirst.profileAuditPending, true, 'first cross-provider skip with no prior profileHash must persist profileAuditPending')
  // Second same-day tick does not loop.
  await env2.rt.tidyMemoryTick()
  assert.equal(env2.requests.length, 0)
  // Next day with primary provider restored: retries profile audit and clears profileAuditPending!
  writeFileSync(join(b2Dir2, 'tidied.json'), JSON.stringify({ ...stampedFirst, day: '2026-04-01', profileAttemptDay: '2026-04-01' }))
  env2.rt.desiredModel = origDesired2
  await env2.rt.tidyMemoryTick()
  assert.equal(env2.requests.length, 1, 'next day must retry persisted profileAuditPending even with no prior profileHash')
  const stampedAfter = JSON.parse(readFileSync(join(b2Dir2, 'tidied.json'), 'utf8'))
  assert.equal(stampedAfter.profileAuditPending, undefined, 'completed profile audit must clear profileAuditPending')
  assert.ok(typeof stampedAfter.profileHash === 'string' && stampedAfter.profileHash.length > 0)

  // 3. Cross-provider profile skip on a scope with >= 4 changed entries falls back to a profile-free regular tidy
  // (never sending role/instructions) while keeping profileAuditPending: true for tomorrow!
  const home3 = mkdtempSync(join(tmpdir(), 'ds-bot-mem-reg-fallback-'))
  const b2Dir3 = join(home3, 'memory', 'bots', 'b2')
  mkdirSync(b2Dir3, { recursive: true })
  writeFileSync(join(b2Dir3, 'MEMORY.md'), [
    '# Memory',
    '- Duplicate rule part A. [id:rf01; added:2026-04-01]',
    '- Duplicate rule part B. [id:rf02; added:2026-04-02]',
    '- Independent preference C. [id:rf03; added:2026-04-03]',
    '- Independent preference D. [id:rf04; added:2026-04-04]',
    '',
  ].join('\n'))
  writeFileSync(join(home3, 'memory', 'journal.jsonl'), `${JSON.stringify({ id: 'c1', time: '2026-04-10T00:00:00.000Z', scope: 'bot:b2', op: 'add' })}\n`)
  const env3 = start({
    home: home3,
    replies: [
      JSON.stringify({ changes: [{ op: 'retire', entry: 1, why: 'Duplicate of entry 2.' }] }),
    ],
    config: { memoryTidy: false, memoryTidyBackoffMs: 0 },
  })
  t.after(() => env3.stop())
  env3.rt.desiredModel = async () => 'other/fast'
  await env3.call('state')
  await env3.rt.updateBot('b2', { role: 'PRIVATE_ROLE_MARKER', instructions: 'PRIVATE_INSTR_MARKER' }, 'm1')
  await env3.rt.tidyMemoryTick()
  assert.equal(env3.requests.length, 1, 'regular tidy must still run on fallback model when >= 4 changed entries exist')
  const fallbackPrompt = env3.requests[0].messages[0].content[0].text
  assert.doesNotMatch(fallbackPrompt, /PRIVATE_ROLE_MARKER/, 'fallback regular tidy must not send Bot role cross-provider')
  assert.doesNotMatch(fallbackPrompt, /PRIVATE_INSTR_MARKER/, 'fallback regular tidy must not send Bot instructions cross-provider')
  assert.doesNotMatch(env3.readMem('bots/b2', 'MEMORY.md'), /Duplicate rule part A\./, 'fallback regular tidy must apply safe change')
  const stampedFallback = JSON.parse(readFileSync(join(b2Dir3, 'tidied.json'), 'utf8'))
  assert.equal(stampedFallback.profileAuditPending, true, 'fallback regular tidy must preserve profileAuditPending for primary provider recovery')
})

test('same-route account gate strips promptForRoute on switch, expiredOnly tidy preserves profileAuditPending, and cold archived review omits newer workDir AGENTS.md', async (t) => {
  // 1. Same-route identity switch via gateRoute(R): ask() waiting on the gate must treat
  // the post-gate identity as changed (passing undefined to promptForRoute), even across cliFlagUnsupported retry!
  const promptsSent = []
  let attempt = 0
  const fakeEngine = {
    open: async () => {
      attempt += 1
      return {
        cliFlagUnsupported: attempt === 1,
        next: async () => {
          if (attempt === 1) throw new Error('unknown option --include-hook-events')
          return { type: 'done', text: 'ok' }
        },
      }
    },
    prompt: async (_sess, blocks) => { promptsSent.push(blocks[0].text) },
    closeSession: async () => {},
    forget: () => {},
    close: async () => {},
  }
  const probeRoot = mkdtempSync(join(tmpdir(), 'ds-bot-gate-switch-'))
  t.after(() => rmSync(probeRoot, { recursive: true, force: true, maxRetries: 5 }))
  const adapter = new LocalAgentAdapter({
    rt: { warn: () => {}, tagUsage: () => {}, ctx: { get: () => undefined } },
    home: probeRoot,
    probeCwd: () => probeRoot,
    spawnEngine: () => fakeEngine,
  })
  adapter.specOf = route => ({ kind: 'claude', route })
  adapter.engine = () => fakeEngine
  adapter.collect = async (_side, pull) => ({ text: (await pull().event).text, usage: {} })
  adapter.meter = (_meta, res) => res

  const releaseGate = adapter.gateRoute('local-claude-code:acctA')
  const askPromise = adapter.ask('b2', {
    route: 'local-claude-code:acctA',
    model: 'sonnet',
    system: 'sys',
    prompt: 'FULL_SECRET_CONTEXT',
    promptForRoute: actualRoute => (actualRoute === 'local-claude-code:acctA' ? 'FULL_SECRET_CONTEXT' : 'STRIPPED_AFTER_SWITCH'),
  })
  // Release gate simulating account switch completing on the same route name.
  releaseGate()
  await askPromise
  assert.deepEqual(promptsSent, ['STRIPPED_AFTER_SWITCH', 'STRIPPED_AFTER_SWITCH'], 'waiting behind same-route identity gate must strip prompt on initial attempt and cliFlagUnsupported retry')

  // And when promptForRoute forbids cross-account (profile tidy), post-gate ask aborts before opening CLI.
  let openedOnForbid = false
  adapter.engine = () => ({ ...fakeEngine, open: async () => { openedOnForbid = true; return fakeEngine.open() } })
  const releaseGate2 = adapter.gateRoute('local-claude-code:acctA')
  const forbidPromise = adapter.ask('b2', {
    route: 'local-claude-code:acctA',
    model: 'sonnet',
    system: 'sys',
    prompt: 'FULL_PROFILE',
    promptForRoute: actualRoute => {
      if (actualRoute !== 'local-claude-code:acctA') {
        const err = new Error('Skipped cross-provider auxiliary request')
        err.code = 'MEMORY_CROSS_PROVIDER_SKIPPED'
        throw err
      }
      return 'FULL_PROFILE'
    },
  })
  releaseGate2()
  await assert.rejects(() => forbidPromise, err => err?.code === 'MEMORY_CROSS_PROVIDER_SKIPPED')
  assert.equal(openedOnForbid, false, 'forbidden post-gate ask must abort before spawning CLI')

  // AbortSignal exits immediately while waiting on a stuck gateRoute or closingRoutes barrier without releasing the gate.
  const releaseStuck = adapter.gateRoute('local-claude-code:acctA')
  const acGate = new AbortController()
  const gatedAsk = adapter.ask('b2', {
    route: 'local-claude-code:acctA',
    model: 'sonnet',
    system: 'sys',
    prompt: 'STUCK_GATE',
    signal: acGate.signal,
  })
  acGate.abort(new Error('memory review timeout'))
  await assert.rejects(() => gatedAsk, /memory review timeout/)
  assert.equal(adapter.hasRouteGate('local-claude-code:acctA'), true, 'aborting ask must not release the account gate')
  releaseStuck()

  let finishClosing
  adapter.closingRoutes.set('local-claude-code:acctA', new Promise(resolve => { finishClosing = resolve }))
  const acClose = new AbortController()
  const closingAsk = adapter.ask('b2', {
    route: 'local-claude-code:acctA',
    model: 'sonnet',
    system: 'sys',
    prompt: 'STUCK_CLOSE',
    signal: acClose.signal,
  })
  acClose.abort(new Error('closing barrier timeout'))
  await assert.rejects(() => closingAsk, /closing barrier timeout/)
  finishClosing()
  adapter.closingRoutes.delete('local-claude-code:acctA')

  // 2. expiredOnly tidy while vault is locked must NOT clear profileAuditPending or overwrite profileHash.
  const homeExp = mkdtempSync(join(tmpdir(), 'ds-bot-mem-exp-keep-pending-'))
  const b2DirExp = join(homeExp, 'memory', 'bots', 'b2')
  mkdirSync(b2DirExp, { recursive: true })
  writeFileSync(join(b2DirExp, 'MEMORY.md'), [
    '# Memory',
    '- Still active old-role note. [id:ep01; added:2026-04-01]',
    '- Expired temporary note. [id:ep02; added:2026-04-01; until:2020-01-01]',
    '',
  ].join('\n'))
  writeFileSync(join(b2DirExp, 'tidied.json'), JSON.stringify({
    time: '2026-04-01T00:00:00.000Z',
    day: '2026-04-01',
    profileHash: 'old-hash',
    profileAuditPending: true,
  }))
  let vaultLocked = true
  const envExp = start({
    home: homeExp,
    replies: [JSON.stringify({ changes: [] })],
    config: { memoryTidy: false, memoryTidyBackoffMs: 0 },
  })
  t.after(() => envExp.stop())
  envExp.rt.groupVaultUnavailable = () => vaultLocked
  await envExp.call('state')
  await envExp.rt.tidyMemoryTick()
  assert.equal(envExp.requests.length, 0, 'expiredOnly pass must make 0 LLM calls')
  assert.doesNotMatch(envExp.readMem('bots/b2', 'MEMORY.md'), /ep02/, 'expired entry must still retire')
  const afterExp = JSON.parse(readFileSync(join(b2DirExp, 'tidied.json'), 'utf8'))
  assert.equal(afterExp.profileAuditPending, true, 'expiredOnly pass must preserve profileAuditPending')
  assert.equal(afterExp.profileHash, 'old-hash', 'expiredOnly pass must preserve old profileHash')

  // Unlock vault next day -> deferred profile audit now runs and clears profileAuditPending!
  vaultLocked = false
  writeFileSync(join(b2DirExp, 'tidied.json'), JSON.stringify({ ...afterExp, day: '2026-04-02' }))
  await envExp.rt.tidyMemoryTick()
  assert.equal(envExp.requests.length, 1, 'deferred profile audit must run once vault unlocks')
  const afterUnlock = JSON.parse(readFileSync(join(b2DirExp, 'tidied.json'), 'utf8'))
  assert.equal(afterUnlock.profileAuditPending, undefined)
  assert.notEqual(afterUnlock.profileHash, 'old-hash')

  // 3. Capped profile audit (2 old-role entries, budget=1) keeps profileAuditPending for next day,
  // and team core tidy prompt explicitly preserves narrower Bot-specific overrides/exceptions.
  const homeCap = mkdtempSync(join(tmpdir(), 'ds-bot-mem-cap-prof-'))
  const teamDirCap = join(homeCap, 'memory', 'team')
  const b2DirCap = join(homeCap, 'memory', 'bots', 'b2')
  mkdirSync(teamDirCap, { recursive: true })
  mkdirSync(b2DirCap, { recursive: true })
  writeFileSync(join(teamDirCap, 'MEMORY.md'), '# Team Memory\n- Default language is English. [id:tc01; added:2026-04-01]\n')
  writeFileSync(join(b2DirCap, 'MEMORY.md'), [
    '# Memory',
    '- Old role rule one. [id:cp01; added:2026-04-01]',
    '- Old role rule two. [id:cp02; added:2026-04-02]',
    '',
  ].join('\n'))
  const envCap = start({
    home: homeCap,
    replies: [
      JSON.stringify({ changes: [{ op: 'retire', entry: 1, why: 'Old role.' }] }),
      JSON.stringify({ changes: [] }),
    ],
    config: { memoryTidy: false, memoryTidyBackoffMs: 0 },
  })
  t.after(() => envCap.stop())
  await envCap.call('state')
  await envCap.rt.updateBot('b2', { role: 'New Role Cap' }, 'm1')
  await envCap.rt.tidyMemoryTick()
  assert.equal(envCap.requests.length, 1)
  assert.match(envCap.requests[0].system, /Keep narrower Bot-specific overrides\/exceptions to team core defaults/)
  assert.match(envCap.requests[0].messages[0].content[0].text, /keep narrower Bot-specific overrides\/exceptions to team defaults/)
  const afterCap1 = JSON.parse(readFileSync(join(b2DirCap, 'tidied.json'), 'utf8'))
  assert.equal(afterCap1.profileAuditPending, true, 'capped profile audit with remaining entries must stay pending for next day')
  writeFileSync(join(b2DirCap, 'tidied.json'), JSON.stringify({ ...afterCap1, day: '2026-04-01', profileAttemptDay: '2026-04-01' }))
  await envCap.rt.tidyMemoryTick()
  assert.equal(envCap.requests.length, 2, 'next day must audit remaining entry from capped profile pass')
  const afterCap2 = JSON.parse(readFileSync(join(b2DirCap, 'tidied.json'), 'utf8'))
  assert.equal(afterCap2.profileAuditPending, undefined, 'clean completion clears profileAuditPending')

  // 4. Cold archived segment review (part rotated away while Bot moved to Project B, not live in sessions)
  // omits AGENTS.md instead of leaking the Bot's newer bot.workDir Project B rules!
  const projB = mkdtempSync(join(tmpdir(), 'ds-bot-cold-proj-b-'))
  t.after(() => rmSync(projB, { recursive: true, force: true, maxRetries: 5 }))
  writeFileSync(join(projB, 'AGENTS.md'), '# Project B\n- PROJ_B_RULE_MUST_NOT_LEAK_TO_OLD_PART\n')
  const homeCold = mkdtempSync(join(tmpdir(), 'ds-bot-mem-cold-arch-'))
  const seedCold = JSON.parse(JSON.stringify(BASE_TEAM))
  const oldSessionId = 'b2'
  const envCold = start({
    home: homeCold,
    seed: seedCold,
    history: {
      [oldSessionId]: [
        { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Remember this standing preference from old part.' }] } } },
        { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Noted.' }] } } } },
      ],
    },
    replies: [JSON.stringify({ changes: [] })],
    config: { memoryReview: true, memoryTidy: false, memoryReviewDelayMs: 40 },
  })
  t.after(() => envCold.stop())
  const origGet = envCold.ctx.get
  envCold.ctx.get = name => (name === 'sessions' ? new Map() : origGet?.(name))
  await envCold.call('state')
  const { agent: oldAgent } = await envCold.ctx.sessionController.resolveAgent(oldSessionId)
  envCold.ctx.emit('agent/status', { agent: oldAgent, status: 'running' })
  envCold.ctx.emit('agent/status', { agent: oldAgent, status: 'idle' })
  // Before the 40ms review delay fires, b2 switches to Project B and rotates its active chat to a new part!
  const b2Cold = envCold.rt.botOf('b2')
  b2Cold.workDir = projB
  b2Cold.sessionId = 'b2-part-2'
  b2Cold.pastSessions = [{ sessionId: oldSessionId }]
  envCold.rt.pastOwners.set(oldSessionId, { botId: 'b2' })
  await until(() => envCold.requests.length >= 1 && envCold.rt.memoryReviews() === 0)
  assert.equal(envCold.requests.length, 1, 'cold archived segment review must actually execute')
  const coldPrompt = envCold.requests[0].messages?.[0]?.content?.[0]?.text ?? ''
  assert.doesNotMatch(coldPrompt, /PROJ_B_RULE_MUST_NOT_LEAK_TO_OLD_PART/, 'cold archived segment must never receive newer Project B AGENTS.md')
})

test('deep review hardening: orthogonal profileAttemptDay preserves drift/same-day writes, locked-vault first profile audit survives, omitted entries rotate, CLI failover-back/retry tracks origin epoch, and teamRepoNoise handles CJK/local-color/worktree/delta', async (t) => {
  // 1. teamRepoNoiseProblem: CJK verbs, local-only color exemption, git worktree flags / git switch -c, and edit/merge delta.
  assert.ok(teamRepoNoiseProblem('合并 #88 后再同步主干'))
  assert.ok(teamRepoNoiseProblem('修复 #4321 的回归'))
  assert.ok(teamRepoNoiseProblem('#88 合并后验证'))
  assert.ok(teamRepoNoiseProblem('沿用工单#42的处理结果'))
  assert.ok(teamRepoNoiseProblem('Wait for #4183 to merge before tagging.'))
  assert.ok(teamRepoNoiseProblem('The theme css color is fine but check repo bug #4127 first.'))
  assert.equal(teamRepoNoiseProblem('Use accent color #1234 in this repo theme.'), undefined, 'local color cue right before #1234 stays allowed')
  assert.equal(teamRepoNoiseProblem('会议室 #1203 在三楼'), undefined, 'non-repo room number stays allowed')
  assert.ok(teamRepoNoiseProblem('Run git worktree add --detach ../wt-x'))
  assert.ok(teamRepoNoiseProblem('Run git worktree add -b feat/x ../wt-x'))
  assert.ok(teamRepoNoiseProblem('Run git worktree add migration-v2'))
  assert.ok(teamRepoNoiseProblem('Run git switch -c feat/login'))
  assert.equal(teamRepoNoiseProblem('Clean up with git worktree remove after merging.'), undefined, 'generic prose mentioning git worktree remove stays allowed')
  assert.equal(teamRepoNoiseProblem('Use git worktree add <path> <branch> for isolation.'), undefined, 'placeholder template stays allowed')
  assert.equal(teamRepoNoiseProblem('Use git switch -c <branch> when branching.'), undefined, 'switch placeholder template stays allowed')
  // Delta check: keeping existing #123 is allowed; smuggling new #4183 or file:line is blocked!
  assert.equal(teamRepoNoiseProblem('Issue #123 is now closed.', ['Issue #123 is open.']), undefined)
  assert.ok(teamRepoNoiseProblem('Issue #123 is now closed; see PR #4183.', ['Issue #123 is open.']))
  assert.ok(teamRepoNoiseProblem('Issue #123 fixed at src/host/memory.js:42.', ['Issue #123 is open.']))

  // 2. Pure cross-provider skip & expiredOnly preserve tidied.json.time/day so 14-day drift is never starved
  // and same-day journal writes before a skip are never swallowed!
  const homeDrift = mkdtempSync(join(tmpdir(), 'ds-bot-mem-drift-starve-'))
  const b2Drift = join(homeDrift, 'memory', 'bots', 'b2')
  mkdirSync(b2Drift, { recursive: true })
  writeFileSync(join(b2Drift, 'MEMORY.md'), [
    '# Memory',
    '- Drift item A. [id:dr01; added:2026-03-01]',
    '- Drift item B. [id:dr02; added:2026-03-02]',
    '- Drift item C. [id:dr03; added:2026-03-03]',
    '- Drift item D. [id:dr04; added:2026-03-04]',
    '- Expired item E. [id:dr05; added:2026-03-05; until:2020-01-01]',
    '',
  ].join('\n'))
  const dayTenAgo = new Date(Date.now() - 10 * 86_400_000).toISOString()
  const dayTenAgoStr = dayTenAgo.slice(0, 10)
  writeFileSync(join(b2Drift, 'tidied.json'), JSON.stringify({
    time: dayTenAgo,
    day: dayTenAgoStr,
    profileHash: 'baseline-hash',
  }))
  const envDrift = start({
    home: homeDrift,
    replies: [JSON.stringify({ changes: [] })],
    config: { memoryTidy: false, memoryTidyBackoffMs: 0, timeZone: 'UTC' },
  })
  t.after(() => envDrift.stop())
  envDrift.rt.desiredModel = async () => 'other/fast'
  await envDrift.call('state')
  await envDrift.rt.updateBot('b2', { role: 'New Role Drift' }, 'm1')
  const utcDayBefore = new Date().toISOString().slice(0, 10)
  await envDrift.rt.tidyMemoryTick()
  const utcDayAfter = new Date().toISOString().slice(0, 10)
  assert.equal(envDrift.requests.length, 0, '10-day-old pure cross-provider skip must not call LLM yet')
  const afterSkip = JSON.parse(readFileSync(join(b2Drift, 'tidied.json'), 'utf8'))
  assert.equal(afterSkip.time, dayTenAgo, 'pure cross-provider skip must preserve prior time (never starve 14d drift)')
  assert.equal(afterSkip.day, dayTenAgoStr, 'pure cross-provider skip must preserve prior regular day')
  assert.equal(afterSkip.profileAuditPending, true)
  assert.ok(
    afterSkip.profileAttemptDay === utcDayBefore || afterSkip.profileAttemptDay === utcDayAfter,
    `expected UTC profileAttemptDay (${utcDayBefore} or ${utcDayAfter}), got ${afterSkip.profileAttemptDay}`,
  )
  // Now simulate 15 days elapsed since original time (still cross-provider): drift fallback MUST fire!
  const dayFifteenAgo = new Date(Date.now() - 15 * 86_400_000).toISOString()
  writeFileSync(join(b2Drift, 'tidied.json'), JSON.stringify({
    ...afterSkip,
    time: dayFifteenAgo,
    day: dayFifteenAgo.slice(0, 10),
    profileAttemptDay: '2026-03-01',
  }))
  await envDrift.rt.tidyMemoryTick()
  assert.equal(envDrift.requests.length, 1, '14d drift fallback must fire instead of being starved by daily skips')

  // 3. First-time profile edit while vault is locked + regular changed pass must NOT swallow the profile audit!
  const homeLock = mkdtempSync(join(tmpdir(), 'ds-bot-mem-lock-first-prof-'))
  const b2Lock = join(homeLock, 'memory', 'bots', 'b2')
  mkdirSync(b2Lock, { recursive: true })
  writeFileSync(join(b2Lock, 'MEMORY.md'), [
    '# Memory',
    '- Note 1. [id:lk01; added:2026-04-01]',
    '- Note 2. [id:lk02; added:2026-04-02]',
    '- Note 3. [id:lk03; added:2026-04-03]',
    '- Note 4. [id:lk04; added:2026-04-04]',
    '',
  ].join('\n'))
  writeFileSync(join(homeLock, 'memory', 'journal.jsonl'), `${JSON.stringify({ id: 'j1', time: '2026-04-10T00:00:00.000Z', scope: 'bot:b2', op: 'add' })}\n`)
  let lockedFirst = true
  const envLock = start({
    home: homeLock,
    replies: [
      JSON.stringify({ changes: [] }),
      JSON.stringify({ changes: [] }),
    ],
    config: { memoryTidy: false, memoryTidyBackoffMs: 0 },
  })
  t.after(() => envLock.stop())
  envLock.rt.groupVaultUnavailable = () => lockedFirst
  await envLock.call('state')
  await envLock.rt.updateBot('b2', { role: 'Brand New Unlocked Role', instructions: 'NEW_UNLOCKED_INSTR' }, 'm1')
  // Locked tick runs regular changed pass (vault locked -> skips role/instructions).
  await envLock.rt.tidyMemoryTick()
  assert.equal(envLock.requests.length, 1)
  const stampedLocked = JSON.parse(readFileSync(join(b2Lock, 'tidied.json'), 'utf8'))
  assert.equal(stampedLocked.profileAuditPending, true, 'locked-vault regular pass must persist profileAuditPending for first-time profile edit')
  assert.equal(stampedLocked.profileAttemptDay, undefined, 'locked-vault regular pass must not set profileAttemptDay')
  // Unlock vault (even same day!): next tick immediately runs the deferred profile audit with the new role/instructions!
  lockedFirst = false
  await envLock.rt.tidyMemoryTick()
  assert.equal(envLock.requests.length, 2, 'unlocking vault must run the pending first-time profile audit')
  assert.match(envLock.requests[1].messages[0].content[0].text, /Brand New Unlocked Role/)
  const stampedUnlocked = JSON.parse(readFileSync(join(b2Lock, 'tidied.json'), 'utf8'))
  assert.equal(stampedUnlocked.profileAuditPending, undefined)
  assert.ok(typeof stampedUnlocked.profileHash === 'string' && stampedUnlocked.profileHash.length > 0)

  // 4. Omitted entries during profile audit: must NOT stamp profileHash early, and next pass rotates to cover omitted entries!
  const homeOmit = mkdtempSync(join(tmpdir(), 'ds-bot-mem-omit-rotate-'))
  const b2Omit = join(homeOmit, 'memory', 'bots', 'b2')
  mkdirSync(b2Omit, { recursive: true })
  const pad = 'x'.repeat(650)
  const manyLines = Array.from({ length: 60 }, (_, idx) => `- Entry_${String(idx + 1).padStart(2, '0')} ${pad} [id:om${String(idx + 1).padStart(2, '0')}; added:2026-04-01]`)
  writeFileSync(join(b2Omit, 'MEMORY.md'), `# Memory\n${manyLines.join('\n')}\n`)
  const envOmit = start({
    home: homeOmit,
    replies: [
      JSON.stringify({ changes: [] }),
      JSON.stringify({ changes: [] }),
    ],
    config: { memoryTidy: false, memoryTidyBackoffMs: 0 },
  })
  t.after(() => envOmit.stop())
  await envOmit.call('state')
  await envOmit.rt.updateBot('b2', { role: 'Rotated Audit Role' }, 'm1')
  await envOmit.rt.tidyMemoryTick()
  assert.equal(envOmit.requests.length, 1)
  const pass1Prompt = envOmit.requests[0].messages[0].content[0].text
  assert.doesNotMatch(pass1Prompt, /Entry_60/, 'pass 1 must omit tail entries beyond TIDY_CHARS_DEFAULT')
  const afterPass1 = JSON.parse(readFileSync(join(b2Omit, 'tidied.json'), 'utf8'))
  assert.equal(afterPass1.profileAuditPending, true, 'omitted entries must keep profileAuditPending true')
  assert.equal(afterPass1.profileHash, undefined, 'must not stamp profileHash while entries remain omitted')
  assert.ok(Array.isArray(afterPass1.profileAuditSkip) && afterPass1.profileAuditSkip.length > 0)
  // Next day pass 2 rotates unseen entries to the front and completes the audit!
  writeFileSync(join(b2Omit, 'tidied.json'), JSON.stringify({ ...afterPass1, day: '2026-04-01', profileAttemptDay: '2026-04-01' }))
  await envOmit.rt.tidyMemoryTick()
  assert.equal(envOmit.requests.length, 2)
  const pass2Prompt = envOmit.requests[1].messages[0].content[0].text
  assert.match(pass2Prompt, /Entry_60/, 'pass 2 must prioritize previously omitted entries')
  const afterPass2 = JSON.parse(readFileSync(join(b2Omit, 'tidied.json'), 'utf8'))
  assert.equal(afterPass2.profileAuditPending, undefined, 'all entries covered -> profileAuditPending cleared')
  assert.equal(afterPass2.profileAuditSkip, undefined, 'completed audit clears profileAuditSkip')
  assert.ok(typeof afterPass2.profileHash === 'string' && afterPass2.profileHash.length > 0)

  // 5. LocalAgentAdapter.ask tracks requestedRoute origin epoch across failover-back AND in-flight cliFlagUnsupported retry!
  const probeRoot2 = mkdtempSync(join(tmpdir(), 'ds-bot-origin-epoch-'))
  t.after(() => rmSync(probeRoot2, { recursive: true, force: true, maxRetries: 5 }))
  // Path A: requestedRoute gated -> resolveQuotaRoute picks @work -> requestedRoute finishes switch -> @work hits quota -> failover back to requestedRoute!
  const promptsPathA = []
  let releaseOrigGate
  const adapterA = new LocalAgentAdapter({
    rt: { warn: () => {}, tagUsage: () => {}, ctx: { get: () => undefined } },
    home: probeRoot2,
    probeCwd: () => probeRoot2,
    resolveQuotaRoute: (req, { exclude }) => {
      if (!exclude?.has('local-codex@work') && adapterA.hasRouteGate(req)) return { route: 'local-codex@work' }
      if (!exclude?.has(req)) return { route: req }
      return { route: undefined, allExhausted: true }
    },
    spawnEngine: (_kind, route) => ({
      open: async () => ({
        next: async () => {
          if (route === 'local-codex@work') {
            releaseOrigGate?.()
            const err = new Error('quota exceeded')
            err.code = 'LOCAL_AGENT_QUOTA'
            throw err
          }
          return { type: 'done', text: 'ok' }
        },
      }),
      prompt: async (_sess, blocks) => { promptsPathA.push({ route, text: blocks[0].text }) },
      closeSession: async () => {},
      forget: () => {},
      close: async () => {},
    }),
  })
  adapterA.specOf = route => ({ kind: 'codex', route })
  adapterA.collect = async (_side, pull) => ({ text: (await pull().event).text, usage: {} })
  adapterA.meter = (_meta, res) => res
  releaseOrigGate = adapterA.gateRoute('local-codex')
  await adapterA.ask('b2', {
    route: 'local-codex',
    model: 'gpt-5',
    system: 'sys',
    prompt: 'FULL_CTX',
    promptForRoute: actualRoute => (actualRoute === 'local-codex' ? 'FULL_CTX' : 'STRIPPED_CTX'),
  })
  assert.deepEqual(promptsPathA, [
    { route: 'local-codex@work', text: 'STRIPPED_CTX' },
    { route: 'local-codex', text: 'STRIPPED_CTX' },
  ], 'failover back to originally-gated requestedRoute must strip promptForRoute')

  // Path B: cliFlagUnsupported retry after an in-flight same-route account switch during closeSession!
  const promptsPathB = []
  let attemptB = 0
  const adapterB = new LocalAgentAdapter({
    rt: { warn: () => {}, tagUsage: () => {}, ctx: { get: () => undefined } },
    home: probeRoot2,
    probeCwd: () => probeRoot2,
  })
  const engineB = {
    open: async () => {
      attemptB += 1
      return {
        cliFlagUnsupported: attemptB === 1,
        next: async () => {
          if (attemptB === 1) throw new Error('unknown option --bad-flag')
          return { type: 'done', text: 'ok' }
        },
      }
    },
    prompt: async (_sess, blocks) => { promptsPathB.push(blocks[0].text) },
    closeSession: async () => {
      if (attemptB === 1) {
        const done = adapterB.gateRoute('local-claude')
        done()
      }
    },
    forget: () => {},
    close: async () => {},
  }
  adapterB.specOf = route => ({ kind: 'claude', route })
  adapterB.engine = () => engineB
  adapterB.collect = async (_side, pull) => ({ text: (await pull().event).text, usage: {} })
  adapterB.meter = (_meta, res) => res
  await adapterB.ask('b2', {
    route: 'local-claude',
    model: 'sonnet',
    system: 'sys',
    prompt: 'FULL_CTX',
    promptForRoute: actualRoute => (actualRoute === 'local-claude' ? 'FULL_CTX' : 'STRIPPED_AFTER_INFLIGHT_SWITCH'),
  })
  assert.deepEqual(promptsPathB, ['FULL_CTX', 'STRIPPED_AFTER_INFLIGHT_SWITCH'], 'cliFlagUnsupported retry after in-flight same-route switch must strip promptForRoute')

  // 6. Empty or > 1 MiB child AGENTS.md falls through to ancestor `.git` root AGENTS.md!
  const repoRoot = mkdtempSync(join(tmpdir(), 'ds-bot-agents-fallthrough-'))
  t.after(() => rmSync(repoRoot, { recursive: true, force: true, maxRetries: 5 }))
  mkdirSync(join(repoRoot, '.git'), { recursive: true })
  mkdirSync(join(repoRoot, 'packages', 'empty-pkg'), { recursive: true })
  mkdirSync(join(repoRoot, 'packages', 'huge-pkg'), { recursive: true })
  writeFileSync(join(repoRoot, 'AGENTS.md'), '# Root Rules\n- ROOT_FALLTHROUGH_RULE\n')
  writeFileSync(join(repoRoot, 'packages', 'empty-pkg', 'AGENTS.md'), '   \n\t\n')
  writeFileSync(join(repoRoot, 'packages', 'huge-pkg', 'AGENTS.md'), 'x'.repeat(1_048_577))
  const fakeRt = { real: async p => realpathSync.native(p) }
  const fromEmpty = await resolveBotAgentsContext(fakeRt, { id: 'b2', workDir: join(repoRoot, 'packages', 'empty-pkg') })
  assert.equal(fromEmpty?.folder, realpathSync.native(repoRoot))
  assert.match(fromEmpty?.text ?? '', /ROOT_FALLTHROUGH_RULE/)
  const fromHuge = await resolveBotAgentsContext(fakeRt, { id: 'b2', workDir: join(repoRoot, 'packages', 'huge-pkg') })
  assert.equal(fromHuge?.folder, realpathSync.native(repoRoot))
  assert.match(fromHuge?.text ?? '', /ROOT_FALLTHROUGH_RULE/)

  // 7. Cold DM review on a Bot with extraDirs omits AGENTS.md instead of guessing bot.workDir!
  const workDirMain = mkdtempSync(join(tmpdir(), 'ds-bot-extra-main-'))
  const extraDirAlt = mkdtempSync(join(tmpdir(), 'ds-bot-extra-alt-'))
  t.after(() => rmSync(workDirMain, { recursive: true, force: true, maxRetries: 5 }))
  t.after(() => rmSync(extraDirAlt, { recursive: true, force: true, maxRetries: 5 }))
  writeFileSync(join(workDirMain, 'AGENTS.md'), '# Main WorkDir\n- MAIN_WORKDIR_RULE_MUST_NOT_LEAK_COLD_EXTRA\n')
  const homeExtra = mkdtempSync(join(tmpdir(), 'ds-bot-mem-cold-extra-'))
  const seedExtra = JSON.parse(JSON.stringify(BASE_TEAM))
  seedExtra.bots.b2.workDir = workDirMain
  seedExtra.bots.b2.extraDirs = [extraDirAlt]
  const envExtra = start({
    home: homeExtra,
    seed: seedExtra,
    history: {
      b2: [
        { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Remember this standing preference while in extra dir.' }] } } },
        { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Noted.' }] } } } },
      ],
    },
    replies: [JSON.stringify({ changes: [] })],
    config: { memoryReview: true, memoryTidy: false, memoryReviewDelayMs: 40 },
  })
  t.after(() => envExtra.stop())
  const origGetExtra = envExtra.ctx.get
  envExtra.ctx.get = name => (name === 'sessions' ? new Map() : origGetExtra?.(name))
  await envExtra.call('state')
  const { agent: extraAgent } = await envExtra.ctx.sessionController.resolveAgent('b2')
  envExtra.ctx.emit('agent/status', { agent: extraAgent, status: 'running' })
  envExtra.ctx.emit('agent/status', { agent: extraAgent, status: 'idle' })
  await until(() => envExtra.requests.length >= 1 && envExtra.rt.memoryReviews() === 0)
  const extraPrompt = envExtra.requests[0].messages?.[0]?.content?.[0]?.text ?? ''
  assert.doesNotMatch(extraPrompt, /MAIN_WORKDIR_RULE_MUST_NOT_LEAK_COLD_EXTRA/, 'cold DM review with extraDirs must omit bot.workDir AGENTS.md')
})

test('first low-entry profile edit survives restart before first tick, and concurrent in-place edit is never marked audited by bare ID', async (t) => {
  // 1. Low-entry Bot (1 entry, no prior tidied.json/profileHash): updateBot persists
  // profileAuditPending: true before returning, so a restart before the first tick still audits it.
  const homeRestart = mkdtempSync(join(tmpdir(), 'ds-bot-mem-prof-restart-'))
  let activeRestartEnv = null
  t.after(async () => {
    if (activeRestartEnv) await activeRestartEnv.stop()
    else rmSync(homeRestart, { recursive: true, force: true, maxRetries: 5 })
  })
  const b2Restart = join(homeRestart, 'memory', 'bots', 'b2')
  mkdirSync(b2Restart, { recursive: true })
  writeFileSync(join(b2Restart, 'MEMORY.md'), [
    '# Memory',
    '- Old role rule for restart test. [id:rs01; added:2026-04-01]',
    '',
  ].join('\n'))
  const envBefore = start({
    home: homeRestart,
    replies: [],
    config: { memoryTidy: false, memoryTidyBackoffMs: 0, timeZone: 'UTC' },
  })
  activeRestartEnv = envBefore
  await envBefore.call('state')
  await envBefore.rt.updateBot('b2', { role: 'Persisted Restart Role' }, 'm1')
  const persisted = JSON.parse(readFileSync(join(b2Restart, 'tidied.json'), 'utf8'))
  assert.equal(persisted.profileAuditPending, true, 'updateBot must persist profileAuditPending for low-entry Bot')
  assert.equal(persisted.profileAttemptDay, undefined)
  // Simulate process restart (dispose without deleting home, then start fresh instance with empty profileDirty).
  await envBefore.ctx.dispose()
  activeRestartEnv = null
  const seedAfter = JSON.parse(readFileSync(join(homeRestart, 'state.json'), 'utf8'))
  const envAfter = start({
    home: homeRestart,
    seed: seedAfter,
    replies: [JSON.stringify({ changes: [] })],
    config: { memoryTidy: false, memoryTidyBackoffMs: 0, timeZone: 'UTC' },
  })
  activeRestartEnv = envAfter
  await envAfter.call('state')
  await envAfter.rt.tidyMemoryTick()
  assert.equal(envAfter.requests.length, 1, 'restarted host must still audit single-entry Bot after first profile change')
  assert.match(envAfter.requests[0].messages[0].content[0].text, /Persisted Restart Role/)
  const afterRestartAudit = JSON.parse(readFileSync(join(b2Restart, 'tidied.json'), 'utf8'))
  assert.equal(afterRestartAudit.profileAuditPending, undefined)
  assert.ok(typeof afterRestartAudit.profileHash === 'string' && afterRestartAudit.profileHash.length > 0)

  // 2. Concurrent in-place edit (same ID, new body) while profile audit LLM call is in flight:
  // commit must NOT mark the modified text as audited or stamp profileHash; next pass audits the new text!
  const homeRace = mkdtempSync(join(tmpdir(), 'ds-bot-mem-prof-race-'))
  const b2Race = join(homeRace, 'memory', 'bots', 'b2')
  mkdirSync(b2Race, { recursive: true })
  writeFileSync(join(b2Race, 'MEMORY.md'), [
    '# Memory',
    '- ORIGINAL_BODY_V1 [id:rc01; added:2026-04-01]',
    '',
  ].join('\n'))
  let raceCalls = 0
  const envRace = start({
    home: homeRace,
    replies: async () => {
      raceCalls += 1
      if (raceCalls === 1) {
        // Edit the same entry ID in place while the model is reading V1.
        writeFileSync(join(b2Race, 'MEMORY.md'), [
          '# Memory',
          '- CONCURRENT_BODY_V2 [id:rc01; added:2026-04-01]',
          '',
        ].join('\n'))
      }
      return JSON.stringify({ changes: [] })
    },
    config: { memoryTidy: false, memoryTidyBackoffMs: 0, timeZone: 'UTC' },
  })
  t.after(() => envRace.stop())
  await envRace.call('state')
  await envRace.rt.updateBot('b2', { role: 'Race Audit Role' }, 'm1')
  await envRace.rt.tidyMemoryTick()
  assert.equal(envRace.requests.length, 1)
  assert.match(envRace.requests[0].messages[0].content[0].text, /ORIGINAL_BODY_V1/)
  const afterRace1 = JSON.parse(readFileSync(join(b2Race, 'tidied.json'), 'utf8'))
  assert.equal(afterRace1.profileAuditPending, true, 'concurrently modified entry must keep profileAuditPending true')
  assert.equal(afterRace1.profileHash, undefined, 'must not stamp profileHash before V2 body is audited')
  assert.deepEqual(afterRace1.profileAuditSkip, undefined, 'modified entry must not be skipped on next pass')
  // Next day pass sees CONCURRENT_BODY_V2 unchanged and completes the audit!
  writeFileSync(join(b2Race, 'tidied.json'), JSON.stringify({ ...afterRace1, day: '2026-04-01', profileAttemptDay: '2026-04-01' }))
  await envRace.rt.tidyMemoryTick()
  assert.equal(envRace.requests.length, 2)
  assert.match(envRace.requests[1].messages[0].content[0].text, /CONCURRENT_BODY_V2/)
  const afterRace2 = JSON.parse(readFileSync(join(b2Race, 'tidied.json'), 'utf8'))
  assert.equal(afterRace2.profileAuditPending, undefined)
  assert.ok(typeof afterRace2.profileHash === 'string' && afterRace2.profileHash.length > 0)

  // 3. Legacy bare-ID profileAuditSkip entries are ignored (never falsely skip entries).
  const homeLegacy = mkdtempSync(join(tmpdir(), 'ds-bot-mem-legacy-skip-'))
  const b2Legacy = join(homeLegacy, 'memory', 'bots', 'b2')
  mkdirSync(b2Legacy, { recursive: true })
  writeFileSync(join(b2Legacy, 'MEMORY.md'), [
    '# Memory',
    '- LEGACY_SKIP_ENTRY [id:lg01; added:2026-04-01]',
    '',
  ].join('\n'))
  const envLegacy = start({
    home: homeLegacy,
    replies: [
      JSON.stringify({ changes: [] }),
      JSON.stringify({ changes: [] }),
    ],
    config: { memoryTidy: false, memoryTidyBackoffMs: 0, timeZone: 'UTC' },
  })
  t.after(() => envLegacy.stop())
  await envLegacy.call('state')
  await envLegacy.rt.updateBot('b2', { role: 'Legacy Skip Role' }, 'm1')
  await envLegacy.rt.tidyMemoryTick()
  assert.equal(envLegacy.requests.length, 1)
  const doneLegacy = JSON.parse(readFileSync(join(b2Legacy, 'tidied.json'), 'utf8'))
  assert.equal(doneLegacy.profileAuditPending, undefined)
  // Now simulate a persisted bare-ID skip with matching target hash and verify it is re-audited.
  writeFileSync(join(b2Legacy, 'tidied.json'), JSON.stringify({
    day: '2026-04-01',
    profileAuditPending: true,
    profileAttemptDay: '2026-04-01',
    profileAuditTarget: doneLegacy.profileHash,
    profileAuditSkip: ['lg01'],
  }))
  envLegacy.requests.length = 0
  await envLegacy.rt.tidyMemoryTick()
  assert.equal(envLegacy.requests.length, 1, 'legacy bare-ID skip must not prevent auditing current entry content')
  assert.match(envLegacy.requests[0].messages[0].content[0].text, /LEGACY_SKIP_ENTRY/)
})
