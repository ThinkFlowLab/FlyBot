// Boundary coverage for tail-truncated v4 session logs (#4118): partial zstd
// frames, crash points inside an open turn/step or tool call, in-place backups,
// host quarantine guidance, and the fail-closed cases that must stay parse errors.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { test } from 'node:test'
import { constants as zlibConstants, zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { createAssistantMessage, createDeveloperMessage, createSystemMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { sessionFormatCatalog as format } from '@deepseek-ai/dsh-session-format-catalog'
import { releasedV4SessionFormatCodec } from '@deepseek-ai/dsh-session-format-v3-to-v4'
import { decompressZstdFrames, findMalformedToolHistory, inspectSessionLogFile, parseSessionLogBuffer, planSessionLogRepair } from '../src/host/session-log-repair.js'
import { checkSessionLog, repairSessionDetailed } from '../bin/repair-session.mjs'
import { install as installRecovery } from '../src/host/session-recovery.js'
import { buildSessionRecoveryCommands } from '../src/shared/session-corruption.js'

function zstdFrame(text) {
  return zstdCompressSync(Buffer.from(text, 'utf8'), {
    params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 },
  })
}

function headerFor(dir, id) {
  return { version: 4, id, createdAt: 1, cwd: dir, isSeeded: false, delegationDepth: 0 }
}

function encodeHeaderLine(header) {
  return `${JSON.stringify(releasedV4SessionFormatCodec.encodeHeader(header, 0))}\n`
}

function encodeRow(row) {
  return `${JSON.stringify(releasedV4SessionFormatCodec.encodeEvent(row))}\n`
}

function framesFor(header, rows) {
  return [zstdFrame(encodeHeaderLine(header)), ...rows.map(row => zstdFrame(encodeRow(row)))]
}

function userRow(seq, text, time) {
  return {
    seq,
    type: 'user/message',
    time,
    surfaceOp: 'append',
    data: createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }),
  }
}

function baseRows() {
  return [
    { seq: 0, type: 'turn/start', time: 1, data: { turn: 1 } },
    { seq: 1, type: 'step/start', time: 2, data: { turn: 1, step: 1 } },
    userRow(2, 'hi', 3),
    { seq: 3, type: 'step/end', time: 4, data: { turn: 1, step: 1 } },
    { seq: 4, type: 'turn/end', time: 5, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
}

function assistantCalls(calls) {
  return createAssistantMessage({
    content: calls.map(({ id, name, args }) => ({ type: 'tool-call', id, name, arguments: args })),
    source: { provider: 'mock', model: 'm' },
  })
}

const isRawZstdError = error => typeof error?.code === 'string'
  && (error.code.startsWith('ZSTD_error_') || error.code.startsWith('ERR_ZSTD_') || error.code === 'Z_BUF_ERROR' || error.code === 'Z_DATA_ERROR')

function rehomeRows() {
  const closedAssistant = assistantCalls([{ id: 'call_rehome', name: 'inspect_status', args: '{"target":"prod"}' }])
  const openAssistant = assistantCalls([{ id: 'call_open', name: 'bash', args: '{"command":"pwd"}' }])
  return [
    { seq: 0, type: 'turn/start', time: 1, data: { turn: 1 } },
    { seq: 1, type: 'step/start', time: 2, data: { turn: 1, step: 1 } },
    userRow(2, 'write report', 3),
    { seq: 3, type: 'assistant/message', time: 4, surfaceOp: 'append', data: { turn: 1, step: 1, message: closedAssistant, stream: [] } },
    { seq: 4, type: 'tool/call', time: 5, data: { turn: 1, step: 1, callId: 'call_rehome', name: 'inspect_status', arguments: '{"target":"prod"}' } },
    { seq: 5, type: 'step/end', time: 6, data: { turn: 1, step: 1 } },
    { seq: 6, type: 'turn/end', time: 7, data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } } },
    {
      seq: 7,
      type: 'tool/result',
      time: 8,
      surfaceOp: 'append',
      sourceEventSeqs: [4],
      data: {
        turn: 1,
        step: 1,
        message: {
          id: 'real-tool-res-1',
          role: 'tool',
          toolCallId: 'call_rehome',
          isError: false,
          source: { kind: 'tool', callId: 'call_rehome' },
          content: [{ type: 'text', text: 'REAL_LATE_OUTPUT' }],
        },
      },
    },
    { seq: 8, type: 'turn/start', time: 9, data: { turn: 2 } },
    { seq: 9, type: 'step/start', time: 10, data: { turn: 2, step: 1 } },
    userRow(10, 'run pwd', 11),
    { seq: 11, type: 'assistant/message', time: 12, surfaceOp: 'append', data: { turn: 2, step: 1, message: openAssistant, stream: [] } },
    { seq: 12, type: 'tool/call', time: 13, data: { turn: 2, step: 1, callId: 'call_open', name: 'bash', arguments: '{"command":"pwd"}' } },
  ]
}

function closedUnresolvedRows() {
  const closedAssistant = assistantCalls([{ id: 'call_closed', name: 'inspect_status', args: '{"target":"prod"}' }])
  const openAssistant = assistantCalls([{ id: 'call_open', name: 'bash', args: '{"command":"pwd"}' }])
  return [
    { seq: 0, type: 'turn/start', time: 1, data: { turn: 1 } },
    { seq: 1, type: 'step/start', time: 2, data: { turn: 1, step: 1 } },
    userRow(2, 'run closed tool', 3),
    { seq: 3, type: 'assistant/message', time: 4, surfaceOp: 'append', data: { turn: 1, step: 1, message: closedAssistant, stream: [] } },
    { seq: 4, type: 'tool/call', time: 5, data: { turn: 1, step: 1, callId: 'call_closed', name: 'inspect_status', arguments: '{"target":"prod"}' } },
    { seq: 5, type: 'step/end', time: 6, data: { turn: 1, step: 1 } },
    { seq: 6, type: 'turn/end', time: 7, data: { turn: 1, reason: { kind: 'max-tokens' } } },
    { seq: 7, type: 'turn/start', time: 8, data: { turn: 2 } },
    { seq: 8, type: 'step/start', time: 9, data: { turn: 2, step: 1 } },
    userRow(9, 'run pwd', 10),
    { seq: 10, type: 'assistant/message', time: 11, surfaceOp: 'append', data: { turn: 2, step: 1, message: openAssistant, stream: [] } },
    { seq: 11, type: 'tool/call', time: 12, data: { turn: 2, step: 1, callId: 'call_open', name: 'bash', arguments: '{"command":"pwd"}' } },
  ]
}

function corruptPayloadByte(frame) {
  const bad = Buffer.from(frame)
  const descriptor = bad[4]
  const singleSegment = (descriptor & 0x20) !== 0
  const fcsFlag = (descriptor >>> 6) & 0x03
  const dictIdBytes = [0, 1, 2, 4][descriptor & 0x03]
  const fcsBytes = fcsFlag === 0 ? (singleSegment ? 1 : 0) : (1 << fcsFlag)
  const payloadStart = 5 + (singleSegment ? 0 : 1) + dictIdBytes + fcsBytes + 3
  assert.ok(payloadStart < bad.length, 'test frame must carry a block payload')
  bad[payloadStart] ^= 0xff
  return bad
}

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-4118-edge-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function strictRestore(header, rows) {
  const reader = format.createRestore(header, { recovery: 'strict', validation: 'current' })
  for (const row of rows) reader.decodeRow(format.encodeCurrentEvent(row))
  reader.finish()
}

async function assertRepairedPrefix(dir, corruptPath, rows, { tailCode, compressed = true } = {}) {
  const parsed = parseSessionLogBuffer(readFileSync(corruptPath))
  assert.equal(parsed.events.length, rows.length)
  assert.equal(parsed.frameCount, compressed ? 1 + rows.length : 0)
  assert.ok(parsed.frameIssues.some(issue => issue.code === tailCode), JSON.stringify(parsed.frameIssues))

  const inspected = await inspectSessionLogFile(corruptPath)
  assert.equal(inspected.status, 'repairable')
  assert.equal(inspected.repaired, true)
  assert.equal(inspected.strategy, 'truncate-corrupt-tail')
  assert.equal(inspected.eventCount, rows.length)
  assert.ok(inspected.violations.some(v => v.code === tailCode))

  const checked = checkSessionLog(corruptPath)
  assert.equal(checked.valid, false)
  assert.equal(checked.status, 'repairable')
  assert.equal(checked.repairable, true)
  assert.equal(checked.strategy, 'truncate-corrupt-tail')
  assert.equal(checked.eventCount, rows.length)
  assert.ok(checked.violations.some(v => v.code === tailCode))

  const repairedPath = join(dir, `${basename(corruptPath)}.repaired`)
  const repair = repairSessionDetailed(corruptPath, repairedPath)
  assert.equal(repair.repaired, true)
  assert.equal(repair.status, 'repaired')
  assert.equal(repair.eventCountAfter, rows.length)

  const verified = checkSessionLog(repairedPath)
  assert.equal(verified.valid, true)
  assert.equal(verified.status, 'ok')
  assert.equal(verified.eventCount, rows.length)

  const repaired = parseSessionLogBuffer(readFileSync(repairedPath))
  assert.equal(repaired.frameIssues.length, 0)
  assert.deepEqual(repaired.events.map(event => event.type), rows.map(row => row.type))
  assert.deepEqual(repaired.events.map(event => event.seq), rows.map(row => row.seq))
  strictRestore(repaired.header, repaired.events)
  return { inspected, checked, repair, repaired }
}

test('half frames, cut checksums and cut block headers at the tail are all dropped while the prefix repairs', async (t) => {
  const dir = tempDir(t)
  const rows = baseRows()
  const frames = framesFor(headerFor(dir, 's-4118-truncated'), rows)
  const tail = zstdFrame(encodeRow({ seq: 5, type: 'turn/start', time: 6, data: { turn: 2 } }))
  const cuts = [
    ['half-frame', tail.subarray(0, Math.floor(tail.length / 2))],
    ['cut-checksum', tail.subarray(0, tail.length - 1)],
    ['cut-frame-header', tail.subarray(0, 6)],
  ]
  for (const [name, cut] of cuts) {
    const path = join(dir, `${name}.v4.jsonl.zstd`)
    writeFileSync(path, Buffer.concat([...frames, cut]))
    const { inspected } = await assertRepairedPrefix(dir, path, rows, { tailCode: 'zstd-tail-corrupt' })
    const tailIssue = inspected.violations.find(v => v.code === 'zstd-tail-corrupt')
    assert.match(tailIssue.message, /byte \d+ \(\d+ byte\(s\)\)/)
  }
})

test('a crash inside an open turn or step keeps the readable prefix and passes strict DSH restore', async (t) => {
  const dir = tempDir(t)
  const complete = baseRows()
  const openStep = [
    ...complete,
    { seq: 5, type: 'turn/start', time: 6, data: { turn: 2 } },
    { seq: 6, type: 'step/start', time: 7, data: { turn: 2, step: 1 } },
  ]
  for (const [name, rows] of [['open-step', openStep], ['open-turn', [...complete, { seq: 5, type: 'turn/start', time: 6, data: { turn: 2 } }]]]) {
    const path = join(dir, `${name}.v4.jsonl.zstd`)
    writeFileSync(path, Buffer.concat([...framesFor(headerFor(dir, `s-4118-${name}`), rows), Buffer.from([0x00, 0x01, 0x02, 0x03])]))
    await assertRepairedPrefix(dir, path, rows, { tailCode: 'zstd-tail-corrupt' })
  }
})

test('an open tool call left by a crash between tool/call and tool/result still repairs and validates', async (t) => {
  const dir = tempDir(t)
  const args = '{"command":"pwd"}'
  const assistant = createAssistantMessage({
    content: [{ type: 'tool-call', id: 'call_open', name: 'bash', arguments: args }],
    source: { provider: 'mock', model: 'm' },
  })
  const rows = [
    ...baseRows(),
    { seq: 5, type: 'turn/start', time: 6, data: { turn: 2 } },
    { seq: 6, type: 'step/start', time: 7, data: { turn: 2, step: 1 } },
    userRow(7, 'run pwd', 8),
    { seq: 8, type: 'assistant/message', time: 9, surfaceOp: 'append', data: { turn: 2, step: 1, message: assistant, stream: [] } },
    { seq: 9, type: 'tool/call', time: 10, data: { turn: 2, step: 1, callId: 'call_open', name: 'bash', arguments: args } },
  ]
  const path = join(dir, 'open-tool-call.v4.jsonl.zstd')
  const tail = zstdFrame(encodeRow({ seq: 10, type: 'turn/start', time: 11, data: { turn: 3 } }))
  writeFileSync(path, Buffer.concat([...framesFor(headerFor(dir, 's-4118-tool-call'), rows), tail.subarray(0, tail.length - 2)]))
  await assertRepairedPrefix(dir, path, rows, { tailCode: 'zstd-tail-corrupt' })
})

test('in-place repair writes a byte-identical backup before replacing the corrupt log', (t) => {
  const dir = tempDir(t)
  const rows = baseRows()
  const path = join(dir, 'in-place.v4.jsonl.zstd')
  const original = Buffer.concat([...framesFor(headerFor(dir, 's-4118-in-place'), rows), Buffer.from([0x00, 0x01, 0x02, 0x03])])
  writeFileSync(path, original)

  const repair = repairSessionDetailed(path, undefined, { inPlace: true })
  assert.equal(repair.repaired, true)
  assert.equal(repair.outputPath, path)
  assert.ok(repair.backupPath !== undefined && existsSync(repair.backupPath))
  assert.match(basename(repair.backupPath), /\.corrupt-\d{8}T\d{6}Z(?:-\d+)?\.bak$/)
  assert.deepEqual(readFileSync(repair.backupPath), original)

  const checked = checkSessionLog(path)
  assert.equal(checked.valid, true)
  assert.equal(checked.status, 'ok')
  assert.equal(checked.eventCount, rows.length)
  assert.deepEqual(readdirSync(dir).filter(name => name.endsWith('.tmp')), [])
})

test('session-recovery quarantines tail damage as repairable with the offline recovery command', async (t) => {
  const dir = tempDir(t)
  const rows = baseRows()
  const path = join(dir, 'recovery.v4.jsonl.zstd')
  const bytes = Buffer.concat([...framesFor(headerFor(dir, 's-4118-recovery'), rows), Buffer.from([0x00, 0x01, 0x02, 0x03])])
  writeFileSync(path, bytes)
  const warnings = []
  const rt = { ctx: { effect: () => () => {}, get: () => undefined }, warn: message => warnings.push(message) }
  installRecovery(rt)

  const error = new Error(`session "s-4118-recovery": stored log is corrupt: invalid frame magic (raw log: ${path})`)
  const record = await rt.noteCorruptSession('s-4118-recovery', error)
  assert.equal(record.status, 'repairable')
  assert.equal(record.repairable, true)
  assert.equal(record.logPath, path)
  assert.ok(record.violations.some(v => v.code === 'zstd-tail-corrupt'))
  const expectedCommands = buildSessionRecoveryCommands(path, { platform: process.platform })
  assert.equal(record.checkCommand, expectedCommands.checkCommand)
  assert.equal(record.repairCommand, expectedCommands.repairCommand)
  assert.equal(record.recoveryCommand, expectedCommands.recoveryCommand)
  assert.ok(record.guidance.includes(expectedCommands.repairCommand))
  assert.ok(record.guidance.includes(expectedCommands.checkCommand))
  assert.match(record.guidance, /ds-bot repair-session --in-place/)
  assert.match(record.guidance, /ds-bot repair-session --check/)
  assert.doesNotMatch(record.guidance, /unrepairable/i)
  assert.equal(warnings.length, 1)
  assert.equal(rt.corruptSessionOf('s-4118-recovery'), record)
  assert.deepEqual(readFileSync(path), bytes, 'host quarantine must never mutate the corrupt log')

  const decorated = await rt.decorateCorruptSessionError('s-4118-recovery', error)
  assert.equal(decorated.corruptSession?.repairable, true)
  assert.ok(decorated.message.includes('ds-bot repair-session'))
  assert.equal(warnings.length, 1, 'a second attempt must not repeat the quarantine warning')
})

test('fail-closed boundaries: empty file, corrupt header frame, no complete events and middle bad records stay parse errors', async (t) => {
  const dir = tempDir(t)
  const rows = baseRows()
  const frames = framesFor(headerFor(dir, 's-4118-fail-closed'), rows)
  const cases = [
    ['empty', Buffer.alloc(0)],
    ['bad-header-magic', Buffer.concat([Buffer.from([0x00, 0x01, 0x02, 0x03]), ...frames.slice(1)])],
    ['corrupt-header-payload', Buffer.concat([corruptPayloadByte(frames[0]), ...frames.slice(1)])],
    ['header-then-garbage', Buffer.concat([frames[0], Buffer.from([0x00, 0x01, 0x02, 0x03])])],
    ['header-then-partial-only', Buffer.concat([frames[0], zstdFrame('{"seq":0,"type":"turn/start"'), Buffer.from([0x00, 0x01, 0x02, 0x03])])],
  ]
  for (const [name, bytes] of cases) {
    const path = join(dir, `${name}.v4.jsonl.zstd`)
    writeFileSync(path, bytes)
    const inspected = await inspectSessionLogFile(path)
    assert.equal(inspected.status, 'parse-error', name)
    assert.equal(inspected.repaired, false, name)
    const checked = checkSessionLog(path)
    assert.equal(checked.status, 'parse-error', name)
    assert.equal(checked.repairable, false, name)
  }

  const mixed = Buffer.concat([frames[0], zstdFrame('{"seq":0,"type":"user/message","time":1,"data":{}}\nnot-json\n'), ...frames.slice(1)])
  const mixedPath = join(dir, 'middle-invalid-json.v4.jsonl.zstd')
  writeFileSync(mixedPath, mixed)
  assert.throws(() => parseSessionLogBuffer(readFileSync(mixedPath)), /unparsable JSON at event row 1/)
  assert.equal((await inspectSessionLogFile(mixedPath)).status, 'parse-error')

  const notSession = join(dir, 'not-session.v4.jsonl')
  writeFileSync(notSession, '{"type":"settings","version":4}\n')
  assert.equal((await inspectSessionLogFile(notSession)).status, 'parse-error')
  const badHeader = join(dir, 'bad-header.v4.jsonl')
  writeFileSync(badHeader, 'not-json\n')
  assert.equal((await inspectSessionLogFile(badHeader)).status, 'parse-error')
})

test('a plain JSONL log with an unterminated last record keeps the complete prefix', async (t) => {
  const dir = tempDir(t)
  const rows = baseRows()
  const header = headerFor(dir, 's-4118-plain')
  const path = join(dir, 'plain.v4.jsonl')
  const complete = `${encodeHeaderLine(header)}${rows.map(encodeRow).join('')}`
  writeFileSync(path, `${complete}{"seq":5,"type":"turn/start"`)

  const parsed = parseSessionLogBuffer(readFileSync(path))
  assert.equal(parsed.events.length, rows.length)
  assert.ok(parsed.frameIssues.some(issue => issue.code === 'jsonl-tail-truncated'))
  await assertRepairedPrefix(dir, path, rows, { tailCode: 'jsonl-tail-truncated', compressed: false })
})

test('decompressZstdFrames keeps failing closed on truncated or corrupt frames', (t) => {
  const dir = tempDir(t)
  const frames = framesFor(headerFor(dir, 's-4118-strict'), baseRows())
  const event = zstdFrame(encodeRow({ seq: 5, type: 'turn/start', time: 6, data: { turn: 2 } }))
  assert.throws(() => decompressZstdFrames(Buffer.concat([...frames, event.subarray(0, event.length - 1)])), /Truncated Zstandard/)
  assert.throws(() => decompressZstdFrames(Buffer.concat([...frames, event.subarray(0, 8)])), /Truncated Zstandard/)
  assert.throws(() => decompressZstdFrames(Buffer.concat([...frames, Buffer.from([0x00, 0x01, 0x02, 0x03])])), /Invalid Zstandard frame magic/)
  assert.throws(() => decompressZstdFrames(Buffer.concat([...frames, corruptPayloadByte(event)])), /(?:Data corruption detected|Restored data doesn't match checksum)/)
  assert.doesNotThrow(() => zstdDecompressSync(zstdFrame('{"type":"session"}\n')))
})

test('a bit-rotted middle frame with a readable later frame stays a parse error', async (t) => {
  const dir = tempDir(t)
  const frames = framesFor(headerFor(dir, 's-4118-mid-bitrot'), baseRows())
  const middle = zstdFrame(encodeRow({ seq: 5, type: 'turn/start', time: 6, data: { turn: 2 } }))
  const later = zstdFrame(encodeRow({ seq: 6, type: 'step/start', time: 7, data: { turn: 2, step: 1 } }))
  const path = join(dir, 'mid-bitrot.v4.jsonl.zstd')
  writeFileSync(path, Buffer.concat([...frames, corruptPayloadByte(middle), later]))

  assert.throws(() => parseSessionLogBuffer(readFileSync(path)), isRawZstdError)
  const inspected = await inspectSessionLogFile(path)
  assert.equal(inspected.status, 'parse-error')
  const checked = checkSessionLog(path)
  assert.equal(checked.status, 'parse-error')
  assert.equal(checked.repairable, false)
})

test('a corrupt middle frame header followed by readable zstd event frames stays a parse error', async (t) => {
  const dir = tempDir(t)
  const frames = framesFor(headerFor(dir, 's-4118-mid-header'), baseRows())
  const bad = Buffer.from(frames[3]) // the user/message frame in the middle of the stream
  bad.writeUInt32LE(0x01020304, 0)
  const later = zstdFrame(encodeRow({ seq: 5, type: 'turn/start', time: 6, data: { turn: 2 } }))
  const bytes = Buffer.concat([frames[0], frames[1], frames[2], bad, frames[4], frames[5], later])
  const path = join(dir, 'mid-header.v4.jsonl.zstd')
  writeFileSync(path, bytes)

  assert.throws(() => parseSessionLogBuffer(bytes), /Invalid Zstandard frame magic/)
  assert.equal((await inspectSessionLogFile(path)).status, 'parse-error')
  const checked = checkSessionLog(path)
  assert.equal(checked.status, 'parse-error')
  assert.equal(checked.repairable, false)
})

test('non-Zstandard decompress exceptions are never reclassified as a corrupt tail', async () => {
  const { isZstdDecompressError } = await import('../src/host/session-log-repair.js')
  assert.equal(typeof isZstdDecompressError, 'function', 'the decompress error predicate must be exported for boundary tests')
  const truncated = zstdFrame('{"type":"session"}\n').subarray(0, 6)
  let truncationError
  try { zstdDecompressSync(truncated) } catch (error) { truncationError = error }
  // Node 22's zlib.zstdDecompressSync does not reject truncated frames (see
  // session-log-repair.js); require a real throw on Node 24+ and always verify
  // Z_BUF_ERROR handling directly.
  if (Number(process.versions.node.split('.')[0]) >= 24 || truncationError !== undefined) {
    assert.ok(truncationError)
    assert.equal(isZstdDecompressError(truncationError), true, 'real zstd truncation errors remain tolerated')
  }
  assert.equal(isZstdDecompressError(Object.assign(new Error('unexpected end of file'), { code: 'Z_BUF_ERROR' })), true)
  const corrupt = corruptPayloadByte(zstdFrame(encodeRow({ seq: 0, type: 'turn/start', time: 1, data: { turn: 1 } })))
  let corruptError
  try { zstdDecompressSync(corrupt) } catch (error) { corruptError = error }
  assert.ok(corruptError)
  assert.equal(isZstdDecompressError(corruptError), true, 'real zstd data/checksum errors remain tolerated')

  assert.equal(isZstdDecompressError(new RangeError('slice bounds')), false)
  assert.equal(isZstdDecompressError(new TypeError('bad buffer')), false)
  assert.equal(isZstdDecompressError(Object.assign(new Error('out of memory'), { code: 'ERR_MEMORY_ALLOCATION_FAILED' })), false)
  assert.equal(isZstdDecompressError(Object.assign(new Error('invalid argument'), { code: 'ERR_INVALID_ARG_TYPE' })), false)
  assert.equal(isZstdDecompressError(Object.assign(new Error('zstd out of memory'), { code: 'ZSTD_error_memory_allocation' })), false)
  assert.equal(isZstdDecompressError(new Error('plain error')), false)
  assert.equal(isZstdDecompressError(undefined), false)
})

test('a truncated tail still reports DSH-native format violations in the surviving prefix', async (t) => {
  const dir = tempDir(t)
  const header = headerFor(dir, 's-4118-dsh-format')
  const rows = baseRows()
  rows[2] = { ...rows[2], data: { ...rows[2].data, source: {} } }
  const path = join(dir, 'dsh-format.v4.jsonl.zstd')
  writeFileSync(path, Buffer.concat([...framesFor(header, rows), Buffer.from([0x00, 0x01, 0x02, 0x03])]))

  const parsed = parseSessionLogBuffer(readFileSync(path))
  assert.ok(Array.isArray(parsed.rawRows), 'the parser must expose surviving raw rows for fail-all checks')
  assert.equal(parsed.rawRows.length, rows.length)
  const plan = planSessionLogRepair(parsed.header, parsed.events, { frameIssues: parsed.frameIssues })
  assert.equal(plan.status, 'repairable', 'the structural planner alone sees only the dropped tail')
  const inspected = await inspectSessionLogFile(path)
  assert.equal(inspected.status, 'repairable')
  const checked = checkSessionLog(path)
  assert.equal(checked.status, 'unrepairable')
  assert.equal(checked.repairable, false)
  const codes = new Set(checked.violations.map(v => v.code))
  assert.ok(codes.has('zstd-tail-corrupt'), JSON.stringify(checked.violations))
  assert.ok(codes.has('dsh-format-error'), JSON.stringify(checked.violations))

  // A structurally unrepairable surviving row must not hide the DSH restore error.
  const unrepairableRows = [
    { seq: 0, type: 'turn/start', time: 1, data: { turn: 1 } },
    { seq: 1, type: 'step/start', time: 2, data: { turn: 1, step: 1 } },
    { seq: 2, type: 'future/unknown', time: 3, data: {} },
    { seq: 3, type: 'user/message', time: 4 },
  ]
  const unrepairablePath = join(dir, 'dsh-restore-plus-unrepairable.v4.jsonl.zstd')
  writeFileSync(unrepairablePath, Buffer.concat([...framesFor(headerFor(dir, 's-4118-dsh-unrepairable'), unrepairableRows), Buffer.from([0x00, 0x01, 0x02, 0x03])]))
  const parsedUnrepairable = parseSessionLogBuffer(readFileSync(unrepairablePath))
  const planUnrepairable = planSessionLogRepair(parsedUnrepairable.header, parsedUnrepairable.events, { frameIssues: parsedUnrepairable.frameIssues })
  assert.equal(planUnrepairable.status, 'unrepairable')
  const checkedUnrepairable = checkSessionLog(unrepairablePath)
  assert.equal(checkedUnrepairable.status, 'unrepairable')
  assert.equal(checkedUnrepairable.repairable, false)
  const codesUnrepairable = new Set(checkedUnrepairable.violations.map(v => v.code))
  assert.ok(codesUnrepairable.has('zstd-tail-corrupt'), JSON.stringify(checkedUnrepairable.violations))
  assert.ok(codesUnrepairable.has('dsh-format-error'), JSON.stringify(checkedUnrepairable.violations))
})

test('rehome repair plus a trailing open step with in-flight tool calls still repairs and validates', async (t) => {
  const dir = tempDir(t)
  const rows = rehomeRows()
  const path = join(dir, 'rehome-open-step.v4.jsonl.zstd')
  const header = headerFor(dir, 's-4118-rehome-open')
  writeFileSync(path, Buffer.concat([...framesFor(header, rows), Buffer.from([0x00, 0x01, 0x02, 0x03])]))

  const parsed = parseSessionLogBuffer(readFileSync(path))
  assert.equal(parsed.events.length, rows.length)
  assert.ok(parsed.frameIssues.some(issue => issue.code === 'zstd-tail-corrupt'))
  const plan = planSessionLogRepair(parsed.header, parsed.events, { frameIssues: parsed.frameIssues })
  assert.equal(plan.status, 'repairable', JSON.stringify(plan.reason))
  assert.equal(plan.rehomedToolResults, 1)

  const inspected = await inspectSessionLogFile(path)
  assert.equal(inspected.status, 'repairable')
  assert.equal(inspected.repaired, true)
  assert.equal(inspected.rehomedToolResults, 1)
  const checked = checkSessionLog(path)
  assert.equal(checked.status, 'repairable')
  assert.equal(checked.repairable, true)
  assert.equal(checked.rehomedToolResults, 1)

  const repairedPath = join(dir, 'rehome-open-step.repaired.v4.jsonl.zstd')
  const repair = repairSessionDetailed(path, repairedPath)
  assert.equal(repair.repaired, true)
  assert.equal(repair.rehomedToolResults, 1)
  const verified = checkSessionLog(repairedPath)
  assert.equal(verified.valid, true)
  assert.equal(verified.status, 'ok')
  const repaired = parseSessionLogBuffer(readFileSync(repairedPath))
  strictRestore(repaired.header, repaired.events)
  const moved = repaired.events.find(event => event.type === 'tool/result' && event.data?.message?.toolCallId === 'call_rehome')
  const closedStepEnd = repaired.events.find(event => event.type === 'step/end' && event.data?.turn === 1 && event.data?.step === 1)
  assert.ok(moved && closedStepEnd && moved.seq < closedStepEnd.seq, 'the late tool/result is rehomed before its closed step/end')
  assert.ok(repaired.events.some(event => event.type === 'tool/call' && event.data?.callId === 'call_open'), 'the trailing open tool call survives')
})

test('Class C repair plus a trailing open step with in-flight tool calls still repairs and validates', async (t) => {
  const dir = tempDir(t)
  const rows = closedUnresolvedRows()
  const path = join(dir, 'close-open-step.v4.jsonl.zstd')
  const header = headerFor(dir, 's-4118-close-open')
  writeFileSync(path, Buffer.concat([...framesFor(header, rows), Buffer.from([0x00, 0x01, 0x02, 0x03])]))

  const parsed = parseSessionLogBuffer(readFileSync(path))
  assert.equal(parsed.events.length, rows.length)
  const plan = planSessionLogRepair(parsed.header, parsed.events, { frameIssues: parsed.frameIssues })
  assert.equal(plan.status, 'repairable', JSON.stringify(plan.reason))
  assert.equal(plan.repairedUnresolvedToolCalls, 1)

  const inspected = await inspectSessionLogFile(path)
  assert.equal(inspected.status, 'repairable')
  assert.equal(inspected.repaired, true)
  const checked = checkSessionLog(path)
  assert.equal(checked.status, 'repairable')
  assert.equal(checked.repairable, true)

  const repairedPath = join(dir, 'close-open-step.repaired.v4.jsonl.zstd')
  const repair = repairSessionDetailed(path, repairedPath)
  assert.equal(repair.repaired, true)
  assert.equal(repair.repairedUnresolvedToolCalls, 1)
  const verified = checkSessionLog(repairedPath)
  assert.equal(verified.valid, true)
  assert.equal(verified.status, 'ok')
  const repaired = parseSessionLogBuffer(readFileSync(repairedPath))
  strictRestore(repaired.header, repaired.events)
  const synthetic = repaired.events.find(event => event.type === 'tool/result' && event.data?.message?.toolCallId === 'call_closed')
  const closedStepEnd = repaired.events.find(event => event.type === 'step/end' && event.data?.turn === 1 && event.data?.step === 1)
  assert.ok(synthetic && closedStepEnd && synthetic.seq < closedStepEnd.seq, 'the closed step tool call is closed before its step/end')
  assert.ok(repaired.events.some(event => event.type === 'tool/call' && event.data?.callId === 'call_open'), 'the trailing open tool call survives')
})

test('the open-step exemption never hides a closed or non-trailing missing tool result', async (t) => {
  const direct = findMalformedToolHistory([
    { role: 'assistant', content: [{ type: 'tool-call', id: 'call_closed' }] },
    { role: 'user', content: [{ type: 'text', text: 'next turn' }] },
  ])
  assert.deepEqual(direct, { kind: 'missing-tool-result', messageIndex: 0, callIds: ['call_closed'] })

  const dir = tempDir(t)
  const closedAssistant = assistantCalls([{ id: 'call_closed', name: 'inspect_status', args: '{"target":"prod"}' }])
  const openAssistant = assistantCalls([{ id: 'call_open', name: 'bash', args: '{"command":"pwd"}' }])
  const rows = [
    { seq: 0, type: 'turn/start', time: 1, data: { turn: 1 } },
    { seq: 1, type: 'step/start', time: 2, data: { turn: 1, step: 1 } },
    userRow(2, 'run closed tool', 3),
    { seq: 3, type: 'assistant/message', time: 4, surfaceOp: 'append', data: { turn: 1, step: 1, message: closedAssistant, stream: [] } },
    { seq: 4, type: 'tool/call', time: 5, data: { turn: 1, step: 1, callId: 'call_closed', name: 'inspect_status', arguments: '{"target":"prod"}' } },
    { seq: 5, type: 'step/end', time: 6, data: { turn: 1, step: 1 } },
    { seq: 6, type: 'turn/end', time: 7, data: { turn: 1, reason: { kind: 'max-tokens' } } },
    { seq: 7, type: 'turn/start', time: 8, data: { turn: 2 } },
    { seq: 8, type: 'step/start', time: 9, data: { turn: 2, step: 1 } },
    userRow(9, 'run pwd', 10),
    { seq: 10, type: 'assistant/message', time: 11, surfaceOp: 'append', data: { turn: 2, step: 1, message: openAssistant, stream: [] } },
    { seq: 11, type: 'tool/call', time: 12, data: { turn: 2, step: 1, callId: 'call_open', name: 'bash', arguments: '{"command":"pwd"}' } },
    userRow(12, 'a later user message means the pending call is not trailing', 13),
  ]
  const path = join(dir, 'non-trailing-open-call.v4.jsonl.zstd')
  writeFileSync(path, Buffer.concat([...framesFor(headerFor(dir, 's-4118-nontrailing'), rows), Buffer.from([0x00, 0x01, 0x02, 0x03])]))
  const parsed = parseSessionLogBuffer(readFileSync(path))
  const plan = planSessionLogRepair(parsed.header, parsed.events, { frameIssues: parsed.frameIssues })
  assert.equal(plan.status, 'unrepairable')
  assert.match(plan.reason ?? '', /malformed tool pairing \(missing-tool-result/)
  assert.equal((await inspectSessionLogFile(path)).status, 'unrepairable')
})

test('a repeated callId in the open tail never hides an earlier closed-step missing tool result', async (t) => {
  const dir = tempDir(t)
  const closedAssistant = assistantCalls([{ id: 'call_dup', name: 'inspect_status', args: '{"target":"prod"}' }])
  const openAssistant = assistantCalls([{ id: 'call_dup', name: 'bash', args: '{"command":"pwd"}' }])
  const rows = [
    { seq: 0, type: 'turn/start', time: 1, data: { turn: 1 } },
    { seq: 1, type: 'step/start', time: 2, data: { turn: 1, step: 1 } },
    userRow(2, 'run closed tool', 3),
    { seq: 3, type: 'assistant/message', time: 4, surfaceOp: 'append', data: { turn: 1, step: 1, message: closedAssistant, stream: [] } },
    { seq: 4, type: 'tool/call', time: 5, data: { turn: 1, step: 1, callId: 'call_dup', name: 'inspect_status', arguments: '{"target":"prod"}' } },
    userRow(5, 'mid-step note makes the missing tool result visible', 6),
    { seq: 6, type: 'step/end', time: 7, data: { turn: 1, step: 1 } },
    { seq: 7, type: 'turn/end', time: 8, data: { turn: 1, reason: { kind: 'max-tokens' } } },
    { seq: 8, type: 'turn/start', time: 9, data: { turn: 2 } },
    { seq: 9, type: 'step/start', time: 10, data: { turn: 2, step: 1 } },
    userRow(10, 'run pwd', 11),
    { seq: 11, type: 'assistant/message', time: 12, surfaceOp: 'append', data: { turn: 2, step: 1, message: openAssistant, stream: [] } },
    { seq: 12, type: 'tool/call', time: 13, data: { turn: 2, step: 1, callId: 'call_dup', name: 'bash', arguments: '{"command":"pwd"}' } },
  ]
  const path = join(dir, 'duplicate-callid.v4.jsonl.zstd')
  writeFileSync(path, Buffer.concat([...framesFor(headerFor(dir, 's-4118-dup-callid'), rows), Buffer.from([0x00, 0x01, 0x02, 0x03])]))

  const parsed = parseSessionLogBuffer(readFileSync(path))
  assert.equal(parsed.events.length, rows.length)
  const plan = planSessionLogRepair(parsed.header, parsed.events, { frameIssues: parsed.frameIssues })
  assert.equal(plan.status, 'unrepairable')
  assert.match(plan.reason ?? '', /malformed tool pairing \(missing-tool-result/)
  const inspected = await inspectSessionLogFile(path)
  assert.equal(inspected.status, 'unrepairable')
  const checked = checkSessionLog(path)
  assert.equal(checked.status, 'unrepairable')
  assert.equal(checked.repairable, false)
})

test('a trailing developer or system message blocks the open-step exemption', async (t) => {
  const dir = tempDir(t)
  const rows = closedUnresolvedRows()
  const devMessage = createDeveloperMessage({
    content: [{ type: 'text', text: 'developer note after the in-flight call' }],
    source: { kind: 'tool-registry' },
  })
  const sysMessage = createSystemMessage('system note after the in-flight call')
  const variants = [
    ['developer-tail', { seq: 12, type: 'developer/message', time: 13, surfaceOp: 'append', data: { turn: 2, step: 1, message: devMessage } }],
    ['system-tail', { seq: 12, type: 'system/message', time: 13, surfaceOp: 'append', data: { turn: 2, step: 1, message: sysMessage } }],
  ]
  for (const [name, extra] of variants) {
    const path = join(dir, `${name}.v4.jsonl.zstd`)
    writeFileSync(path, Buffer.concat([...framesFor(headerFor(dir, `s-4118-${name}`), [...rows, extra]), Buffer.from([0x00, 0x01, 0x02, 0x03])]))
    const parsed = parseSessionLogBuffer(readFileSync(path))
    const plan = planSessionLogRepair(parsed.header, parsed.events, { frameIssues: parsed.frameIssues })
    assert.equal(plan.status, 'unrepairable', name)
    if (name === 'developer-tail') assert.match(plan.reason ?? '', /malformed tool pairing \(missing-tool-result/, name)
    const inspected = await inspectSessionLogFile(path)
    assert.equal(inspected.status, 'unrepairable', name)
    const checked = checkSessionLog(path)
    assert.equal(checked.status, 'unrepairable', name)
    assert.equal(checked.repairable, false, name)
  }
})

test('parallel calls in the open trailing step allow partial results and pending calls', async (t) => {
  const dir = tempDir(t)
  const openAssistant = assistantCalls([
    { id: 'call_done', name: 'inspect_status', args: '{"target":"prod"}' },
    { id: 'call_pending', name: 'bash', args: '{"command":"pwd"}' },
  ])
  const rows = [
    ...baseRows(),
    { seq: 5, type: 'turn/start', time: 6, data: { turn: 2 } },
    { seq: 6, type: 'step/start', time: 7, data: { turn: 2, step: 1 } },
    userRow(7, 'run two tools', 8),
    { seq: 8, type: 'assistant/message', time: 9, surfaceOp: 'append', data: { turn: 2, step: 1, message: openAssistant, stream: [] } },
    { seq: 9, type: 'tool/call', time: 10, data: { turn: 2, step: 1, callId: 'call_done', name: 'inspect_status', arguments: '{"target":"prod"}' } },
    { seq: 10, type: 'tool/call', time: 11, data: { turn: 2, step: 1, callId: 'call_pending', name: 'bash', arguments: '{"command":"pwd"}' } },
    {
      seq: 11,
      type: 'tool/result',
      time: 12,
      surfaceOp: 'append',
      sourceEventSeqs: [9],
      data: {
        turn: 2,
        step: 1,
        message: {
          id: 'result-done',
          role: 'tool',
          toolCallId: 'call_done',
          isError: false,
          source: { kind: 'tool', callId: 'call_done' },
          content: [{ type: 'text', text: 'done output' }],
        },
      },
    },
  ]
  const path = join(dir, 'parallel-partial.v4.jsonl.zstd')
  writeFileSync(path, Buffer.concat([...framesFor(headerFor(dir, 's-4118-parallel-partial'), rows), Buffer.from([0x00, 0x01, 0x02, 0x03])]))
  const parsed = parseSessionLogBuffer(readFileSync(path))
  const plan = planSessionLogRepair(parsed.header, parsed.events, { frameIssues: parsed.frameIssues })
  assert.equal(plan.status, 'repairable', plan.reason ?? plan.strategy)
  const inspected = await inspectSessionLogFile(path)
  assert.equal(inspected.status, 'repairable')
  const checked = checkSessionLog(path)
  assert.equal(checked.status, 'repairable')
  assert.equal(checked.repairable, true)
})
