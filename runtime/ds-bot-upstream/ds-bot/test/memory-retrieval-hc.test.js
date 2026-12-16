// Regression and contract tests for memory review/tidy accuracy and lexical retrieval
// (memory-search, chat-index, group-search).
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { install as installChatIndex } from '../src/host/chat-index.js'
import { searchGroupBook } from '../src/host/group-search.js'
import { reviewRequest, reviewSystem, tidyRequest, tidySystem } from '../src/host/memory-copy.js'
import { extractJsonCandidates, fitWindow, parseAsk, parseReview, readdMatch, searchWordsOf, wordsOf } from '../src/host/memory-entries.js'
import { pickRecalled, rankEntries } from '../src/host/memory-search.js'
import { parseTidy } from '../src/host/memory-tidy.js'
import { historyEntry } from '../src/host/parts.js'
import { fakeContext } from './fake-ctx.js'

test('extractJsonCandidates / parseTidy / parseAsk / parseReview handle fenced JSON and stray prose braces', () => {
  const noisy = 'Note {ignore} and 5" text:\n```json\n{"changes": [{"op": "retire", "entry": 2, "why": "replaced {old}"}]}\n```'
  assert.equal([...extractJsonCandidates(noisy)].length >= 1, true)
  assert.deepEqual(parseTidy(noisy), [{ op: 'retire', entry: 2, why: 'replaced {old}' }])
  assert.deepEqual(parseAsk('Here:\n```json\n{"reply":"Done {ok}","changes":[]}\n```'), { reply: 'Done {ok}', changes: [] })
  const rev = parseReview('```json\n{"changes":[{"op":"edit","entry":1,"text":"Extended","until":"2026-12-20"}]}\n```')
  assert.deepEqual(rev, { changes: [{ op: 'edit', entry: 1, text: 'Extended', until: '2026-12-20' }], leftOut: [] })
})

test('tidyRequest and reviewRequest surface updated/until dates, today, existing topics, and read-only team tags', () => {
  const tReq = tidyRequest({
    entries: [{ file: { topic: undefined }, text: 'Lives in Shenzhen', meta: { added: '2026-08-01', updated: '2026-12-06' } }],
    topics: [{ name: 'travel', about: 'flights and hotels' }],
    today: '2026-12-08',
    language: 'English',
  })
  assert.match(tReq, /added 2026-08-01, updated 2026-12-06/)
  assert.match(tReq, /\[\[travel\]\] \(flights and hotels\)/)
  assert.match(tReq, /Today is 2026-12-08\./)
  assert.match(tidySystem({ who: 'Helper', max: 2 }), /updated YYYY-MM-DD/)

  const sharedNumbered = [
    { scope: 'own', file: { topic: undefined }, text: 'Temp rule', meta: { added: '2026-12-01', until: '2026-12-10' } },
    { scope: 'team', file: { topic: undefined }, text: 'Shared main rule', meta: { added: '2026-11-01' } },
    { scope: 'team', file: { topic: 'ops' }, text: 'Shared topic rule', meta: { added: '2026-11-02' } },
  ]
  const rReqReadOnly = reviewRequest({
    who: 'Bot Helper',
    tag: 'own',
    teamWrites: false,
    numbered: sharedNumbered,
    topics: [{ name: 'ops', about: 'deployments' }],
    today: '2026-12-08',
    where: 'own chat',
    earlier: [],
    fresh: ['User: hi'],
    language: 'English',
  })
  assert.match(rReqReadOnly, /until 2026-12-10/)
  assert.match(rReqReadOnly, /\[2\] \(team · read-only/)
  assert.match(rReqReadOnly, /\[3\] \(team · ops · read-only/)
  assert.match(rReqReadOnly, /\[\[ops\]\] \(deployments\)/)
  assert.match(rReqReadOnly, /Today is 2026-12-08\./)
  assert.match(reviewSystem({ teamWrites: false, group: false }), /read-only/)

  const rReqWritable = reviewRequest({
    who: 'Bot Chief',
    tag: 'own',
    teamWrites: true,
    numbered: sharedNumbered,
    today: '2026-12-08',
    where: 'own chat',
    earlier: [],
    fresh: ['User: hi'],
    language: 'English',
  })
  assert.match(rReqWritable, /\[2\] \(team · read-only/)
  assert.doesNotMatch(rReqWritable, /\[3\] \(team · ops · read-only/)
})

test('fitWindow prioritizes recently updated entries over older untouched entries', () => {
  const entries = [
    { text: 'Old but updated yesterday', meta: { id: 'a', added: '2026-01-01', updated: '2026-12-07' } },
    { text: 'Newer added never updated', meta: { id: 'b', added: '2026-06-01' } },
  ]
  const { shown } = fitWindow(entries, 10, () => 8)
  assert.deepEqual(shown.map(e => e.meta.id), ['a'])
})

test('applyTidy keeps cross-layer merge in MEMORY.md, preserves literal <think> JSON, and backs off on unparseable output', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-hc-tidy-unit-'))
  const ctx = fakeContext()
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  const team = {
    version: 1, mainBotIds: ['m1'], revision: 1, whaleStored: true,
    bots: { m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Lead', model: 'deepseek/v4', instructions: '', createdAt: 1 } },
    rooms: {}, exchanges: [], exchangeTurns: {}, questions: {},
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  const botDir = join(home, 'memory', 'bots', 'm1')
  mkdirSync(botDir, { recursive: true })
  writeFileSync(join(botDir, 'MEMORY.md'), [
    '# Memory',
    '- Entry 1 old stack [id: e1; added: 2026-01-01]',
    '- Entry 2 new stack [id: e2; added: 2026-12-01]',
    '- Entry 3 seafood allergy in main [id: e3; added: 2026-05-01]',
    '- Entry 4 move candidate [id: e4; added: 2026-05-02]',
    '- Entry 5 filler A [id: e5; added: 2026-05-03]',
    '- Entry 6 filler B [id: e6; added: 2026-05-04]',
    '- Entry 7 filler C [id: e7; added: 2026-05-05]',
    '- Entry 8 filler D [id: e8; added: 2026-05-06]',
    '- Entry 9 filler E [id: e9; added: 2026-05-07]',
    '- Entry 10 filler F [id: e10; added: 2026-05-08]',
    '- Entry 11 filler G [id: e11; added: 2026-05-09]',
    '- Entry 12 filler H [id: e12; added: 2026-05-10]',
    '- Entry 13 filler I [id: e13; added: 2026-05-11]',
    '- Entry 14 filler J [id: e14; added: 2026-05-12]',
    '',
    '## Index',
    '- [[diet]]',
  ].join('\n') + '\n')
  writeFileSync(join(botDir, 'diet.md'), [
    '# diet',
    '- Entry 15 seafood allergy detail in topic [id: e15; added: 2026-06-01]',
    '- Entry 16 keeps diet topic alive [id: e16; added: 2026-06-02]',
  ].join('\n') + '\n')

  const replies = [
    '<think>hmm</think>not json at all',
    '{"changes":[{"op":"retire","entry":1,"why":"replaced proxy stripping <think> blocks"},{"op":"merge","entries":[15,3],"text":"Severe seafood allergy including broth"},{"op":"move","entry":4,"topic":"misc"}]}',
  ]
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      listModels: async () => [{ id: 'v4' }],
      resolveModelInfo: async () => ({ contextWindow: 128_000, defaultMaxTokens: 8192 }),
      async *stream() {
        const text = replies.shift() ?? '{"changes":[]}'
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
    sessionController: { resolveAgent: async id => ({ agent: { session: { id, seq: 1 } } }), selectModel: async () => {}, page: async () => ({ records: [], hasMore: false }) },
    sessions: { messageProjections: [] },
    workspaceRegistry: { archiveSession: async () => {} },
  })
  const rt = createRuntime(ctx, { home, memoryReview: false, memoryTidy: false })

  await assert.rejects(() => rt.tidyMemoryNow('bot:m1'), /no list of changes/)
  assert.equal(existsSync(join(botDir, 'tidied.json')), false)

  await rt.tidyMemoryNow('bot:m1')
  const mainAfter = readFileSync(join(botDir, 'MEMORY.md'), 'utf8')
  const dietAfter = readFileSync(join(botDir, 'diet.md'), 'utf8')
  assert.doesNotMatch(mainAfter, /Entry 1 old stack/, 'valid unfenced JSON with literal <think> must parse cleanly')
  assert.match(mainAfter, /Severe seafood allergy including broth/, 'cross-layer merge survivor must stay in MEMORY.md')
  assert.doesNotMatch(dietAfter, /Entry 15 seafood allergy/, 'topic duplicate must be retired after cross-layer merge')
  assert.match(dietAfter, /Entry 16 keeps diet topic alive/)
  assert.match(mainAfter, /Entry 4 move candidate/, 'move past the 1/5 budget must stay untouched')
  assert.equal(existsSync(join(botDir, 'tidied.json')), true)
})

test('searchWordsOf eliminates cross-boundary Chinese stop bigrams without breaking wordsOf/readdMatch, and pickRecalled recalls single rare entities with 0% noise', () => {
  const sw = searchWordsOf('用户可以喜欢使用这个新功能吗？')
  assert.equal(sw.has('欢使'), false)
  assert.equal(sw.has('喜欢'), false)
  assert.equal(sw.has('使用'), false)
  assert.equal(searchWordsOf('部署之后回滚').has('后回'), false)
  assert.equal(searchWordsOf('部署之后回滚').has('部署'), true)
  assert.equal(searchWordsOf('部署之后回滚').has('回滚'), true)

  assert.equal(searchWordsOf('memoryAutoRecall').has('recall'), true)
  assert.equal(searchWordsOf('memoryAutoRecall').has('auto'), true)
  assert.equal(readdMatch('The user prefers to use memoryAutoRecall', 'Use memoryAutoRecall'), true)
  assert.equal(readdMatch('用户喜欢喝红茶', '用户平时喜欢喝红茶'), true)
  assert.equal(wordsOf('用户喜欢喝红茶').has('喜欢'), true)

  const corpus = [
    { id: 'redis', text: '生产 Redis 集群主节点位于 10.20.4.18，周日凌晨三点维护', file: { topic: 'ops' } },
    { id: 'allergy', text: '用户对虾蟹等海鲜严重过敏，餐厅推荐必须避开汤底', file: { topic: 'diet' } },
    ...Array.from({ length: 12 }, (_, i) => ({
      id: `d${i}`,
      text: `用户喜欢使用常规流程记录第 ${i + 1} 条项目说明`,
      file: { topic: `t${i}` },
    })),
  ]
  const rRedis = pickRecalled(rankEntries(corpus, '帮我查下 Redis 配置'), 3, '帮我查下 Redis 配置')
  assert.equal(rRedis.some(h => h.entry.id === 'redis'), true)
  const rSeafood = pickRecalled(rankEntries(corpus, '推荐一家海鲜餐厅'), 3, '推荐一家海鲜餐厅')
  assert.equal(rSeafood.some(h => h.entry.id === 'allergy'), true)
  const rNoise = pickRecalled(rankEntries(corpus, '用户可以喜欢使用这个新功能吗？'), 3, '用户可以喜欢使用这个新功能吗？')
  assert.deepEqual(rNoise, [])
})

test('chat-index and group-search recall long unsegmented Chinese & code identifier variants buried behind recent fillers', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-hc-ir-unit-'))
  const disposers = []
  t.after(async () => {
    for (const dispose of disposers) await dispose?.()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  const part1 = [
    { seq: 0, time: 1001, who: 'user', text: '数据库迁移回滚方案要求先写 down.sql 并在预发演练。' },
    { seq: 1, time: 1002, who: 'user', text: '请记住 auth_token 签名算法改为 Ed25519。' },
    { seq: 2, time: 1003, who: 'user', text: '函数 memory_auto_recall 要求 10ms 以内完成。' },
    { seq: 3, time: 1004, who: 'user', text: '用户对海鲜严重过敏。' },
  ]
  const part2 = Array.from({ length: 60 }, (_, i) => ({
    seq: i,
    time: 5000 + i,
    who: 'user',
    text: `今天的数据和方案问题怎么处理比较好 (filler ${i})`,
  }))
  const bySession = new Map([['p1', part1], ['p2', part2]])
  const parts = [
    { sessionId: 'p1', number: 1, startedAt: 1000, endedAt: 4999 },
    { sessionId: 'p2', number: 2, startedAt: 5000 },
  ]
  const rt = {
    home,
    warn: () => {},
    clock: String,
    resolveAgent: async sid => ({ session: { seq: bySession.get(sid)?.length ?? 0 } }),
    historyEntry: (e, g) => historyEntry(e, g),
    partsOf: () => parts,
    ctx: {
      effect: (fn) => {
        const dispose = fn()
        if (typeof dispose === 'function') disposers.push(dispose)
      },
      sessionController: {
        page: async (req) => {
          const sid = req.address.sessionId
          const after = typeof req.cursor === 'number' ? req.cursor : -1
          return {
            records: (bySession.get(sid) ?? []).filter(m => m.seq > after).map(m => ({
              event: { seq: m.seq, time: m.time, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: m.text }] } },
            })),
            hasMore: false,
          }
        },
      },
    },
  }
  installChatIndex(rt)

  const resLong = await rt.searchOwnChat('b1', '我们的数据怎么在预发演练迁移回滚', { limit: 5 })
  assert.ok(resLong.lines.some(l => l.includes('down.sql')), `expected old-part hit, got ${JSON.stringify(resLong.lines)}`)
  const resHyphen = await rt.searchOwnChat('b1', 'auth-token', { limit: 5 })
  assert.ok(resHyphen.lines.some(l => l.includes('Ed25519')))
  const resCamel = await rt.searchOwnChat('b1', 'memoryAutoRecall', { limit: 5 })
  assert.ok(resCamel.lines.some(l => l.includes('10ms')))
  const resSingleStop = await rt.searchOwnChat('b1', '请问关于海鲜', { limit: 5 })
  assert.ok(resSingleStop.lines.some(l => l.includes('海鲜严重过敏')))

  const book = [...part1, ...part2].map((m, i) => ({ seq: i + 1, time: m.time, who: 'User', text: m.text }))
  const gLong = searchGroupBook(book, '我们的数据怎么在预发演练迁移回滚')
  assert.equal(gLong.results[0]?.seq, 1)
  assert.equal(gLong.hasMore, false)
  assert.equal(gLong.approximate, true)
  const gCode = searchGroupBook(book, 'auth-token 签名算法')
  assert.equal(gCode.results[0]?.seq, 2)
  const gExactPast = searchGroupBook(book, 'down.sql', { before: 1 })
  assert.deepEqual(gExactPast, { results: [], hasMore: false })
})
