import assert from 'node:assert/strict'
import fs, { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import fsp from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { install as installChatIndex } from '../src/host/chat-index.js'
import { install as installLedger, bookFile } from '../src/host/ledger.js'
import { OWN_HEADING, OWN_MEMORY_SOURCE, memoryRules, teamRule } from '../src/host/memory-copy.js'
import { install as installStore, segmentNoteFile } from '../src/host/store.js'
import { sqliteLedger } from '../src/host/usage.js'
import { fakeContext } from './fake-ctx.js'

function patchFsSync(methods, observer) {
  const originals = {}
  for (const name of methods) {
    originals[name] = fs[name]
    fs[name] = function (...args) {
      observer(name, args[0])
      return originals[name].apply(this, args)
    }
  }
  syncBuiltinESMExports()
  return () => {
    for (const name of methods) fs[name] = originals[name]
    syncBuiltinESMExports()
  }
}

function patchFsp(method, wrap) {
  const original = fsp[method]
  fsp[method] = wrap(original)
  syncBuiltinESMExports()
  return () => {
    fsp[method] = original
    syncBuiltinESMExports()
  }
}

function seedLargeHome(home, { segmentCount = 220, topicCount = 45, orphanSnapshots = 60, ledgerBooks = 12 } = {}) {
  mkdirSync(join(home, 'segment-notes'), { recursive: true })
  mkdirSync(join(home, 'memory', 'bots', 'b1'), { recursive: true })
  mkdirSync(join(home, 'memory', 'team'), { recursive: true })
  mkdirSync(join(home, 'memory', 'snapshots'), { recursive: true })
  mkdirSync(join(home, 'ledger'), { recursive: true })

  const segments = []
  const expectedNotes = new Map()
  for (let i = 0; i < segmentCount; i += 1) {
    const sid = `seg-${String(i).padStart(3, '0')}`
    const body = `# Handover ${i}\nSummary for ${sid}\n${'detail-line '.repeat(120)}`
    segments.push({ sessionId: sid, endedAt: 10_000 + i, hasNote: true })
    expectedNotes.set(sid, body)
    writeFileSync(join(home, 'segment-notes', segmentNoteFile(sid)), body)
  }

  const indexLinks = []
  for (let i = 0; i < topicCount; i += 1) {
    const topic = `topic-${String(i).padStart(2, '0')}`
    indexLinks.push(`- [[${topic}]]`)
    writeFileSync(
      join(home, 'memory', 'bots', 'b1', `${topic}.md`),
      `# ${topic}\n> About ${topic}\n\n- Fact alpha ${i} for benchmark [id: a${String(i).padStart(3, '0')}; added: 2026-01-01]\n- Fact beta ${i} token-${i} [id: b${String(i).padStart(3, '0')}; added: 2026-01-02]\n`,
    )
  }
  writeFileSync(
    join(home, 'memory', 'bots', 'b1', 'MEMORY.md'),
    `# Memory\n\n- Primary chief fact [id: 0001; added: 2026-01-01]\n\n## Index\n${indexLinks.join('\n')}\n`,
  )
  writeFileSync(join(home, 'memory', 'team', 'MEMORY.md'), '# Memory\n\n- Team shared rule [id: 0002; added: 2026-01-01]\n\n## Index\n')
  writeFileSync(
    join(home, 'memory', 'journal.jsonl'),
    `${JSON.stringify({ id: 'j-seed-1', time: '2026-01-01T00:00:00.000Z', op: 'add', scope: 'bot:b1', file: 'MEMORY.md', after: '- Primary chief fact' })}\n`,
  )
  for (let i = 0; i < orphanSnapshots; i += 1) {
    writeFileSync(join(home, 'memory', 'snapshots', `orphan-${i}.md`), 'stale snapshot')
    writeFileSync(join(home, 'memory', 'snapshots', `orphan-${i}.seen`), '2026-01-01T00:00:00.000Z')
  }
  for (let i = 0; i < ledgerBooks; i += 1) {
    const book = `group-r${i}`
    const lines = Array.from({ length: 20 }, (_, seq) => JSON.stringify({ seq: seq + 1, text: `book ${i} row ${seq + 1}` })).join('\n') + '\n'
    writeFileSync(join(home, 'ledger', bookFile(book)), lines)
  }

  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    revision: 1,
    mainBotIds: ['b1'],
    whaleStored: true,
    localRoutesMoved: true,
    bots: {
      b1: { id: 'b1', sessionId: 'b1-live', name: 'Chief', role: 'Lead', capabilities: [], packs: [], segments },
    },
    rooms: {},
    agents: {},
    sections: [],
    capabilities: { items: {} },
    plugins: { slots: {}, enabled: {}, offFor: {}, custom: {}, snapshots: {}, sources: [], knownPrefixes: {} },
    exchanges: [],
    exchangeTurns: {},
    works: {},
    closedWorks: {},
    pairLoops: {},
    workSeq: 0,
    requests: {},
    questions: {},
    views: {},
    closedCards: {},
    closedCardSeqs: {},
    prefs: {},
    switching: {},
    contextParts: {},
  }))

  return { segments, expectedNotes }
}

test('createRuntime() and rt.load() do not synchronously scan segment-notes, memory topics, memory snapshots, or ledger books', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-async-startup-'))
  seedLargeHome(home, { segmentCount: 220, topicCount: 45, orphanSnapshots: 60, ledgerBooks: 12 })

  const blockingCalls = []
  const restore = patchFsSync(['readFileSync', 'readdirSync', 'statSync', 'unlinkSync', 'openSync', 'existsSync'], (method, target) => {
    const p = String(target ?? '')
    if (!p.startsWith(home)) return
    const rel = p.slice(home.length + 1)
    if (
      rel.startsWith('segment-notes')
      || rel.startsWith('memory')
      || rel.startsWith('ledger')
    ) {
      blockingCalls.push(`${method}:${rel}`)
    }
  })

  const ctx = fakeContext()
  t.after(async () => {
    restore()
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  const rt = createRuntime(ctx, { home, memoryReview: false })
  await rt.load()
  await rt.preloadSegmentNotes()
  // Keep the sync-fs spy armed until background startup effects (memory recovery and
  // async snapshot pruning) actually finish emptying the orphan snapshots directory, so
  // any accidental sync fs call inside those background tasks is caught before restore().
  const snapshotsDir = join(home, 'memory', 'snapshots')
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    const remaining = await fsp.readdir(snapshotsDir)
    if (remaining.length === 0) break
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  restore()

  assert.deepEqual(blockingCalls, [], `unexpected synchronous fs calls during startup: ${blockingCalls.slice(0, 10).join(', ')}`)
  // Orphaned snapshots were still pruned asynchronously on startup.
  assert.equal(existsSync(join(snapshotsDir, 'orphan-0.md')), false)
  assert.equal(existsSync(join(snapshotsDir, 'orphan-59.seen')), false)
})

test('async concurrent loading of 220 segment-notes and 45 memory files preserves exact fidelity with zero sync reads and bounded concurrency', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-async-fidelity-'))
  const { segments, expectedNotes } = seedLargeHome(home, { segmentCount: 220, topicCount: 45, orphanSnapshots: 0, ledgerBooks: 12 })
  const ctx = fakeContext()
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  const rt = createRuntime(ctx, { home, memoryReview: false })
  await rt.load()

  const syncDuringWarm = []
  const restoreSync = patchFsSync(['readFileSync', 'readdirSync', 'statSync', 'openSync'], (method, target) => {
    const p = String(target ?? '')
    if (!p.startsWith(home)) return
    const rel = p.slice(home.length + 1)
    if (rel.startsWith('segment-notes') || rel.startsWith('memory') || rel.startsWith('ledger')) {
      syncDuringWarm.push(`${method}:${rel}`)
    }
  })

  try {
    await rt.preloadSegmentNotes()
    // After async preload, every synchronous readSegmentNote() hits cache with zero disk reads and exact content.
    for (const seg of segments) {
      assert.equal(rt.readSegmentNote(seg), expectedNotes.get(seg.sessionId))
    }

    // Async memory-view reads MEMORY.md + all 45 topics + team MEMORY.md without sync fs calls.
    const view = await rt.memoryEndpoint('memory-view', { botId: 'b1' })
    assert.equal(view.entries.length, 45 * 2 + 2)

    // Async bot_recall searches across all 45 topics without sync fs calls.
    const recallTool = rt.teamTools.find(tool => tool.name === 'bot_recall')
    const recalled = await recallTool.execute({ query: 'token-44' }, { agent: { id: 'b1-live' } })
    assert.match(recalled, /Fact beta 44 token-44/)

    // Async ledger preload loads all 12 books concurrently with exact records and zero sync calls.
    const loadedBooks = await rt.ledger.preload()
    assert.equal(loadedBooks, 12)
    for (let i = 0; i < 12; i += 1) {
      const records = rt.ledger.records(`group-r${i}`)
      assert.equal(records.length, 20)
      assert.equal(records[19].text, `book ${i} row 20`)
    }
  } finally {
    restoreSync()
  }

  assert.deepEqual(syncDuringWarm, [], `expected zero sync fs calls on async warm paths, saw: ${syncDuringWarm.slice(0, 10).join(', ')}`)

  // Deterministically verify preloadSegmentNotes() runs multiple reads concurrently while
  // capping in-flight I/O strictly below the total file count (no fragile wall-clock bounds).
  const homeLat = mkdtempSync(join(tmpdir(), 'dsb-async-latency-'))
  seedLargeHome(homeLat, { segmentCount: 64, topicCount: 0, orphanSnapshots: 0, ledgerBooks: 0 })
  const roDisposers = []
  const roRt = {
    ctx: { effect: fn => { const d = fn(); if (typeof d === 'function') roDisposers.push(d) } },
    home: homeLat,
    statePath: join(homeLat, 'state.json'),
    autoRoomName: () => 'Room',
    retitleRoom: async () => {},
    warn: () => {},
  }
  t.after(async () => {
    await Promise.allSettled(roDisposers.map(fn => fn()))
    rmSync(homeLat, { recursive: true, force: true, maxRetries: 5 })
  })
  installStore(roRt)
  let inFlight = 0
  let maxConcurrent = 0
  let waveReleased = false
  let releaseScheduled = false
  const firstWaveGate = Promise.withResolvers()
  const restoreRead = patchFsp('readFile', original => async (path, ...args) => {
    if (String(path).startsWith(join(homeLat, 'segment-notes'))) {
      inFlight += 1
      if (inFlight > maxConcurrent) maxConcurrent = inFlight
      if (!waveReleased) {
        if (!releaseScheduled) {
          releaseScheduled = true
          setImmediate(() => {
            waveReleased = true
            firstWaveGate.resolve()
          })
        }
        await firstWaveGate.promise
      }
      try {
        return await original(path, ...args)
      } finally {
        inFlight -= 1
      }
    }
    return original(path, ...args)
  })
  try {
    const freshIds = Array.from({ length: 64 }, (_, i) => `seg-${String(i).padStart(3, '0')}`)
    const count = await roRt.preloadSegmentNotes(freshIds)
    assert.equal(count, freshIds.length)
    assert.ok(maxConcurrent > 1, `expected concurrent preload (>1 in flight), got ${maxConcurrent}`)
    assert.ok(maxConcurrent < freshIds.length, `expected bounded concurrency (<${freshIds.length} in flight), got ${maxConcurrent}`)
  } finally {
    waveReleased = true
    firstWaveGate.resolve()
    restoreRead()
  }
})

test('chat-index and usage SQLite configure WAL pragmas, checkpoint cleanly on maintenance/close, and handle SQLITE_BUSY without throwing', async (t) => {
  // 1) chat-index.sqlite
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-wal-chat-'))
    const events = Array.from({ length: 300 }, (_, seq) => ({ seq, time: seq + 1, text: `chat message payload ${seq} ${'x'.repeat(1200)}` }))
    const disposers = []
    const rt = {
      home,
      ctx: {
        effect: fn => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
        sessionController: { page: async () => ({ records: events.map(event => ({ event })), hasMore: false }) },
      },
      partsOf: () => [{ sessionId: 's1', number: 1, startedAt: 0 }],
      resolveAgent: async () => ({ session: { seq: events.length } }),
      historyEntry: event => ({ text: event.text, who: 'user', keepAnswers: true }),
      clock: time => String(time),
      warn: (...args) => assert.fail(`unexpected warn: ${args.join(' ')}`),
    }
    t.after(async () => {
      await Promise.allSettled(disposers.splice(0).map(fn => fn()))
      rmSync(home, { recursive: true, force: true, maxRetries: 5 })
    })
    installChatIndex(rt)

    const latest = await rt.latestOwnChat('b1', { limit: 5 })
    assert.equal(latest.length, 5)
    const dbPath = join(home, 'chat-index.sqlite')
    const walPath = `${dbPath}-wal`

    // Open a second connection holding an active read transaction so TRUNCATE sees SQLITE_BUSY.
    const reader = new DatabaseSync(dbPath)
    reader.exec('BEGIN')
    const countBefore = reader.prepare('SELECT count(*) AS n FROM messages').get().n
    assert.equal(countBefore, 300)

    // Explicit maintenance checkpoint must not throw or stall under SQLITE_BUSY.
    const tBusy = performance.now()
    const busyRes = rt.checkpointChatIndex({ truncate: true })
    assert.ok(performance.now() - tBusy < 1000, 'checkpoint under SQLITE_BUSY must not block')
    assert.ok(busyRes !== undefined)

    // Release reader, then run truncate maintenance — WAL shrinks to 0 bytes with zero data loss.
    reader.exec('COMMIT')
    reader.close()
    const cleanRes = rt.checkpointChatIndex({ truncate: true })
    assert.equal(cleanRes?.busy, 0)
    const walSizeAfterTruncate = existsSync(walPath) ? statSync(walPath).size : 0
    assert.equal(walSizeAfterTruncate, 0, 'chat-index WAL must truncate to 0 bytes')

    // Graceful dispose checkpoints and preserves all rows.
    await Promise.all(disposers.splice(0).map(fn => fn()))
    const verify = new DatabaseSync(dbPath)
    try {
      assert.equal(verify.prepare('SELECT count(*) AS n FROM messages').get().n, 300)
    } finally {
      verify.close()
    }
  }

  // 2) usage.sqlite
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-wal-usage-'))
    t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
    const dbPath = join(home, 'usage.sqlite')
    const walPath = `${dbPath}-wal`
    const executedPragmas = []
    class TrackingDatabaseSync extends DatabaseSync {
      exec(sql) {
        if (typeof sql === 'string' && sql.trim().toUpperCase().startsWith('PRAGMA ')) {
          executedPragmas.push(sql.trim())
        }
        return super.exec(sql)
      }
    }
    const ledger = sqliteLedger(TrackingDatabaseSync, dbPath)
    assert.ok(
      executedPragmas.includes('PRAGMA journal_mode = WAL'),
      `expected usage.sqlite WAL pragma, got: ${executedPragmas.join('; ')}`,
    )
    assert.ok(
      executedPragmas.includes('PRAGMA synchronous = FULL'),
      `expected usage.sqlite PRAGMA synchronous = FULL, got: ${executedPragmas.join('; ')}`,
    )
    assert.equal(
      executedPragmas.includes('PRAGMA synchronous = NORMAL'),
      false,
      'usage.sqlite must not use PRAGMA synchronous = NORMAL',
    )
    const rows = Array.from({ length: 400 }, (_, i) => ({
      key: `u-${i}`,
      session: `s-${i % 4}`,
      time: (i + 1) * 1000,
      provider: 'deepseek',
      model: 'v4',
      kind: 'turn',
      input: 1000 + i,
      cacheRead: 500,
      cacheWrite: 0,
      output: 100,
      calls: 1,
    }))
    ledger.commit('s-0', { rows, reset: false, mark: { through: 400, fold: {}, sealed: false } })
    assert.ok((existsSync(walPath) ? statSync(walPath).size : 0) > 0, 'WAL should have uncheckpointed frames after bulk commit')

    // Hold a concurrent read snapshot to verify SQLITE_BUSY does not throw or block on checkpoint or close.
    const reader = new DatabaseSync(dbPath)
    reader.exec('BEGIN')
    assert.equal(reader.prepare('SELECT count(*) AS n FROM calls').get().n, 400)
    const tBusy = performance.now()
    const busyRes = ledger.checkpoint({ truncate: true })
    assert.ok(performance.now() - tBusy < 1000, 'usage checkpoint under SQLITE_BUSY must not block')
    assert.ok(busyRes !== undefined)

    reader.exec('COMMIT')
    reader.close()

    const truncRes = ledger.checkpoint({ truncate: true })
    assert.equal(truncRes?.busy, 0)
    assert.equal(existsSync(walPath) ? statSync(walPath).size : 0, 0, 'usage WAL must truncate to 0 bytes')

    // Write one more live row and close cleanly — close() must checkpoint and persist it.
    ledger.add({ key: 'live-last', session: 's-0', time: 999_000, provider: 'deepseek', model: 'v4', kind: 'memory', input: 42, cacheRead: 0, cacheWrite: 0, output: 8, calls: 1 })
    ledger.close()
    assert.equal(existsSync(walPath) ? statSync(walPath).size : 0, 0)

    const verify = new DatabaseSync(dbPath)
    try {
      assert.equal(verify.prepare('SELECT count(*) AS n FROM calls').get().n, 401)
      assert.equal(verify.prepare("SELECT input FROM calls WHERE key = 'live-last'").get()?.input, 42)
    } finally {
      verify.close()
    }
  }
})

test('concurrent preloadSegmentNotes, writeSegmentNote, deleteSegmentNotes, read-only refresh, and ledger.openAsync have zero race regressions', async (t) => {
  // 1) Segment note preload racing with deleteSegmentNotes must never resurrect a deleted note in noteCache.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-race-notes-'))
    mkdirSync(join(home, 'segment-notes'), { recursive: true })
    const notePath = join(home, 'segment-notes', segmentNoteFile('seg-race'))
    writeFileSync(notePath, 'OLD_DISK_NOTE')
    writeFileSync(join(home, 'state.json'), JSON.stringify({
      version: 1,
      revision: 1,
      mainBotIds: ['b1'],
      whaleStored: true,
      localRoutesMoved: true,
      bots: { b1: { id: 'b1', sessionId: 'b1-cur', name: 'Chief', capabilities: [], packs: [], segments: [{ sessionId: 'seg-race', endedAt: 1, hasNote: true }] } },
      rooms: {},
    }))
    const disposers = []
    const rt = {
      ctx: { effect: fn => { const d = fn(); if (typeof d === 'function') disposers.push(d) } },
      home,
      statePath: join(home, 'state.json'),
      autoRoomName: () => 'Room',
      retitleRoom: async () => {},
      warn: () => {},
    }
    t.after(async () => {
      await Promise.allSettled(disposers.map(fn => fn()))
      rmSync(home, { recursive: true, force: true, maxRetries: 5 })
    })
    installStore(rt)

    const atRead = Promise.withResolvers()
    const gate = Promise.withResolvers()
    let blockedOnce = false
    const restore = patchFsp('readFile', original => async (path, ...args) => {
      if (String(path) === notePath && !blockedOnce) {
        blockedOnce = true
        atRead.resolve()
        await gate.promise
      }
      return original(path, ...args)
    })
    try {
      await rt.load()
      const preloading = rt.preloadSegmentNotes(['seg-race'])
      await atRead.promise
      // Delete while preload read is mid-flight.
      const deleting = rt.deleteSegmentNotes(['seg-race'])
      gate.resolve()
      await Promise.all([preloading, deleting])
    } finally {
      gate.resolve()
      restore()
    }
    assert.equal(existsSync(notePath), false)
    assert.equal(rt.readSegmentNote({ sessionId: 'seg-race', hasNote: true }), undefined)
  }

  // 2) Concurrent rt.load() + rt.save() + read-only refresh() stay consistent.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-race-ro-'))
    const statePath = join(home, 'state.json')
    writeFileSync(statePath, JSON.stringify({ version: 1, revision: 1, prefs: { marker: 'v1' } }))
    const makeRt = () => {
      const disposers = []
      const rt = {
        ctx: { effect: fn => { const d = fn(); if (typeof d === 'function') disposers.push(d) } },
        home,
        statePath,
        autoRoomName: () => 'Room',
        retitleRoom: async () => {},
        warn: () => {},
      }
      installStore(rt)
      return { rt, dispose: () => Promise.allSettled(disposers.splice(0).map(fn => fn())) }
    }
    const writer = makeRt()
    const reader = makeRt()
    t.after(async () => {
      await reader.dispose()
      await writer.dispose()
      rmSync(home, { recursive: true, force: true, maxRetries: 5 })
    })

    // Writer claims lock first.
    await Promise.all([writer.rt.load(), writer.rt.load()])
    assert.equal(writer.rt.readOnly(), undefined)
    // Simulate a different host PID owning state.lock so reader starts read-only.
    writeFileSync(join(home, 'state.lock'), JSON.stringify({ pid: process.ppid, host: hostname(), token: 'other-owner', since: Date.now() }))
    await reader.rt.load()
    assert.notEqual(reader.rt.readOnly(), undefined)

    // External update on disk -> reader.refresh() adopts asynchronously without modifying disk.
    writeFileSync(statePath, JSON.stringify({ version: 1, revision: 2, prefs: { marker: 'v2' } }))
    await reader.rt.refresh()
    assert.equal(reader.rt.state.prefs.marker, 'v2')
    reader.rt.state.prefs.marker = 'ignored-ro-edit'
    await reader.rt.save()
    assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).prefs.marker, 'v2')
  }

  // 3) ledger.openAsync() racing with ledger.append() and ledger.drop() never loses records or resurrects dropped books.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-race-ledger-'))
    mkdirSync(join(home, 'ledger'), { recursive: true })
    const filePath = join(home, 'ledger', bookFile('group-race'))
    writeFileSync(filePath, `${JSON.stringify({ seq: 1, text: 'disk-1' })}\n`)
    const rt = { home, readOnly: () => undefined, warn: () => {} }
    t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
    installLedger(rt)

    const atOpen = Promise.withResolvers()
    const gate = Promise.withResolvers()
    let paused = false
    const restore = patchFsp('open', original => async (path, ...args) => {
      if (String(path) === filePath && !paused) {
        paused = true
        atOpen.resolve()
        await gate.promise
      }
      return original(path, ...args)
    })
    try {
      const opening = rt.ledger.openAsync('group-race')
      await atOpen.promise
      // Synchronously append while openAsync is in flight.
      rt.ledger.append('group-race', { seq: 2, text: 'live-2' })
      gate.resolve()
      await opening
      await rt.ledger.flush('group-race')
    } finally {
      gate.resolve()
      restore()
    }
    assert.deepEqual(rt.ledger.records('group-race').map(r => r.seq), [1, 2])

    // Now race openAsync against drop() on another book.
    const dropFile = join(home, 'ledger', bookFile('group-drop'))
    writeFileSync(dropFile, `${JSON.stringify({ seq: 1, text: 'bye' })}\n`)
    const atDropOpen = Promise.withResolvers()
    const dropGate = Promise.withResolvers()
    let dropPaused = false
    const restore2 = patchFsp('open', original => async (path, ...args) => {
      if (String(path) === dropFile && !dropPaused) {
        dropPaused = true
        atDropOpen.resolve()
        await dropGate.promise
      }
      return original(path, ...args)
    })
    try {
      const opening = rt.ledger.openAsync('group-drop')
      await atDropOpen.promise
      rt.ledger.drop('group-drop')
      dropGate.resolve()
      await opening
      await rt.ledger.flush('group-drop')
    } finally {
      dropGate.resolve()
      restore2()
    }
    assert.equal(existsSync(dropFile), false)
    assert.deepEqual(rt.ledger.records('group-drop'), [])
  }
})

test('ledger.openAsync() tail-vs-tail and full-read races against sync open() preserve exact records and byte counts', async (t) => {
  // 1) Multi-chunk tail read interleaved with sync open()/records() tail read.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-race-ledger-tail-'))
    mkdirSync(join(home, 'ledger'), { recursive: true })
    const book = 'group-tail-race'
    const filePath = join(home, 'ledger', bookFile(book))
    writeFileSync(filePath, `${JSON.stringify({ seq: 1, text: 'init-1' })}\n${JSON.stringify({ seq: 2, text: 'init-2' })}\n`)
    const rt = { home, readOnly: () => 'other-host', warn: () => {} }
    t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
    installLedger(rt)

    const initial = rt.ledger.open(book)
    const initialSize = initial.size
    assert.deepEqual(initial.records.map(r => r.seq), [1, 2])
    assert.equal(rt.ledger.cachedBytes(), initialSize)

    // External writer appends two new records to the same file.
    appendFileSync(filePath, `${JSON.stringify({ seq: 3, text: 'tail-3' })}\n${JSON.stringify({ seq: 4, text: 'tail-4' })}\n`)
    const expectedSize = statSync(filePath).size
    assert.ok(expectedSize > initialSize)

    const readPositions = []
    const atFirstChunk = Promise.withResolvers()
    const resumeSecondChunk = Promise.withResolvers()
    let intercepted = false
    const restore = patchFsp('open', original => async (path, ...args) => {
      const fh = await original(path, ...args)
      if (String(path) === filePath && !intercepted) {
        intercepted = true
        const origRead = fh.read.bind(fh)
        let callIndex = 0
        fh.read = async (buffer, offset, length, position) => {
          readPositions.push(position)
          callIndex += 1
          if (callIndex === 1) {
            // Return a genuine short chunk so openAsync loops to a second fh.read after yielding.
            const partial = await origRead(buffer, offset, Math.min(10, length), position)
            atFirstChunk.resolve()
            await resumeSecondChunk.promise
            return partial
          }
          return origRead(buffer, offset, length, position)
        }
      }
      return fh
    })

    let asyncEntry
    try {
      const opening = rt.ledger.openAsync(book)
      await atFirstChunk.promise
      // While openAsync is mid-tail-read, sync open()/records() advances currentKnown in-place.
      const syncRecords = rt.ledger.records(book)
      assert.deepEqual(syncRecords.map(r => r.seq), [1, 2, 3, 4])
      resumeSecondChunk.resolve()
      asyncEntry = await opening
    } finally {
      resumeSecondChunk.resolve()
      restore()
    }

    // Second chunk must have used snapshotted `baseSize + offset`, never live `currentKnown.size + offset`.
    assert.ok(readPositions.length >= 2, `expected multi-chunk tail read, got positions: ${readPositions}`)
    assert.equal(readPositions[0], initialSize)
    assert.equal(readPositions[1], initialSize + 10)
    // Zero duplicate records and exact size/bytes/totalBytes accounting.
    assert.deepEqual(asyncEntry.records.map(r => r.seq), [1, 2, 3, 4])
    assert.deepEqual(rt.ledger.records(book).map(r => r.seq), [1, 2, 3, 4])
    assert.equal(asyncEntry.size, expectedSize)
    assert.equal(asyncEntry.bytes, expectedSize)
    assert.equal(rt.ledger.cachedBytes(), expectedSize)
  }

  // 2) Full-read path in openAsync() must not overwrite an entry advanced in-place by sync open().
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-race-ledger-full-'))
    mkdirSync(join(home, 'ledger'), { recursive: true })
    const book = 'group-full-race'
    const filePath = join(home, 'ledger', bookFile(book))
    writeFileSync(filePath, `${JSON.stringify({ seq: 1, text: 'one' })}\n`)
    const rt = { home, readOnly: () => 'other-host', warn: () => {} }
    t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
    installLedger(rt)

    rt.ledger.open(book)
    appendFileSync(filePath, `${JSON.stringify({ seq: 2, text: 'two' })}\n`)

    const atFullRead = Promise.withResolvers()
    const resumeFullRead = Promise.withResolvers()
    let openCount = 0
    const restore = patchFsp('open', original => async (path, ...args) => {
      const fh = await original(path, ...args)
      if (String(path) === filePath) {
        openCount += 1
        if (openCount === 1) {
          // Force the tail-read attempt to fall through to the full-read path.
          fh.read = async () => { throw new Error('simulated tail read error') }
        } else if (openCount === 2) {
          const origReadFile = fh.readFile.bind(fh)
          fh.readFile = async (...rfArgs) => {
            // Read the older [1, 2] snapshot, then pause before returning it.
            const buf = await origReadFile(...rfArgs)
            atFullRead.resolve()
            await resumeFullRead.promise
            return buf
          }
        }
      }
      return fh
    })

    let expectedSize
    let asyncEntry
    try {
      const opening = rt.ledger.openAsync(book)
      await atFullRead.promise
      // Advance disk to [1, 2, 3] and mutate currentKnown in-place via sync open().
      appendFileSync(filePath, `${JSON.stringify({ seq: 3, text: 'three' })}\n`)
      expectedSize = statSync(filePath).size
      assert.deepEqual(rt.ledger.records(book).map(r => r.seq), [1, 2, 3])
      resumeFullRead.resolve()
      asyncEntry = await opening
    } finally {
      resumeFullRead.resolve()
      restore()
    }

    // Assert directly on the value returned by openAsync() (not via a subsequent sync open()).
    assert.deepEqual(asyncEntry.records.map(r => r.seq), [1, 2, 3])
    assert.equal(asyncEntry.size, expectedSize)
    assert.equal(asyncEntry.bytes, expectedSize)
    assert.equal(rt.ledger.cachedBytes(), expectedSize)
    const finalEntry = rt.ledger.open(book)
    assert.equal(finalEntry, asyncEntry)
  }
})

test('ledger.preload() skips 32-char hex hashed stems unless explicitly requested', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-ledger-hashed-'))
  mkdirSync(join(home, 'ledger'), { recursive: true })
  const plainBook = 'group-plain'
  const hashedBook = 'room:with/special:chars'
  assert.match(bookFile(hashedBook), /^[0-9a-f]{32}\.jsonl$/)
  writeFileSync(join(home, 'ledger', bookFile(plainBook)), `${JSON.stringify({ seq: 1, text: 'plain' })}\n`)
  writeFileSync(join(home, 'ledger', bookFile(hashedBook)), `${JSON.stringify({ seq: 1, text: 'hashed' })}\n`)

  const rt = { home, readOnly: () => undefined, warn: () => {} }
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  installLedger(rt)

  // Directory scan skips the 32-char hex hashed stem to avoid phantom hash-keyed cache entries.
  const discovered = await rt.ledger.preload()
  assert.equal(discovered, 1)
  assert.equal(rt.ledger.cachedBooks(), 1)

  // Explicit preload still loads the hashed book under its real name without duplicating cache slots.
  const explicit = await rt.ledger.preload([hashedBook])
  assert.equal(explicit, 1)
  assert.equal(rt.ledger.cachedBooks(), 2)
  assert.deepEqual(rt.ledger.records(hashedBook).map(r => r.text), ['hashed'])
})

test('pruneSnapshotsAsync() re-checks live sessions across async gaps and preserves newly live snapshots', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-prune-live-'))
  seedLargeHome(home, { segmentCount: 0, topicCount: 0, orphanSnapshots: 0, ledgerBooks: 0 })
  const snapshotsDir = join(home, 'memory', 'snapshots')
  writeFileSync(join(snapshotsDir, 'orphan-stale.md'), 'stale')
  writeFileSync(join(snapshotsDir, 'new-live-session.md'), 'fresh live snapshot')

  const ctx = fakeContext()
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const rt = createRuntime(ctx, { home, memoryReview: false })
  await rt.load()
  // Wait for initial startup prune to finish before setting up our controlled race.
  const startupDeadline = Date.now() + 5_000
  while (Date.now() < startupDeadline) {
    if (!existsSync(join(snapshotsDir, 'orphan-stale.md'))) break
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  writeFileSync(join(snapshotsDir, 'orphan-stale.md'), 'stale-again')
  writeFileSync(join(snapshotsDir, 'new-live-session.md'), 'fresh live snapshot')

  const atReaddir = Promise.withResolvers()
  const resumeReaddir = Promise.withResolvers()
  let paused = false
  const restore = patchFsp('readdir', original => async (path, ...args) => {
    const res = await original(path, ...args)
    if (String(path) === snapshotsDir && !paused) {
      paused = true
      atReaddir.resolve()
      await resumeReaddir.promise
    }
    return res
  })

  try {
    const pruning = rt.pruneMemorySnapshots()
    await atReaddir.promise
    // Session becomes live after readdir() already saw its snapshot file.
    rt.state.bots.b1.tasks = [{ id: 't1', sessionId: 'new-live-session', status: 'running' }]
    resumeReaddir.resolve()
    await pruning
  } finally {
    resumeReaddir.resolve()
    restore()
  }

  assert.equal(existsSync(join(snapshotsDir, 'orphan-stale.md')), false)
  assert.equal(existsSync(join(snapshotsDir, 'new-live-session.md')), true)
})

test('store noteMissing negative cache expires for externally created notes while preserving non-ENOENT delete tombstones', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-note-missing-ttl-'))
  mkdirSync(join(home, 'segment-notes'), { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    revision: 1,
    mainBotIds: ['b1'],
    whaleStored: true,
    localRoutesMoved: true,
    bots: { b1: { id: 'b1', sessionId: 'b1-cur', name: 'Chief', capabilities: [], packs: [] } },
    rooms: {},
  }))
  const disposers = []
  const rt = {
    ctx: { effect: fn => { const d = fn(); if (typeof d === 'function') disposers.push(d) } },
    home,
    statePath: join(home, 'state.json'),
    autoRoomName: () => 'Room',
    retitleRoom: async () => {},
    warn: () => {},
  }
  t.after(async () => {
    await Promise.allSettled(disposers.map(fn => fn()))
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  installStore(rt)
  await rt.load()

  // 1) Missing note caches ENOENT briefly, then recovers once TTL elapses.
  const appearPath = join(home, 'segment-notes', segmentNoteFile('seg-appear'))
  assert.equal(rt.readSegmentNote('seg-appear'), undefined)
  writeFileSync(appearPath, 'RESTORED_EXTERNALLY')
  // Immediately after ENOENT, negative cache still serves undefined.
  assert.equal(rt.readSegmentNote('seg-appear'), undefined)
  const realNow = Date.now
  try {
    Date.now = () => realNow() + 10_000
    assert.equal(rt.readSegmentNote('seg-appear'), 'RESTORED_EXTERNALLY')
  } finally {
    Date.now = realNow
  }

  // 2) Failed non-ENOENT delete keeps a privacy-safe tombstone across TTL, failed writes, and adopt(),
  //    and enqueuing deleteSegmentNotes() immediately blocks sync reads during async unlink.
  const inflightPath = join(home, 'segment-notes', segmentNoteFile('seg-inflight-del'))
  writeFileSync(inflightPath, 'INFLIGHT_DELETED_NOTE')
  const atDelUnlink = Promise.withResolvers()
  const resumeDelUnlink = Promise.withResolvers()
  const restoreDelUnlink = patchFsp('unlink', original => async (path, ...args) => {
    if (String(path) === inflightPath) {
      atDelUnlink.resolve()
      await resumeDelUnlink.promise
    }
    return original(path, ...args)
  })
  try {
    const deleting = rt.deleteSegmentNotes(['seg-inflight-del'])
    await atDelUnlink.promise
    // File is still on disk while unlink is paused, yet sync read must NOT resurrect it.
    assert.equal(existsSync(inflightPath), true)
    assert.equal(rt.readSegmentNote('seg-inflight-del'), undefined)
    resumeDelUnlink.resolve()
    await deleting
  } finally {
    resumeDelUnlink.resolve()
    restoreDelUnlink()
  }
  assert.equal(existsSync(inflightPath), false)

  const lockedPath = join(home, 'segment-notes', segmentNoteFile('seg-locked'))
  writeFileSync(lockedPath, 'SENSITIVE_DELETED_NOTE')
  assert.equal(rt.readSegmentNote('seg-locked'), 'SENSITIVE_DELETED_NOTE')
  const restoreUnlink = patchFsp('unlink', original => async (path, ...args) => {
    if (String(path) === lockedPath) {
      throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' })
    }
    return original(path, ...args)
  })
  try {
    await rt.deleteSegmentNotes(['seg-locked'])
  } finally {
    restoreUnlink()
  }
  assert.equal(existsSync(lockedPath), true)
  try {
    Date.now = () => realNow() + 60_000
    assert.equal(rt.readSegmentNote('seg-locked'), undefined)
    assert.equal(await rt.readSegmentNoteAsync('seg-locked'), undefined)
  } finally {
    Date.now = realNow
  }

  // A failed replacement write must NEVER clear the Infinity tombstone.
  const restoreFailWrite = patchFsp('writeFile', original => async (path, ...args) => {
    if (String(path).startsWith(`${lockedPath}.`)) {
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
    }
    return original(path, ...args)
  })
  try {
    const ok = await rt.writeSegmentNote('seg-locked', 'FAILED_REPLACEMENT')
    assert.equal(ok, false)
  } finally {
    restoreFailWrite()
  }
  assert.equal(rt.readSegmentNote('seg-locked'), undefined)
  assert.equal(await rt.readSegmentNoteAsync('seg-locked'), undefined)

  // Trigger adopt() via external state.json edit + refresh after losing & reclaiming lock:
  // adopt() must NEVER clear the Infinity privacy tombstone.
  writeFileSync(join(home, 'state.lock'), JSON.stringify({ pid: process.ppid, host: hostname(), token: 'temp-other', since: Date.now() }))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    revision: 2,
    mainBotIds: ['b1'],
    whaleStored: true,
    localRoutesMoved: true,
    bots: { b1: { id: 'b1', sessionId: 'b1-cur', name: 'Chief', capabilities: [], packs: [] } },
    rooms: {},
    prefs: { adoptedCheck: true },
  }))
  await rt.refresh()
  assert.equal(rt.state.prefs.adoptedCheck, true)
  assert.equal(rt.readSegmentNote('seg-locked'), undefined)
  assert.equal(await rt.readSegmentNoteAsync('seg-locked'), undefined)

  // Reclaim lock and confirm a successful replacement write DOES clear the tombstone.
  rmSync(join(home, 'state.lock'), { force: true })
  await rt.refresh()
  assert.equal(rt.readOnly(), undefined)
  assert.equal(await rt.writeSegmentNote('seg-locked', 'CONFIRMED_NEW_NOTE'), true)
  assert.equal(rt.readSegmentNote('seg-locked'), 'CONFIRMED_NEW_NOTE')
})

test('P1-1: stale read-only refresh() discarded after lock takeover never overwrites newer state or poisons seen', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-p1-1-ro-takeover-'))
  const statePath = join(home, 'state.json')
  const lockPath = join(home, 'state.lock')
  writeFileSync(statePath, JSON.stringify({ version: 1, revision: 1, prefs: { marker: 'v1' } }))
  // Another process holds state.lock so this host loads in read-only mode.
  writeFileSync(lockPath, JSON.stringify({ pid: process.ppid, host: hostname(), token: 'other-owner', since: Date.now() }))

  const disposers = []
  const rt = {
    ctx: { effect: fn => { const d = fn(); if (typeof d === 'function') disposers.push(d) } },
    home,
    statePath,
    autoRoomName: () => 'Room',
    retitleRoom: async () => {},
    warn: () => {},
  }
  t.after(async () => {
    await Promise.allSettled(disposers.splice(0).map(fn => fn()))
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  installStore(rt)
  await rt.load()
  assert.notEqual(rt.readOnly(), undefined)
  assert.equal(rt.state.prefs.marker, 'v1')

  // External host writes v2 to disk.
  writeFileSync(statePath, JSON.stringify({ version: 1, revision: 2, prefs: { marker: 'v2-stale-payload' } }))

  // Pause Refresh A right after it reads v2 from its opened file handle.
  const atReadV2 = Promise.withResolvers()
  const resumeV2 = Promise.withResolvers()
  let intercepted = false
  const restoreOpen = patchFsp('open', original => async (path, ...args) => {
    const fh = await original(path, ...args)
    if (String(path) === statePath && !intercepted) {
      intercepted = true
      const origReadFile = fh.readFile.bind(fh)
      fh.readFile = async (...rfArgs) => {
        const text = await origReadFile(...rfArgs)
        atReadV2.resolve()
        await resumeV2.promise
        return text
      }
    }
    return fh
  })

  try {
    const refreshA = rt.refresh()
    await atReadV2.promise

    // Other host exits (releases lock) after writing v3; Refresh B takes over lock and loads v3.
    rmSync(lockPath, { force: true })
    writeFileSync(statePath, JSON.stringify({ version: 1, revision: 3, prefs: { marker: 'v3-newest-state-after-takeover' } }))
    await rt.refresh()
    assert.equal(rt.readOnly(), undefined)
    assert.equal(rt.state.prefs.marker, 'v3-newest-state-after-takeover')

    // Resume stale Refresh A — it must discard v2 and leave both state and `seen` at v3.
    resumeV2.resolve()
    await refreshA
  } finally {
    resumeV2.resolve()
    restoreOpen()
  }

  assert.equal(rt.readOnly(), undefined)
  assert.equal(rt.state.prefs.marker, 'v3-newest-state-after-takeover')

  // Next required save must persist v3 + new field cleanly without reverting disk to v2.
  rt.state.prefs.afterTakeover = 'saved-cleanly'
  await rt.save({ required: true })
  const onDisk = JSON.parse(readFileSync(statePath, 'utf8'))
  assert.equal(onDisk.prefs.marker, 'v3-newest-state-after-takeover')
  assert.equal(onDisk.prefs.afterTakeover, 'saved-cleanly')
})

test('P1-2: ledger async import serializes with append()/drop() and tail-read re-verifies drop() after fh.close()', async (t) => {
  // (a) Async import paused during temp write vs concurrent append().
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-p1-2-import-append-'))
    const book = 'pair-imp-append'
    const filePath = join(home, 'ledger', bookFile(book))
    const rt = { home, readOnly: () => undefined, warn: () => {} }
    t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
    installLedger(rt)
    rt.ledger.importer('pair-', () => [{ seq: 1, text: 'imported-1' }])

    const atTempWrite = Promise.withResolvers()
    const resumeTempWrite = Promise.withResolvers()
    let paused = false
    const restoreWrite = patchFsp('writeFile', original => async (path, ...args) => {
      const res = await original(path, ...args)
      if (String(path).startsWith(`${filePath}.`) && !paused) {
        paused = true
        atTempWrite.resolve()
        await resumeTempWrite.promise
      }
      return res
    })

    let asyncEntry
    try {
      const opening = rt.ledger.openAsync(book)
      await atTempWrite.promise
      // Concurrent append() opens, appends seq 2, and queues its flush on the same book queue.
      rt.ledger.append(book, { seq: 2, text: 'live-2' })
      resumeTempWrite.resolve()
      asyncEntry = await opening
      await rt.ledger.flush(book)
    } finally {
      resumeTempWrite.resolve()
      restoreWrite()
    }

    assert.deepEqual(asyncEntry.records.map(r => r.seq), [1, 2])
    assert.deepEqual(rt.ledger.records(book).map(r => r.seq), [1, 2])
    const diskLines = readFileSync(filePath, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    assert.deepEqual(diskLines.map(r => r.seq), [1, 2])
  }

  // (b) Async import paused during temp write vs concurrent drop() must never resurrect dropped book.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-p1-2-import-drop-'))
    const book = 'pair-imp-drop'
    const filePath = join(home, 'ledger', bookFile(book))
    const rt = { home, readOnly: () => undefined, warn: () => {} }
    t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
    installLedger(rt)
    rt.ledger.importer('pair-', () => [{ seq: 1, text: 'imported-drop' }])

    const atTempWrite = Promise.withResolvers()
    const resumeTempWrite = Promise.withResolvers()
    let paused = false
    const restoreWrite = patchFsp('writeFile', original => async (path, ...args) => {
      const res = await original(path, ...args)
      if (String(path).startsWith(`${filePath}.`) && !paused) {
        paused = true
        atTempWrite.resolve()
        await resumeTempWrite.promise
      }
      return res
    })

    let asyncEntry
    try {
      const opening = rt.ledger.openAsync(book)
      await atTempWrite.promise
      rt.ledger.drop(book)
      resumeTempWrite.resolve()
      asyncEntry = await opening
      await rt.ledger.flush(book)
    } finally {
      resumeTempWrite.resolve()
      restoreWrite()
    }

    assert.deepEqual(asyncEntry.records, [])
    assert.equal(existsSync(filePath), false)
    assert.equal(rt.ledger.cachedBooks(), 0)
  }

  // (c) Tail read paused inside await fh.close() vs concurrent drop() must never re-insert dropped book.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-p1-2-tail-close-drop-'))
    mkdirSync(join(home, 'ledger'), { recursive: true })
    const book = 'group-tail-close-drop'
    const filePath = join(home, 'ledger', bookFile(book))
    writeFileSync(filePath, `${JSON.stringify({ seq: 1, text: 'one' })}\n`)
    const rt = { home, readOnly: () => 'other-host', warn: () => {} }
    t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
    installLedger(rt)

    const initial = rt.ledger.open(book)
    assert.deepEqual(initial.records.map(r => r.seq), [1])
    appendFileSync(filePath, `${JSON.stringify({ seq: 2, text: 'two' })}\n`)

    const atClose = Promise.withResolvers()
    const resumeClose = Promise.withResolvers()
    let intercepted = false
    const restoreOpen = patchFsp('open', original => async (path, ...args) => {
      const fh = await original(path, ...args)
      if (String(path) === filePath && !intercepted) {
        intercepted = true
        const origClose = fh.close.bind(fh)
        fh.close = async (...closeArgs) => {
          atClose.resolve()
          await resumeClose.promise
          return origClose(...closeArgs)
        }
      }
      return fh
    })

    let asyncEntry
    try {
      const opening = rt.ledger.openAsync(book)
      await atClose.promise
      // drop() runs while fh.close() is suspended after validTail was set true.
      rt.ledger.drop(book)
      resumeClose.resolve()
      asyncEntry = await opening
    } finally {
      resumeClose.resolve()
      restoreOpen()
    }

    assert.deepEqual(asyncEntry.records, [])
    assert.equal(rt.ledger.cachedBooks(), 0)
    assert.equal(rt.ledger.cachedBytes(), 0)
  }
})

test('P1-3: initial memory snapshot serializes against in-flight pending/EBUSY write and never freezes uncommitted MEMORY.md', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-p1-3-memory-snap-'))
  seedLargeHome(home, { segmentCount: 0, topicCount: 0, orphanSnapshots: 0, ledgerBooks: 0 })
  const ctx = fakeContext()
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  const rt = createRuntime(ctx, { home, memoryReview: false })
  await rt.load()

  const journalPath = join(home, 'memory', 'journal.jsonl')
  const memoryPath = join(home, 'memory', 'bots', 'b1', 'MEMORY.md')
  const pendingFile = join(home, 'memory', 'pending.json')
  const atJournalWrite = Promise.withResolvers()
  const releaseJournalFail = Promise.withResolvers()
  let blockedOnce = false
  const restoreAppend = patchFsp('appendFile', original => async (path, ...args) => {
    if (String(path) === journalPath && !blockedOnce) {
      blockedOnce = true
      atJournalWrite.resolve()
      await releaseJournalFail.promise
      throw Object.assign(new Error('journal busy'), { code: 'EBUSY' })
    }
    return original(path, ...args)
  })

  const rememberTool = rt.teamTools.find(tool => tool.name === 'bot_remember')
  const preStep = ctx.listeners.get('agent/pre-step').find(listener => /memoryUpdate/.test(String(listener)))
  assert.ok(rememberTool, 'bot_remember tool must exist')
  assert.ok(preStep, 'memory agent/pre-step listener must exist')

  let stepResult
  try {
    // Trigger a memory write that updates MEMORY.md and then stalls on journal.jsonl with EBUSY.
    const writePromise = rememberTool.execute(
      { scope: 'own', text: 'UNCOMMITTED_FACT_MUST_NOT_FREEZE' },
      { agent: { id: 'b1-live' } },
    ).catch(() => {})

    await atJournalWrite.promise
    // Confirm MEMORY.md already contains the uncommitted edit and pending.json is present.
    assert.match(readFileSync(memoryPath, 'utf8'), /UNCOMMITTED_FACT_MUST_NOT_FREEZE/)
    assert.equal(existsSync(pendingFile), true)

    // Invoke agent/pre-step while the write is mid-publish; it must serialize behind queued()
    // and observe the pending change instead of freezing the uncommitted MEMORY.md edit.
    const stepPromise = preStep(
      { agent: { id: 'b1-live', session: { deriveMessages: () => [] } } },
      async () => ({ kind: 'continue', messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } }] }),
    )

    releaseJournalFail.resolve()
    await writePromise
    stepResult = await stepPromise
  } finally {
    releaseJournalFail.resolve()
    restoreAppend()
  }

  const ownSnap = stepResult.messages.find(msg => msg?.source?.kind === OWN_MEMORY_SOURCE)
  assert.ok(ownSnap, 'expected an own-memory snapshot message')
  assert.equal(ownSnap.source.pending, true, 'snapshot must be marked pending, not committed')
  const snapText = ownSnap.content.map(part => part.text ?? '').join('\n')
  assert.doesNotMatch(snapText, /UNCOMMITTED_FACT_MUST_NOT_FREEZE/)
})

test('P2-1: pruneSnapshotsAsync() serializes per-sid unlink against concurrent snapshot/seen writes', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-p2-1-prune-seen-'))
  seedLargeHome(home, { segmentCount: 0, topicCount: 0, orphanSnapshots: 0, ledgerBooks: 0 })
  const snapshotsDir = join(home, 'memory', 'snapshots')
  const targetSid = 'race-seen-session'
  const seenFile = join(snapshotsDir, `${targetSid}.seen`)

  const ctx = fakeContext()
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  const rt = createRuntime(ctx, { home, memoryReview: false })
  await rt.load()
  // Wait for startup prune to finish before staging our controlled race.
  await rt.pruneMemorySnapshots()
  writeFileSync(seenFile, '2025-01-01T00:00:00.000Z')

  const atUnlink = Promise.withResolvers()
  const resumeUnlink = Promise.withResolvers()
  let paused = false
  const restoreUnlink = patchFsp('unlink', original => async (path, ...args) => {
    if (String(path) === seenFile && !paused) {
      paused = true
      atUnlink.resolve()
      await resumeUnlink.promise
    }
    return original(path, ...args)
  })

  const preStep = ctx.listeners.get('agent/pre-step').find(listener => /memoryUpdate/.test(String(listener)))
  try {
    const pruning = rt.pruneMemorySnapshots()
    await atUnlink.promise
    // Session becomes live and triggers ownSnapshotAsync -> markSeenAsync while prune's unlink is paused.
    rt.state.bots.b1.tasks = [{ id: 't-seen', sessionId: targetSid, status: 'running' }]
    rt.save()
    const stepPromise = preStep(
      { agent: { id: targetSid, session: { deriveMessages: () => [] } } },
      async () => ({ kind: 'continue', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }] }),
    )
    resumeUnlink.resolve()
    await Promise.all([pruning, stepPromise])
  } finally {
    resumeUnlink.resolve()
    restoreUnlink()
  }

  // Because markSeenAsync serialized behind prune's per-stem queue, the fresh `.seen` file survives.
  assert.equal(existsSync(seenFile), true)
  assert.notEqual(readFileSync(seenFile, 'utf8').trim(), '2025-01-01T00:00:00.000Z')
})

test('Round 2 P1-1: sync open() import racing async openAsync() import uses non-overwriting atomic commit with zero dropped records', async (t) => {
  // (a) Async openAsync() import paused at link() while sync open() imports [1, 2] and append() adds [3].
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-r2-p1-1-import-race-'))
    const book = 'pair-r2-import-race'
    const filePath = join(home, 'ledger', bookFile(book))
    const rt = { home, readOnly: () => undefined, warn: () => {} }
    t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
    installLedger(rt)
    rt.ledger.importer('pair-', () => [
      { seq: 1, text: 'imported-1' },
      { seq: 2, text: 'imported-2' },
    ])

    const atLink = Promise.withResolvers()
    const resumeLink = Promise.withResolvers()
    let paused = false
    const restoreLink = patchFsp('link', original => async (existingPath, newPath, ...args) => {
      if (String(newPath) === filePath && !paused) {
        paused = true
        atLink.resolve()
        await resumeLink.promise
      }
      return original(existingPath, newPath, ...args)
    })

    let asyncEntry
    try {
      const opening = rt.ledger.openAsync(book)
      await atLink.promise
      // Sync open() bypasses the async queue, imports [1, 2], then append() adds [3].
      assert.deepEqual(rt.ledger.open(book).records.map(r => r.seq), [1, 2])
      rt.ledger.append(book, { seq: 3, text: 'live-3' })
      resumeLink.resolve()
      asyncEntry = await opening
      await rt.ledger.flush(book)
    } finally {
      resumeLink.resolve()
      restoreLink()
    }

    assert.deepEqual(asyncEntry.records.map(r => r.seq), [1, 2, 3])
    assert.deepEqual(rt.ledger.records(book).map(r => r.seq), [1, 2, 3])
    const diskLines = readFileSync(filePath, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    assert.deepEqual(diskLines.map(r => r.seq), [1, 2, 3])
  }

  // (b) Sync open() import hitting EEXIST discards its temp import and reads canonical on-disk records.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-r2-p1-1-sync-eexist-'))
    const book = 'pair-r2-sync-eexist'
    const filePath = join(home, 'ledger', bookFile(book))
    const rt = { home, readOnly: () => undefined, warn: () => {} }
    t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
    installLedger(rt)
    rt.ledger.importer('pair-', () => {
      // Simulate another path creating the canonical book file after sync open() saw ENOENT.
      mkdirSync(join(home, 'ledger'), { recursive: true })
      writeFileSync(
        filePath,
        `${JSON.stringify({ seq: 1, text: 'canonical-1' })}\n${JSON.stringify({ seq: 2, text: 'canonical-2' })}\n${JSON.stringify({ seq: 3, text: 'canonical-3' })}\n`,
      )
      return [{ seq: 1, text: 'stale-import' }]
    })

    const entry = rt.ledger.open(book)
    assert.deepEqual(entry.records.map(r => r.seq), [1, 2, 3])
    const diskLines = readFileSync(filePath, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    assert.deepEqual(diskLines.map(r => r.seq), [1, 2, 3])
  }
})

test('Round 2 P1-2: tail-read paused at fh.close() while host upgrades read-only to writable returns fresh [1, 2, 3]', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-r2-p1-2-ro-upgrade-'))
  mkdirSync(join(home, 'ledger'), { recursive: true })
  const book = 'group-r2-ro-upgrade'
  const filePath = join(home, 'ledger', bookFile(book))
  writeFileSync(filePath, `${JSON.stringify({ seq: 1, text: 'one' })}\n`)
  let readOnlyReason = 'other-host'
  const rt = { home, readOnly: () => readOnlyReason, warn: () => {} }
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  installLedger(rt)

  // Cache [1] while read-only, then another host appends [2].
  const initial = rt.ledger.open(book)
  assert.equal(initial.readOnly, true)
  assert.deepEqual(initial.records.map(r => r.seq), [1])
  appendFileSync(filePath, `${JSON.stringify({ seq: 2, text: 'two' })}\n`)

  const atClose = Promise.withResolvers()
  const resumeClose = Promise.withResolvers()
  let intercepted = false
  const restoreOpen = patchFsp('open', original => async (path, ...args) => {
    const fh = await original(path, ...args)
    if (String(path) === filePath && !intercepted) {
      intercepted = true
      const origClose = fh.close.bind(fh)
      fh.close = async (...closeArgs) => {
        atClose.resolve()
        await resumeClose.promise
        return origClose(...closeArgs)
      }
    }
    return fh
  })

  let asyncEntry
  try {
    const opening = rt.ledger.openAsync(book)
    await atClose.promise
    // Before releasing lock, the other host appends [3], then this host upgrades to writable.
    appendFileSync(filePath, `${JSON.stringify({ seq: 3, text: 'three' })}\n`)
    readOnlyReason = undefined
    resumeClose.resolve()
    asyncEntry = await opening
  } finally {
    resumeClose.resolve()
    restoreOpen()
  }

  assert.equal(asyncEntry.readOnly, false)
  assert.deepEqual(asyncEntry.records.map(r => r.seq), [1, 2, 3])
  assert.deepEqual(rt.ledger.records(book).map(r => r.seq), [1, 2, 3])
  assert.equal(asyncEntry.size, statSync(filePath).size)
})

test('Round 2 P1-3: cross-runtime read-only window refuses to freeze uncommitted MEMORY.md written by another runtime', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-r2-p1-3-cross-rt-'))
  seedLargeHome(home, { segmentCount: 0, topicCount: 0, orphanSnapshots: 0, ledgerBooks: 0 })

  const ctxA = fakeContext()
  const ctxB = fakeContext()
  t.after(async () => {
    await ctxB.dispose()
    await ctxA.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  // Runtime A owns state.lock (writable); Runtime B shares home as read-only.
  const rtA = createRuntime(ctxA, { home, memoryReview: false })
  await rtA.load()
  assert.equal(rtA.readOnly(), undefined)
  const lockA = readFileSync(join(home, 'state.lock'), 'utf8')
  writeFileSync(join(home, 'state.lock'), JSON.stringify({ pid: process.ppid, host: hostname(), token: 'writer-host-a', since: Date.now() }))
  const rtB = createRuntime(ctxB, { home, memoryReview: false })
  await rtB.load()
  assert.notEqual(rtB.readOnly(), undefined)
  // Restore Runtime A's lock token so Runtime A holds a valid write lease while Runtime B stays read-only.
  writeFileSync(join(home, 'state.lock'), lockA)

  const journalPath = join(home, 'memory', 'journal.jsonl')
  const memoryPath = join(home, 'memory', 'bots', 'b1', 'MEMORY.md')
  const pendingFile = join(home, 'memory', 'pending.json')

  const atReaderMemoryRead = Promise.withResolvers()
  const resumeReaderMemoryRead = Promise.withResolvers()
  let pausedReader = false
  const restoreRead = patchFsp('readFile', original => async (path, ...args) => {
    // Pause Runtime B's ownMemoryBodyAsync read AFTER pendingBefore saw no pending.json.
    if (String(path) === memoryPath && !pausedReader) {
      pausedReader = true
      atReaderMemoryRead.resolve()
      await resumeReaderMemoryRead.promise
    }
    return original(path, ...args)
  })

  const atWriterJournal = Promise.withResolvers()
  const releaseWriterJournal = Promise.withResolvers()
  let pausedWriter = false
  const restoreAppend = patchFsp('appendFile', original => async (path, ...args) => {
    if (String(path) === journalPath && !pausedWriter) {
      pausedWriter = true
      atWriterJournal.resolve()
      await releaseWriterJournal.promise
      throw Object.assign(new Error('journal busy'), { code: 'EBUSY' })
    }
    return original(path, ...args)
  })

  const rememberToolA = rtA.teamTools.find(tool => tool.name === 'bot_remember')
  const preStepB = ctxB.listeners.get('agent/pre-step').find(listener => /memoryUpdate/.test(String(listener)))
  assert.ok(rememberToolA)
  assert.ok(preStepB)

  let stepResult
  try {
    // 1) Runtime B starts ownSnapshotAsync, passes pendingBefore (no pending.json yet), and pauses before reading MEMORY.md.
    const stepPromise = preStepB(
      { agent: { id: 'b1-live', session: { deriveMessages: () => [] } } },
      async () => ({ kind: 'continue', messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } }] }),
    )
    await atReaderMemoryRead.promise

    // 2) Runtime A writes pending.json + uncommitted MEMORY.md, then pauses/fails at journal.jsonl.
    const writePromise = rememberToolA.execute(
      { scope: 'own', text: 'CROSS_RUNTIME_UNCOMMITTED_FACT' },
      { agent: { id: 'b1-live' } },
    ).catch(() => {})
    await atWriterJournal.promise
    assert.match(readFileSync(memoryPath, 'utf8'), /CROSS_RUNTIME_UNCOMMITTED_FACT/)
    assert.equal(existsSync(pendingFile), true)

    // 3) Resume Runtime B so it reads the uncommitted MEMORY.md; post-read verification must catch pending.json and refuse to freeze.
    resumeReaderMemoryRead.resolve()
    stepResult = await stepPromise
    releaseWriterJournal.resolve()
    await writePromise
  } finally {
    resumeReaderMemoryRead.resolve()
    releaseWriterJournal.resolve()
    restoreRead()
    restoreAppend()
  }

  const ownSnap = stepResult.messages.find(msg => msg?.source?.kind === OWN_MEMORY_SOURCE)
  assert.ok(ownSnap, 'expected an own-memory snapshot message')
  assert.equal(ownSnap.source.pending, true, 'read-only runtime must mark snapshot pending instead of freezing uncommitted MEMORY.md')
  const snapText = ownSnap.content.map(part => part.text ?? '').join('\n')
  assert.doesNotMatch(snapText, /CROSS_RUNTIME_UNCOMMITTED_FACT/)
})

test('Round 2 P2: pruneSnapshotsAsync() unlink race against re-activated session reusing old .md serializes cleanly', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-r2-p2-prune-md-'))
  seedLargeHome(home, { segmentCount: 0, topicCount: 0, orphanSnapshots: 0, ledgerBooks: 0 })
  const snapshotsDir = join(home, 'memory', 'snapshots')
  const targetSid = 'race-md-session'
  const mdFile = join(snapshotsDir, `${targetSid}.md`)

  const ctx = fakeContext()
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  const rt = createRuntime(ctx, { home, memoryReview: false })
  await rt.load()
  await rt.pruneMemorySnapshots()

  // Stage a legacy frozen snapshot `.md` containing valid marks + OWN_HEADING.
  const legacySnapshot = [
    '# Your memory',
    memoryRules(false),
    teamRule(true, true, false),
    '',
    OWN_HEADING,
    '- Legacy frozen fact',
  ].join('\n')
  writeFileSync(mdFile, legacySnapshot)

  const atUnlink = Promise.withResolvers()
  const resumeUnlink = Promise.withResolvers()
  let paused = false
  const restoreUnlink = patchFsp('unlink', original => async (path, ...args) => {
    if (String(path) === mdFile && !paused) {
      paused = true
      atUnlink.resolve()
      await resumeUnlink.promise
    }
    return original(path, ...args)
  })

  const preStep = ctx.listeners.get('agent/pre-step').find(listener => /memoryUpdate/.test(String(listener)))
  let stepResult
  try {
    const pruning = rt.pruneMemorySnapshots()
    await atUnlink.promise
    // Re-activate targetSid while pruneSnapshotsAsync is mid-unlink on its old `.md`.
    rt.state.bots.b1.tasks = [{ id: 't-md', sessionId: targetSid, status: 'running' }]
    rt.save()
    const stepPromise = preStep(
      { agent: { id: targetSid, session: { deriveMessages: () => [] } } },
      async () => ({ kind: 'continue', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }] }),
    )
    resumeUnlink.resolve()
    const [, res] = await Promise.all([pruning, stepPromise])
    stepResult = res
  } finally {
    resumeUnlink.resolve()
    restoreUnlink()
  }

  // Because sectionForAsync waited for the in-flight unlink, it observed the deletion cleanly
  // (no ENOENT throw, no phantom legacy frozen entry) and injected a fresh committed snapshot.
  assert.equal(existsSync(mdFile), false)
  const ownSnap = stepResult.messages.find(msg => msg?.source?.kind === OWN_MEMORY_SOURCE)
  assert.ok(ownSnap, 'expected fresh own-memory snapshot message after legacy .md was unlinked')
  assert.equal(ownSnap.source.pending, undefined)
  assert.match(ownSnap.content.map(part => part.text ?? '').join('\n'), /Primary chief fact/)
})

test('Review fix 1: ledger LINK_UNSUPPORTED fallback recovers stale locks and never drops legacy history on lock contention', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-ledger-nolink-'))
  const ledgerDir = join(home, 'ledger')
  mkdirSync(ledgerDir, { recursive: true })
  const disposers = []
  const warnings = []
  const rt = {
    home,
    ctx: { effect: fn => { const d = fn(); if (typeof d === 'function') disposers.push(d) } },
    readOnly: () => undefined,
    warn: (...args) => warnings.push(args.join(' ')),
  }
  t.after(async () => {
    await Promise.allSettled(disposers.splice(0).map(fn => fn()))
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  installLedger(rt)

  const legacyRows = [
    { seq: 1, text: 'legacy-1' },
    { seq: 2, text: 'legacy-2' },
    { seq: 3, text: 'legacy-3' },
  ]
  rt.ledger.importer('group-', () => legacyRows.map(row => ({ ...row })))

  const origLinkSync = fs.linkSync
  fs.linkSync = () => {
    throw Object.assign(new Error('hardlinks unsupported'), { code: 'ENOTSUP' })
  }
  syncBuiltinESMExports()
  const restoreLinkAsync = patchFsp('link', () => async () => {
    throw Object.assign(new Error('hardlinks unsupported'), { code: 'ENOTSUP' })
  })
  t.after(() => {
    fs.linkSync = origLinkSync
    syncBuiltinESMExports()
    restoreLinkAsync()
  })

  // 1A) Dead-PID orphan `.import.lock` is recovered immediately without losing legacy history.
  const orphanTarget = join(ledgerDir, bookFile('group-orphan'))
  const orphanLock = `${orphanTarget}.import.lock`
  writeFileSync(orphanLock, JSON.stringify({ pid: 999_999_999, host: hostname(), time: Date.now(), token: 'test-dead-pid' }))
  assert.deepEqual(rt.ledger.records('group-orphan').map(r => r.seq), [1, 2, 3])
  rt.ledger.append('group-orphan', { seq: 4, text: 'new-4' })
  await rt.ledger.flush('group-orphan')
  assert.equal(existsSync(orphanLock), false, 'stale dead-pid lock must be cleaned up')
  const orphanDisk = readFileSync(orphanTarget, 'utf8').trim().split('\n').map(line => JSON.parse(line).seq)
  assert.deepEqual(orphanDisk, [1, 2, 3, 4])

  // 1B) Stale empty legacy `.import.lock` (older than 30s) is recovered cleanly by openAsync().
  const emptyTarget = join(ledgerDir, bookFile('group-empty-lock'))
  const emptyLock = `${emptyTarget}.import.lock`
  writeFileSync(emptyLock, '')
  const staleAt = new Date(Date.now() - 60_000)
  utimesSync(emptyLock, staleAt, staleAt)
  const emptyEntry = await rt.ledger.openAsync('group-empty-lock')
  assert.deepEqual(emptyEntry.records.map(r => r.seq), [1, 2, 3])
  assert.equal(existsSync(emptyLock), false, 'stale empty lock must be cleaned up')
  const emptyDisk = readFileSync(emptyTarget, 'utf8').trim().split('\n').map(line => JSON.parse(line).seq)
  assert.deepEqual(emptyDisk, [1, 2, 3])

  // 1C) Same-process openAsync() holding `.import.lock` racing with sync records() + append() preserves all history.
  const raceTarget = join(ledgerDir, bookFile('group-race'))
  const raceLock = `${raceTarget}.import.lock`
  const atStat = Promise.withResolvers()
  const resumeStat = Promise.withResolvers()
  let paused = false
  const restoreStat = patchFsp('stat', original => async (path, ...args) => {
    if (String(path) === raceTarget && existsSync(raceLock) && !paused) {
      paused = true
      atStat.resolve()
      await resumeStat.promise
    }
    return original(path, ...args)
  })
  try {
    const opening = rt.ledger.openAsync('group-race')
    await atStat.promise
    assert.equal(existsSync(raceLock), true)
    assert.equal(existsSync(raceTarget), false)

    // Concurrent sync read while openAsync holds lock must return legacy records, never [].
    assert.deepEqual(rt.ledger.records('group-race').map(r => r.seq), [1, 2, 3])

    // Concurrent append while openAsync holds lock must preserve legacy records + new message.
    rt.ledger.append('group-race', { seq: 4, text: 'after-race-4' })
    resumeStat.resolve()
    const opened = await opening
    await rt.ledger.flush('group-race')
    assert.deepEqual(opened.records.map(r => r.seq), [1, 2, 3, 4])
  } finally {
    resumeStat.resolve()
    restoreStat()
  }
  assert.equal(existsSync(raceLock), false, 'race lock must be cleaned up')
  const raceDisk = readFileSync(raceTarget, 'utf8').trim().split('\n').map(line => JSON.parse(line).seq)
  assert.deepEqual(raceDisk, [1, 2, 3, 4], 'disk ledger must retain legacy 1..3 plus appended 4')

  // 1D) Live foreign `.import.lock` (live pid, fresh timestamp): sync read keeps legacy records
  // without caching an empty writable entry, and append() refuses to create a history-less ledger.
  const contendedTarget = join(ledgerDir, bookFile('group-contended'))
  const contendedLock = `${contendedTarget}.import.lock`
  writeFileSync(contendedLock, JSON.stringify({ pid: process.ppid, host: hostname(), time: Date.now(), token: 'test-foreign-lock' }))
  assert.deepEqual(rt.ledger.records('group-contended').map(r => r.seq), [1, 2, 3])
  rt.ledger.append('group-contended', { seq: 4, text: 'blocked-4' })
  await assert.rejects(() => rt.ledger.written('group-contended'), error => error?.code === 'EBUSY')
  assert.equal(existsSync(contendedTarget), false, 'contended append must NOT create a history-less ledger file')

  // Once the foreign lock clears, subsequent append imports legacy 1..3 and persists 1..4 cleanly.
  rmSync(contendedLock, { force: true })
  rt.ledger.append('group-contended', { seq: 4, text: 'after-clear-4' })
  await rt.ledger.flush('group-contended')
  const contendedDisk = readFileSync(contendedTarget, 'utf8').trim().split('\n').map(line => JSON.parse(line).seq)
  assert.deepEqual(contendedDisk, [1, 2, 3, 4])
})

test('Review fix 2: SQLite sets journal_size_limit, shrinks oversized WAL after large+small tx, and close() stays non-blocking under SQLITE_BUSY', async (t) => {
  // 2A) usage.sqlite: journal_size_limit + large tx followed by small tx + close() under SQLITE_BUSY
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-wal-shrink-usage-'))
    t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
    const dbPath = join(home, 'usage.sqlite')
    const walPath = `${dbPath}-wal`
    const executedPragmas = []
    class TrackingDatabaseSync extends DatabaseSync {
      exec(sql) {
        if (typeof sql === 'string' && sql.trim().toUpperCase().startsWith('PRAGMA ')) {
          executedPragmas.push(sql.trim())
        }
        return super.exec(sql)
      }
    }
    const ledger = sqliteLedger(TrackingDatabaseSync, dbPath)
    assert.ok(
      executedPragmas.includes('PRAGMA journal_size_limit = 1024000'),
      `expected PRAGMA journal_size_limit = 1024000, got: ${executedPragmas.join('; ')}`,
    )

    // Large transaction (> 250 pages -> triggers wal_autocheckpoint) followed by a tiny write
    // that resets active WAL frames well below 250.
    const bigRows = Array.from({ length: 6000 }, (_, i) => ({
      key: `big-${i}`,
      session: `s-${i % 8}`,
      time: (i + 1) * 1000,
      provider: 'deepseek',
      model: `model-payload-${'x'.repeat(200)}`,
      kind: 'turn',
      input: 1000 + i,
      cacheRead: 500,
      cacheWrite: 0,
      output: 100,
      calls: 1,
    }))
    ledger.commit('s-big', { rows: bigRows, reset: false, mark: { through: 6000, fold: {}, sealed: false } })
    ledger.add({ key: 'tiny-after-big', session: 's-0', time: 9_999_000, provider: 'deepseek', model: 'v4', kind: 'memory', input: 10, cacheRead: 0, cacheWrite: 0, output: 5, calls: 1 })

    // Even a default checkpoint() (without truncate: true) must keep WAL bounded <= 1 MiB,
    // and explicit truncate maintenance shrinks it all the way to 0 bytes.
    ledger.checkpoint()
    const sizeAfterPassive = existsSync(walPath) ? statSync(walPath).size : 0
    assert.ok(sizeAfterPassive <= 1_024_000, `expected WAL <= 1 MiB after large+small tx, got ${sizeAfterPassive}`)
    const truncRes = ledger.checkpoint({ truncate: true })
    assert.equal(truncRes?.busy, 0)
    assert.equal(existsSync(walPath) ? statSync(walPath).size : 0, 0)

    // Write another row and hold a concurrent read transaction while calling close():
    // close() must fall back to PASSIVE without blocking or throwing, preserving all rows.
    ledger.add({ key: 'before-busy-close', session: 's-0', time: 9_999_500, provider: 'deepseek', model: 'v4', kind: 'memory', input: 77, cacheRead: 0, cacheWrite: 0, output: 3, calls: 1 })
    const reader = new DatabaseSync(dbPath)
    reader.exec('BEGIN')
    assert.equal(reader.prepare('SELECT count(*) AS n FROM calls').get().n, 6002)
    const tClose = performance.now()
    ledger.close()
    assert.ok(performance.now() - tClose < 1000, 'usage ledger.close() under SQLITE_BUSY must not block')
    reader.exec('COMMIT')
    reader.close()

    const verify = new DatabaseSync(dbPath)
    try {
      assert.equal(verify.prepare('SELECT count(*) AS n FROM calls').get().n, 6002)
      assert.equal(verify.prepare("SELECT input FROM calls WHERE key = 'before-busy-close'").get()?.input, 77)
    } finally {
      verify.close()
    }
  }

  // 2B) chat-index.sqlite: dispose/close under SQLITE_BUSY stays non-blocking and preserves all rows
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-wal-busy-close-chat-'))
    const events = Array.from({ length: 120 }, (_, seq) => ({ seq, time: seq + 1, text: `busy close row ${seq}` }))
    const disposers = []
    const rt = {
      home,
      ctx: {
        effect: fn => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
        sessionController: { page: async () => ({ records: events.map(event => ({ event })), hasMore: false }) },
      },
      partsOf: () => [{ sessionId: 's-busy', number: 1, startedAt: 0 }],
      historyEntry: event => ({ text: event.text, who: 'user', keepAnswers: true }),
      clock: time => String(time),
      warn: (...args) => assert.fail(`unexpected warn: ${args.join(' ')}`),
    }
    t.after(async () => {
      await Promise.allSettled(disposers.splice(0).map(fn => fn()))
      rmSync(home, { recursive: true, force: true, maxRetries: 5 })
    })
    installChatIndex(rt)
    assert.equal((await rt.latestOwnChat('b1', { limit: 5 })).length, 5)

    const dbPath = join(home, 'chat-index.sqlite')
    const reader = new DatabaseSync(dbPath)
    reader.exec('BEGIN')
    assert.equal(reader.prepare('SELECT count(*) AS n FROM messages').get().n, 120)
    const tClose = performance.now()
    await Promise.all(disposers.splice(0).map(fn => fn()))
    assert.ok(performance.now() - tClose < 1000, 'chat-index dispose under SQLITE_BUSY must not block')
    reader.exec('COMMIT')
    reader.close()

    const verify = new DatabaseSync(dbPath)
    try {
      assert.equal(verify.prepare('SELECT count(*) AS n FROM messages').get().n, 120)
    } finally {
      verify.close()
    }
  }
})

test('Review fix 3: memory dispose waits for in-flight pruneMemorySnapshots and converges duplicate export alias', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-mem-dispose-prune-'))
  seedLargeHome(home, { segmentCount: 0, topicCount: 0, orphanSnapshots: 0, ledgerBooks: 0 })
  const snapshotsDir = join(home, 'memory', 'snapshots')
  const orphanFile = join(snapshotsDir, 'orphan-dispose.md')
  writeFileSync(orphanFile, 'orphan snapshot')

  const ctx = fakeContext()
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  const rt = createRuntime(ctx, { home, memoryReview: false })
  assert.equal(typeof rt.pruneMemorySnapshots, 'function')
  assert.equal(rt.pruneMemorySnapshotsAsync, undefined, 'duplicate pruneMemorySnapshotsAsync alias should be removed')
  await rt.load()
  // Wait for initial startup prune, then re-seed the orphan file for deterministic barrier testing.
  await rt.pruneMemorySnapshots()
  writeFileSync(orphanFile, 'orphan snapshot for dispose test')

  const atUnlink = Promise.withResolvers()
  const resumeUnlink = Promise.withResolvers()
  let paused = false
  const restoreUnlink = patchFsp('unlink', original => async (path, ...args) => {
    if (String(path) === orphanFile && !paused) {
      paused = true
      atUnlink.resolve()
      await resumeUnlink.promise
    }
    return original(path, ...args)
  })

  try {
    const pruning = rt.pruneMemorySnapshots()
    await atUnlink.promise
    let disposed = false
    const disposing = ctx.dispose().then(() => { disposed = true })
    // Give microtasks/timers a chance to run: dispose MUST still be waiting for the in-flight unlink.
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(disposed, false, 'ctx.dispose() must wait for in-flight pruneMemorySnapshots()')

    resumeUnlink.resolve()
    await Promise.all([pruning, disposing])
    assert.equal(disposed, true)
  } finally {
    resumeUnlink.resolve()
    restoreUnlink()
  }
  assert.equal(existsSync(orphanFile), false)
})

test('Review fix 4: readSegmentNoteAsync returns note text across concurrent read-only refresh() without polluting new-epoch cache', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-store-ro-note-'))
  const statePath = join(home, 'state.json')
  mkdirSync(join(home, 'segment-notes'), { recursive: true })
  const notePath = join(home, 'segment-notes', segmentNoteFile('seg-ro-refresh'))
  writeFileSync(notePath, 'NOTE_V1')
  writeFileSync(statePath, JSON.stringify({
    version: 1,
    revision: 1,
    mainBotIds: ['b1'],
    whaleStored: true,
    localRoutesMoved: true,
    bots: { b1: { id: 'b1', sessionId: 'b1-cur', name: 'Chief', capabilities: [], packs: [], segments: [] } },
    rooms: {},
  }))
  // Hold state.lock with another live process so this store starts read-only.
  writeFileSync(join(home, 'state.lock'), JSON.stringify({ pid: process.ppid, host: hostname(), token: 'other-writer', since: Date.now() }))

  const disposers = []
  const rt = {
    ctx: { effect: fn => { const d = fn(); if (typeof d === 'function') disposers.push(d) } },
    home,
    statePath,
    autoRoomName: () => 'Room',
    retitleRoom: async () => {},
    warn: () => {},
  }
  t.after(async () => {
    await Promise.allSettled(disposers.splice(0).map(fn => fn()))
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  installStore(rt)
  await rt.load()
  assert.notEqual(rt.readOnly(), undefined)

  const atRead = Promise.withResolvers()
  const resumeRead = Promise.withResolvers()
  let paused = false
  const restoreRead = patchFsp('readFile', original => async (path, ...args) => {
    if (String(path) === notePath && !paused) {
      paused = true
      const data = await original(path, ...args)
      atRead.resolve()
      await resumeRead.promise
      return data
    }
    return original(path, ...args)
  })

  try {
    const readPromise = rt.readSegmentNoteAsync('seg-ro-refresh')
    await atRead.promise

    // External state update triggers read-only refresh() -> adopt() -> bumps lockEpoch.
    writeFileSync(statePath, JSON.stringify({
      version: 1,
      revision: 2,
      mainBotIds: ['b1'],
      whaleStored: true,
      localRoutesMoved: true,
      bots: { b1: { id: 'b1', sessionId: 'b1-cur', name: 'Chief', capabilities: [], packs: [], segments: [{ sessionId: 'seg-ro-refresh', endedAt: 1, hasNote: true }] } },
      rooms: {},
      prefs: { refreshed: true },
    }))
    await rt.refresh()
    assert.equal(rt.state.prefs.refreshed, true)

    // Update the note on disk after adopt() so we can also verify the old-epoch read
    // returns NOTE_V1 to its caller without caching NOTE_V1 into the new epoch's noteCache.
    writeFileSync(notePath, 'NOTE_V2')
    resumeRead.resolve()
    assert.equal(await readPromise, 'NOTE_V1')
    assert.equal(rt.readSegmentNote('seg-ro-refresh'), 'NOTE_V2')
  } finally {
    resumeRead.resolve()
    restoreRead()
  }
})
