import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { extractToolCallMeta, install as installChatIndex, toolTermQuery } from '../src/host/chat-index.js'
import { ANCHOR_LINE_MAX, SOURCE_KIND } from '../src/host/constants.js'
import { install as installContextRuntime } from '../src/host/context-runtime.js'
import { install as installGroups } from '../src/host/groups.js'
import { install as installParts } from '../src/host/parts.js'
import { install as installPrompt } from '../src/host/prompt.js'
import { redactor } from '../src/host/secrets.js'
import { install as installStore } from '../src/host/store.js'

function makeMockCtx() {
  const emitter = new EventEmitter()
  const services = new Map()
  const disposers = []
  const promptSections = []
  return {
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    on(event, fn) { emitter.on(event, fn); return () => emitter.off(event, fn) },
    emit(event, ...args) { emitter.emit(event, ...args) },
    effect(fn) {
      const stop = fn?.()
      if (typeof stop === 'function') disposers.push(stop)
    },
    async dispose() {
      for (const stop of disposers.splice(0).reverse()) await stop()
    },
    get(name) { return services.get(name) },
    set(name, value) { services.set(name, value) },
    systemPrompt: {
      section(def) {
        promptSections.push(def)
        return () => {}
      },
      sections: promptSections,
    },
    llm: {
      async resolveModelInfo() { return { context: { contextWindow: 100_000 }, defaultMaxTokens: 4_000 } },
    },
    workspaceRegistry: {
      async archiveSession() {},
    },
  }
}

test('extractToolCallMeta normalizes file paths, summarizes args, and redacts secrets', () => {
  const redact = value => String(value).replace(/SUPER_SECRET_999/g, '[REDACTED]')
  const editMeta = extractToolCallMeta(JSON.stringify({
    file_path: 'src\\host\\parts.js',
    pattern: 'SUPER_SECRET_999',
    extra_dirs: ['C:\\repo\\sub'],
  }), redact)
  assert.equal(editMeta.files, 'src/host/parts.js\nC:/repo/sub')
  assert.match(editMeta.args, /file_path=src\\host\\parts\.js/)
  assert.match(editMeta.args, /pattern=\[REDACTED\]/)
  assert.doesNotMatch(editMeta.args, /SUPER_SECRET_999/)

  const singleMeta = extractToolCallMeta({ command: 'npm test -- SUPER_SECRET_999' }, redact)
  assert.equal(singleMeta.args, 'npm test -- [REDACTED]')
  assert.equal(singleMeta.files, '')

  const rawMeta = extractToolCallMeta('not-json SUPER_SECRET_999', redact)
  assert.equal(rawMeta.args, 'not-json [REDACTED]')
})

test('read_own_chat structured archive: overview, tool/file/error search, browse pagination, around offset, task history, failure warnings, and FTS5 integrity', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-history-archive-'))
  const ctx = makeMockCtx()
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  const longReply = `LONG_START_${'X'.repeat(ANCHOR_LINE_MAX)}_LONG_MIDDLE_${'Y'.repeat(2500)}_LONG_END`
  const stateSeed = {
    version: 1,
    revision: 1,
    bots: {
      b1: {
        id: 'b1',
        name: 'Builder',
        sessionId: 'dm-2',
        createdAt: 1,
        segments: [
          { sessionId: 'dm-1', endedAt: 50, note: '## Goals\n- Ship structured history search\n## Progress\n- Done: indexed messages' },
        ],
        tasks: [
          {
            id: 't1',
            title: 'Audit auth module',
            status: 'done',
            startedAt: 100,
            endedAt: 190,
            sessionId: 'task-t1-p2',
            segments: [{ sessionId: 'task-t1-p1', endedAt: 150, note: '## Goals\n- Checked JWT parser' }],
          },
          {
            id: 't-left-room',
            title: 'Old room task',
            status: 'done',
            startedAt: 10,
            endedAt: 20,
            roomId: 'r-left',
            sessionId: 'task-left-1',
            segments: [],
          },
        ],
      },
      b2: {
        id: 'b2',
        name: 'PrivateBot',
        private: true,
        sessionId: 'b2-dm',
        createdAt: 1,
        segments: [],
        tasks: [{ id: 'b2-task', title: 'Secret task', status: 'done', startedAt: 10, endedAt: 20, sessionId: 'b2-task-1', segments: [] }],
      },
    },
    rooms: {
      r1: {
        id: 'r1',
        name: 'CoreTeam',
        members: ['b1'],
        mode: 'admin',
        admin: 'b1',
        named: true,
        createdAt: 1,
        sessions: { b1: 'grp-r1-1' },
        segments: {},
        log: [],
        seq: 0,
        seen: {},
      },
      'r-left': {
        id: 'r-left',
        name: 'FormerGroup',
        members: ['b2'],
        mode: 'admin',
        admin: 'b2',
        named: true,
        createdAt: 1,
        sessions: { b2: 'r-left-b2' },
        segments: {},
        log: [],
        seq: 0,
        seen: {},
      },
    },
    exchanges: [],
    prefs: {},
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(stateSeed))

  const sessionEvents = new Map([
    ['dm-1', [
      { seq: 0, time: 10, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, time: 11, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Inspect auth middleware and run tests' }] } },
      { seq: 2, time: 12, type: 'tool/call', data: { callId: 'call-read-auth', name: 'read_file', arguments: JSON.stringify({ path: 'src\\auth\\middleware.js' }) } },
      { seq: 3, time: 13, type: 'tool/result', data: { message: { toolCallId: 'call-read-auth', ok: true, content: [{ type: 'text', text: 'export function verifyToken() { /* 令牌校验逻辑 */ }' }] } } },
      { seq: 4, time: 14, type: 'tool/call', data: { callId: 'call-bash-fail', name: 'bash', arguments: JSON.stringify({ command: 'npm test -- TOKEN_SECRET_42' }) } },
      { seq: 5, time: 15, type: 'tool/result', data: { message: { toolCallId: 'call-bash-fail', ok: false, content: [{ type: 'text', text: 'FAIL ECONNREFUSED on port 5432 with TOKEN_SECRET_42' }] } } },
      { seq: 6, time: 16, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: longReply }] } } },
      { seq: 7, time: 17, type: 'turn/start', data: { turn: 2 } },
      { seq: 8, time: 18, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Now patch the retry backoff' }] } },
      { seq: 9, time: 19, type: 'tool/call', data: { callId: 'call-edit-retry', name: 'edit_file', arguments: JSON.stringify({ file_path: 'src/net/retry.js' }) } },
      { seq: 10, time: 20, type: 'tool/result', data: { message: { toolCallId: 'call-edit-retry', ok: true, content: [{ type: 'text', text: 'Updated retry.js successfully' }] } } },
      { seq: 11, time: 21, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Patched retry backoff and verified green.' }] } } },
    ]],
    ['dm-2', [
      { seq: 0, time: 60, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, time: 61, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Start part 2 work' }] } },
      { seq: 2, time: 62, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Ready in part 2.' }] } } },
      { seq: 3, time: 63, type: 'turn/start', data: { turn: 2 } },
      { seq: 4, time: 64, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Current asking turn' }] } },
    ]],
    ['task-t1-p1', [
      { seq: 0, time: 110, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, time: 111, type: 'user/message', data: { source: { kind: SOURCE_KIND, role: 'task' }, content: [{ type: 'text', text: 'Audit JWT expiry handling' }] } },
      { seq: 2, time: 112, type: 'tool/call', data: { callId: 'call-jwt-1', name: 'read_file', arguments: JSON.stringify({ path: 'src/auth/jwt.js' }) } },
      { seq: 3, time: 113, type: 'tool/result', data: { message: { toolCallId: 'call-jwt-1', ok: true, content: [{ type: 'text', text: 'JWT_CLOCK_SKEW_SECONDS = 30' }] } } },
      { seq: 4, time: 114, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Clock skew is 30s.' }] } } },
    ]],
    ['task-t1-p2', [
      { seq: 0, time: 160, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, time: 161, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Finish audit report' }] } },
      { seq: 2, time: 162, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'JWT audit complete.' }] } } },
    ]],
    ['grp-r1-1', [
      { seq: 0, time: 200, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, time: 201, type: 'user/message', data: { source: { kind: SOURCE_KIND, role: 'room', roomId: 'r1' }, content: [{ type: 'text', text: 'User: Release notes ready?' }] } },
    ]],
  ])

  let failSessionId
  ctx.sessionController = {
    async page({ address, throughSeq, beforeSeq }) {
      if (address.sessionId === failSessionId) throw new Error('simulated disk read error')
      const all = sessionEvents.get(address.sessionId) ?? []
      const filtered = all.filter(ev => (throughSeq === undefined || ev.seq <= throughSeq) && (beforeSeq === undefined || ev.seq < beforeSeq))
      return { records: filtered.map(event => ({ event })), hasMore: false, cursor: filtered.at(-1)?.seq }
    },
  }
  const rt = {
    ctx,
    home,
    statePath: join(home, 'state.json'),
    config: {},
    teamTools: [],
    roomProgress: new Map(),
    ledger: { importer() {}, append() {}, tail() { return [] }, read() { return [] }, after() { return [] }, records() { return [] }, lastSeq() { return 0 } },
    warn() {},
    redactSecrets: text => String(text).replace(/TOKEN_SECRET_42/g, '[REDACTED]'),
    groupVaultMask: id => id === 'grp-r1-1'
      ? redactor([], { anonymous: true, metadata: [{ name: 'PRIVATE_KEY', purpose: 'private vault purpose' }] })
      : undefined,
    pickRoom(ref, self) {
      const room = Object.values(rt.state.rooms).find(r => r.id === ref || r.name === ref)
      if (!room) return { error: `Unknown group "${ref}".` }
      if (!room.members.includes(self)) return { error: `You are not in "${room.name}".` }
      return { room }
    },
  }
  installStore(rt)
  installContextRuntime(rt)
  installChatIndex(rt)
  installParts(rt)
  installGroups(rt)
  installPrompt(rt)
  await rt.load()

  const readOwnChat = rt.teamTools.find(tool => tool.name === 'read_own_chat')
  assert.ok(readOwnChat)
  const dmExec = { agent: { id: 'dm-2' } }

  // 1) Overview catalogs parts (with message/tool/error counts & note preview), own tasks (excluding departed group), and joined groups.
  const overview = await readOwnChat.execute({ view: 'overview' }, dmExec)
  assert.match(overview, /Your own chat overview \(2 parts\):/)
  assert.match(overview, /part 1 .*4 msg, 3 tools \(1 err\).*note: Ship structured history search/)
  assert.match(overview, /part 2 .*2 msg, 0 tools.*open/)
  assert.match(overview, /task "t1" · Audit auth module \(done, .*2 parts\)/)
  assert.doesNotMatch(overview, /t-left-room/, 'tasks from groups the Bot left must not appear')
  assert.doesNotMatch(overview, /b2-task/, 'other Bot tasks must never appear')
  assert.match(overview, /"CoreTeam" \(1 part\)/)

  sessionEvents.get('grp-r1-1').push(
    { seq: 2, time: 202, type: 'tool/call', data: { callId: 'vault-call', name: 'vault_shell', arguments: JSON.stringify({ command: 'echo $DSH_SECRET_PRIVATE_KEY', description: 'private vault purpose' }) } },
    { seq: 3, time: 203, type: 'tool/result', data: { message: { toolCallId: 'vault-call', ok: true, content: [{ type: 'text', text: '[secret]' }] } } },
    { seq: 4, time: 204, type: 'tool/call', data: { callId: 'native-call', name: 'bash', arguments: JSON.stringify({ command: 'echo $DSH_SECRET_PRIVATE_KEY', description: 'private vault purpose' }) } },
    { seq: 5, time: 205, type: 'tool/result', data: { message: { toolCallId: 'native-call', ok: false, content: [{ type: 'text', text: 'Use vault_shell in the foreground.' }] } } },
  )
  const vault = await readOwnChat.execute({ call_id: 'vault-call', group: 'CoreTeam' }, dmExec)
  assert.match(vault, /vault_shell/)
  assert.match(vault, /\[secret\]/)
  assert.doesNotMatch(vault, /PRIVATE_KEY|private vault purpose/)
  const native = await readOwnChat.execute({ call_id: 'native-call', group: 'CoreTeam' }, dmExec)
  assert.match(native, /bash \(native-call, error\) · echo \$\[secret\]/)
  assert.match(native, /Use vault_shell in the foreground\./)
  assert.doesNotMatch(native, /PRIVATE_KEY|private vault purpose/)

  // 2) Tool search by Chinese/English query, tool name, normalized file path, and only_errors — with redaction.
  const byChineseTool = await readOwnChat.execute({ view: 'tools', query: '令牌校验' }, dmExec)
  assert.match(byChineseTool, /read_file\(src\\auth\\middleware\.js\) -> ok \[call_id: call-read-auth\]/)
  assert.match(byChineseTool, /令牌校验逻辑/)

  const byFile = await readOwnChat.execute({ file: 'src/auth/middleware.js' }, dmExec)
  assert.match(byFile, /call-read-auth/)
  assert.doesNotMatch(byFile, /call-edit-retry/)

  const byErrors = await readOwnChat.execute({ only_errors: true }, dmExec)
  assert.match(byErrors, /bash\(npm test -- \[REDACTED\]\) -> error \[call_id: call-bash-fail\]/)
  assert.match(byErrors, /ECONNREFUSED on port 5432 with \[REDACTED\]/)
  assert.doesNotMatch(byErrors, /TOKEN_SECRET_42/)
  assert.doesNotMatch(byErrors, /call-read-auth/)

  // 3) Combined search (`scope: "all"`) returns both Messages and Tool calls.
  const combined = await readOwnChat.execute({ query: 'retry', scope: 'all' }, dmExec)
  assert.match(combined, /Messages \(exact, oldest first\):/)
  assert.match(combined, /Patched retry backoff/)
  assert.match(combined, /Tool calls \(oldest first; pass call_id and around to read the matching output\):/)
  assert.match(combined, /call-edit-retry/)

  // 4) Default message search miss still starts with canonical prefix and hints matching tool calls.
  const missWithToolHint = await readOwnChat.execute({ query: 'ECONNREFUSED' }, dmExec)
  assert.match(missWithToolHint, /^Nothing in your own chat mentions "ECONNREFUSED"\./)
  assert.match(missWithToolHint, /matching tool call/)
  assert.match(missWithToolHint, /call-bash-fail/)

  // 5) Sequential browse pagination forward (`after_seq: -1`), backward (`before_seq`), and `include_tools`.
  const page1 = await readOwnChat.execute({ view: 'browse', part: 1, after_seq: -1, limit: 4, include_tools: true }, dmExec)
  assert.match(page1, /Your own chat, part 1 \(4 entries, oldest first\):/)
  assert.match(page1, /Inspect auth middleware/)
  assert.match(page1, /Tool: read_file\(src\\auth\\middleware\.js\) -> ok \[call_id: call-read-auth\]/)
  assert.match(page1, /Tool: bash\(npm test -- \[REDACTED\]\) -> error \[call_id: call-bash-fail\]/)
  assert.match(page1, /after_seq: 6/)

  const page2 = await readOwnChat.execute({ part: 1, after_seq: 6, limit: 4, include_tools: true }, dmExec)
  assert.match(page2, /Now patch the retry backoff/)
  assert.match(page2, /Tool: edit_file\(src\/net\/retry\.js\) -> ok \[call_id: call-edit-retry\]/)
  assert.match(page2, /Patched retry backoff/)
  assert.match(page2, /before_seq: 8/)

  // 6) `around` + `offset` reads an arbitrarily long message (> ANCHOR_LINE_MAX) to completion.
  const aroundStart = await readOwnChat.execute({ around: 'part 1 #6' }, dmExec)
  assert.match(aroundStart, /LONG_START_/)
  assert.match(aroundStart, new RegExp(`pass around: "part 1 #6", offset: ${ANCHOR_LINE_MAX}`))
  assert.doesNotMatch(aroundStart, /LONG_END/)

  const aroundNext = await readOwnChat.execute({ around: 'part 1 #6', offset: ANCHOR_LINE_MAX }, dmExec)
  assert.match(aroundNext, /continued from part 1 #6/)
  assert.match(aroundNext, /LONG_MIDDLE_/)
  assert.match(aroundNext, /LONG_END/)

  // 7) `task` inspects the Bot's own background task across parts (messages, notes, tools), while blocking unauthorized tasks.
  const taskNote = await readOwnChat.execute({ task: 't1', part: 1 }, dmExec)
  assert.match(taskNote, /Checked JWT parser/)

  const taskTool = await readOwnChat.execute({ task: 't1', view: 'tools', query: 'CLOCK_SKEW' }, dmExec)
  assert.match(taskTool, /call-jwt-1/)
  assert.match(taskTool, /JWT_CLOCK_SKEW_SECONDS = 30/)

  const taskRecall = await readOwnChat.execute({ task: 't1', call_id: 'call-jwt-1' }, dmExec)
  assert.match(taskRecall, /JWT_CLOCK_SKEW_SECONDS = 30/)

  const deniedOtherBotTask = await readOwnChat.execute({ task: 'b2-task', view: 'overview' }, dmExec)
  assert.match(deniedOtherBotTask, /no background task "b2-task"/i)

  const deniedLeftRoomTask = await readOwnChat.execute({ task: 't-left-room', view: 'overview' }, dmExec)
  assert.match(deniedLeftRoomTask, /no longer a member/i)

  const deniedMismatchGroup = await readOwnChat.execute({ task: 't1', group: 'CoreTeam', view: 'overview' }, dmExec)
  assert.match(deniedMismatchGroup, /private background task/i)

  // Looking up a private task from inside a group logs an audit lookup entry.
  await readOwnChat.execute({ task: 't1', query: 'audit' }, { agent: { id: 'grp-r1-1' } })
  assert.equal(rt.state.rooms.r1.log.some(row => row.kind === 'lookup' && row.botId === 'b1'), true)

  // 8) forgetChatIndexSession removes tool rows cleanly without corrupting FTS5, and subsequent query rebuilds them cold.
  rt.forgetChatIndexSession('dm-1')
  const db = new DatabaseSync(join(home, 'chat-index.sqlite'))
  try {
    db.exec("INSERT INTO tool_lines (tool_lines, rank) VALUES ('integrity-check', 1)")
    db.exec("INSERT INTO lines (lines, rank) VALUES ('integrity-check', 1)")
    assert.equal(db.prepare('SELECT count(*) AS n FROM tool_outputs WHERE session = ?').get('dm-1').n, 0)
  } finally {
    db.close()
  }
  const rebuilt = await readOwnChat.execute({ view: 'tools', file: 'middleware.js' }, dmExec)
  assert.match(rebuilt, /call-read-auth/)

  // 9) Unreadable part surfaces an explicit warning instead of silently dropping results.
  rt.forgetChatIndexSession('dm-1')
  const db2 = new DatabaseSync(join(home, 'chat-index.sqlite'))
  try { db2.prepare('DELETE FROM marks WHERE session = ?').run('dm-1') } finally { db2.close() }
  failSessionId = 'dm-1'
  const warned = await readOwnChat.execute({ query: 'nonexistent_xyz' }, dmExec)
  assert.match(warned, /Warning: part 1 could not be read right now/)
  failSessionId = undefined

  // 10) Prompt rules advertise the structured archive capabilities to models.
  const rulesSection = ctx.systemPrompt.sections.find(sec => sec.name === 'bot-team-rules')
  const renderedRules = rulesSection.text({ agent: { id: 'dm-2' } })
  assert.match(renderedRules, /view "overview"/)
  assert.match(renderedRules, /view "browse"/)
  assert.match(renderedRules, /only_errors/)
  assert.match(renderedRules, /call_id/)

  // 11) toolTermQuery generates parameterized queries for both FTS5 and LIKE fallback.
  const fts = toolTermQuery(['middleware'], ['dm-1'], { file: 'auth\\middleware.js', onlyErrors: true })
  assert.match(fts.sql, /FROM tool_lines/)
  assert.match(fts.sql, /ok = 0/)
  const short = toolTermQuery(['ok'], ['dm-1'], { tool: 'bash' })
  assert.match(short.sql, /FROM tool_outputs/)
})

test('incremental catchUp preserves tool call metadata across split batches and enforces throughSeq bounds across overview/browse/tools', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-history-bounds-'))
  const ctx = makeMockCtx()
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    revision: 1,
    bots: {
      b1: {
        id: 'b1',
        name: 'Coder',
        sessionId: 'dm-live',
        createdAt: 1,
        segments: [],
        tasks: [
          {
            id: 't-bounded',
            title: 'Bounded worker',
            status: 'running',
            startedAt: 50,
            sessionId: 'task-sess',
            segments: [],
            inheritedSegments: [{ sessionId: 'dm-live', throughSeq: 3 }],
          },
        ],
      },
    },
    rooms: {},
    exchanges: [],
    prefs: {},
  }))

  // First batch stops right after tool/call (seq 2); second batch appends tool/result (seq 3) and post-branch secret turn (seq 4..6).
  const dmEvents = [
    { seq: 0, time: 10, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, time: 11, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Read config' }] } },
    { seq: 2, time: 12, type: 'tool/call', data: { callId: 'split-call', name: 'read_file', arguments: JSON.stringify({ path: 'config/app.json' }) } },
  ]
  const sessionEvents = new Map([
    ['dm-live', dmEvents],
    ['task-sess', [{ seq: 0, time: 60, type: 'turn/start', data: { turn: 1 } }]],
  ])
  ctx.sessionController = {
    async page({ address, throughSeq, beforeSeq }) {
      const all = sessionEvents.get(address.sessionId) ?? []
      const filtered = all.filter(ev => (throughSeq === undefined || ev.seq <= throughSeq) && (beforeSeq === undefined || ev.seq < beforeSeq))
      return { records: filtered.map(event => ({ event })), hasMore: false, cursor: filtered.at(-1)?.seq }
    },
  }
  const rt = { ctx, home, statePath: join(home, 'state.json'), config: {}, teamTools: [], roomProgress: new Map(), warn() {} }
  installStore(rt)
  installContextRuntime(rt)
  installChatIndex(rt)
  installParts(rt)
  await rt.load()

  // Trigger first catchUp while tool/call has no tool/result yet.
  await rt.latestOwnChat('b1', { askingId: 'dm-live' })

  // Append tool/result in a later batch + post-branch events past throughSeq=3.
  dmEvents.push(
    { seq: 3, time: 13, type: 'tool/result', data: { message: { toolCallId: 'split-call', ok: true, content: [{ type: 'text', text: 'APP_PORT=8080' }] } } },
    { seq: 4, time: 70, type: 'turn/start', data: { turn: 2 } },
    { seq: 5, time: 71, type: 'tool/call', data: { callId: 'post-branch-call', name: 'bash', arguments: JSON.stringify({ command: 'echo POST_BRANCH_LEAK' }) } },
    { seq: 6, time: 72, type: 'tool/result', data: { message: { toolCallId: 'post-branch-call', ok: false, content: [{ type: 'text', text: 'POST_BRANCH_ERROR_LEAK' }] } } },
  )

  // Unbounded foreground sees split-call with preserved file path & name from batch 1!
  const foundSplit = await rt.searchToolsOwnChat('b1', { file: 'config/app.json', askingId: 'dm-live' })
  assert.equal(foundSplit.lines.length, 1)
  assert.match(foundSplit.lines[0], /read_file\(config\/app\.json\) -> ok \[call_id: split-call\]/)
  assert.match(foundSplit.lines[0], /APP_PORT=8080/)

  // Bounded task (throughSeq: 3) sees split-call (seq 3) but NEVER sees post-branch tool/error (seq 6)!
  const boundedOverview = await rt.overviewOwnChat('b1', { askingId: 'task-sess' })
  assert.equal(boundedOverview.parts[0].tools, 1)
  assert.equal(boundedOverview.parts[0].errors, 0)

  const boundedErrors = await rt.searchToolsOwnChat('b1', { onlyErrors: true, askingId: 'task-sess' })
  assert.deepEqual(boundedErrors.lines, [])

  const boundedBrowse = await rt.browseOwnChat('b1', { askingId: 'task-sess', partNumber: 1, afterSeq: -1, includeTools: true })
  assert.match(boundedBrowse.lines.join('\n'), /split-call/)
  assert.doesNotMatch(boundedBrowse.lines.join('\n'), /POST_BRANCH/)
})

test('R1 regressions: forgetChatIndexSession followed by incremental catchUp preserves full tool metadata, group task keeps [Group chat] turns, and NUL search terms are sanitized', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-history-r1-'))
  const ctx = makeMockCtx()
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    revision: 1,
    bots: {
      b1: {
        id: 'b1',
        name: 'Builder',
        sessionId: 'dm-2',
        createdAt: 1,
        segments: [{ sessionId: 'dm-1', endedAt: Date.now() }],
        tasks: [{
          id: 't-grp',
          title: 'Group research',
          status: 'done',
          roomId: 'r1',
          startedAt: 10,
          endedAt: 30,
          sessionId: 'grp-task-1',
          segments: [],
        }],
      },
    },
    rooms: {
      r1: { id: 'r1', name: 'Ops', members: ['b1'], mode: 'admin', admin: 'b1', named: true, createdAt: 1, sessions: { b1: 'g-1' }, segments: {}, log: [], seq: 0, seen: {} },
    },
    exchanges: [],
    prefs: {},
  }))

  const dm1Events = [
    { seq: 0, time: 10, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, time: 11, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Run check' }] } },
    { seq: 2, time: 12, type: 'tool/call', data: { callId: 'c-late', name: 'edit_file', arguments: JSON.stringify({ path: 'src/core.js' }) } },
  ]
  const sessionEvents = new Map([
    ['dm-1', dm1Events],
    ['dm-2', [{ seq: 0, time: 50, type: 'turn/start', data: { turn: 1 } }]],
    ['grp-task-1', [
      { seq: 0, time: 10, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, time: 11, type: 'user/message', data: { source: { kind: SOURCE_KIND, role: 'room', roomId: 'r1' }, content: [{ type: 'text', text: '[Group chat "Ops"] User: Deploy canary v9' }] } },
      { seq: 2, time: 12, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Canary v9 deployed cleanly.' }] } } },
    ]],
    ['g-1', []],
  ])
  ctx.sessionController = {
    async page({ address, throughSeq, beforeSeq }) {
      const all = sessionEvents.get(address.sessionId) ?? []
      const filtered = all.filter(ev => (throughSeq === undefined || ev.seq <= throughSeq) && (beforeSeq === undefined || ev.seq < beforeSeq))
      return { records: filtered.map(event => ({ event })), hasMore: false, cursor: filtered.at(-1)?.seq }
    },
  }
  const rt = {
    ctx,
    home,
    statePath: join(home, 'state.json'),
    config: {},
    teamTools: [],
    roomProgress: new Map(),
    ledger: { importer() {}, append() {}, tail() { return [] }, read() { return [] }, after() { return [] }, records() { return [] }, lastSeq() { return 0 } },
    warn() {},
    pickRoom(ref, self) {
      const room = Object.values(rt.state.rooms).find(r => r.id === ref || r.name === ref)
      if (!room) return { error: `Unknown group "${ref}".` }
      if (!room.members.includes(self)) return { error: `You are not in "${room.name}".` }
      return { room }
    },
  }
  installStore(rt)
  installContextRuntime(rt)
  installChatIndex(rt)
  installParts(rt)
  installGroups(rt)
  await rt.load()

  const readOwnChat = rt.teamTools.find(tool => tool.name === 'read_own_chat')

  // 1) Index dm-1, forget tool rows, append late tool/result, run message catchUp, then search tools:
  //    must rebuild full tool metadata (`edit_file(src/core.js)`) rather than a degraded `tool()` row.
  await rt.latestOwnChat('b1', { askingId: 'dm-2' })
  rt.forgetChatIndexSession('dm-1')
  dm1Events.push(
    { seq: 3, time: 13, type: 'tool/result', data: { message: { toolCallId: 'c-late', ok: true, content: [{ type: 'text', text: 'EDITED_CORE_OK' }] } } },
    { seq: 4, time: 14, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Done late.' }] } } },
  )
  await rt.latestOwnChat('b1', { askingId: 'dm-2' })
  const rebuilt = await rt.searchToolsOwnChat('b1', { file: 'src/core.js', askingId: 'dm-2' })
  assert.equal(rebuilt.lines.length, 1)
  assert.match(rebuilt.lines[0], /edit_file\(src\/core\.js\) -> ok \[call_id: c-late\]/)

  // 2) Group background task retains `[Group chat ...]` messages and replies.
  const grpTaskSearch = await readOwnChat.execute({ task: 't-grp', query: 'canary' }, { agent: { id: 'dm-2' } })
  assert.match(grpTaskSearch, /Deploy canary v9/)
  assert.match(grpTaskSearch, /Canary v9 deployed cleanly/)

  // 3) Settled task's closing part without handoff note does not falsely claim context overflow.
  const settledTaskNote = await readOwnChat.execute({ task: 't-grp', part: 1 }, { agent: { id: 'dm-2' } })
  assert.match(settledTaskNote, /finished without a handoff note/)
  assert.doesNotMatch(settledTaskNote, /context overflow/)

  // 4) Cross-part browse navigation hint never duplicates `part:` and includes `view: "browse"` for earlier part.
  const browsePart1 = await readOwnChat.execute({ view: 'browse', part: 1, after_seq: -1, limit: 10 }, { agent: { id: 'dm-2' } })
  assert.doesNotMatch(browsePart1, /part: 1, part: 2/)
  assert.match(browsePart1, /pass part: 2, after_seq: -1/)

  // 5) NUL bytes in search queries are sanitized cleanly without throwing FTS5 syntax errors.
  const nulSearch = await readOwnChat.execute({ query: 'foo\0bar baz\0', scope: 'all' }, { agent: { id: 'dm-2' } })
  assert.match(nulSearch, /Nothing in your own chat matched/)
})

test('Round 2 regressions: explicit task inheritedSegments with throughSeq, include_tools idempotent cursor, and no-SQLite fallback failedParts', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-r2-reg-'))
  const ctx = makeMockCtx()
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  const state = {
    version: 1,
    revision: 1,
    bots: {
      b1: {
        id: 'b1',
        name: 'Alpha',
        createdAt: 1000,
        sessionId: 'dm-parent',
        segments: [],
        tasks: [
          {
            id: 't-nonfork',
            title: 'Non-fork Audit',
            status: 'done',
            startedAt: 1500,
            endedAt: 2500,
            sessionId: 'task-cur',
            inheritedSegments: [{ sessionId: 'dm-parent', throughSeq: 3 }],
            segments: [],
          },
        ],
      },
    },
    rooms: {},
    exchanges: [],
    prefs: {},
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(state))
  const sessionEvents = new Map([
    ['dm-parent', [
      { seq: 0, time: 10, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, time: 11, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Pre-branch requirement ALPHA_SPEC' }] } },
      { seq: 2, time: 12, type: 'tool/call', data: { callId: 'c-pre', name: 'read_file', arguments: JSON.stringify({ path: 'docs/spec.md' }) } },
      { seq: 3, time: 13, type: 'tool/result', data: { message: { toolCallId: 'c-pre', ok: true, content: [{ type: 'text', text: 'PRE_BRANCH_SPEC_BODY' }] } } },
      { seq: 4, time: 14, type: 'turn/start', data: { turn: 2 } },
      { seq: 5, time: 15, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Post-branch secret OMEGA_SECRET' }] } },
      { seq: 6, time: 16, type: 'tool/call', data: { callId: 'c-post', name: 'bash', arguments: JSON.stringify({ command: 'echo post' }) } },
      { seq: 7, time: 17, type: 'tool/result', data: { message: { toolCallId: 'c-post', ok: true, content: [{ type: 'text', text: 'POST_BRANCH_SECRET_OUTPUT' }] } } },
    ]],
    ['task-cur', [
      { seq: 0, time: 20, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, time: 21, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'do it' }] } },
      { seq: 2, time: 22, type: 'tool/call', data: { callId: 'c-tail', name: 'bash', arguments: JSON.stringify({ command: 'x' }) } },
      { seq: 3, time: 23, type: 'tool/result', data: { message: { toolCallId: 'c-tail', ok: true, content: [{ type: 'text', text: 'TAIL_TOOL_OK' }] } } },
    ]],
  ])
  ctx.sessionController = {
    async page({ address, throughSeq, beforeSeq }) {
      const all = sessionEvents.get(address.sessionId) ?? []
      const filtered = all.filter(ev => (throughSeq === undefined || ev.seq <= throughSeq) && (beforeSeq === undefined || ev.seq < beforeSeq))
      return { records: filtered.map(event => ({ event })), hasMore: false, cursor: filtered.at(-1)?.seq }
    },
  }
  const rt = {
    ctx,
    home,
    statePath: join(home, 'state.json'),
    config: {},
    teamTools: [],
    roomProgress: new Map(),
    ledger: { importer() {}, append() {}, tail() { return [] }, read() { return [] }, after() { return [] }, records() { return [] }, lastSeq() { return 0 } },
    warn() {},
    pickRoom() { return { error: 'no rooms' } },
  }
  installStore(rt)
  installContextRuntime(rt)
  installChatIndex(rt)
  installParts(rt)
  installGroups(rt)
  await rt.load()

  const readOwnChat = rt.teamTools.find(tool => tool.name === 'read_own_chat')

  // P1-1: Explicit `task` includes hydrated `inheritedSegments` and enforces `throughSeq`.
  const taskParts = rt.partsOfTask('b1', 't-nonfork')
  assert.deepEqual(taskParts.map(p => ({ sid: p.sessionId, throughSeq: p.throughSeq })), [
    { sid: 'dm-parent', throughSeq: 3 },
    { sid: 'task-cur', throughSeq: undefined },
  ])
  const taskMsgHit = await readOwnChat.execute({ task: 't-nonfork', query: 'ALPHA_SPEC' }, { agent: { id: 'dm-parent' } })
  assert.match(taskMsgHit, /Pre-branch requirement ALPHA_SPEC/)
  const taskPostMiss = await readOwnChat.execute({ task: 't-nonfork', query: 'OMEGA_SECRET' }, { agent: { id: 'dm-parent' } })
  assert.match(taskPostMiss, /Nothing in background task/)
  const taskPreCall = await readOwnChat.execute({ task: 't-nonfork', call_id: 'c-pre' }, { agent: { id: 'dm-parent' } })
  assert.match(taskPreCall, /PRE_BRANCH_SPEC_BODY/)
  const taskPostCall = await readOwnChat.execute({ task: 't-nonfork', call_id: 'c-post' }, { agent: { id: 'dm-parent' } })
  assert.match(taskPostCall, /No saved tool output with call_id "c-post"/)

  // P2-3: `browse` with `include_tools` advances `lastSeq` to trailing tool events so `after_seq` never duplicates.
  const page1 = await rt.browseOwnChat('b1', { taskId: 't-nonfork', partNumber: 2, includeTools: true, limit: 10 })
  assert.equal(page1.lines.length, 2)
  assert.equal(page1.firstSeq, 1)
  assert.equal(page1.lastSeq, 3)
  assert.equal(page1.hasLater, false)
  const pageAfter = await rt.browseOwnChat('b1', { taskId: 't-nonfork', partNumber: 2, includeTools: true, afterSeq: page1.lastSeq, limit: 10 })
  assert.equal(pageAfter.lines.length, 0)
  // Tool-only range (after_seq: 1) still returns the tool with valid cursor bounds.
  const toolOnly = await rt.browseOwnChat('b1', { taskId: 't-nonfork', partNumber: 2, includeTools: true, afterSeq: 1, limit: 10 })
  assert.equal(toolOnly.lines.length, 1)
  assert.match(toolOnly.lines[0], /call_id: c-tail/)
  assert.equal(toolOnly.firstSeq, 3)
  assert.equal(toolOnly.lastSeq, 3)
  assert.equal(toolOnly.hasEarlier, true)
  assert.equal(toolOnly.hasLater, false)

  // P2-1: Set-based `forgetChatIndexSession` keeps FTS5 `tool_lines` integrity clean.
  rt.forgetChatIndexSession('dm-parent')
  const db = new DatabaseSync(join(home, 'chat-index.sqlite'))
  try {
    db.exec("INSERT INTO tool_lines (tool_lines) VALUES ('integrity-check')")
    const left = db.prepare('SELECT count(*) AS n FROM tool_outputs WHERE session = ?').get('dm-parent')
    assert.equal(left.n, 0)
  } finally {
    db.close()
  }

  // P2-2: No-SQLite fallback propagates unreadable part numbers in `scanToolCalls`, `scanOwnChat`, and `recallToolOutput`.
  const homeNoDb = mkdtempSync(join(tmpdir(), 'ds-bot-r2-nosql-'))
  const ctx2 = makeMockCtx()
  t.after(async () => {
    await ctx2.dispose()
    rmSync(homeNoDb, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  // Place a directory at `chat-index.sqlite` so SQLite cannot open it (not treated as corrupt file).
  mkdirSync(join(homeNoDb, 'chat-index.sqlite'), { recursive: true })
  const state2 = {
    version: 1,
    revision: 1,
    bots: {
      b1: {
        id: 'b1',
        name: 'Alpha',
        createdAt: 1000,
        sessionId: 'ok-p2',
        segments: [{ sessionId: 'bad-p1', endedAt: 1200 }],
      },
    },
    rooms: {},
    exchanges: [],
    prefs: {},
  }
  writeFileSync(join(homeNoDb, 'state.json'), JSON.stringify(state2))
  ctx2.sessionController = {
    async page({ address }) {
      if (address.sessionId === 'bad-p1') throw new Error('disk sector unreadable')
      return {
        records: [
          { event: { seq: 0, time: 10, type: 'turn/start', data: { turn: 1 } } },
          { event: { seq: 1, time: 11, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Healthy part message FALLBACK_OK' }] } } },
          { event: { seq: 2, time: 12, type: 'tool/call', data: { callId: 'c-ok', name: 'bash', arguments: JSON.stringify({ command: 'ls' }) } } },
          { event: { seq: 3, time: 13, type: 'tool/result', data: { message: { toolCallId: 'c-ok', ok: true, content: [{ type: 'text', text: 'FALLBACK_TOOL_HIT' }] } } } },
        ],
        hasMore: false,
        cursor: 3,
      }
    },
  }
  const rt2 = {
    ctx: ctx2,
    home: homeNoDb,
    statePath: join(homeNoDb, 'state.json'),
    config: {},
    teamTools: [],
    roomProgress: new Map(),
    ledger: { importer() {}, append() {}, tail() { return [] }, read() { return [] }, after() { return [] }, records() { return [] }, lastSeq() { return 0 } },
    warn() {},
    pickRoom() { return { error: 'no rooms' } },
  }
  installStore(rt2)
  installContextRuntime(rt2)
  installChatIndex(rt2)
  installParts(rt2)
  installGroups(rt2)
  await rt2.load()

  const toolScanRes = await rt2.searchToolsOwnChat('b1', { query: 'FALLBACK_TOOL_HIT', askingId: 'ok-p2' })
  assert.equal(toolScanRes.lines.length, 1)
  assert.deepEqual(toolScanRes.failedParts, [1])
  const msgScanRes = await rt2.searchOwnChat('b1', 'FALLBACK_OK', { askingId: 'ok-p2' })
  assert.equal(msgScanRes.lines.length, 1)
  assert.deepEqual(msgScanRes.failedParts, [1])
  const recallMiss = await rt2.recallToolOutput('b1', 'c-missing', { askingId: 'ok-p2' })
  assert.equal(recallMiss.found, false)
  assert.deepEqual(recallMiss.failedParts, [1])
  // Empty-query `read_own_chat({})` also surfaces unreadable part warning on no-SQLite fallback.
  const readOwnChat2 = rt2.teamTools.find(tool => tool.name === 'read_own_chat')
  const latestNoSql = await readOwnChat2.execute({}, { agent: { id: 'ok-p2' } })
  assert.match(latestNoSql, /Healthy part message FALLBACK_OK/)
  assert.match(latestNoSql, /part 1 could not be read right now/)

  // Bounded `browse` pagination with `include_tools: true` respects `limit` strictly across messages + tools
  // on both SQLite and no-SQLite fallback without duplicating or skipping entries.
  const limitPage1 = await rt.browseOwnChat('b1', { taskId: 't-nonfork', partNumber: 2, includeTools: true, afterSeq: -1, limit: 1 })
  assert.equal(limitPage1.lines.length, 1)
  assert.equal(limitPage1.firstSeq, 1)
  assert.equal(limitPage1.lastSeq, 1)
  assert.equal(limitPage1.hasLater, true)
  const limitPage2 = await rt.browseOwnChat('b1', { taskId: 't-nonfork', partNumber: 2, includeTools: true, afterSeq: limitPage1.lastSeq, limit: 1 })
  assert.equal(limitPage2.lines.length, 1)
  assert.equal(limitPage2.firstSeq, 3)
  assert.equal(limitPage2.lastSeq, 3)
  assert.equal(limitPage2.hasLater, false)
  // Backward pagination with limit: 1 walks tool (#3) then message (#1) cleanly.
  const backPage1 = await rt.browseOwnChat('b1', { taskId: 't-nonfork', partNumber: 2, includeTools: true, limit: 1 })
  assert.equal(backPage1.lines.length, 1)
  assert.equal(backPage1.firstSeq, 3)
  assert.equal(backPage1.hasEarlier, true)
  const backPage2 = await rt.browseOwnChat('b1', { taskId: 't-nonfork', partNumber: 2, includeTools: true, beforeSeq: backPage1.firstSeq, limit: 1 })
  assert.equal(backPage2.lines.length, 1)
  assert.equal(backPage2.firstSeq, 1)
  assert.equal(backPage2.hasEarlier, false)
  // No-SQLite fallback browse with include_tools also respects limit strictly.
  const fallbackBrowse = await rt2.browseOwnChat('b1', { askingId: 'ok-p2', partNumber: 2, includeTools: true, limit: 1 })
  assert.equal(fallbackBrowse.lines.length, 1)
  assert.equal(fallbackBrowse.firstSeq, 3)
  assert.equal(fallbackBrowse.hasEarlier, true)
})

test('Follow-up review regressions: PTC subcalls, read_own_chat self-exclusion, group file lookup privacy, empty part nav, combined limit, and log fallback parity', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-2717-fu-'))
  const ctx = makeMockCtx()
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  // Seed a v6 database with existing messages to verify v6 -> v7 upgrades in place without wiping messages.
  const preDb = new DatabaseSync(join(home, 'chat-index.sqlite'))
  preDb.exec(`
    CREATE TABLE messages (id INTEGER PRIMARY KEY, text, session, seq, time, who);
    CREATE INDEX messages_session_seq ON messages (session, seq);
    CREATE INDEX messages_session_time ON messages (session, time DESC);
    CREATE VIRTUAL TABLE lines USING fts5(text, session UNINDEXED, seq UNINDEXED, time UNINDEXED, who UNINDEXED, content = 'messages', content_rowid = 'id', tokenize = 'trigram');
    CREATE TABLE tool_calls (session TEXT NOT NULL, call_id TEXT NOT NULL, name TEXT NOT NULL, args TEXT NOT NULL DEFAULT '', files TEXT NOT NULL DEFAULT '', PRIMARY KEY (session, call_id));
    CREATE TABLE tool_outputs (id INTEGER PRIMARY KEY, session TEXT NOT NULL, seq INTEGER NOT NULL, call_id TEXT NOT NULL, time INTEGER NOT NULL, name TEXT NOT NULL, ok INTEGER NOT NULL, args TEXT NOT NULL DEFAULT '', files TEXT NOT NULL DEFAULT '', text TEXT NOT NULL, UNIQUE (session, seq));
    CREATE VIRTUAL TABLE tool_lines USING fts5(name, args, files, text, session UNINDEXED, seq UNINDEXED, call_id UNINDEXED, time UNINDEXED, ok UNINDEXED, content = 'tool_outputs', content_rowid = 'id', tokenize = 'trigram');
    CREATE TABLE tool_marks (session TEXT PRIMARY KEY, through INTEGER NOT NULL, sealed INTEGER NOT NULL);
    CREATE TABLE marks (session TEXT PRIMARY KEY, through INTEGER NOT NULL, keep INTEGER NOT NULL, sealed INTEGER NOT NULL, turn INTEGER NOT NULL);
    INSERT INTO messages (text, session, seq, time, who) VALUES ('Preserved v6 message', 'dm-p1', 1, 10, 'user');
    INSERT INTO lines (rowid, text, session, seq, time, who) VALUES (1, 'Preserved v6 message', 'dm-p1', 1, 10, 'user');
    INSERT INTO marks VALUES ('dm-p1', 10, 1, 1, 0);
    PRAGMA user_version = 6;
  `)
  preDb.close()

  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    revision: 1,
    bots: {
      b1: {
        id: 'b1',
        name: 'Builder',
        sessionId: 'dm-p2',
        createdAt: 1,
        segments: [{ sessionId: 'dm-p1', endedAt: 100 }],
        tasks: [{ id: 'task-secret-id', title: 'Private task', status: 'done', startedAt: 10, endedAt: 20, sessionId: 'task-s1', segments: [] }],
      },
    },
    rooms: {
      r1: { id: 'r1', name: 'Ops', members: ['b1'], mode: 'admin', admin: 'b1', named: true, createdAt: 1, sessions: { b1: 'g-1' }, segments: {}, log: [], seq: 0, seen: {} },
    },
    exchanges: [],
    prefs: {},
  }))

  const sessionEvents = new Map([
    ['dm-p1', [
      { seq: 0, time: 10, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, time: 11, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Update notes.md for release deploy' }] } },
      // Real file edit
      { seq: 2, time: 12, type: 'tool/call', data: { callId: 'c-edit', name: 'edit_file', arguments: JSON.stringify({ path: 'docs/notes.md' }) } },
      { seq: 3, time: 13, type: 'tool/result', data: { message: { toolCallId: 'c-edit', ok: true, content: [{ type: 'text', text: 'Edited docs/notes.md for release deploy' }] } } },
      // Programmatic run_code subcall (PTC) that fails on src/deploy.js
      { seq: 4, time: 14, type: 'tool/ptc-dispatch-start', data: { subCallId: 'ptc-sub-1', name: 'edit_file', arguments: JSON.stringify({ path: 'src/deploy.js' }) } },
      { seq: 5, time: 15, type: 'tool/ptc-dispatch', data: { subCallId: 'ptc-sub-1', name: 'edit_file', isError: true, error: 'PTC_PATCH_CONFLICT on src/deploy.js' } },
      // Subsequent read_own_chat lookup for notes.md — must NOT pollute file history or tool counts!
      { seq: 6, time: 16, type: 'tool/call', data: { callId: 'c-lookup-self', name: 'read_own_chat', arguments: JSON.stringify({ file: 'notes.md', query: 'release' }) } },
      { seq: 7, time: 17, type: 'tool/result', data: { message: { toolCallId: 'c-lookup-self', ok: true, content: [{ type: 'text', text: 'Your own chat, tool calls: edit_file(docs/notes.md) release' }] } } },
      { seq: 8, time: 18, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Done with release deploy.' }] } } },
    ]],
    // Fresh empty rollover part 2 (only the asking turn).
    ['dm-p2', [
      { seq: 0, time: 200, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, time: 201, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Check earlier part' }] } },
    ]],
    ['g-1', []],
    ['task-s1', []],
  ])

  ctx.sessionController = {
    async page({ address, throughSeq, beforeSeq }) {
      const all = sessionEvents.get(address.sessionId) ?? []
      const filtered = all.filter(ev => (throughSeq === undefined || ev.seq <= throughSeq) && (beforeSeq === undefined || ev.seq < beforeSeq))
      return { records: filtered.map(event => ({ event })), hasMore: false, cursor: filtered.at(-1)?.seq }
    },
  }
  const rt = {
    ctx,
    home,
    statePath: join(home, 'state.json'),
    config: {},
    teamTools: [],
    roomProgress: new Map(),
    ledger: { importer() {}, append() {}, tail() { return [] }, read() { return [] }, after() { return [] }, records() { return [] }, lastSeq() { return 0 } },
    warn() {},
    pickRoom(ref, self) {
      const room = Object.values(rt.state.rooms).find(r => r.id === ref || r.name === ref)
      if (!room) return { error: `Unknown group "${ref}".` }
      if (!room.members.includes(self)) return { error: `You are not in "${room.name}".` }
      return { room }
    },
  }
  installStore(rt)
  installContextRuntime(rt)
  installChatIndex(rt)
  installParts(rt)
  installGroups(rt)
  await rt.load()

  const readOwnChat = rt.teamTools.find(tool => tool.name === 'read_own_chat')
  const dmExec = { agent: { id: 'dm-p2' } }
  const grpExec = { agent: { id: 'g-1' } }

  // 1) P1-1: `read_own_chat({ file: "notes.md", limit: 1 })` returns the real `edit_file`, NOT the prior `read_own_chat` call,
  //    and `overview` counts only real tools (2 tools: c-edit + ptc-sub-1, 1 error), while explicit `call_id` recall still works.
  const fileHit = await readOwnChat.execute({ file: 'notes.md', limit: 1 }, dmExec)
  assert.match(fileHit, /edit_file\(docs\/notes\.md\) -> ok \[call_id: c-edit\]/)
  assert.doesNotMatch(fileHit, /c-lookup-self/)
  const overview = await readOwnChat.execute({ view: 'overview' }, dmExec)
  assert.match(overview, /part 1 .* · 1 msg, 2 tools \(1 err\)/)
  const selfRecall = await readOwnChat.execute({ call_id: 'c-lookup-self' }, dmExec)
  assert.match(selfRecall, /read_own_chat \(c-lookup-self, ok\)/)

  // Verify v6 -> v7 in-place upgrade preserved existing `messages` row and bumped user_version to 7.
  const dbCheck = new DatabaseSync(join(home, 'chat-index.sqlite'))
  try {
    assert.equal(dbCheck.prepare('PRAGMA user_version').get().user_version, 7)
    const msgRow = dbCheck.prepare('SELECT text FROM messages WHERE session = ? AND seq = 1').get('dm-p1')
    assert.equal(msgRow?.text, 'Preserved v6 message')
  } finally {
    dbCheck.close()
  }

  // 2) P1-3: Programmatic `run_code` PTC subcall (`subCallId` + `tool/ptc-dispatch`) is searchable by tool/file/errors and recallable by call_id.
  const ptcErr = await readOwnChat.execute({ tool: 'edit_file', only_errors: true }, dmExec)
  assert.match(ptcErr, /edit_file\(src\/deploy\.js\) -> error \[call_id: ptc-sub-1\]/)
  assert.match(ptcErr, /PTC_PATCH_CONFLICT/)
  const ptcRecall = await readOwnChat.execute({ call_id: 'ptc-sub-1' }, dmExec)
  assert.match(ptcRecall, /edit_file \(ptc-sub-1, error\)/)
  assert.match(ptcRecall, /PTC_PATCH_CONFLICT on src\/deploy\.js/)

  // 3) P1-2: Cross-boundary group lookup by `file` or `task` never leaks private file path or internal task id in group transcript.
  await readOwnChat.execute({ file: '/workspace/private-plan.md' }, grpExec)
  await readOwnChat.execute({ task: 'task-secret-id' }, grpExec)
  const lookupTexts = rt.state.rooms.r1.log.filter(row => row.kind === 'lookup').map(row => row.text)
  assert.deepEqual(lookupTexts, ['file', 'task'])
  assert.equal(lookupTexts.some(text => text.includes('private-plan') || text.includes('task-secret-id')), false)

  // P1-1 convergence: substring `tool: "read"` (targeting read_file) must NEVER leak `read_own_chat`.
  const toolReadOnly = await readOwnChat.execute({ tool: 'read', file: 'notes.md', limit: 5 }, dmExec)
  assert.doesNotMatch(toolReadOnly, /c-lookup-self/)
  const toolExactArchive = await readOwnChat.execute({ tool: 'read_own_chat', limit: 5 }, dmExec)
  assert.match(toolExactArchive, /c-lookup-self/)

  // 4) P2-1 & reciprocal cursor: empty fresh rollover part 2 jumps to part 1, while out-of-range
  //    cursors on non-empty part 1 stay inside part 1 with reciprocal cursors.
  const emptyBrowse = await readOwnChat.execute({ view: 'browse' }, dmExec)
  assert.match(emptyBrowse, /No messages in your own chat part 2 for that range\./)
  assert.match(emptyBrowse, /Next page: pass view: "browse", part: 1 \(earlier part\)/)
  const pastTailBrowse = await readOwnChat.execute({ view: 'browse', part: 1, after_seq: 99 }, dmExec)
  assert.match(pastTailBrowse, /part: 1, before_seq: 100/)
  const beforeHeadBrowse = await readOwnChat.execute({ view: 'browse', part: 1, before_seq: 1 }, dmExec)
  assert.match(beforeHeadBrowse, /part: 1, after_seq: 0/)

  // 5) P2-2: Combined search (`scope: "all"`) strictly obeys total `limit` and includes `and around` hint.
  const combinedOne = await readOwnChat.execute({ query: 'Preserved', scope: 'all', limit: 1 }, dmExec)
  const combinedMatches = combinedOne.match(/\[part \d+ #\d+/g) ?? []
  assert.equal(combinedMatches.length, 1)
  const combinedTwo = await readOwnChat.execute({ query: 'deploy', scope: 'all', limit: 2 }, dmExec)
  assert.match(combinedTwo, /pass call_id and around to read the matching output/)
  assert.ok(((combinedTwo.match(/\[part \d+ #\d+/g) ?? []).length) <= 2)

  // 6) P2-3: No-SQLite fallback parity: cursor-aware backward `scanBrowsePart` past HISTORY_SCAN_PAGES
  //    and partial/OR + CJK bigram fallback in `scanToolCalls` (with PTC subcalls + read_own_chat exclusion).
  const homeNoDb = mkdtempSync(join(tmpdir(), 'ds-bot-2717-nosql-'))
  const ctx2 = makeMockCtx()
  t.after(async () => {
    await ctx2.dispose()
    rmSync(homeNoDb, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  mkdirSync(join(homeNoDb, 'chat-index.sqlite'), { recursive: true })
  writeFileSync(join(homeNoDb, 'state.json'), JSON.stringify({
    version: 1,
    revision: 1,
    bots: { b1: { id: 'b1', name: 'Builder', sessionId: 'big-s1', createdAt: 1, segments: [] } },
    rooms: {},
    exchanges: [],
    prefs: {},
  }))
  const bigEvents = [
    { seq: 0, time: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, time: 2, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'OLDEST_HISTORY_ENTRY' }] } },
    { seq: 2, time: 3, type: 'tool/ptc-dispatch-start', data: { subCallId: 'ptc-fallback', name: 'bash', arguments: JSON.stringify({ command: 'deploy' }) } },
    { seq: 3, time: 4, type: 'tool/ptc-dispatch', data: { subCallId: 'ptc-fallback', name: 'bash', isError: true, error: 'BUILD_ONLY_TOKEN 历史记录归档', arguments: JSON.stringify({ command: 'deploy', path: 'scripts/deploy.sh' }) } },
    // PTC completion with error: null, string content, and completion-only arguments (no start event in window)
    { seq: 4, time: 5, type: 'tool/ptc-dispatch', data: { subCallId: 'ptc-ok-str', name: 'read_file', error: null, content: 'STRING_CONTENT_OK', arguments: JSON.stringify({ path: 'src/completion-only.js' }) } },
    { seq: 5, time: 6, type: 'tool/call', data: { callId: 'c-self-2', name: 'read_own_chat', arguments: JSON.stringify({ file: 'deploy' }) } },
    { seq: 6, time: 7, type: 'tool/result', data: { message: { toolCallId: 'c-self-2', ok: true, content: [{ type: 'text', text: 'BUILD_ONLY_TOKEN' }] } } },
  ]
  // Append enough turns to exceed HISTORY_SCAN_PAGES when paging 2 events per page.
  for (let i = 0; i < 30; i += 1) {
    const base = 10 + i * 2
    bigEvents.push({ seq: base, time: base, type: 'turn/start', data: { turn: i + 2 } })
    bigEvents.push({ seq: base + 1, time: base + 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: i === 29 ? 'Filler message #29 CAP_BOTH_HIT' : `Filler message #${i}` }] } })
  }
  bigEvents.push(
    { seq: 80, time: 80, type: 'tool/ptc-dispatch', data: { subCallId: 'ptc-cap-1', name: 'bash', content: 'CAP_BOTH_HIT tool 1' } },
    { seq: 81, time: 81, type: 'tool/ptc-dispatch', data: { subCallId: 'ptc-cap-2', name: 'bash', content: 'CAP_BOTH_HIT tool 2' } },
  )
  const tailSeq = bigEvents.at(-1).seq
  ctx2.sessionController = {
    async page({ throughSeq, beforeSeq, maxMessages }) {
      // Faithfully enforce DSH's `throughSeq <= observation.cursor` guard.
      if (throughSeq !== undefined && throughSeq > tailSeq) {
        throw Object.assign(new Error(`throughSeq ${throughSeq} exceeds cursor ${tailSeq}`), { code: 'gateway/bad-request' })
      }
      const filtered = bigEvents.filter(ev => (throughSeq === undefined || ev.seq <= throughSeq) && (beforeSeq === undefined || ev.seq < beforeSeq))
      const pageSize = Math.min(maxMessages ?? 2, 2)
      const slice = filtered.slice(-pageSize)
      return { records: slice.map(event => ({ event })), hasMore: filtered.length > slice.length, cursor: filtered.at(-1)?.seq }
    },
  }
  const rt2 = {
    ctx: ctx2,
    home: homeNoDb,
    statePath: join(homeNoDb, 'state.json'),
    config: {},
    teamTools: [],
    roomProgress: new Map(),
    ledger: { importer() {}, append() {}, tail() { return [] }, read() { return [] }, after() { return [] }, records() { return [] }, lastSeq() { return 0 } },
    warn() {},
    pickRoom() { return { error: 'no rooms' } },
  }
  installStore(rt2)
  installContextRuntime(rt2)
  installChatIndex(rt2)
  installParts(rt2)
  installGroups(rt2)
  await rt2.load()

  // Future beforeSeq (> tailSeq) clamps cleanly to real cursor instead of failing DSH gateway/bad-request.
  const futureBefore = await rt2.browseOwnChat('b1', { partNumber: 1, beforeSeq: 9999, limit: 3 })
  assert.equal(futureBefore.failed, false)
  assert.equal(futureBefore.failedParts.length, 0)
  assert.equal(futureBefore.lines.length, 3)

  // Cursor-aware backward browse reaches OLDEST_HISTORY_ENTRY at seq 1 when paging from beforeSeq: 10.
  const olderBrowse = await rt2.browseOwnChat('b1', { partNumber: 1, beforeSeq: 10, limit: 5, includeTools: true })
  assert.ok(olderBrowse.lines.some(line => line.includes('OLDEST_HISTORY_ENTRY')))
  assert.ok(olderBrowse.lines.some(line => line.includes('ptc-fallback')))
  assert.ok(olderBrowse.lines.some(line => line.includes('read_file(src/completion-only.js) -> ok [call_id: ptc-ok-str]')))
  assert.equal(olderBrowse.lines.some(line => line.includes('c-self-2')), false)

  // Capped no-SQLite combined search with `limit: 2` (1 msg hit + cap notice + 2 tool hits)
  // never lets the cap notice consume the message result slot.
  const readOwnChatNoDb = rt2.teamTools.find(tool => tool.name === 'read_own_chat')
  const cappedCombined = await readOwnChatNoDb.execute({ query: 'CAP_BOTH_HIT', scope: 'all', limit: 2 }, { agent: { id: 'big-s1' } })
  assert.match(cappedCombined, /Filler message #29 CAP_BOTH_HIT/)
  assert.match(cappedCombined, /\(Older messages were not searched\.\)/)
  assert.match(cappedCombined, /ptc-cap-2/)
  assert.doesNotMatch(cappedCombined, /ptc-cap-1/)

  // Log-only `scanToolCalls` finds partial OR match and sets `every: false` (and skips read_own_chat).
  // Re-wire mock with larger page size so seq 3 is within scan window for tool search.
  ctx2.sessionController = {
    async page({ throughSeq, beforeSeq }) {
      const filtered = bigEvents.filter(ev => (throughSeq === undefined || ev.seq <= throughSeq) && (beforeSeq === undefined || ev.seq < beforeSeq))
      return { records: filtered.map(event => ({ event })), hasMore: false, cursor: filtered.at(-1)?.seq }
    },
  }
  const partialTools = await rt2.searchToolsOwnChat('b1', { query: 'BUILD_ONLY_TOKEN NONEXISTENT_WORD' })
  assert.equal(partialTools.every, false)
  assert.equal(partialTools.lines.length, 1)
  assert.match(partialTools.lines[0], /ptc-fallback/)
  assert.doesNotMatch(partialTools.lines[0], /c-self-2/)

  // Completion-only PTC arguments (without start event) are still matched by `file` filter and `tool: "read"` skips read_own_chat.
  const ptcCompletionFile = await rt2.searchToolsOwnChat('b1', { tool: 'read', file: 'completion-only.js' })
  assert.equal(ptcCompletionFile.lines.length, 1)
  assert.match(ptcCompletionFile.lines[0], /ptc-ok-str/)
  assert.match(ptcCompletionFile.lines[0], /STRING_CONTENT_OK/)

  const cjkFallback = await rt2.searchToolsOwnChat('b1', { query: '历史归档查询词' })
  assert.equal(cjkFallback.every, false)
  assert.equal(cjkFallback.lines.length, 1)
  assert.match(cjkFallback.lines[0], /ptc-fallback/)

  const ptcRecallNoDb = await rt2.recallToolOutput('b1', 'ptc-fallback')
  assert.equal(ptcRecallNoDb.found, true)
  assert.equal(ptcRecallNoDb.name, 'bash')
  assert.equal(ptcRecallNoDb.ok, false)
  assert.match(ptcRecallNoDb.text, /BUILD_ONLY_TOKEN/)
})

test('indexedParts skips catchUpToolOutputs on parts where message catchUp already failed', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-chat-idx-skip-tool-'))
  const ctx = makeMockCtx()
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    bots: {
      b1: {
        id: 'b1',
        name: 'Bot1',
        sessionId: 'ok-p2',
        segments: [
          { number: 1, sessionId: 'corrupt-p1', endedAt: 1000 },
          { number: 2, sessionId: 'ok-p2' },
        ],
      },
    },
    rooms: {},
    works: {},
    switching: {},
    prefs: {},
  }))
  const pageCalls = []
  const warnings = []
  ctx.sessionController = {
    async page({ address }) {
      pageCalls.push(address.sessionId)
      if (address.sessionId === 'corrupt-p1') {
        throw Object.assign(new Error('corrupt session archive'), { code: 'SESSION_QUERY_CORRUPT_SESSION' })
      }
      return {
        records: [{
          event: {
            seq: 0,
            time: 1_700_000_000_000,
            type: 'user/message',
            data: { content: [{ type: 'text', text: 'Healthy message' }] },
          },
        }],
        hasMore: false,
        cursor: 0,
      }
    },
  }
  const rt = {
    ctx,
    home,
    statePath: join(home, 'state.json'),
    config: {},
    teamTools: [],
    roomProgress: new Map(),
    ledger: { importer() {}, append() {}, tail() { return [] }, read() { return [] }, after() { return [] }, records() { return [] }, lastSeq() { return 0 } },
    warn: (...args) => warnings.push(args),
    pickRoom() { return { error: 'no rooms' } },
  }
  installStore(rt)
  installContextRuntime(rt)
  installChatIndex(rt)
  installParts(rt)
  installGroups(rt)
  await rt.load()

  const res = await rt.searchToolsOwnChat('b1', { query: 'anything', askingId: 'ok-p2' })
  assert.deepEqual(res.failedParts, [1])
  assert.equal(pageCalls.filter(id => id === 'corrupt-p1').length, 1, 'failed part should not be scanned a second time by catchUpToolOutputs')
  assert.equal(warnings.length, 1, 'failed part should emit a single indexing warning instead of two')
})
