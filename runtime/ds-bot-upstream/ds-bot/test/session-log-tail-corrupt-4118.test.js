// A zstd session log is an append-only stream of independent frames. When a crash
// leaves the tail unfinished, the complete frames before it are still valid history;
// the offline inspector and repairer must drop the unreadable tail and keep that
// prefix instead of quarantining the whole session (#4118). A corrupt first frame
// stays a hard parse error because no header means nothing can be restored.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { constants as zlibConstants, zstdCompressSync } from 'node:zlib'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { releasedV4SessionFormatCodec } from '@deepseek-ai/dsh-session-format-v3-to-v4'
import { inspectSessionLogFile, parseSessionLogBuffer } from '../src/host/session-log-repair.js'
import { checkSessionLog, repairSessionDetailed } from '../bin/repair-session.mjs'

function zstdFrame(text) {
  return zstdCompressSync(Buffer.from(text, 'utf8'), {
    params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 },
  })
}

function prefixRows() {
  return [
    { seq: 0, type: 'turn/start', time: 1, data: { turn: 1 } },
    { seq: 1, type: 'step/start', time: 2, data: { turn: 1, step: 1 } },
    { seq: 2, type: 'user/message', time: 3, surfaceOp: 'append', data: createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }) },
    { seq: 3, type: 'step/end', time: 4, data: { turn: 1, step: 1 } },
    { seq: 4, type: 'turn/end', time: 5, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
}

// Frame 0 is the header line; every event gets its own complete frame.
function prefixFrames(header, rows) {
  const headerLine = `${JSON.stringify(releasedV4SessionFormatCodec.encodeHeader(header, 0))}\n`
  return [zstdFrame(headerLine), ...rows.map(row => zstdFrame(`${JSON.stringify(releasedV4SessionFormatCodec.encodeEvent(row))}\n`))]
}

// Flip the first byte of the first block payload: the frame header still parses to
// the same end offset, so the failure is zstdDecompressSync rejecting the payload
// (checksum or Data corruption) rather than a truncated frame bound.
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
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-4118-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function headerFor(dir, id) {
  return { version: 4, id, createdAt: 1, cwd: dir, isSeeded: false, delegationDepth: 0 }
}

async function assertTailRepairable(dir, corruptPath, rows) {
  const inspected = await inspectSessionLogFile(corruptPath)
  assert.equal(inspected.status, 'repairable')
  assert.equal(inspected.repaired, true, 'the inspector must plan a repair for the surviving prefix')
  assert.equal(inspected.eventCount, rows.length)

  const checked = checkSessionLog(corruptPath)
  assert.equal(checked.valid, false, 'the unreadable tail must still be reported as corruption')
  assert.equal(checked.status, 'repairable')
  assert.equal(checked.repairable, true)
  assert.equal(checked.eventCount, rows.length)

  const repairedPath = join(dir, 'repaired.v4.jsonl.zstd')
  const repaired = repairSessionDetailed(corruptPath, repairedPath)
  assert.equal(repaired.repaired, true)
  assert.equal(repaired.eventCountAfter, rows.length)

  const verified = checkSessionLog(repairedPath)
  assert.equal(verified.valid, true)
  assert.equal(verified.status, 'ok')
  assert.equal(verified.eventCount, rows.length)

  const parsed = parseSessionLogBuffer(readFileSync(repairedPath))
  assert.equal(parsed.frameIssues.length, 0)
  assert.equal(parsed.events.length, rows.length)
  assert.deepEqual(parsed.events.map(event => event.type), rows.map(row => row.type))
  assert.deepEqual(parsed.events.map(event => event.seq), rows.map(row => row.seq))
}

test('garbage after complete zstd frames is dropped and the valid prefix is repaired (#4118)', async (t) => {
  const dir = tempDir(t)
  const rows = prefixRows()
  const frames = prefixFrames(headerFor(dir, 's-4118-magic'), rows)
  const corruptPath = join(dir, 'tail-magic.v4.jsonl.zstd')
  // 0x00010203 is not a zstd magic: the write stopped between frames.
  writeFileSync(corruptPath, Buffer.concat([...frames, Buffer.from([0x00, 0x01, 0x02, 0x03])]))
  await assertTailRepairable(dir, corruptPath, rows)
})

test('a complete tail frame whose payload fails decompression is truncated safely (#4118)', async (t) => {
  const dir = tempDir(t)
  const rows = prefixRows()
  const frames = prefixFrames(headerFor(dir, 's-4118-payload'), rows)
  const tailRow = {
    seq: 5,
    type: 'user/message',
    time: 6,
    surfaceOp: 'append',
    data: createUserMessage({ content: [{ type: 'text', text: 'abcdefghij'.repeat(400) }], source: { kind: 'user' } }),
  }
  const badFrame = corruptPayloadByte(zstdFrame(`${JSON.stringify(releasedV4SessionFormatCodec.encodeEvent(tailRow))}\n`))
  const corruptPath = join(dir, 'tail-payload.v4.jsonl.zstd')
  writeFileSync(corruptPath, Buffer.concat([...frames, badFrame]))
  await assertTailRepairable(dir, corruptPath, rows)
})

test('a corrupt first frame stays a parse error instead of salvaging later frames (#4118)', async (t) => {
  const dir = tempDir(t)
  const rows = prefixRows()
  const frames = prefixFrames(headerFor(dir, 's-4118-header'), rows)
  const corruptPath = join(dir, 'header-corrupt.v4.jsonl.zstd')
  writeFileSync(corruptPath, Buffer.concat([corruptPayloadByte(frames[0]), ...frames.slice(1)]))

  const inspected = await inspectSessionLogFile(corruptPath)
  assert.equal(inspected.status, 'parse-error')
  assert.equal(inspected.repaired, false)

  const checked = checkSessionLog(corruptPath)
  assert.equal(checked.valid, false)
  assert.equal(checked.status, 'parse-error')
  assert.equal(checked.repairable, false)
})
