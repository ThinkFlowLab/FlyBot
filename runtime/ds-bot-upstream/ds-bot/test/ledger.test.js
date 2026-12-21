import assert from 'node:assert/strict'
import fs from 'node:fs'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import fsp from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { install, bookFile, parseBook } from '../src/host/ledger.js'
import { compressedRelayPreview, parseReplies, relayRange } from '../src/shared/group-replies.js'

function patch(method, replace) {
  const original = fsp[method]
  fsp[method] = replace(original)
  syncBuiltinESMExports()
  return () => {
    fsp[method] = original
    syncBuiltinESMExports()
  }
}

const host = (t, { home = mkdtempSync(join(tmpdir(), 'ds-bot-ledger-')), readOnly } = {}) => {
  const warnings = []
  const rt = { home, readOnly: () => readOnly?.(), warn: (...args) => warnings.push(args) }
  install(rt)
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  return { rt, home, warnings, file: book => join(home, 'ledger', bookFile(book)) }
}

test('a record is in memory at once and on disk in order, one line each', async (t) => {
  const { rt, file } = host(t)
  for (let seq = 1; seq <= 50; seq += 1) rt.ledger.append('group-r1', { seq, text: `line ${seq}` })
  assert.equal(rt.ledger.record('group-r1', 50).text, 'line 50')
  await rt.ledger.flush('group-r1')
  assert.deepEqual(parseBook(readFileSync(file('group-r1'), 'utf8')).map(record => record.seq), Array.from({ length: 50 }, (_, at) => at + 1))
})

test('reads by range, after a seq, and by words, newest first', (t) => {
  const { rt } = host(t)
  for (const [seq, text] of [[1, 'plan the launch'], [2, 'launch notes'], [3, 'lunch'], [4, 'Launch day']]) rt.ledger.append('group-r1', { seq, text })
  assert.deepEqual(rt.ledger.range('group-r1', 2, 3).map(record => record.seq), [2, 3])
  assert.deepEqual(rt.ledger.range('group-r1', 3).map(record => record.seq), [3, 4])
  assert.deepEqual(rt.ledger.after('group-r1', 2).map(record => record.seq), [3, 4])
  assert.deepEqual(rt.ledger.search('group-r1', 'launch').map(record => record.seq), [4, 2, 1])
  assert.equal(rt.ledger.lastSeq('group-r1'), 4)
})

test('range reads the same records as a scan, and anchors are found by id as the book grows', (t) => {
  const { rt } = host(t)
  const scan = (book, from, to) => rt.ledger.records(book).filter(record => Number.isInteger(record.seq) && record.seq >= from && (to === undefined || record.seq <= to))
  rt.ledger.append('group-r1', { event: 'anchor', id: 'a', from: 1 })
  for (const seq of [1, 2, 3]) rt.ledger.append('group-r1', { seq, text: `${seq}` })
  assert.equal(rt.ledger.anchorAt('group-r1', 'a'), 0)
  assert.equal(rt.ledger.anchorAt('group-r1', 'b'), -1)
  rt.ledger.append('group-r1', { event: 'anchor', id: 'b', from: 4 })
  rt.ledger.append('group-r1', { event: 'anchor', id: 'a', from: 9 })
  for (const seq of [4, 5]) rt.ledger.append('group-r1', { seq, text: `${seq}` })
  assert.equal(rt.ledger.anchorAt('group-r1', 'b'), 4)
  assert.equal(rt.ledger.anchorAt('group-r1', 'a'), 0)
  for (const [from, to] of [[1, 5], [2, 4], [0, undefined], [3.5, 9], [6, undefined], [5, 2], [Number.NaN, 3]]) {
    assert.deepEqual(rt.ledger.range('group-r1', from, to), scan('group-r1', from, to), `${from}..${to}`)
  }
  assert.deepEqual(rt.ledger.range('group-r2', 1, 3), [])

  // A seq out of order or twice: the same records a scan finds, duplicates included.
  for (const seq of [1, 3, 2, 3, 1000]) rt.ledger.append('group-r3', { seq })
  for (const [from, to] of [[1, 3], [2, undefined], [1, 1000]]) {
    assert.deepEqual(rt.ledger.range('group-r3', from, to), scan('group-r3', from, to))
  }
})

test('prepend moves the anchors it finds', (t) => {
  const { rt } = host(t)
  rt.ledger.append('group-r1', { seq: 3 })
  rt.ledger.append('group-r1', { event: 'anchor', id: 'a', from: 4 })
  assert.equal(rt.ledger.anchorAt('group-r1', 'a'), 1)
  rt.ledger.prepend('group-r1', [{ seq: 1 }, { seq: 2 }])
  assert.equal(rt.ledger.anchorAt('group-r1', 'a'), 3)
  assert.deepEqual(rt.ledger.range('group-r1', 1, 3).map(record => record.seq), [1, 2, 3])
})

test('a line cut by an interruption is left out, and the book goes on after it', async (t) => {
  const { rt, home, file } = host(t)
  mkdirSync(join(home, 'ledger'), { recursive: true })
  writeFileSync(file('group-r1'), `${JSON.stringify({ seq: 1, text: 'whole' })}\n{"seq":2,"text":"cu`)
  assert.deepEqual(rt.ledger.records('group-r1').map(record => record.seq), [1])
  rt.ledger.append('group-r1', { seq: 2, text: 'again' })
  await rt.ledger.flush('group-r1')
  const again = host(t, { home })
  assert.deepEqual(again.rt.ledger.records('group-r1').map(record => record.text), ['whole', 'again'])
})

test('a book that does not exist yet starts from its importer, once, and only a writing host keeps it', async (t) => {
  const { rt, home, file } = host(t)
  let asked = 0
  rt.ledger.importer('group-', () => { asked += 1; return [{ seq: 1, text: 'from before' }] })
  assert.deepEqual(rt.ledger.records('group-r1').map(record => record.text), ['from before'])
  assert.equal(existsSync(file('group-r1')), true)
  const reader = host(t, { home, readOnly: () => 'another dsh holds the team' })
  reader.rt.ledger.importer('group-', () => { asked += 1; return [{ seq: 1, text: 'from before' }] })
  assert.deepEqual(reader.rt.ledger.records('group-r1').map(record => record.text), ['from before'])
  assert.equal(asked, 1)
  const fresh = host(t, { readOnly: () => 'read only' })
  fresh.rt.ledger.importer('group-', () => [{ seq: 1, text: 'old' }])
  assert.equal(fresh.rt.ledger.records('group-r2').length, 1)
  assert.equal(existsSync(fresh.file('group-r2')), false)
})

test('a window that only reads follows the book another host writes', async (t) => {
  const writer = host(t)
  writer.rt.ledger.append('group-r1', { seq: 1, text: 'one' })
  await writer.rt.ledger.flush()
  const reader = host(t, { home: writer.home, readOnly: () => 'read only' })
  assert.equal(reader.rt.ledger.lastSeq('group-r1'), 1)
  writer.rt.ledger.append('group-r1', { seq: 2, text: 'two' })
  await writer.rt.ledger.flush()
  assert.equal(reader.rt.ledger.lastSeq('group-r1'), 2)
  // It writes nothing of its own.
  reader.rt.ledger.append('group-r1', { seq: 3, text: 'not kept' })
  await reader.rt.ledger.flush()
  assert.equal(parseBook(readFileSync(writer.file('group-r1'), 'utf8')).length, 2)
})

test('dropping a book removes its file after the writes before it', async (t) => {
  const { rt, file } = host(t)
  rt.ledger.append('group-r1', { seq: 1, text: 'one' })
  rt.ledger.drop('group-r1')
  await rt.ledger.flush('group-r1')
  assert.equal(existsSync(file('group-r1')), false)
  assert.deepEqual(rt.ledger.records('group-r1'), [])
})

test('a record that fails to write leaves an earlier one with the same seq in range', async (t) => {
  const { rt, file } = host(t)
  mkdirSync(join(file('group-r1'), '..'), { recursive: true })
  writeFileSync(file('group-r1'), `${JSON.stringify({ seq: 1, text: 'kept' })}
`)
  assert.deepEqual(rt.ledger.range('group-r1', 1, 1).map(record => record.text), ['kept'])
  // A folder where the file was makes the next append fail on every platform.
  rmSync(file('group-r1'))
  mkdirSync(file('group-r1'))
  rt.ledger.append('group-r1', { seq: 1, text: 'lost' })
  await rt.ledger.flush('group-r1')
  assert.deepEqual(rt.ledger.range('group-r1', 1, 1).map(record => record.text), ['kept'])
})

test('a book with an id that is not a plain name gets a file name of its own', () => {
  assert.equal(bookFile('group-r1'), 'group-r1.jsonl')
  assert.match(bookFile('group-../x'), /^[0-9a-f]{32}\.jsonl$/)
  assert.notEqual(bookFile('group-../x'), bookFile('group-../y'))
})

test("a round's result names its rows; a result from before the ledger does not", () => {
  assert.deepEqual(relayRange('{"from":3,"to":9,"passed":[]}'), { from: 3, to: 9 })
  assert.equal(relayRange('{"replies":[],"passed":[]}'), undefined)
  assert.equal(relayRange('{"replies":[{"botId":"a","text":"cu'), undefined)
})

test('a §N§ handle prefix on a group_relay result still parses its range, replies, and compressed preview', () => {
  assert.deepEqual(relayRange('§38§ {"from":80,"anchor":"a1"}'), { from: 80, anchor: 'a1' })
  assert.deepEqual(relayRange('§1§  {"from":1,"to":9,"anchor":"a2"}'), { from: 1, to: 9, anchor: 'a2' })
  assert.equal(relayRange('§38§ {"replies":[],"passed":[]}'), undefined)
  // Arbitrary prose containing JSON must not be treated as a handle prefix.
  assert.equal(relayRange('Error: {"from":3,"to":9}'), undefined)
  assert.deepEqual(parseReplies('§7§ {"replies":[{"botId":"a","text":"hi"}],"passed":[]}'), {
    replies: [{ botId: 'a', text: 'hi' }],
    broken: false,
  })
  assert.equal(
    compressedRelayPreview('§7§ {"replies":[{"text":"hi"}]}\n\n[save-token #c123 compressed: 1,000 -> 200 bytes. expand: x]'),
    '{"replies":[{"text":"hi"}]}',
  )
})

// A window that only read a book takes over writing when the other host goes: what that
// host wrote meanwhile is read again before anything new is added.
test('a reader that takes over writing reads the book again first', async (t) => {
  const writer = host(t)
  writer.rt.ledger.append('group-r1', { seq: 1, text: 'one' })
  await writer.rt.ledger.flush()
  let reading = 'another dsh holds the team'
  const reader = host(t, { home: writer.home, readOnly: () => reading })
  assert.equal(reader.rt.ledger.lastSeq('group-r1'), 1)
  writer.rt.ledger.append('group-r1', { seq: 2, text: 'two' })
  await writer.rt.ledger.flush()
  reading = undefined
  reader.rt.ledger.append('group-r1', { seq: 3, text: 'three' })
  await reader.rt.ledger.flush()
  assert.deepEqual(reader.rt.ledger.records('group-r1').map(record => record.seq), [1, 2, 3])
  assert.deepEqual(parseBook(readFileSync(writer.file('group-r1'), 'utf8')).map(record => record.seq), [1, 2, 3])
})

test('a write that does not reach the disk is reported to whoever waits for it', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const { rt, home } = host(t)
  mkdirSync(join(home, 'ledger'), { recursive: true })
  chmodSync(join(home, 'ledger'), 0o500)
  try {
    rt.ledger.append('pair-a-b', { id: 'x', text: 'hello' })
    await assert.rejects(rt.ledger.written('pair-a-b'))
    // The queue goes on for the next record, and memory holds only what landed.
    await rt.ledger.flush('pair-a-b')
    assert.deepEqual(rt.ledger.records('pair-a-b'), [])
  } finally {
    chmodSync(join(home, 'ledger'), 0o700)
  }
  // Sent again, it is written again.
  rt.ledger.append('pair-a-b', { id: 'x', text: 'hello' })
  await rt.ledger.written('pair-a-b')
  assert.deepEqual(parseBook(readFileSync(join(home, 'ledger', 'pair-a-b.jsonl'), 'utf8')).map(record => record.id), ['x'])
})

test('prepend puts recovered records before existing ones and keeps concurrent appends in order', async (t) => {
  const writer = host(t)
  writer.rt.ledger.append('group-r1', { seq: 3, text: 'three' })
  writer.rt.ledger.append('group-r1', { seq: 4, text: 'four' })
  await writer.rt.ledger.flush('group-r1')

  const reader = host(t, { home: writer.home, readOnly: () => 'read only' })
  assert.deepEqual(reader.rt.ledger.records('group-r1').map(record => record.seq), [3, 4])

  // Prepend 1..2 and append 5 without awaiting between them.
  const added = writer.rt.ledger.prepend('group-r1', [{ seq: 2, text: 'two' }, { seq: 1, text: 'one' }, { seq: 3, text: 'dup' }])
  assert.equal(added, 2)
  writer.rt.ledger.append('group-r1', { seq: 5, text: 'five' })
  await writer.rt.ledger.flush('group-r1')

  assert.deepEqual(parseBook(readFileSync(writer.file('group-r1'), 'utf8')).map(record => [record.seq, record.text]), [
    [1, 'one'], [2, 'two'], [3, 'three'], [4, 'four'], [5, 'five'],
  ])
  assert.deepEqual(reader.rt.ledger.records('group-r1').map(record => record.seq), [1, 2, 3, 4, 5])
})

test('ledger.after uses indexed range and ledger.search applies filter before limit in reverse order', async (t) => {
  const { rt } = host(t)
  rt.ledger.append('group-r1', { seq: 1, text: 'alpha real match one' })
  rt.ledger.append('group-r1', { seq: 2, text: 'alpha real match two' })
  // Interleave 25 non-member (working) records with matching text AFTER real hits so an
  // unfiltered search capped at limit=20 would previously miss seq 1 and seq 2.
  for (let i = 3; i <= 27; i += 1) {
    rt.ledger.append('group-r1', { seq: i, kind: 'working', text: 'alpha working noise' })
  }
  rt.ledger.append('group-r1', { seq: 28, text: 'unrelated line' })
  await rt.ledger.flush('group-r1')

  // after() returns strictly records with seq > since (flooring float values).
  assert.deepEqual(rt.ledger.after('group-r1', 26).map(r => r.seq), [27, 28])
  assert.deepEqual(rt.ledger.after('group-r1', 26.9).map(r => r.seq), [27, 28])
  assert.deepEqual(rt.ledger.after('group-r1', 0).length, 28)

  // Filtered search skips all 25 working rows BEFORE applying the limit, returning newest first.
  const memberOnly = record => record.kind !== 'working'
  const hits = rt.ledger.search('group-r1', 'alpha', { filter: memberOnly, limit: 20 })
  assert.deepEqual(hits.map(r => r.seq), [2, 1])

  // Limit caps filtered matches early.
  const topOne = rt.ledger.search('group-r1', 'alpha', { filter: memberOnly, limit: 1 })
  assert.deepEqual(topOne.map(r => r.seq), [2])
})

test('ledger.isPersisted stays false until disk write lands and turns true on disk reload', async (t) => {
  const writer = host(t)
  const rec = { seq: 1, who: 'User', text: 'durable check', rpcId: 'rpc-1' }
  const genBefore = writer.rt.ledger.persistedGen('group-r1')
  writer.rt.ledger.append('group-r1', rec)
  assert.equal(writer.rt.ledger.isPersisted('group-r1', rec), false, 'in-flight append must not be marked persisted before disk write finishes')
  await writer.rt.ledger.written('group-r1')
  assert.equal(writer.rt.ledger.isPersisted('group-r1', rec), true, 'record becomes persisted once appendFile resolves')
  assert.ok(writer.rt.ledger.persistedGen('group-r1') > genBefore)

  const reloaded = host(t, { home: writer.home })
  const loaded = reloaded.rt.ledger.records('group-r1')
  assert.equal(loaded.length, 1)
  assert.equal(reloaded.rt.ledger.isPersisted('group-r1', loaded[0]), true, 'records loaded from disk must be marked persisted')

  const reader = host(t, { home: writer.home, readOnly: () => 'other host holds lock' })
  const roRec = { seq: 2, who: 'User', text: 'ro memory only', rpcId: 'rpc-ro' }
  reader.rt.ledger.append('group-r1', roRec)
  assert.equal(reader.rt.ledger.isPersisted('group-r1', roRec), false, 'read-only append never hits disk')
})

// A mergeRecords transform replaces the objects memory holds. A prepend queued behind it
// rewrites the whole book from what memory holds when its turn comes, so the prepended
// records stay at the head, the transformed ones keep their new identities, and nothing
// either of them covers is lost from memory or disk.
const leaseHost = (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-ledger-lease-'))
  const state = { leaseChecks: 0, failLease: false }
  const lease = Object.freeze({ epoch: 1, serial: 1, access: 'locked' })
  const rt = {
    home,
    readOnly: () => undefined,
    warn: () => {},
    teamWriteLease: () => {
      state.leaseChecks += 1
      return lease
    },
    assertTeamWriteLease: () => {
      if (state.failLease) throw Object.assign(new Error('lease lost'), { code: 'ELOCKLOST' })
    },
  }
  install(rt)
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  return { rt, home, state }
}

test('ledger.isPersisted answers known-unpersisted records before open(book) and write-lease checks', async (t) => {
  const { rt, state } = leaseHost(t)
  const first = { seq: 1, who: 'User', text: 'durable' }
  rt.ledger.append('group-r1', first)
  await rt.ledger.written('group-r1')
  const pending = { seq: 2, who: 'User', text: 'pending append' }
  rt.ledger.append('group-r1', pending)
  state.leaseChecks = 0
  assert.equal(rt.ledger.isPersisted('group-r1', pending), false, 'append is unpersisted until its write settles')
  assert.equal(state.leaseChecks, 0, 'the unpersisted short-circuit must not open the book or stat the lock')
  await rt.ledger.written('group-r1')
  state.leaseChecks = 0
  assert.equal(rt.ledger.isPersisted('group-r1', pending), true)
  assert.equal(state.leaseChecks, 1, 'a persisted probe resolves the write lease once through open(book)')
})

test('ledger.persistedSnapshot validates the book and lease once and checks records in O(1)', async (t) => {
  const { rt, state } = leaseHost(t)
  const records = Array.from({ length: 200 }, (_, i) => ({ seq: i + 1, who: 'User', text: `row-${i + 1}` }))
  for (const rec of records) rt.ledger.append('group-r1', rec)
  await rt.ledger.written('group-r1')
  rt.ledger.records('group-r1')
  state.leaseChecks = 0
  const snapshot = rt.ledger.persistedSnapshot('group-r1')
  assert.equal(state.leaseChecks, 1, 'snapshot resolves open(book)/write-lease once')
  assert.equal(records.every(rec => snapshot(rec)), true)
  assert.equal(state.leaseChecks, 1, 'per-record checks must not re-open the book or re-check the lock')
  assert.equal(snapshot({ seq: 1, who: 'User', text: 'different object' }), false, 'same seq with a different object is not persisted')
  assert.equal(snapshot(null), false)
  assert.equal(snapshot({ who: 'User', text: 'no seq' }), false)

  const unpersisted = { seq: 201, who: 'User', text: 'in flight' }
  rt.ledger.append('group-r1', unpersisted)
  state.leaseChecks = 0
  const beforeWrite = rt.ledger.persistedSnapshot('group-r1')
  assert.equal(beforeWrite(unpersisted), false, 'a record queued after the snapshot stays unpersisted until written')
  assert.equal(state.leaseChecks, 1)
  await rt.ledger.written('group-r1')
  state.leaseChecks = 0
  const afterWrite = rt.ledger.persistedSnapshot('group-r1')
  assert.equal(state.leaseChecks, 1)
  assert.equal(afterWrite(unpersisted), true, 'a fresh snapshot after the await observes the durable write')
  assert.equal(state.leaseChecks, 1)
})

test('ledger.persistedSnapshot and isPersisted reject pendingImport and non-member records', (t) => {
  const { rt, state } = leaseHost(t)
  rt.ledger.importer('pair-', () => [{ seq: 1, who: 'User', text: 'from before' }])
  state.failLease = true
  const entry = rt.ledger.open('pair-r1')
  assert.notEqual(entry.pendingImport, undefined, 'lease failure leaves the import pending')
  const imported = entry.records[0]
  const snapshot = rt.ledger.persistedSnapshot('pair-r1')
  state.leaseChecks = 0
  assert.equal(snapshot(imported), false)
  assert.equal(snapshot({ seq: 1, who: 'User', text: 'from before' }), false)
  assert.equal(state.leaseChecks, 0, 'pendingImport snapshot answers from memory')
  assert.equal(rt.ledger.isPersisted('pair-r1', { seq: 1, who: 'User', text: 'other' }), false)
})

test('mergeRecords followed synchronously by prepend keeps prepended, transformed, and untouched records in order', async (t) => {
  const { rt, file } = host(t)
  rt.ledger.append('group-r1', { seq: 3, text: 'base secret' })
  rt.ledger.append('group-r1', { seq: 4, text: 'base plain' })
  await rt.ledger.flush('group-r1')

  const scrub = line => (line.text?.includes('secret') ? { ...line, text: line.text.replaceAll('secret', '[redacted]') } : line)
  const merged = rt.ledger.mergeRecords('group-r1', [], scrub)
  assert.equal(rt.ledger.prepend('group-r1', [{ seq: 1, text: 'early one' }, { seq: 2, text: 'early two' }]), 2)
  rt.ledger.append('group-r1', { seq: 5, text: 'after secret' })
  assert.equal(await merged, true)
  await rt.ledger.flush('group-r1')

  const expected = [[1, 'early one'], [2, 'early two'], [3, 'base [redacted]'], [4, 'base plain'], [5, 'after secret']]
  assert.deepEqual(rt.ledger.records('group-r1').map(record => [record.seq, record.text]), expected)
  assert.deepEqual(parseBook(readFileSync(file('group-r1'), 'utf8')).map(record => [record.seq, record.text]), expected)
  assert.deepEqual(rt.ledger.range('group-r1', 1, 5).map(record => record.seq), [1, 2, 3, 4, 5])
  assert.deepEqual(rt.ledger.range('group-r1', 3, 4).map(record => record.text), ['base [redacted]', 'base plain'])
  assert.equal(rt.ledger.record('group-r1', 1).text, 'early one')
  assert.equal(rt.ledger.record('group-r1', 5).text, 'after secret')
})

// A merge queued behind a prepend reads live memory: what the prepend added is already
// written by the prepend's own rewrite, so the merge covers it too, transforming it like
// everything else, without writing anything twice.
test('prepend followed synchronously by mergeRecords transforms everything exactly once', async (t) => {
  const { rt, file } = host(t)
  rt.ledger.append('group-r1', { seq: 3, text: 'base secret' })
  rt.ledger.append('group-r1', { seq: 4, text: 'base plain' })
  await rt.ledger.flush('group-r1')

  const scrub = line => (line.text?.includes('secret') ? { ...line, text: line.text.replaceAll('secret', '[redacted]') } : line)
  assert.equal(rt.ledger.prepend('group-r1', [{ seq: 1, text: 'early secret' }]), 1)
  const merged = rt.ledger.mergeRecords('group-r1', [], scrub)
  rt.ledger.append('group-r1', { seq: 5, text: 'after secret' })
  assert.equal(await merged, true)
  await rt.ledger.flush('group-r1')

  const expected = [[1, 'early [redacted]'], [3, 'base [redacted]'], [4, 'base plain'], [5, 'after secret']]
  assert.deepEqual(rt.ledger.records('group-r1').map(record => [record.seq, record.text]), expected)
  assert.deepEqual(parseBook(readFileSync(file('group-r1'), 'utf8')).map(record => [record.seq, record.text]), expected)
  assert.deepEqual(rt.ledger.range('group-r1', 1, 5).map(record => record.seq), [1, 3, 4, 5])
})

// Two overlapping merges: the second covers what the first committed, transforms and all,
// so both transforms compose and an append interleaved between them survives once.
test('two overlapping mergeRecords transforms compose without dropping records', async (t) => {
  const { rt, file } = host(t)
  rt.ledger.append('pair-a-b', { seq: 3, id: 'c3', text: 'vault-value secret token' })
  rt.ledger.append('pair-a-b', { seq: 4, id: 'c4', text: 'plain' })
  await rt.ledger.flush('pair-a-b')

  const redact = record => ({ ...record, text: record.text?.replaceAll('secret', '[redacted]') })
  const maskVault = record => ({ ...record, text: record.text?.replaceAll('vault-value', '[vault]') })
  const m1 = rt.ledger.mergeRecords('pair-a-b', [{ id: 'legacy', seq: 1, text: 'legacy secret token vault-value' }], redact)
  rt.ledger.append('pair-a-b', { seq: 5, id: 'c5', text: 'c5 secret token vault-value' })
  const m2 = rt.ledger.mergeRecords('pair-a-b', [], maskVault)
  rt.ledger.append('pair-a-b', { seq: 6, id: 'c6', text: 'c6 secret token vault-value' })
  assert.equal(await m1, true)
  assert.equal(await m2, true)
  await rt.ledger.flush('pair-a-b')

  // c5, appended after m1's call, is written by its own append: m1 leaves it alone, and
  // m2 — called after it — covers and transforms it exactly once. c6, appended after both
  // calls, stays verbatim at the tail.
  const expected = [
    ['legacy', 'legacy [redacted] token [vault]'],
    ['c3', '[vault] [redacted] token'],
    ['c4', 'plain'],
    ['c5', 'c5 secret token [vault]'],
    ['c6', 'c6 secret token vault-value'],
  ]
  assert.deepEqual(rt.ledger.records('pair-a-b').map(record => [record.id, record.text]), expected)
  assert.deepEqual(parseBook(readFileSync(file('pair-a-b'), 'utf8')).map(record => [record.id, record.text]), expected)
  assert.deepEqual(rt.ledger.range('pair-a-b', 1, 6).map(record => record.seq), [1, 3, 4, 5, 6])
})

// An append that fails to write rolls itself out of memory before the queued rewrite
// runs, so neither the rewrite nor anything after it brings the lost record back.
test('an append failing ahead of mergeRecords is not resurrected by the merge', async (t) => {
  const { rt, file } = host(t)
  rt.ledger.append('pair-a-b', { seq: 1, id: 'c1', text: 'one' })
  await rt.ledger.flush('pair-a-b')

  let failWrites = true
  const restore = patch('open', original => async (path, flags, ...args) => {
    if (failWrites && String(path) === file('pair-a-b') && (flags === 'r+' || flags === 'wx+')) {
      throw new Error('injected write failure')
    }
    return original(path, flags, ...args)
  })
  try {
    rt.ledger.append('pair-a-b', { seq: 2, id: 'bad', text: 'lost' })
    const badWrite = rt.ledger.written('pair-a-b')
    const merged = rt.ledger.mergeRecords('pair-a-b', [], record => ({ ...record, marked: true }))
    rt.ledger.append('pair-a-b', { seq: 3, id: 'c3', text: 'three' })
    await assert.rejects(badWrite)
    failWrites = false
    assert.equal(await merged, true)
    await rt.ledger.flush('pair-a-b')
  } finally {
    failWrites = false
    restore()
  }

  const expected = [['c1', 'one'], ['c3', 'three']]
  assert.deepEqual(rt.ledger.records('pair-a-b').map(record => [record.id, record.text]), expected)
  assert.deepEqual(parseBook(readFileSync(file('pair-a-b'), 'utf8')).map(record => [record.id, record.text]), expected)
  assert.deepEqual(rt.ledger.range('pair-a-b', 1, 3).map(record => record.seq), [1, 3])
  assert.equal(rt.ledger.record('pair-a-b', 2), undefined)
})

test('an append failing behind mergeRecords rolls back out of the committed memory', async (t) => {
  const { rt, file } = host(t)
  rt.ledger.append('pair-a-b', { seq: 1, id: 'c1', text: 'one' })
  await rt.ledger.flush('pair-a-b')

  let failWrites = true
  const restore = patch('open', original => async (path, flags, ...args) => {
    if (failWrites && String(path) === file('pair-a-b') && (flags === 'r+' || flags === 'wx+')) {
      throw new Error('injected write failure')
    }
    return original(path, flags, ...args)
  })
  try {
    const merged = rt.ledger.mergeRecords('pair-a-b', [], record => ({ ...record, marked: true }))
    rt.ledger.append('pair-a-b', { seq: 2, id: 'bad', text: 'lost' })
    const badWrite = rt.ledger.written('pair-a-b')
    assert.equal(await merged, true)
    await assert.rejects(badWrite)
    failWrites = false
    rt.ledger.append('pair-a-b', { seq: 3, id: 'c3', text: 'three' })
    await rt.ledger.flush('pair-a-b')
  } finally {
    failWrites = false
    restore()
  }

  const expected = [['c1', 'one'], ['c3', 'three']]
  assert.deepEqual(rt.ledger.records('pair-a-b').map(record => [record.id, record.text]), expected)
  assert.deepEqual(parseBook(readFileSync(file('pair-a-b'), 'utf8')).map(record => [record.id, record.text]), expected)
  assert.equal(rt.ledger.record('pair-a-b', 2), undefined)
})

// After a crash or power loss, a renamed file whose data never reached the disk can come
// back empty (#2238): every whole-book rewrite flushes its temp file before the rename.
test('the prepend rewrite flushes its temp file before the rename', async (t) => {
  const { rt, file } = host(t)
  rt.ledger.append('group-r1', { seq: 3, text: 'three' })
  await rt.ledger.flush('group-r1')

  const writes = []
  const restore = patch('writeFile', original => async (path, data, options) => {
    const result = await original(path, data, options)
    if (String(path).startsWith(`${file('group-r1')}.`) && String(path).endsWith('.tmp')) {
      writes.push(typeof options === 'object' && options?.flush === true)
    }
    return result
  })
  try {
    assert.equal(rt.ledger.prepend('group-r1', [{ seq: 1, text: 'one' }]), 1)
    await rt.ledger.flush('group-r1')
  } finally {
    restore()
  }
  assert.deepEqual(writes, [true])
  assert.deepEqual(parseBook(readFileSync(file('group-r1'), 'utf8')).map(record => record.seq), [1, 3])
})

test('the mergeRecords rewrite flushes its temp file before the rename', async (t) => {
  const { rt, file } = host(t)
  rt.ledger.append('pair-a-b', { seq: 1, id: 'c1', text: 'secret' })
  await rt.ledger.flush('pair-a-b')

  const writes = []
  const restore = patch('writeFile', original => async (path, data, options) => {
    const result = await original(path, data, options)
    if (String(path).startsWith(`${file('pair-a-b')}.`) && String(path).endsWith('.tmp')) {
      writes.push(typeof options === 'object' && options?.flush === true)
    }
    return result
  })
  try {
    assert.equal(await rt.ledger.mergeRecords('pair-a-b', [], record => ({ ...record, text: 'scrubbed' })), true)
    await rt.ledger.flush('pair-a-b')
  } finally {
    restore()
  }
  assert.deepEqual(writes, [true])
  assert.deepEqual(parseBook(readFileSync(file('pair-a-b'), 'utf8')).map(record => record.text), ['scrubbed'])
})

test('the first import of a book flushes its temp file before publishing it', async (t) => {
  const { rt, file } = host(t)
  rt.ledger.importer('legacy-', () => [{ seq: 1, text: 'from before' }])

  const writes = []
  const restore = patch('writeFile', original => async (path, data, options) => {
    const result = await original(path, data, options)
    if (String(path).endsWith('.tmp')) writes.push(typeof options === 'object' && options?.flush === true)
    return result
  })
  try {
    const entry = await rt.ledger.openAsync('legacy-r1')
    assert.deepEqual(entry.records.map(record => record.text), ['from before'])
  } finally {
    restore()
  }
  assert.deepEqual(writes, [true])
  assert.deepEqual(parseBook(readFileSync(file('legacy-r1'), 'utf8')).map(record => record.text), ['from before'])
})

test('the first import of a book through a synchronous open flushes its temp file before publishing it', (t) => {
  const { rt, file } = host(t)
  rt.ledger.importer('pair-', () => [{ seq: 1, id: 'imp-1', text: 'from before' }])

  const writes = []
  const original = fs.writeFileSync
  fs.writeFileSync = function (path, data, options) {
    if (String(path).endsWith('.tmp')) writes.push(typeof options === 'object' && options?.flush === true)
    return original.call(this, path, data, options)
  }
  syncBuiltinESMExports()
  t.after(() => {
    fs.writeFileSync = original
    syncBuiltinESMExports()
  })
  assert.deepEqual(rt.ledger.records('pair-r1').map(record => record.id), ['imp-1'])
  assert.deepEqual(writes, [true])
  assert.deepEqual(parseBook(readFileSync(file('pair-r1'), 'utf8')).map(record => record.id), ['imp-1'])
})

// A merge on a cold book whose file does not exist yet leaves the cache empty while its
// temp file is written. A synchronous open() in that window runs the importer, creates
// the file and caches the imported records. The merge must re-read its coverage against
// that cache entry instead of overwriting the import and doubling it in memory.
test('a merge racing a cold open import of the same record dedupes instead of doubling', async (t) => {
  const { rt, file } = host(t)
  rt.ledger.importer('pair-', () => [{ id: 'e1', text: 'imported' }])

  let entered
  let unblock
  const atWrite = new Promise(resolve => { entered = resolve })
  const gate = new Promise(resolve => { unblock = resolve })
  let paused = false
  const restore = patch('writeFile', original => async (path, ...args) => {
    if (!paused && String(path).startsWith(`${file('pair-a-b')}.`) && String(path).endsWith('.tmp')) {
      paused = true
      entered()
      await gate
    }
    return original(path, ...args)
  })
  try {
    const merging = rt.ledger.mergeRecords('pair-a-b', [{ id: 'e1', text: 'merged' }])
    await atWrite
    // The file does not exist yet: this open() imports and publishes it while the merge
    // is paused inside its temp-file write.
    rt.ledger.open('pair-a-b')
    assert.equal(existsSync(file('pair-a-b')), true)
    unblock()
    assert.equal(await merging, true)
    await rt.ledger.flush('pair-a-b')
  } finally {
    unblock()
    restore()
  }
  assert.deepEqual(rt.ledger.records('pair-a-b').map(record => record.id), ['e1'])
  assert.deepEqual(parseBook(readFileSync(file('pair-a-b'), 'utf8')).map(record => record.id), ['e1'])
})

test('a merge racing a cold open import of a different record keeps both the import and the incoming record', async (t) => {
  const { rt, file } = host(t)
  rt.ledger.importer('pair-', () => [{ id: 'imp-only', text: 'imported' }])

  let entered
  let unblock
  const atWrite = new Promise(resolve => { entered = resolve })
  const gate = new Promise(resolve => { unblock = resolve })
  let paused = false
  const restore = patch('writeFile', original => async (path, ...args) => {
    if (!paused && String(path).startsWith(`${file('pair-a-b')}.`) && String(path).endsWith('.tmp')) {
      paused = true
      entered()
      await gate
    }
    return original(path, ...args)
  })
  try {
    const merging = rt.ledger.mergeRecords('pair-a-b', [{ id: 'incoming-1', text: 'incoming' }])
    await atWrite
    rt.ledger.open('pair-a-b')
    unblock()
    assert.equal(await merging, true)
    await rt.ledger.flush('pair-a-b')
  } finally {
    unblock()
    restore()
  }
  const expected = ['incoming-1', 'imp-only']
  assert.deepEqual(rt.ledger.records('pair-a-b').map(record => record.id), expected)
  assert.deepEqual(parseBook(readFileSync(file('pair-a-b'), 'utf8')).map(record => record.id), expected)
})

// A read-only flap can re-read the book while a merge is paused in its temp-file write
// (the entry a rewrite committed holds a stale ino, so the re-read replaces the cache
// entry with freshly parsed objects the positional commit cannot match). The merge must
// fail instead of doubling the book or leaking un-transformed records next to scrubbed ones.
test('a merge whose cache entry is replaced by a read-only flap re-read fails instead of doubling or leaking', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-ledger-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  let locking
  const rt = { home, readOnly: () => locking, warn: () => {} }
  install(rt)
  const file = book => join(home, 'ledger', bookFile(book))

  rt.ledger.append('pair-a-b', { seq: 1, id: 'c1', text: 'secret' })
  await rt.ledger.flush('pair-a-b')
  // A first rewrite leaves the cached entry with a stale ino, so a read-only open below
  // re-reads the file and replaces the cache entry.
  assert.equal(await rt.ledger.mergeRecords('pair-a-b', [], record => ({ ...record })), true)

  let entered
  let unblock
  const atWrite = new Promise(resolve => { entered = resolve })
  const gate = new Promise(resolve => { unblock = resolve })
  let paused = false
  const restore = patch('writeFile', original => async (path, ...args) => {
    if (!paused && String(path).startsWith(`${file('pair-a-b')}.`) && String(path).endsWith('.tmp')) {
      paused = true
      entered()
      await gate
    }
    return original(path, ...args)
  })
  try {
    const scrub = record => ({ ...record, text: record.text.replaceAll('secret', '[redacted]') })
    const merging = rt.ledger.mergeRecords('pair-a-b', [], scrub)
    await atWrite
    locking = 'another dsh holds the team'
    rt.ledger.open('pair-a-b')
    locking = undefined
    rt.ledger.open('pair-a-b')
    unblock()
    assert.equal(await merging, false)
    await rt.ledger.flush('pair-a-b')
  } finally {
    unblock()
    restore()
  }
  const expected = [['c1', 'secret']]
  assert.deepEqual(rt.ledger.records('pair-a-b').map(record => [record.id, record.text]), expected)
  assert.deepEqual(parseBook(readFileSync(file('pair-a-b'), 'utf8')).map(record => [record.id, record.text]), expected)
})
