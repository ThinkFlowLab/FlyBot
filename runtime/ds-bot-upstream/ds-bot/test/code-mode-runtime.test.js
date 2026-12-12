import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync, utimesSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  AUTO_READ_MAX_BYTES,
  MAX_TOOL_RESULT_BYTES,
  adaptToolResult,
  callLabel,
  normalizeToolInput,
  readAllSlices,
} from '../src/host/code-mode/adapters.js'
import {
  MAX_CONCURRENT_DISPATCH,
  MUTATING_FILE_TOOLS,
  NestedToolDispatcher,
  READ_ONLY_TOOLS,
  extractMutatedPaths,
} from '../src/host/code-mode/dispatcher.js'
import {
  DEFAULT_SHARED_TEXT_BUDGET,
  DEFAULT_TOOL_ECHO_BUDGET,
  ECHO_MIN_BYTES,
  MAX_OUTPUT_BYTES,
  MAX_OUTPUT_ITEMS,
  MAX_SESSION_LOG_BYTES,
  ScriptOutputLedger,
  cutHeadTailUtf8,
  formatExecuteValue,
} from '../src/host/code-mode/output.js'
import {
  DEFAULT_FOREGROUND_WAIT_MS,
  ScriptRunManager,
} from '../src/host/code-mode/manager.js'

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

function makeTempDir(prefix = 'ds-bot-code-mode-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

test('adapters: read auto-pagination across 3 slices, lineNumbers option, and 16 MiB cap', async () => {
  const normalized = normalizeToolInput('read', { path: 'src/app.js', lineNumbers: true })
  assert.deepEqual(normalized.toolArgs, { path: 'src/app.js' })
  assert.equal('lineNumbers' in normalized.toolArgs, false)
  assert.deepEqual(normalized.meta, { lineNumbers: true, autoPaginate: true })

  const manualSlice = normalizeToolInput('read', { path: 'src/app.js', offset: 10, limit: 20 })
  assert.equal(manualSlice.meta.autoPaginate, false)

  const seenOffsets = []
  const full = await readAllSlices(async args => {
    seenOffsets.push({ offset: args.offset, limit: args.limit })
    if (args.offset === 1) {
      return {
        isError: false,
        value: {
          path: '/repo/src/app.js',
          totalLines: 4500,
          lines: [
            { number: 1, text: 'first' },
            { number: 2000, text: 'mid-1' },
          ],
        },
        content: [],
      }
    }
    if (args.offset === 2001) {
      return {
        isError: false,
        value: {
          path: '/repo/src/app.js',
          totalLines: 4500,
          lines: [
            { number: 2001, text: 'mid-2' },
            { number: 4000, text: 'mid-3' },
          ],
        },
        content: [],
      }
    }
    return {
      isError: false,
      value: {
        path: '/repo/src/app.js',
        totalLines: 4500,
        lines: [
          { number: 4001, text: 'tail-1' },
          { number: 4500, text: 'last' },
        ],
      },
      content: [],
    }
  }, normalized.toolArgs, normalized.meta)

  assert.deepEqual(seenOffsets, [
    { offset: 1, limit: 2000 },
    { offset: 2001, limit: 2000 },
    { offset: 4001, limit: 2000 },
  ])

  const numbered = adaptToolResult('read', normalized.toolArgs, full, { lineNumbers: true })
  assert.equal(numbered.isExecuteResult, false)
  assert.equal(numbered.label, 'app.js')
  assert.equal(numbered.value, '1: first\n2000: mid-1\n2001: mid-2\n4000: mid-3\n4001: tail-1\n4500: last')

  const plain = adaptToolResult('read', normalized.toolArgs, full, { lineNumbers: false })
  assert.equal(plain.value, 'first\nmid-1\nmid-2\nmid-3\ntail-1\nlast')

  // >16 MiB auto-read refusal
  const bigLine = 'x'.repeat(1024 * 1024)
  await assert.rejects(
    () => readAllSlices(async args => ({
      isError: false,
      value: {
        path: '/repo/huge.bin',
        totalLines: 25,
        lines: Array.from({ length: 17 }, (_, i) => ({ number: args.offset + i, text: bigLine })),
      },
      content: [],
    }), { path: 'huge.bin' }, { lineNumbers: false }),
    /16 MiB auto-read limit.*offset.*limit/i,
  )
  assert.equal(AUTO_READ_MAX_BYTES, 16 * 1024 * 1024)
  assert.equal(MAX_TOOL_RESULT_BYTES, 32 * 1024 * 1024)
})

test('adapters: edit, write, apply_patch strip before/after and accept bare-string apply_patch sugar', () => {
  const patchText = '*** Begin Patch\n*** Update File: src/a.js\n@@\n-old\n+new\n*** End Patch'
  const normPatch = normalizeToolInput('apply_patch', patchText)
  assert.deepEqual(normPatch.toolArgs, { input: patchText })
  assert.equal(callLabel('apply_patch', normPatch.toolArgs), 'a.js')

  const editAdapted = adaptToolResult('edit', { path: 'src/a.js' }, {
    isError: false,
    value: {
      path: '/repo/src/a.js',
      operation: 'replace',
      before: 'HUGE OLD BODY',
      after: 'HUGE NEW BODY',
    },
    content: [{ type: 'text', text: 'Replaced 1 occurrence in src/a.js' }],
  })
  assert.deepEqual(editAdapted.value, {
    ok: true,
    path: '/repo/src/a.js',
    operation: 'replace',
    summary: 'Replaced 1 occurrence in src/a.js',
  })
  assert.equal('before' in editAdapted.value, false)
  assert.equal('after' in editAdapted.value, false)

  const writeAdapted = adaptToolResult('write', { file_path: 'src/b.js' }, {
    isError: false,
    value: {
      path: '/repo/src/b.js',
      before: 'OLD',
      after: 'NEW',
    },
    content: [],
  })
  assert.deepEqual(writeAdapted.value, {
    ok: true,
    path: '/repo/src/b.js',
    summary: 'Updated file.',
  })

  const patchAdapted = adaptToolResult('apply_patch', normPatch.toolArgs, {
    isError: false,
    value: {
      affectedPaths: ['/repo/src/a.js', '/repo/src/c.js'],
      operations: [
        {
          index: 0,
          kind: 'update',
          path: '/repo/src/a.js',
          status: 'applied',
          changes: [{ before: 'SECRET OLD', after: 'SECRET NEW' }],
        },
        {
          index: 1,
          kind: 'move',
          path: '/repo/src/b.js',
          destination: '/repo/src/c.js',
          status: 'applied',
          changes: [{ before: 'X', after: 'Y' }],
        },
      ],
    },
    content: [{ type: 'text', text: 'Applied 2 operations.' }],
  })
  assert.deepEqual(patchAdapted.value, {
    ok: true,
    affectedPaths: ['/repo/src/a.js', '/repo/src/c.js'],
    summary: 'Applied 2 operations.',
    operations: [
      { index: 0, kind: 'update', path: '/repo/src/a.js', status: 'applied' },
      { index: 1, kind: 'move', path: '/repo/src/b.js', destination: '/repo/src/c.js', status: 'applied' },
    ],
  })
  assert.equal(JSON.stringify(patchAdapted.value).includes('SECRET OLD'), false)
})

test('adapters: bash 3-branch union normalization, formatExecuteValue, web_fetch, glob, grep, read_image', () => {
  const fg = adaptToolResult('bash', { command: 'npm test' }, {
    isError: false,
    value: {
      kind: 'foreground',
      exitCode: 0,
      stdout: { text: 'all green\n' },
      stderr: { text: 'warn: deprecated' },
      cwd: '/repo',
    },
    content: [{ type: 'text', text: 'raw fallback' }],
  })
  assert.equal(fg.isExecuteResult, true)
  assert.deepEqual(fg.value, {
    exitCode: 0,
    output: 'all green\n',
    stderr: 'warn: deprecated',
    cwd: '/repo',
  })
  assert.equal(formatExecuteValue(fg.value), 'exit 0 cwd=/repo\nall green\n\n[stderr]\nwarn: deprecated')

  const promoted = adaptToolResult('bash', { command: 'sleep 60' }, {
    isError: false,
    value: {
      kind: 'promoted',
      jobId: 'job-42',
      output: 'partial output so far',
      timedOut: true,
      cwd: '/repo',
    },
    content: [],
  })
  assert.equal(promoted.isExecuteResult, true)
  assert.deepEqual(promoted.value, {
    exitCode: null,
    output: 'partial output so far',
    timedOut: true,
    jobId: 'job-42',
    cwd: '/repo',
  })
  assert.equal(formatExecuteValue(promoted.value), 'exit null timedOut=true jobId=job-42 cwd=/repo\npartial output so far')

  const bg = adaptToolResult('pwsh', { command: 'Start-Sleep 30' }, {
    isError: false,
    value: {
      kind: 'background',
      jobId: 'job-99',
      cwd: '/repo',
    },
    content: [{ type: 'text', text: 'Started background job job-99' }],
  })
  assert.equal(bg.isExecuteResult, true)
  assert.deepEqual(bg.value, {
    exitCode: null,
    output: 'Started background job job-99',
    jobId: 'job-99',
    cwd: '/repo',
  })

  const fetched = adaptToolResult('web_fetch', { url: 'https://example.com' }, {
    isError: false,
    value: {
      url: 'https://example.com/final',
      statusCode: 200,
      body: { kind: 'html', content: '<html><body><h1>Hello</h1></body></html>' },
      truncated: false,
    },
    content: [{ type: 'text', text: '# Hello\n\nRendered markdown.' }],
  })
  assert.deepEqual(fetched.value, {
    url: 'https://example.com/final',
    statusCode: 200,
    content: '# Hello\n\nRendered markdown.',
    truncated: false,
  })

  const globbed = adaptToolResult('glob', { pattern: '**/*.js' }, {
    isError: false,
    value: { paths: ['a.js', 'b.js'] },
    content: [],
  })
  assert.deepEqual(globbed.value, ['a.js', 'b.js'])

  const grepped = adaptToolResult('grep', { pattern: 'TODO' }, {
    isError: false,
    value: { matches: [{ path: 'a.js', lineNumber: 3, line: '// TODO' }] },
    content: [],
  })
  assert.deepEqual(grepped.value, [{ path: 'a.js', lineNumber: 3, line: '// TODO' }])

  const imgBlock = { type: 'image', source: { type: 'attachment', attachmentId: 'att-1', mediaType: 'image/png' } }
  const imgResult = adaptToolResult('read_image', { file_path: 'shot.png' }, {
    isError: false,
    value: { path: '/repo/shot.png' },
    content: [{ type: 'text', text: '<image />' }, imgBlock],
  })
  assert.deepEqual(imgResult.value, { ...imgBlock, path: '/repo/shot.png' })
  assert.equal(imgResult.imageBlocks.length, 1)

  assert.throws(
    () => adaptToolResult('bash', { command: 'false' }, { isError: true, error: { message: 'boom', code: 'E_FAIL' }, content: [] }),
    err => err.message === 'boom' && err.toolName === 'bash' && err.code === 'E_FAIL',
  )
})

test('dispatcher: parallel glob/grep concurrency and per-file canonical write barrier (with symlinks)', async () => {
  assert.equal(MAX_CONCURRENT_DISPATCH, 8)
  assert.equal(READ_ONLY_TOOLS.has('glob'), true)
  assert.equal(READ_ONLY_TOOLS.has('grep'), true)
  assert.equal(MUTATING_FILE_TOOLS.has('apply_patch'), true)

  const dir = makeTempDir('ds-bot-disp-')
  try {
    const realFile = join(dir, 'target.txt')
    const linkFile = join(dir, 'target-link.txt')
    const otherFile = join(dir, 'other.txt')
    writeFileSync(realFile, 'initial', 'utf8')
    writeFileSync(otherFile, 'other', 'utf8')
    symlinkSync(realFile, linkFile)

    // Verify extractMutatedPaths canonicalizes symlinks & apply_patch headers
    const p1 = extractMutatedPaths('edit', { path: 'target.txt' }, dir)
    const p2 = extractMutatedPaths('write', { file_path: 'target-link.txt' }, dir)
    assert.deepEqual(p1, p2)

    const patchPaths = extractMutatedPaths('apply_patch', {
      input: '*** Begin Patch\n*** Update File: target-link.txt\n*** Add File: new-dir/created.txt\n*** End Patch',
    }, dir)
    assert.equal(patchPaths.length, 2)
    assert.equal(patchPaths.includes(p1[0]), true)

    // Parallel glob/grep overlap > 1
    let activeReads = 0
    let peakReads = 0
    const parallelDispatcher = new NestedToolDispatcher({
      cwd: dir,
      maxConcurrency: 4,
      async runTool({ toolName }) {
        activeReads += 1
        peakReads = Math.max(peakReads, activeReads)
        await delay(30)
        activeReads -= 1
        if (toolName === 'glob') return { isError: false, value: { paths: ['target.txt'] }, content: [] }
        return { isError: false, value: { matches: [] }, content: [] }
      },
    })

    await Promise.all([
      parallelDispatcher.dispatch({ toolName: 'glob', input: { pattern: '*.txt' } }),
      parallelDispatcher.dispatch({ toolName: 'grep', input: { pattern: 'init' } }),
      parallelDispatcher.dispatch({ toolName: 'glob', input: { pattern: '**/*.js' } }),
      parallelDispatcher.dispatch({ toolName: 'grep', input: { pattern: 'other' } }),
      parallelDispatcher.dispatch({ toolName: 'glob', input: { pattern: '*' } }),
    ])
    assert.ok(peakReads > 1, `expected parallel overlap > 1, got ${peakReads}`)
    assert.ok(peakReads <= 4, `expected peak concurrency <= 4, got ${peakReads}`)
    assert.equal(parallelDispatcher.dispatchedCount, 5)
    assert.equal(parallelDispatcher.settledCount, 5)
    assert.equal(parallelDispatcher.inFlightCount, 0)
    assert.ok(parallelDispatcher.lastSettled)

    // Per-file write barrier: target.txt + target-link.txt serialize, while other.txt overlaps!
    const events = []
    let activeOnTarget = 0
    let maxOverlapOnTarget = 0
    let otherOverlappedWithTarget = false

    const barrierDispatcher = new NestedToolDispatcher({
      cwd: dir,
      async runTool({ callId, toolName, args }) {
        const isTarget = String(args.path ?? args.input ?? '').includes('target')
        events.push(`start:${callId}`)
        if (isTarget) {
          activeOnTarget += 1
          maxOverlapOnTarget = Math.max(maxOverlapOnTarget, activeOnTarget)
        } else if (activeOnTarget > 0) {
          otherOverlappedWithTarget = true
        }
        await delay(isTarget ? 45 : 15)
        if (isTarget) activeOnTarget -= 1
        events.push(`end:${callId}`)
        if (toolName === 'apply_patch') {
          return { isError: false, value: { affectedPaths: [realFile], operations: [] }, content: [] }
        }
        return { isError: false, value: { path: args.path }, content: [{ type: 'text', text: 'ok' }] }
      },
    })

    await Promise.all([
      barrierDispatcher.dispatch({ id: 'w1', toolName: 'edit', input: { path: 'target.txt' } }),
      barrierDispatcher.dispatch({ id: 'w2', toolName: 'write', input: { path: 'target-link.txt' } }),
      barrierDispatcher.dispatch({ id: 'w3', toolName: 'apply_patch', input: '*** Begin Patch\n*** Update File: target.txt\n*** End Patch' }),
      barrierDispatcher.dispatch({ id: 'other', toolName: 'edit', input: { path: 'other.txt' } }),
    ])

    assert.equal(maxOverlapOnTarget, 1, 'writes to the same canonical file must never overlap')
    assert.equal(otherOverlappedWithTarget, true, 'write to unrelated file should proceed concurrently')
    assert.ok(events.indexOf('end:w1') < events.indexOf('start:w2'), `expected w1 to finish before w2: ${events.join(', ')}`)
    assert.ok(events.indexOf('end:w2') < events.indexOf('start:w3'), `expected w2 to finish before w3: ${events.join(', ')}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('output: UTF-8 boundary-safe cutHeadTailUtf8 preserves CJK and emoji cleanly', () => {
  assert.equal(DEFAULT_SHARED_TEXT_BUDGET, 65536)
  assert.equal(DEFAULT_TOOL_ECHO_BUDGET, 32768)
  assert.equal(ECHO_MIN_BYTES, 1024)
  assert.equal(MAX_OUTPUT_ITEMS, 1024)
  assert.equal(MAX_OUTPUT_BYTES, 5 * 1024 * 1024)
  assert.equal(MAX_SESSION_LOG_BYTES, 64 * 1024 * 1024)

  const sample = '你好世界🚀测试文本🎉'.repeat(120)
  for (const budget of [180, 181, 182, 183, 184, 250, 513]) {
    const cut = cutHeadTailUtf8(sample, budget, '## r1 in /tmp/run.log')
    assert.ok(Buffer.byteLength(cut, 'utf8') <= budget, `expected <= ${budget} bytes, got ${Buffer.byteLength(cut, 'utf8')}`)
    assert.equal(cut.includes('\uFFFD'), false, `found broken UTF-8 replacement char at budget ${budget}`)
    assert.match(cut, /\[\.\.\. \d+ bytes cut from the middle of \d+ bytes; full output: ## r1 in \/tmp\/run\.log\]/)
  }
})

test('output: SHA-1 echo detection, read exemption, 64 KiB shared cap, secret redaction, log sections & closing lines', () => {
  const dir = makeTempDir('ds-bot-out-')
  try {
    const secret = 'sk-test-placeholder-999'
    const redact = text => text.replaceAll(secret, '[REDACTED]')

    const ledger = new ScriptOutputLedger({
      logDir: dir,
      sessionId: 'sess/1',
      callId: 'call:1',
      sharedTextBudget: 65536,
      toolEchoBudget: 32768,
      redact,
    })

    // 1) Non-read tool returning > 32 KiB with a secret
    const bigBashOut = `${secret}:` + 'A'.repeat(42_000)
    const rec1 = ledger.recordNestedResult({
      handle: 'r1',
      toolName: 'bash',
      label: 'dump-logs',
      value: { exitCode: 0, output: bigBashOut },
    })
    assert.ok(rec1.logPath && existsSync(rec1.logPath))

    // Echoing bigBashOut should be capped to 32 KiB pointing to ## r1 in <logPath>
    const echoCut = ledger.admitText({ value: { exitCode: 0, output: bigBashOut }, render: 'execute' })
    assert.equal(echoCut.delivered, true)
    assert.equal(echoCut.entry.text.includes(secret), false)
    assert.equal(echoCut.entry.text.includes('[REDACTED]'), true)
    assert.match(echoCut.entry.text, /## r1 in /)
    assert.ok(Buffer.byteLength(echoCut.entry.text, 'utf8') <= 33_000)

    // 2) Non-read tool returning 4 KiB (<= 32 KiB) -> unfilteredEchoBytes tracked
    const smallEcho = 'B'.repeat(4096)
    ledger.recordNestedResult({ handle: 'r2', toolName: 'grep', label: 'pattern', value: smallEcho })
    const echoPass = ledger.admitText({ value: smallEcho })
    assert.equal(echoPass.delivered, true)
    assert.equal(echoPass.entry.text, smallEcho)
    assert.equal(ledger.unfilteredEchoBytes, 4096)

    // 3) read tool is EXEMPT from SHA-1 echo index and writes concise 1-line stub to log
    const bigReadFile = 'C'.repeat(40_000)
    ledger.recordNestedResult({
      handle: 'r3',
      toolName: 'read',
      label: 'big.txt',
      value: bigReadFile,
      readMeta: { path: '/repo/big.txt', lineCount: 100, bytes: 40_000 },
    })

    // Passing the 40 KiB read result crosses the remaining ~28 KiB shared 64 KiB budget -> cut via ## text 3
    const sharedCut = ledger.admitText({ value: bigReadFile })
    assert.equal(sharedCut.delivered, true)
    assert.match(sharedCut.entry.text, /## text 3 in /)
    assert.equal(ledger.modelOutputCut, true)

    // Subsequent text() call after shared budget exhausted goes straight to log (textAfterCap++)
    const afterBudget = ledger.admitText({ value: `late ${secret} output` })
    assert.equal(afterBudget.delivered, false)
    assert.equal(ledger.textAfterCap, 1)

    // Overflow error > 32 KiB gets logged under ## error and truncated
    const hugeErr = `Error with ${secret}: ` + 'E'.repeat(40_000)
    const cutErr = ledger.recordOverflowError(hugeErr)
    assert.equal(cutErr.includes(secret), false)
    assert.match(cutErr, /## error in /)

    // Image + notify + coalescing in drainBufferedBlocks
    ledger.admitImage({ type: 'image', source: { type: 'base64', mediaType: 'image/png', data: 'AAAA' } })
    ledger.admitNotify(`ping ${secret}`)
    const blocks = ledger.drainBufferedBlocks()
    assert.equal(blocks.length, 3)
    assert.equal(blocks[0].type, 'text')
    assert.equal(blocks[1].type, 'image')
    assert.equal(blocks[2].type, 'text')
    assert.equal(blocks[2].text, 'ping [REDACTED]')
    assert.deepEqual(ledger.drainBufferedBlocks(), [])

    // Verify log contents: secret redacted, read stub present, r1/text/error sections present
    const logContent = readFileSync(ledger.logPath, 'utf8')
    assert.equal(logContent.includes(secret), false, 'raw secret must never be written to run log')
    assert.match(logContent, /## r1 bash dump-logs/)
    assert.match(logContent, /Read \/repo\/big\.txt: 100 lines \(39\.1 KiB\); file holds the bytes/)
    assert.match(logContent, /## text 3/)
    assert.match(logContent, /## text 4/)
    assert.match(logContent, /## error/)

    // Closing lines
    const completedLine = ledger.formatClosingLine({
      status: 'completed',
      elapsedMs: 1200,
      dispatchedCalls: 3,
      settledCalls: 3,
    })
    assert.match(completedLine, /\[Script completed · 1\.2 s · 3 calls · 4\.0 KiB passed through unfiltered · 1 text\(\) after budget in log · log: /)

    const failedLine = ledger.formatClosingLine({
      status: 'failed',
      elapsedMs: 800,
      dispatchedCalls: 3,
      settledCalls: 2,
      lastSettled: { ordinal: 2, toolName: 'read', label: 'foo.js' },
      inFlightCalls: 1,
    })
    assert.match(failedLine, /\[Script failed · 0\.8 s · after call 2 \(read foo\.js\) · 1 call in flight · log: /)

    const noLogLedger = new ScriptOutputLedger({ logDir: dir, sessionId: 'sess2', callId: 'clean' })
    assert.equal(
      noLogLedger.formatClosingLine({ status: 'completed', elapsedMs: 500, dispatchedCalls: 1 }),
      '[Script completed · 0.5 s · 1 call · no log]',
    )

    // Verify read exemption cleanly when shared budget is NOT exceeded (40 KiB read passes intact!)
    const readExemptLedger = new ScriptOutputLedger({ logDir: dir, sessionId: 'sess3', callId: 'read-ok' })
    readExemptLedger.recordNestedResult({
      handle: 'r1',
      toolName: 'read',
      label: 'notes.md',
      value: bigReadFile,
      readMeta: { path: '/repo/notes.md', lineCount: 1, bytes: 40_000 },
    })
    const admittedRead = readExemptLedger.admitText({ value: bigReadFile })
    assert.equal(admittedRead.delivered, true)
    assert.equal(admittedRead.entry.text.length, 40_000, 'read output must not be cut to 32 KiB by echo check')

    // Session LRU eviction of closed logs
    const evictDir = join(dir, 'evict-session')
    mkdirSync(evictDir, { recursive: true })
    const oldLog = join(evictDir, 'old.log')
    writeFileSync(oldLog, 'x'.repeat(2000), 'utf8')
    utimesSync(oldLog, new Date(1000), new Date(1000))

    const evictLedger = new ScriptOutputLedger({
      logDir: dir,
      sessionId: 'evict-session',
      callId: 'new-run',
      maxSessionLogBytes: 2500,
    })
    evictLedger.recordNestedResult({ handle: 'r1', toolName: 'bash', label: 'cmd', value: 'y'.repeat(1000) })
    assert.equal(existsSync(oldLog), false, 'oldest closed session log should be evicted when over cap')
    assert.equal(existsSync(evictLedger.logPath), true)
    evictLedger.close()
    ledger.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('manager: inline completion, background launch + status/wait/kill + fuzzy prefix resolution', async () => {
  assert.equal(DEFAULT_FOREGROUND_WAIT_MS, 250_000)

  const dir = makeTempDir('ds-bot-mgr-')
  const manager = new ScriptRunManager({ foregroundWaitMs: 500 })
  try {
    // 1) Inline completion
    const inlineLedger = new ScriptOutputLedger({ logDir: dir, sessionId: 's1', callId: 'call_inline_001' })
    const inlineRes = await manager.startRun({
      sessionId: 's1',
      toolCallId: 'call_inline_001',
      ledger: inlineLedger,
      async executeFn() {
        inlineLedger.admitText({ value: 'done inline' })
        return { status: 'completed', dispatchedCalls: 2, settledCalls: 2 }
      },
    })
    assert.equal(inlineRes.status, 'completed')
    assert.deepEqual(inlineRes.blocks, [{ type: 'text', text: 'done inline' }])
    assert.match(inlineRes.closingLine, /\[Script completed · .* · 2 calls · no log\]/)

    // 2) startInBackground + status + wait with prefix match
    let releaseJob
    const jobGate = new Promise(r => { releaseJob = r })
    const bgLedger = new ScriptOutputLedger({ logDir: dir, sessionId: 's1', callId: 'bg_alpha_9988' })
    const bgStart = await manager.startRun({
      sessionId: 's1',
      toolCallId: 'bg_alpha_9988',
      startInBackground: true,
      ledger: bgLedger,
      async executeFn() {
        bgLedger.admitText({ value: 'phase 1' })
        await jobGate
        bgLedger.admitText({ value: 'phase 2' })
        return { status: 'completed', dispatchedCalls: 1, settledCalls: 1 }
      },
    })
    assert.equal(bgStart.status, 'running')
    assert.equal(manager.hasRunning('s1'), true)

    const status1 = await manager.waitForScript({ sessionId: 's1', toolCallId: 'bg_alpha', action: 'status' })
    assert.equal(status1.status, 'running')
    assert.equal(status1.toolCallId, 'bg_alpha_9988')

    setTimeout(() => releaseJob(), 25)
    const waited = await manager.waitForScript({ sessionId: 's1', toolCallId: 'bg_a', action: 'wait', waitMs: 500 })
    assert.equal(waited.status, 'completed')
    assert.equal(waited.blocks.some(b => b.text.includes('phase 2')), true)

    // 3) Ambiguous prefix throws; kill cancels cleanly
    const kLedger1 = new ScriptOutputLedger({ logDir: dir, sessionId: 's1', callId: 'dup_111' })
    const kLedger2 = new ScriptOutputLedger({ logDir: dir, sessionId: 's1', callId: 'dup_222' })
    const neverEnding = ({ runSignal }) => new Promise(resolve => {
      runSignal.addEventListener('abort', () => resolve({ status: 'cancelled', dispatchedCalls: 1, settledCalls: 0, inFlightCalls: 1 }), { once: true })
    })
    await manager.startRun({ sessionId: 's1', toolCallId: 'dup_111', startInBackground: true, ledger: kLedger1, executeFn: neverEnding })
    await manager.startRun({ sessionId: 's1', toolCallId: 'dup_222', startInBackground: true, ledger: kLedger2, executeFn: neverEnding })

    await assert.rejects(
      () => manager.waitForScript({ sessionId: 's1', toolCallId: 'dup_', action: 'status' }),
      /Ambiguous script ID prefix/i,
    )
    await assert.rejects(
      () => manager.waitForScript({ sessionId: 's1', toolCallId: 'missing', action: 'status' }),
      /Unknown script run/i,
    )

    const killed = await manager.waitForScript({ sessionId: 's1', toolCallId: 'dup_1', action: 'kill' })
    assert.equal(killed.status, 'cancelled')
    assert.match(killed.closingLine, /\[Script cancelled/)

    assert.equal(manager.listRuns('s1').length, 4)
    manager.disposeSession('s1')
    assert.equal(manager.hasRunning('s1'), false)
    assert.equal(manager.listRuns('s1').length, 0)
  } finally {
    manager.disposeAll()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('manager: foreground timeout -> background completion wakeup, approval pause extension, and async notify()', async () => {
  const dir = makeTempDir('ds-bot-mgr-bg-')
  const completedEvents = []
  const notifyEvents = []
  const manager = new ScriptRunManager({
    foregroundWaitMs: 60,
    onBackgroundComplete: evt => completedEvents.push(evt),
    onNotify: evt => notifyEvents.push(evt),
  })

  try {
    // 1) Foreground timeout promotes cleanly -> fires notify() and onBackgroundComplete() once detached
    const ledger1 = new ScriptOutputLedger({ logDir: dir, sessionId: 's2', callId: 'slow_run_1' })
    const startRes = await manager.startRun({
      sessionId: 's2',
      toolCallId: 'slow_run_1',
      ledger: ledger1,
      async executeFn({ notify }) {
        notify('foreground-note') // Active foreground waiter -> should NOT trigger onNotify
        await delay(110)
        notify('background-note') // Detached -> SHOULD trigger onNotify
        ledger1.admitText({ value: 'finished in background' })
        return { status: 'completed', dispatchedCalls: 1, settledCalls: 1 }
      },
    })
    assert.equal(startRes.status, 'running')
    assert.equal(notifyEvents.length, 0, 'notify during active foreground wait should not fire onNotify')

    // Wait for background run to finish
    await delay(120)
    assert.equal(notifyEvents.length, 1)
    assert.deepEqual(notifyEvents[0], { sessionId: 's2', toolCallId: 'slow_run_1', message: 'background-note' })
    assert.equal(completedEvents.length, 1)
    assert.equal(completedEvents[0].status, 'completed')
    assert.equal(completedEvents[0].toolCallId, 'slow_run_1')
    assert.equal(completedEvents[0].blocks.some(b => b.text.includes('finished in background')), true)

    // 2) Approval pause extends foreground wait window (60ms window, 120ms paused approval -> still completes inline!)
    const ledger2 = new ScriptOutputLedger({ logDir: dir, sessionId: 's2', callId: 'approval_run_1' })
    const approvalRes = await manager.startRun({
      sessionId: 's2',
      toolCallId: 'approval_run_1',
      ledger: ledger2,
      async executeFn({ pauseTimer, resumeTimer }) {
        await delay(20)
        pauseTimer()
        await delay(120) // Much longer than 60ms foregroundWaitMs!
        resumeTimer()
        await delay(15)
        ledger2.admitText({ value: 'approved and finished' })
        return { status: 'completed', dispatchedCalls: 1, settledCalls: 1 }
      },
    })
    assert.equal(approvalRes.status, 'completed', 'approval wait time must not expire foreground window')
    assert.deepEqual(approvalRes.blocks, [{ type: 'text', text: 'approved and finished' }])
  } finally {
    manager.disposeAll()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('memory hygiene: ScriptOutputLedger omits entries, clears echoIndex on close, and ScriptRunManager prunes completed runs LRU', async () => {
  const dir = makeTempDir('ds-bot-mem-')
  const completedEvents = []
  const manager = new ScriptRunManager({
    foregroundWaitMs: 500,
    maxCompletedRuns: 2,
    onBackgroundComplete: evt => completedEvents.push(evt),
  })
  try {
    // 1) ScriptOutputLedger omits unused entries array and clears echoIndex on close()
    const ledger = new ScriptOutputLedger({ logDir: dir, sessionId: 'm1', callId: 'c1' })
    assert.equal('entries' in ledger, false)
    ledger.recordNestedResult({ handle: 'r1', toolName: 'bash', label: 'big', value: 'A'.repeat(2048) })
    assert.ok(ledger.echoIndex.size > 0)
    ledger.admitText({ value: 'hello' })
    assert.equal('entries' in ledger, false)
    ledger.close()
    assert.equal(ledger.echoIndex.size, 0)

    // 2) Running scripts are never pruned while completed/consumed runs obey LRU capacity
    let releaseActive
    const activeGate = new Promise(resolve => { releaseActive = resolve })
    await manager.startRun({
      sessionId: 'm1',
      toolCallId: 'run-active',
      startInBackground: true,
      ledger: new ScriptOutputLedger({ logDir: dir, sessionId: 'm1', callId: 'run-active' }),
      async executeFn() {
        await activeGate
        return { status: 'completed' }
      },
    })

    for (const id of ['run-1', 'run-2']) {
      const res = await manager.startRun({
        sessionId: 'm1',
        toolCallId: id,
        ledger: new ScriptOutputLedger({ logDir: dir, sessionId: 'm1', callId: id }),
        async executeFn() { return { status: 'completed' } },
      })
      assert.equal(res.status, 'completed')
    }

    // Touch run-1 so run-2 becomes least-recently-used
    const touched = await manager.waitForScript({ sessionId: 'm1', toolCallId: 'run-1', action: 'status' })
    assert.equal(touched.status, 'completed')

    // Adding run-3 evicts run-2 while retaining run-active, run-1, and run-3
    await manager.startRun({
      sessionId: 'm1',
      toolCallId: 'run-3',
      ledger: new ScriptOutputLedger({ logDir: dir, sessionId: 'm1', callId: 'run-3' }),
      async executeFn() { return { status: 'completed' } },
    })

    const remainingIds = manager.listRuns('m1').map(r => r.toolCallId)
    assert.ok(remainingIds.includes('run-active'), 'running script must never be evicted')
    assert.ok(remainingIds.includes('run-1'), 'recently touched run-1 must survive LRU eviction')
    assert.ok(remainingIds.includes('run-3'), 'newest run-3 must remain')
    assert.equal(remainingIds.includes('run-2'), false, 'least-recently-used run-2 must be evicted')

    releaseActive()
    await delay(20)
    assert.equal(completedEvents.length, 1)
    assert.equal(completedEvents[0].toolCallId, 'run-active')
    // Active run completed and was consumed via onBackgroundComplete -> total completed runs capped at 2
    const finalCompleted = manager.listRuns('m1').filter(r => r.status !== 'running')
    assert.equal(finalCompleted.length, 2)
  } finally {
    manager.disposeAll()
    rmSync(dir, { recursive: true, force: true })
  }
})
